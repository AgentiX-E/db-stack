/**
 * E2E — rolling upgrade of a real three-process cluster from the N-1 on-disk shape to N.
 *
 * The gap this closes
 * -------------------
 * Every durability case starts the current build on a database the current build wrote.
 * That proves a process restarts; it does not prove a deployment can upgrade. Two on-disk
 * shapes changed after the first release without an upgrade case:
 *
 *   - `raft_log` gained its `checksum` column later, so an N-1 database has four columns
 *     and the first read of a replay path must tolerate that;
 *   - application snapshots used to carry the bare engine envelope, so an N-1 snapshot has
 *     no decision frame in front of it and the current build's unframed compatibility
 *     branch is the only way to restore it.
 *
 * This suite freezes those two N-1 shapes (a database rebuilt without the checksum column
 * and a snapshot taken with `unframedSnapshots`) and upgrades one real process at a time
 * over mTLS while writes continue on the remaining majority. Nothing is a stand-in: the
 * database is SQLite on disk, the snapshot crosses a real Raft log, and every node is its
 * own OS process.
 *
 * Acceptance criteria:
 *   UPG.1  the legacy cluster writes, snapshots without the decision frame, and stores it
 *          under the bare `DBSE` engine envelope
 *   UPG.2  a rolling upgrade node by node restores from the unframed snapshot, migrates
 *          the schema, keeps every committed key, and stays available while it happens
 *   UPG.3  after the upgrade the cluster writes a current framed snapshot and a graceful
 *          restart still recovers every key
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import {
  type ChildNode,
  type ClusterNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnRaftNode,
  waitUntil,
} from '../harness/support';

const NODE_COUNT = 3;
const SNAPSHOT_INTERVAL = 4;
const E2E_DIR = join(import.meta.dirname, '..');

interface NodeStatus {
  id: number;
  isLeader: boolean;
  term: number;
  commitIndex: number;
  lastLogIndex: number;
  raftApplied: number;
  appliedIndex: number;
  keys: string[];
  snapshot: unknown;
}

const specs: ClusterNodeSpec[] = [];
const byId = new Map<number, ChildNode>();
const committed = new Set<string>();
let baseDir = '';
let certs: ReturnType<typeof makeCertificates>;

function spawn(id: number, legacy: boolean): ChildNode {
  const spec = specs[id - 1]!;
  const node = spawnRaftNode({
    ...spec,
    electionTick: 10,
    heartbeatTick: 3,
    snapshotInterval: SNAPSHOT_INTERVAL,
    enableInstallSnapshot: true,
    unframedSnapshots: legacy,
  });
  byId.set(id, node);
  return node;
}

function liveNodes(): ChildNode[] {
  return [...byId.values()].filter((node) => !node.exited);
}

function idOf(node: ChildNode): number {
  return Number(node.label.match(/node-(\d+)@/)![1]);
}

async function statusOf(node: ChildNode): Promise<NodeStatus> {
  return node.status<NodeStatus>(30_000);
}

async function awaitLeader(timeoutMs = 60_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of liveNodes()) {
        try {
          const status = await statusOf(node);
          if (status.isLeader) return node;
        } catch {
          // electing or unreachable while it restarts
        }
      }
      return undefined;
    },
    timeoutMs,
    'a live leader',
    250,
  );
}

async function commit(label: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const key = `${label}-${i}`;
    const deadline = Date.now() + 60_000;
    let done = false;
    while (!done) {
      if (Date.now() > deadline) throw new Error(`no leader committed ${key}`);
      try {
        const leader = await awaitLeader(15_000);
        const answer = await leader.propose(JSON.stringify({ key, value: `value-of-${key}` }), 10_000);
        if (answer.ok) {
          committed.add(key);
          done = true;
        }
      } catch {
        // leader changed between lookup and proposal
      }
    }
  }
}

async function awaitKeys(targets: ChildNode[] = liveNodes(), timeoutMs = 90_000): Promise<void> {
  const expected = [...committed].sort();
  await waitUntil(
    async () => {
      for (const node of targets) {
        if (node.exited) return undefined;
        try {
          const status = await statusOf(node);
          const held = new Set(status.keys);
          if (expected.some((key) => !held.has(key))) return undefined;
        } catch {
          return undefined;
        }
      }
      return true;
    },
    timeoutMs,
    'every live replica to hold every committed key',
    300,
  );
}

/** The first four bytes of the stored snapshot payload, as ASCII. */
function snapshotMagicOf(dbPath: string): string {
  const code = `
    import Database from 'better-sqlite3';
    const db = new Database(process.env.UPGRADE_DB_PATH, { readonly: true });
    const row = db.prepare('SELECT value FROM raft_kv WHERE key = ?').get('snapshot_data');
    db.close();
    console.log(row ? row.value.subarray(0, 4).toString('ascii') : '');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: E2E_DIR,
    encoding: 'utf8',
    env: { ...process.env, UPGRADE_DB_PATH: dbPath },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

/** Columns a SQLite table exposes, read through the same driver that speaks to it. */
function columnsOf(dbPath: string): string[] {
  const code = `
    import Database from 'better-sqlite3';
    const db = new Database(process.env.UPGRADE_DB_PATH);
    const columns = db.prepare('PRAGMA table_info(raft_log)').all().map((row) => row.name);
    db.close();
    console.log(JSON.stringify(columns));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: E2E_DIR,
    encoding: 'utf8',
    env: { ...process.env, UPGRADE_DB_PATH: dbPath },
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()) as string[];
}

/**
 * Rebuild `raft_log` in the N-1 schema: no checksum column.
 *
 * Written as a table rebuild rather than `ALTER TABLE DROP COLUMN` because that is the
 * shape an old binary actually created; the current open path adds the column back.
 */
function downgradeToLegacySchema(dbPath: string): void {
  const code = `
    import Database from 'better-sqlite3';
    const db = new Database(process.env.UPGRADE_DB_PATH);
    const rebuild = db.transaction(() => {
      db.exec('CREATE TABLE raft_log_legacy (entry_index INTEGER PRIMARY KEY, term INTEGER NOT NULL, type INTEGER NOT NULL DEFAULT 0, data BLOB)');
      db.exec('INSERT INTO raft_log_legacy (entry_index, term, type, data) SELECT entry_index, term, type, data FROM raft_log');
      db.exec('DROP TABLE raft_log');
      db.exec('ALTER TABLE raft_log_legacy RENAME TO raft_log');
    });
    rebuild();
    db.close();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: E2E_DIR,
    encoding: 'utf8',
    env: { ...process.env, UPGRADE_DB_PATH: dbPath },
  });
  expect(result.status, result.stderr).toBe(0);
}

async function restartAsCurrent(id: number, legacyDatabase: boolean): Promise<ChildNode> {
  const old = byId.get(id);
  if (old && !old.exited) {
    await old.terminate();
  }
  const dbPath = join(specs[id - 1]!.dataDir, 'raft.db');
  if (legacyDatabase) downgradeToLegacySchema(dbPath);
  const replacement = spawn(id, false);
  await replacement.waitForType('ready', 90_000);
  return replacement;
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  baseDir = makeTempDir('cluster-upgrade');
  for (let i = 0; i < NODE_COUNT; i++) {
    specs.push({
      id: i + 1,
      host: '127.0.0.1',
      port: ports[i]!,
      dataDir: join(baseDir, `node-${i + 1}`),
      cert: certs.nodes[i]!,
      peers: [],
    });
  }
  for (const spec of specs) {
    spec.peers = specs
      .filter((peer) => peer.id !== spec.id)
      .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
  }
  for (const spec of specs) spawn(spec.id, true);
  await Promise.all(liveNodes().map((node) => node.waitForType('ready', 90_000)));
}, 180_000);

afterAll(async () => {
  await Promise.all([...byId.values()].map((node) => node.terminate().catch(() => undefined)));
  if (baseDir) removeTempDir(baseDir);
});

describe('rolling upgrade from the N-1 on-disk shape to N', () => {
  it('UPG.1: the legacy cluster writes, snapshots unframed, and stores the old envelope', async () => {
    await commit('legacy', 6);
    await awaitKeys();
    const leader = await awaitLeader();
    const snapshot = await leader.request<{ snapshot: unknown }>('raft:snapshot', {}, 'raft:snapshot', 30_000);
    expect(snapshot.snapshot).not.toBeNull();

    for (const node of liveNodes()) {
      const dbPath = join(specs[idOf(node) - 1]!.dataDir, 'raft.db');
      expect(snapshotMagicOf(dbPath)).toBe('DBSE');
      const status = await statusOf(node);
      expect(status.keys.length).toBe(committed.size);
    }
  }, 120_000);

  it('UPG.2: each node upgrades in turn, migrating its schema and restoring its unframed snapshot', async () => {
    for (const id of [3, 2, 1]) {
      const before = [...committed];
      // Take the node out, convert its database to the N-1 shape, and let the majority
      // commit writes while it is unreachable.
      await byId.get(id)!.terminate();
      const dbPath = join(specs[id - 1]!.dataDir, 'raft.db');
      downgradeToLegacySchema(dbPath);
      expect(columnsOf(dbPath)).not.toContain('checksum');

      await commit(`during-${id}`, 2);
      const replacement = spawn(id, false);
      await replacement.waitForType('ready', 90_000);
      await awaitKeys([replacement]);
      const status = await statusOf(replacement);
      expect(status.keys).toEqual(expect.arrayContaining([...before, ...committed]));
      // The current open path adds the checksum column back on first open.
      expect(columnsOf(dbPath)).toContain('checksum');
    }
    await awaitKeys();
    for (const node of liveNodes()) {
      const status = await statusOf(node);
      expect(status.keys.length).toBe(committed.size);
      expect(status.commitIndex).toBeGreaterThanOrEqual(committed.size);
    }
  }, 300_000);

  it('UPG.3: the upgraded cluster writes a framed snapshot and survives a graceful restart', async () => {
    await commit('upgraded', 4);
    await awaitKeys();
    const leader = await awaitLeader();
    const snapshot = await leader.request<{ snapshot: unknown }>('raft:snapshot', {}, 'raft:snapshot', 30_000);
    expect(snapshot.snapshot).not.toBeNull();
    expect(snapshotMagicOf(join(specs[idOf(leader) - 1]!.dataDir, 'raft.db'))).toBe('DBDQ');

    const victim = idOf(leader);
    const before = [...committed].sort();
    const replacement = await restartAsCurrent(victim, false);
    await awaitKeys(liveNodes());
    const status = await statusOf(replacement);
    expect(status.keys).toEqual(expect.arrayContaining(before));
    expect(columnsOf(join(specs[victim - 1]!.dataDir, 'raft.db'))).toContain('checksum');
  }, 180_000);
});

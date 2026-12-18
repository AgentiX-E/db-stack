/**
 * E2E — rolling upgrades of a real three-process cluster from the N-1 and N-2 on-disk
 * shapes to N, with a rollback drill.
 *
 * The gap this closes
 * -------------------
 * Every durability case starts the current build on a database the current build wrote.
 * That proves a process restarts; it does not prove a deployment can upgrade. On-disk
 * shapes changed across two minor versions without an upgrade case for both steps:
 *
 *   - `raft_log` gained its `checksum` column in N-1 and its `type` column before that,
 *     so an N-2 database has only `(entry_index, term, data)`;
 *   - application snapshots used to carry the bare engine envelope, so older snapshots
 *     have no decision frame in front of them and the unframed compatibility branch is
 *     the only way to restore them.
 *
 * This suite freezes both shapes (databases rebuilt without the newer columns and
 * snapshots taken with `unframedSnapshots`) and upgrades one real process at a time over
 * mTLS while writes continue on the remaining majority. Nothing is a stand-in: the
 * database is SQLite on disk, the snapshot crosses a real Raft log, and every node is
 * its own OS process.
 *
 * Acceptance criteria:
 *   UPG.1  the N-1 cluster writes, snapshots without the decision frame, and stores it
 *          under the bare `DBSE` engine envelope
 *   UPG.2  a rolling upgrade node by node restores from the unframed snapshot, migrates
 *          the schema, keeps every committed key, and stays available while it happens
 *   UPG.3  after the upgrade the cluster writes a current framed snapshot and a graceful
 *          restart still recovers every key
 *   UPG.4  a cluster frozen at the N-2 shape exposes a three-column `raft_log` and a bare
 *          `DBSE` snapshot, and its data directory is kept as the pre-upgrade rollback copy
 *   UPG.5  two nodes upgrade directly from N-2, the majority commits while the third is
 *          still down, and the third migrates and catches up all committed keys
 *   UPG.6  the upgraded cluster writes a framed `DBDQ` snapshot; restoring the rollback
 *          copy re-applies both column migrations and catches up every later key
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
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

/**
 * Rebuild `raft_log` in the N-2 schema: neither `type` nor `checksum`.
 *
 * This is two generations behind the current table. Opening it must add both columns
 * before any statement that selects them is prepared.
 */
function downgradeToTwoGenerationsOld(dbPath: string): void {
  const code = `
    import Database from 'better-sqlite3';
    const db = new Database(process.env.UPGRADE_DB_PATH);
    const rebuild = db.transaction(() => {
      db.exec('CREATE TABLE raft_log_legacy (entry_index INTEGER PRIMARY KEY, term INTEGER NOT NULL, data BLOB)');
      db.exec('INSERT INTO raft_log_legacy (entry_index, term, data) SELECT entry_index, term, data FROM raft_log');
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

/** One three-process cluster driven by the upgrade suites. */
class UpgradeFixture {
  readonly specs: ClusterNodeSpec[] = [];
  readonly byId = new Map<number, ChildNode>();
  readonly committed = new Set<string>();
  baseDir = '';

  constructor(private readonly label: string) {}

  dirOf(id: number): string {
    return this.specs[id - 1]!.dataDir;
  }

  dbPathOf(id: number): string {
    return join(this.dirOf(id), 'raft.db');
  }

  spawn(id: number, legacy: boolean): ChildNode {
    const spec = this.specs[id - 1]!;
    const node = spawnRaftNode({
      ...spec,
      electionTick: 10,
      heartbeatTick: 3,
      snapshotInterval: SNAPSHOT_INTERVAL,
      enableInstallSnapshot: true,
      unframedSnapshots: legacy,
    });
    this.byId.set(id, node);
    return node;
  }

  liveNodes(): ChildNode[] {
    return [...this.byId.values()].filter((node) => !node.exited);
  }

  idOf(node: ChildNode): number {
    return Number(node.label.match(/node-(\d+)@/)![1]);
  }

  async statusOf(node: ChildNode): Promise<NodeStatus> {
    return node.status<NodeStatus>(30_000);
  }

  async awaitLeader(timeoutMs = 60_000): Promise<ChildNode> {
    return waitUntil(
      async () => {
        for (const node of this.liveNodes()) {
          try {
            const status = await this.statusOf(node);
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

  async commit(label: string, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const key = `${label}-${i}`;
      const deadline = Date.now() + 60_000;
      let done = false;
      while (!done) {
        if (Date.now() > deadline) throw new Error(`no leader committed ${key}`);
        try {
          const leader = await this.awaitLeader(15_000);
          const answer = await leader.propose(JSON.stringify({ key, value: `value-of-${key}` }), 10_000);
          if (answer.ok) {
            this.committed.add(key);
            done = true;
          }
        } catch {
          // leader changed between lookup and proposal
        }
      }
    }
  }

  async awaitKeys(targets: ChildNode[] = this.liveNodes(), timeoutMs = 90_000): Promise<void> {
    const expected = [...this.committed].sort();
    await waitUntil(
      async () => {
        for (const node of targets) {
          if (node.exited) return undefined;
          try {
            const status = await this.statusOf(node);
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

  async setup(): Promise<void> {
    const certs = makeCertificates(NODE_COUNT);
    const ports = await getFreePorts(NODE_COUNT);
    this.baseDir = makeTempDir(this.label);
    for (let i = 0; i < NODE_COUNT; i++) {
      this.specs.push({
        id: i + 1,
        host: '127.0.0.1',
        port: ports[i]!,
        dataDir: join(this.baseDir, `node-${i + 1}`),
        cert: certs.nodes[i]!,
        peers: [],
      });
    }
    for (const spec of this.specs) {
      spec.peers = this.specs
        .filter((peer) => peer.id !== spec.id)
        .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
    }
    for (const spec of this.specs) this.spawn(spec.id, true);
    await Promise.all(this.liveNodes().map((node) => node.waitForType('ready', 90_000)));
  }

  async teardown(): Promise<void> {
    await Promise.all([...this.byId.values()].map((node) => node.terminate().catch(() => undefined)));
    if (this.baseDir) removeTempDir(this.baseDir);
  }
}

async function restartAsCurrent(fixture: UpgradeFixture, id: number, legacyDatabase: boolean): Promise<ChildNode> {
  const old = fixture.byId.get(id);
  if (old && !old.exited) {
    await old.terminate();
  }
  const dbPath = fixture.dbPathOf(id);
  if (legacyDatabase) downgradeToLegacySchema(dbPath);
  const replacement = fixture.spawn(id, false);
  await replacement.waitForType('ready', 90_000);
  return replacement;
}

describe('rolling upgrade from the N-1 on-disk shape to N', () => {
  const fixture = new UpgradeFixture('cluster-upgrade');

  beforeAll(async () => {
    await fixture.setup();
  }, 180_000);

  afterAll(async () => {
    await fixture.teardown();
  });

  it('UPG.1: the legacy cluster writes, snapshots unframed, and stores the old envelope', async () => {
    await fixture.commit('legacy', 6);
    await fixture.awaitKeys();
    const leader = await fixture.awaitLeader();
    const snapshot = await leader.request<{ snapshot: unknown }>('raft:snapshot', {}, 'raft:snapshot', 30_000);
    expect(snapshot.snapshot).not.toBeNull();

    for (const node of fixture.liveNodes()) {
      const dbPath = fixture.dbPathOf(fixture.idOf(node));
      expect(snapshotMagicOf(dbPath)).toBe('DBSE');
      const status = await fixture.statusOf(node);
      expect(status.keys.length).toBe(fixture.committed.size);
    }
  }, 120_000);

  it('UPG.2: each node upgrades in turn, migrating its schema and restoring its unframed snapshot', async () => {
    for (const id of [3, 2, 1]) {
      const before = [...fixture.committed];
      // Take the node out, convert its database to the N-1 shape, and let the majority
      // commit writes while it is unreachable.
      await fixture.byId.get(id)!.terminate();
      const dbPath = fixture.dbPathOf(id);
      downgradeToLegacySchema(dbPath);
      expect(columnsOf(dbPath)).not.toContain('checksum');

      await fixture.commit(`during-${id}`, 2);
      const replacement = fixture.spawn(id, false);
      await replacement.waitForType('ready', 90_000);
      await fixture.awaitKeys([replacement]);
      const status = await fixture.statusOf(replacement);
      expect(status.keys).toEqual(expect.arrayContaining([...before, ...fixture.committed]));
      // The current open path adds the checksum column back on first open.
      expect(columnsOf(dbPath)).toContain('checksum');
    }
    await fixture.awaitKeys();
    for (const node of fixture.liveNodes()) {
      const status = await fixture.statusOf(node);
      expect(status.keys.length).toBe(fixture.committed.size);
      expect(status.commitIndex).toBeGreaterThanOrEqual(fixture.committed.size);
    }
  }, 300_000);

  it('UPG.3: the upgraded cluster writes a framed snapshot and survives a graceful restart', async () => {
    await fixture.commit('upgraded', 4);
    await fixture.awaitKeys();
    const leader = await fixture.awaitLeader();
    const snapshot = await leader.request<{ snapshot: unknown }>('raft:snapshot', {}, 'raft:snapshot', 30_000);
    expect(snapshot.snapshot).not.toBeNull();
    expect(snapshotMagicOf(fixture.dbPathOf(fixture.idOf(leader)))).toBe('DBDQ');

    const victim = fixture.idOf(leader);
    const before = [...fixture.committed].sort();
    const replacement = await restartAsCurrent(fixture, victim, false);
    await fixture.awaitKeys(fixture.liveNodes());
    const status = await fixture.statusOf(replacement);
    expect(status.keys).toEqual(expect.arrayContaining(before));
    expect(columnsOf(fixture.dbPathOf(victim))).toContain('checksum');
  }, 180_000);
});

describe('rolling upgrade from the N-2 on-disk shape to N across two minor versions', () => {
  const fixture = new UpgradeFixture('cluster-upgrade-n2');
  let rollbackCopy = '';

  beforeAll(async () => {
    await fixture.setup();
  }, 180_000);

  afterAll(async () => {
    await fixture.teardown();
  });

  it('UPG.4: the cluster freezes at the N-2 shape with a three-column log and a bare snapshot', async () => {
    await fixture.commit('n2-legacy', 6);
    await fixture.awaitKeys();
    const leader = await fixture.awaitLeader();
    const snapshot = await leader.request<{ snapshot: unknown }>('raft:snapshot', {}, 'raft:snapshot', 30_000);
    expect(snapshot.snapshot).not.toBeNull();

    for (const node of fixture.liveNodes()) {
      await node.terminate();
      const dbPath = fixture.dbPathOf(fixture.idOf(node));
      downgradeToTwoGenerationsOld(dbPath);
      expect(columnsOf(dbPath)).toEqual(['entry_index', 'term', 'data']);
      expect(snapshotMagicOf(dbPath)).toBe('DBSE');
    }

    // The rollback procedure keeps a copy of each node's data directory taken before its
    // upgrade; node 2's N-2 copy is restored in UPG.6.
    rollbackCopy = join(fixture.baseDir, 'rollback-node-2');
    cpSync(fixture.dirOf(2), rollbackCopy, { recursive: true });
  }, 120_000);

  it('UPG.5: two nodes upgrade directly from N-2 and the third migrates and catches up later', async () => {
    for (const id of [1, 2]) {
      const replacement = fixture.spawn(id, false);
      await replacement.waitForType('ready', 90_000);
    }
    const leader = await fixture.awaitLeader();
    expect(leader).toBeDefined();

    // The majority keeps committing while the third node is still at the N-2 shape.
    await fixture.commit('during-n2-third', 2);

    const third = fixture.spawn(3, false);
    await third.waitForType('ready', 90_000);
    await fixture.awaitKeys();

    for (const node of fixture.liveNodes()) {
      const id = fixture.idOf(node);
      expect(columnsOf(fixture.dbPathOf(id))).toEqual(
        expect.arrayContaining(['entry_index', 'term', 'type', 'data', 'checksum']),
      );
      const status = await fixture.statusOf(node);
      expect(status.keys.length).toBe(fixture.committed.size);
    }
  }, 300_000);

  it('UPG.6: the upgraded cluster frames snapshots and the rollback copy re-migrates and catches up', async () => {
    await fixture.commit('after-n2-upgrade', 4);
    await fixture.awaitKeys();
    const leader = await fixture.awaitLeader();
    const snapshot = await leader.request<{ snapshot: unknown }>('raft:snapshot', {}, 'raft:snapshot', 30_000);
    expect(snapshot.snapshot).not.toBeNull();
    expect(snapshotMagicOf(fixture.dbPathOf(fixture.idOf(leader)))).toBe('DBDQ');

    const victim = 2;
    const old = fixture.byId.get(victim)!;
    if (!old.exited) await old.terminate();

    // Roll back by restoring the pre-upgrade data directory: the node is back at N-2 and
    // must migrate both columns again when the current build starts on it.
    rmSync(fixture.dirOf(victim), { recursive: true, force: true });
    cpSync(rollbackCopy, fixture.dirOf(victim), { recursive: true });
    expect(columnsOf(fixture.dbPathOf(victim))).toEqual(['entry_index', 'term', 'data']);
    expect(snapshotMagicOf(fixture.dbPathOf(victim))).toBe('DBSE');

    const restored = fixture.spawn(victim, false);
    await restored.waitForType('ready', 90_000);
    await fixture.awaitKeys([restored]);

    expect(columnsOf(fixture.dbPathOf(victim))).toEqual(
      expect.arrayContaining(['entry_index', 'term', 'type', 'data', 'checksum']),
    );
    const status = await fixture.statusOf(restored);
    expect(status.keys).toEqual(expect.arrayContaining([...fixture.committed]));
    expect(status.keys.length).toBe(fixture.committed.size);
  }, 240_000);
});

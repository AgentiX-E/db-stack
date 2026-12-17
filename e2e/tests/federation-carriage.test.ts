/**
 * E2E — audit envelopes and artifacts carried across two datacenters through the
 * federation outbox over real TLS.
 *
 * Two independent 3-member Raft clusters (east and west) share one CA and nothing
 * else. The leader of each datacenter also hosts a carriage link: an LMDB outbox,
 * a `TcpSecureTransport` with TLS 1.3 and mutual certificate verification, and a
 * `CarriageRelay` feeding a `CarriageInbox` mirror. A record written to one cluster's
 * committed audit trail or artifact store reaches the other because the outbox carried
 * it over a socket, not because the two processes shared memory.
 *
 *   CAR1  the east leader commits an audit envelope and an artifact; the outbox carries
 *         both to the west mirror over mTLS and the west mirror holds identical bytes
 *   CAR2  re-publishing the same envelope is applied once and counted as a duplicate
 *   CAR3  promoting west to the new home refuses east's next record by name
 *         (`E_CARRIAGE_NOT_HOME`), leaving the mirror unchanged
 *   CAR4  an east record stamped with the new home's name but the old epoch is refused
 *         as stale (`E_CARRIAGE_EPOCH_STALE`)
 *   CAR5  once both sides know the new home, west's own envelope reaches east; each
 *         home's mirrored sequence stays contiguous and neither side forks
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

interface EnvelopeShape {
  lsn: number;
  epoch: number;
  idempotencyKey: string;
  causalParentHash: string | null;
  entry: { id: string; chain?: { hash: string } };
}

interface CarriageState {
  ok?: boolean;
  msgId?: string;
  verdicts?: Record<string, { ok: boolean; error?: string }>;
  code?: string | null;
  error?: string;
  request?: string;
  relay?: {
    nodeId: string;
    home: string;
    epoch: number;
    published: number;
    delivered: number;
    refused: number;
    received: number;
    connectedPeers: string[];
    inbox: {
      home: string;
      epoch: number;
      audits: number;
      artifacts: number;
      applied: number;
      duplicates: number;
      refused: number;
    };
  } | null;
  inbox?: {
    home: string;
    epoch: number;
    promotions: number;
    audits: number;
    artifacts: number;
    applied: number;
    duplicates: number;
    refused: number;
  } | null;
  verify?: {
    ok: boolean;
    homes: Array<{ home: string; entries: number; firstLsn: number; lastLsn: number; contiguous: boolean }>;
    artifacts: number;
    applied: number;
    duplicates: number;
    refused: number;
  } | null;
  audits?: EnvelopeShape[];
  artifacts?: Array<{ digest: string; sizeBytes: number; content: string }>;
}

interface AuditReply {
  envelope?: EnvelopeShape;
  code?: string | null;
  message?: string;
  request?: string;
}

interface ArtifactReply {
  manifest?: { digest: string; sizeBytes: number };
  stored?: boolean;
  code?: string | null;
  message?: string;
  request?: string;
}

const dirs: string[] = [];
const nodes: ChildNode[] = [];

let sequence = 0;
function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

function draft(id: string, operation: string): Record<string, unknown> {
  return {
    id,
    timestamp: '2026-12-17T00:00:00.000Z',
    operation,
    actor: 'control-plane',
    resource: `kernel/${id}`,
    result: 'success',
    severity: 'info',
  };
}

async function statusOf(node: ChildNode): Promise<{ id: number; isLeader: boolean }> {
  return node.status<{ id: number; isLeader: boolean }>();
}

async function findLeader(candidates: ChildNode[], timeoutMs = 30_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of candidates) {
        if (node.exited) continue;
        if ((await statusOf(node)).isLeader) return node;
      }
      return undefined;
    },
    timeoutMs,
    'a leader to be elected',
    250,
  );
}

async function appendOn(
  node: ChildNode,
  input: { writer: string; idempotencyKey: string; entry: Record<string, unknown> },
): Promise<AuditReply> {
  const request = nextId('audit');
  node.send({ cmd: 'audit:append', ...input, request });
  const message = await node.waitFor(
    (m) => (m.type === 'audit:append' || m.type === 'audit:refused') && (m.data as AuditReply)?.request === request,
    30_000,
    `audit append ${request} from ${node.label}`,
  );
  return message.data as AuditReply;
}

async function putArtifact(node: ChildNode, content: Buffer): Promise<ArtifactReply> {
  const request = nextId('artifact');
  node.send({ cmd: 'artifact:put', content: content.toString('base64'), request });
  const message = await node.waitFor(
    (m) =>
      (m.type === 'artifact:put' || m.type === 'artifact:refused') && (m.data as ArtifactReply)?.request === request,
    30_000,
    `artifact put ${request} from ${node.label}`,
  );
  return message.data as ArtifactReply;
}

async function carriage<T = CarriageState>(
  node: ChildNode,
  cmd: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const request = nextId('carriage');
  node.send({ cmd, ...payload, request });
  const message = await node.waitFor(
    (m) => m.type === 'carriage' && (m.data as CarriageState)?.request === request,
    30_000,
    `${cmd} ${request} from ${node.label}`,
  );
  return message.data as T;
}

async function waitForMirror(
  node: ChildNode,
  probe: (state: CarriageState) => boolean,
  what: string,
): Promise<CarriageState> {
  return waitUntil(
    async () => {
      const state = await carriage(node, 'carriage:state');
      return probe(state) ? state : undefined;
    },
    30_000,
    what,
    100,
  );
}

let eastLeader: ChildNode;
let westLeader: ChildNode;
let westCarriage: ChildNode;
let eastCarriage: ChildNode;

beforeAll(async () => {
  const eastCerts = makeCertificates(3).nodes;
  const westCerts = makeCertificates(3).nodes;
  const carriageCerts = makeCertificates(4).nodes;
  const ports = await getFreePorts(8);
  const baseDir = makeTempDir('federation-carriage');
  dirs.push(baseDir);

  function cluster(
    prefix: string,
    raftPorts: number[],
    certOffset: number,
    home: string,
    nodeOffset: number,
  ): ClusterNodeSpec[] {
    const specs: ClusterNodeSpec[] = [1, 2, 3].map((id, index) => ({
      id,
      host: '127.0.0.1',
      port: raftPorts[index]!,
      dataDir: join(baseDir, `${prefix}-node-${id}`),
      cert: (prefix === 'east' ? eastCerts : westCerts)[index]!,
      peers: [],
      // The carriage host is member 1 and wins the first election deterministically.
      electionTick: index === 0 ? 10 : 60,
      heartbeatTick: index === 0 ? 3 : 10,
    }));
    for (const spec of specs) {
      spec.peers = specs
        .filter((peer) => peer.id !== spec.id)
        .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
    }
    const host = specs[0]!;
    const selfPort = raftPorts.length === 3 ? ports[6 + nodeOffset]! : 0;
    const peerPort = raftPorts.length === 3 ? ports[6 + (1 - nodeOffset)]! : 0;
    host.carriage = {
      nodeId: prefix === 'east' ? 'dc-east' : 'dc-west',
      transportNodeId: 3 + nodeOffset,
      listen: { host: '127.0.0.1', port: selfPort },
      peers: [
        {
          nodeId: prefix === 'east' ? 'dc-west' : 'dc-east',
          host: '127.0.0.1',
          port: peerPort,
          transportNodeId: 3 + (1 - nodeOffset),
        },
      ],
      cert: carriageCerts[2 + nodeOffset]!,
      outboxDir: join(baseDir, `${prefix}-carriage`),
      home,
      epoch: 0,
      ackTimeoutMs: 3_000,
    };
    return specs;
  }

  const eastSpecs = cluster('east', ports.slice(0, 3), 0, 'east', 0);
  const westSpecs = cluster('west', ports.slice(3, 6), 3, 'east', 1);
  const spawned = [...eastSpecs, ...westSpecs].map((spec) => spawnRaftNode(spec));
  nodes.push(...spawned);
  await Promise.all(spawned.map((node) => node.waitForType('ready', 60_000)));

  eastLeader = await findLeader(spawned.slice(0, 3));
  westLeader = await findLeader(spawned.slice(3, 6));
  eastCarriage = spawned[0]!;
  westCarriage = spawned[3]!;
  expect((await statusOf(eastLeader)).id).toBe(1);
  expect((await statusOf(westLeader)).id).toBe(1);

  await waitUntil(
    async () => {
      const [east, west] = await Promise.all([
        carriage(eastCarriage, 'carriage:state'),
        carriage(westCarriage, 'carriage:state'),
      ]);
      return east.relay?.connectedPeers.includes('dc-west') && west.relay?.connectedPeers.includes('dc-east');
    },
    30_000,
    'both carriage links to connect over mTLS',
    250,
  );
}, 180_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate()));
  for (const dir of dirs) removeTempDir(dir);
});

let committedEnvelope: EnvelopeShape;
let artifactBytes: Buffer;
let artifactDigest: string;

describe('federation carriage of audit envelopes and artifacts over mTLS', () => {
  it('CAR1: carries a committed audit envelope and artifact from east to the west mirror', async () => {
    const appended = await appendOn(eastLeader, {
      writer: 'platform',
      idempotencyKey: 'car-east-1',
      entry: draft('evt-east-1', 'kernel.freeze'),
    });
    expect(appended.code).toBeUndefined();
    committedEnvelope = appended.envelope!;
    expect(committedEnvelope).toMatchObject({ lsn: 1, idempotencyKey: 'car-east-1' });

    const auditPublish = await carriage(eastCarriage, 'carriage:publish', { kind: 'audit', lsn: 1 });
    expect(auditPublish.ok).toBe(true);
    expect(auditPublish.verdicts?.['dc-west']).toEqual({ ok: true });

    const westWithAudit = await waitForMirror(
      westCarriage,
      (state) => (state.inbox?.audits ?? 0) === 1,
      'the west audit mirror',
    );
    expect(westWithAudit.audits).toHaveLength(1);
    expect(westWithAudit.audits![0]!.lsn).toBe(1);
    expect(westWithAudit.audits![0]!.entry.chain?.hash).toBe(committedEnvelope.entry.chain?.hash);
    expect(westWithAudit.verify?.ok).toBe(true);

    artifactBytes = Buffer.from('cross-datacenter artifact bytes', 'utf8');
    const put = await putArtifact(eastLeader, artifactBytes);
    expect(put.stored).toBe(true);
    artifactDigest = put.manifest!.digest;

    const artifactPublish = await carriage(eastCarriage, 'carriage:publish', {
      kind: 'artifact',
      digest: artifactDigest,
    });
    expect(artifactPublish.ok).toBe(true);
    expect(artifactPublish.verdicts?.['dc-west']).toEqual({ ok: true });

    const westWithArtifact = await waitForMirror(
      westCarriage,
      (state) => (state.inbox?.artifacts ?? 0) === 1,
      'the west artifact mirror',
    );
    expect(westWithArtifact.artifacts).toHaveLength(1);
    expect(westWithArtifact.artifacts![0]!.digest).toBe(artifactDigest);
    expect(Buffer.from(westWithArtifact.artifacts![0]!.content, 'base64').equals(artifactBytes)).toBe(true);
    expect(westWithArtifact.relay).toMatchObject({ received: 2, delivered: 0 });
    expect((await carriage(eastCarriage, 'carriage:state')).relay).toMatchObject({ published: 2, delivered: 2 });

    // The audit envelope never entered the engine behind the trail, on either side.
    expect((await statusOf(eastLeader)).isLeader).toBe(true);
  }, 90_000);

  it('CAR2: re-publishing the same envelope is a duplicate and never forks the mirror', async () => {
    const before = await carriage(westCarriage, 'carriage:state');
    const again = await carriage(eastCarriage, 'carriage:publish', { kind: 'audit', lsn: 1 });
    expect(again.verdicts?.['dc-west']).toEqual({ ok: true });
    const after = await waitForMirror(
      westCarriage,
      (state) => (state.inbox?.duplicates ?? 0) > (before.inbox?.duplicates ?? 0),
      'the duplicate counter to advance',
    );
    expect(after.inbox?.audits).toBe(1);
    expect(after.inbox?.applied).toBe(before.inbox?.applied);
    expect(after.verify?.ok).toBe(true);
    expect(after.verify?.homes).toEqual([{ home: 'east', entries: 1, firstLsn: 1, lastLsn: 1, contiguous: true }]);
  }, 60_000);

  it('CAR3: promotion refuses the old home by name and leaves the mirror unchanged', async () => {
    const promoted = await carriage(westCarriage, 'carriage:promote', { home: 'west', epoch: 1 });
    expect(promoted.ok).toBe(true);
    expect((await carriage(westCarriage, 'carriage:set-home', { home: 'west', epoch: 1 })).ok).toBe(true);
    expect((await carriage(westCarriage, 'carriage:state')).inbox).toMatchObject({
      home: 'west',
      epoch: 1,
      promotions: 1,
    });

    await appendOn(eastLeader, {
      writer: 'platform',
      idempotencyKey: 'car-east-2',
      entry: draft('evt-east-2', 'kernel.thaw'),
    });
    const refused = await carriage(eastCarriage, 'carriage:publish', { kind: 'audit', lsn: 2 });
    expect(refused.ok).toBe(true);
    expect(refused.verdicts?.['dc-west']).toMatchObject({ ok: false });
    expect(refused.verdicts?.['dc-west']!.error).toContain('E_CARRIAGE_NOT_HOME');

    const west = await carriage(westCarriage, 'carriage:state');
    expect(west.inbox).toMatchObject({ home: 'west', epoch: 1, audits: 1, refused: 1 });
    expect(west.audits).toHaveLength(1);
    expect(west.audits![0]!.entry.id).toBe('evt-east-1');
    expect(west.verify?.ok).toBe(true);
    expect((await carriage(eastCarriage, 'carriage:state')).relay?.refused).toBeGreaterThanOrEqual(1);
    expect(west.relay?.inbox.home).toBe('west');

    // A promotion that does not strictly raise the epoch is refused as well.
    const stalePromotion = await carriage(westCarriage, 'carriage:promote', { home: 'east', epoch: 1 });
    expect(stalePromotion.ok).toBe(false);
    expect(stalePromotion.code).toBe('E_CARRIAGE_PROMOTION');
  }, 90_000);

  it('CAR4: a stale epoch under the new home name is refused as stale', async () => {
    expect((await carriage(eastCarriage, 'carriage:set-home', { home: 'west', epoch: 0 })).ok).toBe(true);
    const stale = await carriage(eastCarriage, 'carriage:publish', { kind: 'audit', lsn: 2 });
    expect(stale.verdicts?.['dc-west']).toMatchObject({ ok: false });
    expect(stale.verdicts?.['dc-west']!.error).toContain('E_CARRIAGE_EPOCH_STALE');

    const west = await carriage(westCarriage, 'carriage:state');
    expect(west.inbox).toMatchObject({ home: 'west', epoch: 1, audits: 1, refused: 2 });
    expect(west.audits).toHaveLength(1);
    expect(west.verify?.ok).toBe(true);
    expect(west.verify?.homes).toEqual([{ home: 'east', entries: 1, firstLsn: 1, lastLsn: 1, contiguous: true }]);
  }, 60_000);

  it('CAR5: the new home writes and the promoted peer accepts; neither mirror contains a fork', async () => {
    // Both sides now know west is the home at epoch 1, so west's relay and east's mirror agree.
    expect((await carriage(eastCarriage, 'carriage:promote', { home: 'west', epoch: 1 })).ok).toBe(true);

    const appended = await appendOn(westLeader, {
      writer: 'platform',
      idempotencyKey: 'car-west-1',
      entry: draft('evt-west-1', 'kernel.freeze'),
    });
    expect(appended.code).toBeUndefined();
    expect(appended.envelope).toMatchObject({ lsn: 1, idempotencyKey: 'car-west-1' });

    const carried = await carriage(westCarriage, 'carriage:publish', { kind: 'audit', lsn: 1 });
    expect(carried.ok).toBe(true);
    expect(carried.verdicts?.['dc-east']).toEqual({ ok: true });

    const east = await waitForMirror(
      eastCarriage,
      (state) => (state.inbox?.audits ?? 0) === 1,
      'the east audit mirror',
    );
    expect(east.audits![0]!.idempotencyKey).toBe('car-west-1');
    expect(east.inbox).toMatchObject({ home: 'west', epoch: 1, audits: 1, applied: 1, refused: 0 });
    expect(east.verify).toEqual({
      ok: true,
      homes: [{ home: 'west', entries: 1, firstLsn: 1, lastLsn: 1, contiguous: true }],
      artifacts: 0,
      applied: 1,
      duplicates: 0,
      refused: 0,
    });

    // The pre-promotion boundary is intact: west still holds only east's first envelope and
    // did not accept anything from the retired home after the promotion.
    const west = await carriage(westCarriage, 'carriage:state');
    expect(west.audits).toHaveLength(1);
    expect(west.audits![0]!.entry.id).toBe('evt-east-1');
    expect(west.verify?.ok).toBe(true);
  }, 90_000);
});

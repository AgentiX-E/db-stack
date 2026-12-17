/**
 * E2E — replicated content-addressed artifacts across real Raft processes.
 *
 * The cluster's artifact store keeps a manifest and its bytes at one position of the log,
 * so every replica computes the same `stored` answer and a node that never held the
 * artifact answers for its digest after a failover. Every claim in that sentence is a claim
 * about processes that share nothing but a TLS link, so this suite is where it is measured:
 *
 *   ART1  a leader stores bytes; the answer names the digest and `stored: true`;
 *   ART2  storing the same bytes again answers `stored: false` with the same manifest;
 *   ART3  a follower that applied the entry reads the bytes back by digest;
 *   ART4  after the leader is killed, the surviving members still read the artifact, and a
 *         tampered byte is refused with `E_DIGEST_MISMATCH`;
 *   ART5  a whole-cluster restart rebuilds the registry from the durable log;
 *   ART6  a follower asked to store refuses with `E_NOT_ORDERED` and the leader in a field;
 *   ART7  the artifact never reached the engine: a manifest is not a row.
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

const NODE_COUNT = 3;
const dirs: string[] = [];
let nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;
let specs: ClusterNodeSpec[] = [];
let baseDir = '';

interface ArtifactAnswer {
  manifest?: { digest: string; sizeBytes: number };
  stored?: boolean;
  bytes?: string | null;
  valid?: boolean;
  reason?: string;
  code?: string | null;
  leaderId?: number | null;
  message?: string;
  request?: string;
  digests?: string[];
  manifests?: Array<{ digest: string; sizeBytes: number }>;
}

let sequence = 0;
function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

function active(): ChildNode[] {
  return nodes.filter((node) => !node.exited);
}

async function statusOf(node: ChildNode): Promise<{ id: number; isLeader: boolean; term: number; keys: string[] }> {
  return node.status<{ id: number; isLeader: boolean; term: number; keys: string[] }>();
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

/** Send one command and wait for the answer that carries its own request id. */
async function ask<T>(node: ChildNode, message: Record<string, unknown>, type: string, request: string): Promise<T> {
  node.send({ ...message, request });
  const answer = await node.waitFor(
    (m) => (m.type === type || m.type === 'artifact:refused') && (m.data as ArtifactAnswer)?.request === request,
    30_000,
    `${type} for ${request} from ${node.label}`,
  );
  return answer.data as T;
}

/** Ask a node for its local registry state, retried until the digest is present. */
async function waitForDigest(node: ChildNode, digest: string, timeoutMs = 60_000): Promise<void> {
  await waitUntil(
    async () => {
      if (node.exited) return false;
      const state = await ask<ArtifactAnswer>(node, { cmd: 'artifact:state' }, 'artifact:state', nextId('state')).catch(
        () => null,
      );
      return state?.digests?.includes(digest) === true;
    },
    timeoutMs,
    `node ${node.label} to apply digest ${digest}`,
    250,
  );
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  baseDir = makeTempDir('artifact-replication');
  dirs.push(baseDir);

  specs = Array.from({ length: NODE_COUNT }, (_, i) => ({
    id: i + 1,
    host: '127.0.0.1',
    port: ports[i]!,
    dataDir: join(baseDir, `node-${i + 1}`),
    cert: certs.nodes[i]!,
    peers: [],
    electionTick: 10,
    heartbeatTick: 3,
  }));
  for (const spec of specs) {
    spec.peers = specs
      .filter((peer) => peer.id !== spec.id)
      .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
  }

  nodes = specs.map((spec) => spawnRaftNode(spec));
  await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));
}, 120_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate()));
  for (const dir of dirs) removeTempDir(dir);
});

describe('artifacts on a real cluster of processes', () => {
  const content = Buffer.from('kernel: artifact payload 0001\n', 'utf8');

  it('ART1: a leader stores bytes and answers with the digest', async () => {
    const leader = await findLeader(active());
    const answer = await ask<ArtifactAnswer>(
      leader,
      { cmd: 'artifact:put', content: content.toString('base64') },
      'artifact:put',
      nextId('put'),
    );
    expect(answer.stored).toBe(true);
    expect(answer.manifest).toEqual({
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      sizeBytes: content.byteLength,
    });
    expect(answer.manifest!.digest).toBe(await digestOf(content));
  }, 90_000);

  it('ART2: storing the same bytes again is a no-op', async () => {
    const leader = await findLeader(active());
    const answer = await ask<ArtifactAnswer>(
      leader,
      { cmd: 'artifact:put', content: content.toString('base64') },
      'artifact:put',
      nextId('put-again'),
    );
    expect(answer.stored).toBe(false);
    expect(answer.manifest).toEqual({
      digest: await digestOf(content),
      sizeBytes: content.byteLength,
    });
  }, 90_000);

  it('ART3: a follower that applied the entry reads the bytes back by digest', async () => {
    const digest = await digestOf(content);
    const leader = await findLeader(active());
    const follower = active().find((node) => node !== leader)!;
    await waitForDigest(follower, digest);
    const read = await ask<ArtifactAnswer>(
      follower,
      { cmd: 'artifact:get', digest },
      'artifact:get',
      nextId('get-follower'),
    );
    expect(read.bytes).toBe(content.toString('base64'));
    const verified = await ask<ArtifactAnswer>(
      follower,
      { cmd: 'artifact:verify', digest, content: content.toString('base64') },
      'artifact:verify',
      nextId('verify-follower'),
    );
    expect(verified).toMatchObject({ valid: true });
  }, 90_000);

  it('ART4: after the leader is killed a survivor reads the artifact, and tampering is located', async () => {
    const digest = await digestOf(content);
    const leader = await findLeader(active());
    const victimId = (await statusOf(leader)).id;
    await leader.terminate();

    const survivors = active();
    const nextLeader = await findLeader(survivors);
    expect((await statusOf(nextLeader)).id).not.toBe(victimId);
    await waitForDigest(nextLeader, digest);

    for (const node of survivors) {
      await waitForDigest(node, digest);
      const read = await ask<ArtifactAnswer>(
        node,
        { cmd: 'artifact:get', digest },
        'artifact:get',
        nextId('get-survivor'),
      );
      expect(read.bytes).toBe(content.toString('base64'));
    }

    const tampered = Buffer.from(content);
    tampered[0] = tampered[0]! ^ 0x01;
    const mismatch = await ask<ArtifactAnswer>(
      nextLeader,
      { cmd: 'artifact:verify', digest, content: tampered.toString('base64') },
      'artifact:verify',
      nextId('verify-tampered'),
    );
    expect(mismatch).toMatchObject({ valid: false, reason: 'E_DIGEST_MISMATCH' });
  }, 120_000);

  it('ART5: a whole-cluster restart rebuilds the registry from the durable log', async () => {
    const digest = await digestOf(content);
    await Promise.all(nodes.map((node) => node.terminate()));
    nodes = specs.map((spec) => spawnRaftNode(spec));
    await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));

    const leader = await findLeader(active());
    for (const node of nodes) {
      await waitForDigest(node, digest);
    }
    const read = await ask<ArtifactAnswer>(
      leader,
      { cmd: 'artifact:get', digest },
      'artifact:get',
      nextId('get-restarted'),
    );
    expect(read.bytes).toBe(content.toString('base64'));
    const verified = await ask<ArtifactAnswer>(
      leader,
      { cmd: 'artifact:verify', digest, content: content.toString('base64') },
      'artifact:verify',
      nextId('verify-restarted'),
    );
    expect(verified).toMatchObject({ valid: true });
    const listed = await ask<ArtifactAnswer>(
      leader,
      { cmd: 'artifact:list' },
      'artifact:list',
      nextId('list-restarted'),
    );
    expect(listed.manifests).toEqual([{ digest, sizeBytes: content.byteLength }]);
  }, 150_000);

  it('ART6: a follower refuses to store and names the leader', async () => {
    const leader = await findLeader(active());
    const follower = active().find((node) => node !== leader)!;
    const leaderId = (await statusOf(leader)).id;
    const refusal = await ask<ArtifactAnswer>(
      follower,
      { cmd: 'artifact:put', content: Buffer.from('follower write').toString('base64') },
      'artifact:put',
      nextId('put-follower'),
    );
    expect(refusal.code).toBe('E_NOT_ORDERED');
    expect(refusal.leaderId).toBe(leaderId);
  }, 60_000);

  it('ART7: the artifact never reached the engine, which is what makes it middleware', async () => {
    const leader = await findLeader(active());
    const status = await statusOf(leader);
    expect(status.keys).not.toContain(await digestOf(content));
  }, 60_000);
});

/** SHA-256 hex of a buffer, spelled here so the suite does not import the code under test. */
async function digestOf(content: Buffer): Promise<string> {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(content).digest('hex');
}

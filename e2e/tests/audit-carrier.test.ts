/**
 * E2E — the replicated audit trail across real Raft processes.
 *
 * A cluster append becomes an ordinary log entry: every replica seals the same writer
 * chain at the same LSN and answers retries from the same idempotency table. Every claim
 * below is a claim about processes that share nothing but a TLS link, so this suite is
 * where it is measured:
 *
 *   AUD1  a leader appends; the answer names LSN 1, a sealed entry and `duplicate: false`;
 *   AUD2  retrying the same key resolves to the original event, three writers interleave
 *         and every replica holds the same LSN order and the same writer heads;
 *   AUD3  every replica's verify() agrees and checks external anchors and anchor floors;
 *   AUD4  the same key with a different draft is refused by name, state unchanged;
 *   AUD5  a command below the register's epoch watermark is refused by name;
 *   AUD6  a causal parent that is not an earlier committed hash is refused by name;
 *   AUD7  a follower asked to append refuses and names the leader;
 *   AUD8  after the leader is killed survivors read every entry, agree on the heads, and
 *         the exported entries verify with the node-side `verifyTrail` byte for byte;
 *   AUD9  a whole-cluster restart rebuilds LSN order, heads and idempotency answers from
 *         the durable log;
 *   AUD10 every replica projects the same closed-label digest at the same LSN, and a
 *         prefix cut at an earlier LSN produces the same digest on every replica;
 *   AUD11 heads are published to an append-only witness with idempotent re-publication,
 *         missing anchors report `anchored: false`, and a tampered witness record fails
 *         verification with the mismatched head named;
 *   AUD12 explicit snapshots frame audits (`DBAU`) and artifacts (`DBAR`) over a compacted
 *         log and a whole-cluster restart restores both without replaying the log.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { GENESIS_DIGEST, chainPreimage, sealEntry, verifyTrail } from '@agentix-e/db-node/audit';
import type { AuditEntry } from '@agentix-e/db-node/core/types';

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

interface ChainHeadShape {
  writer: string;
  seq: number;
  hash: string;
}

interface EnvelopeShape {
  lsn: number;
  epoch: number;
  idempotencyKey: string;
  causalParentHash: string | null;
  entry: AuditEntry;
}

interface TrailShape {
  ok: boolean;
  entries: number;
  writers: number;
  anchored: number;
  unanchored: number;
  unchained: number;
  heads: ChainHeadShape[];
}

interface CarrierReportShape {
  ok: boolean;
  entries: number;
  firstLsn: number;
  lastLsn: number;
  globalOrder: boolean;
  epochOk: boolean;
  causalGaps: number;
  duplicateKeys: number;
  trail: TrailShape;
  chains: ChainHeadShape[];
  anchorFloor: ChainHeadShape[];
  external: {
    provided: number;
    matched: number;
    unanchored: number;
    mismatched: Array<{ writer: string; seq: number; hash: string; reason: string }>;
    headAnchored: string[];
    headUnanchored: string[];
    anchored: boolean;
  };
}

interface ProjectionShape {
  version: number;
  vocabulary: { id: string; digest: string };
  lsn: number;
  entries: number;
  operations: Record<string, number>;
  results: Record<string, number>;
  rejectCodes: Record<string, number>;
  numeric: Array<{ name: string; rows: Array<{ value: number; count: number }> }>;
  heads: ChainHeadShape[];
  digest: string;
}

interface ProjectionVocabularyShape {
  id: string;
  operations?: string[];
  results?: string[];
  numericFields?: Array<{ name: string; path: string }>;
}

interface AnchorPublicationShape {
  heads: ChainHeadShape[];
  written: number;
  existing: number;
}

interface AuditAnswer {
  envelope?: EnvelopeShape;
  duplicate?: boolean;
  envelopes?: EnvelopeShape[];
  heads?: ChainHeadShape[];
  report?: CarrierReportShape;
  projection?: ProjectionShape;
  publication?: AnchorPublicationShape;
  records?: ChainHeadShape[];
  stored?: boolean;
  manifest?: { digest: string; sizeBytes: number };
  manifests?: Array<{ digest: string }>;
  bytes?: string | null;
  valid?: boolean;
  snapshot?: { lastIncludedIndex?: number; lastIncludedTerm?: number; observedAt?: number } | null;
  entries?: number;
  appliedIndex?: number;
  discarded?: number;
  waiting?: number;
  epoch?: number;
  writers?: number;
  code?: string | null;
  leaderId?: number | null;
  currentEpoch?: number | null;
  message?: string;
  request?: string;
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

async function ask<T>(node: ChildNode, message: Record<string, unknown>, type: string, request: string): Promise<T> {
  node.send({ ...message, request });
  const answer = await node.waitFor(
    (m) => (m.type === type || m.type === 'audit:refused') && (m.data as AuditAnswer)?.request === request,
    30_000,
    `${type} for ${request} from ${node.label}`,
  );
  return answer.data as T;
}

function draft(id: string, operation: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    timestamp: '2026-12-17T00:00:00.000Z',
    operation,
    actor: 'control-plane',
    resource: `record/${id}`,
    result: 'success',
    severity: 'info',
    ...overrides,
  };
}

async function appendOn(
  node: ChildNode,
  input: {
    writer: string;
    idempotencyKey: string;
    entry: Record<string, unknown>;
    causalParentHash?: string | null;
    epoch?: number;
  },
): Promise<AuditAnswer> {
  return ask<AuditAnswer>(
    node,
    {
      cmd: 'audit:append',
      writer: input.writer,
      idempotencyKey: input.idempotencyKey,
      entry: input.entry,
      ...(input.causalParentHash === undefined ? {} : { causalParentHash: input.causalParentHash }),
      ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
    },
    'audit:append',
    nextId('audit'),
  );
}

async function stateOf(node: ChildNode): Promise<AuditAnswer> {
  return ask<AuditAnswer>(node, { cmd: 'audit:state' }, 'audit:state', nextId('audit-state'));
}

async function waitForEntries(node: ChildNode, count: number, timeoutMs = 60_000): Promise<void> {
  await waitUntil(
    async () => {
      if (node.exited) return false;
      const state = await stateOf(node).catch(() => null);
      return (state?.entries ?? 0) >= count;
    },
    timeoutMs,
    `node ${node.label} to apply ${count} audit entries`,
    250,
  );
}

async function rangeOf(node: ChildNode, from: number, to: number): Promise<EnvelopeShape[]> {
  const answer = await ask<AuditAnswer>(node, { cmd: 'audit:range', from, to }, 'audit:range', nextId('audit-range'));
  return answer.envelopes ?? [];
}

async function headsOf(node: ChildNode): Promise<ChainHeadShape[]> {
  const answer = await ask<AuditAnswer>(node, { cmd: 'audit:heads' }, 'audit:heads', nextId('audit-heads'));
  return answer.heads ?? [];
}

async function verifyOn(
  node: ChildNode,
  options: { anchor?: ChainHeadShape[]; anchors?: ChainHeadShape[]; requireAnchors?: boolean } = {},
): Promise<CarrierReportShape> {
  const answer = await ask<AuditAnswer>(
    node,
    {
      cmd: 'audit:verify',
      ...(options.anchor === undefined ? {} : { anchor: options.anchor }),
      ...(options.anchors === undefined ? {} : { anchors: options.anchors }),
      ...(options.requireAnchors === undefined ? {} : { requireAnchors: options.requireAnchors }),
    },
    'audit:verify',
    nextId('audit-verify'),
  );
  return answer.report!;
}

async function projectOn(
  node: ChildNode,
  upTo?: number,
  vocabulary?: ProjectionVocabularyShape,
): Promise<ProjectionShape> {
  const answer = await ask<AuditAnswer>(
    node,
    {
      cmd: 'audit:project',
      ...(upTo === undefined ? {} : { upTo }),
      ...(vocabulary === undefined ? {} : { vocabulary }),
    },
    'audit:project',
    nextId('audit-project'),
  );
  return answer.projection!;
}

async function anchorPublishOn(node: ChildNode, path: string): Promise<AnchorPublicationShape> {
  const answer = await ask<AuditAnswer>(
    node,
    { cmd: 'audit:anchor-publish', path },
    'audit:anchor-publish',
    nextId('audit-anchor-publish'),
  );
  return answer.publication!;
}

async function anchorVerifyOn(node: ChildNode, path: string, requireAnchors: boolean): Promise<CarrierReportShape> {
  const answer = await ask<AuditAnswer>(
    node,
    { cmd: 'audit:anchor-verify', path, requireAnchors },
    'audit:anchor-verify',
    nextId('audit-anchor-verify'),
  );
  return answer.report!;
}

async function anchorRecordsOn(node: ChildNode, path: string): Promise<ChainHeadShape[]> {
  const answer = await ask<AuditAnswer>(
    node,
    { cmd: 'audit:anchor-records', path },
    'audit:anchor-records',
    nextId('audit-anchor-records'),
  );
  return answer.records ?? [];
}

const firstDraft = draft('evt-1', 'record.store');
let firstHash = '';
let secondPlatformHash = '';

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  baseDir = makeTempDir('audit-carrier');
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

describe('audit trail on a real cluster of processes', () => {
  it('AUD1: a leader appends, seals the entry byte for byte and leaves the engine untouched', async () => {
    const leader = await findLeader(active());
    const answer = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-1',
      entry: firstDraft,
      epoch: 1,
    });
    expect(answer.code).toBeUndefined();
    expect(answer.duplicate).toBe(false);
    const envelope = answer.envelope!;
    expect(envelope).toMatchObject({ lsn: 1, epoch: 1, idempotencyKey: 'key-1', causalParentHash: null });
    expect(envelope.entry.chain).toEqual(sealEntry(firstDraft as unknown as AuditEntry, 'platform', 1, GENESIS_DIGEST));
    expect(chainPreimage(envelope.entry, 'platform', 1, GENESIS_DIGEST)).toContain('db-node/audit/chain/v1');
    firstHash = envelope.entry.chain!.hash;
    // An audit entry is middleware state: the engine behind it holds no row for it.
    expect((await statusOf(leader)).keys).toEqual([]);
  }, 90_000);

  it('AUD2: a retry is a duplicate, and three writers produce one order every replica agrees on', async () => {
    const leader = await findLeader(active());
    const retry = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-1',
      entry: firstDraft,
      epoch: 1,
    });
    expect(retry.duplicate).toBe(true);
    expect(retry.envelope).toMatchObject({ lsn: 1, idempotencyKey: 'key-1' });

    const second = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-2',
      entry: draft('evt-2', 'record.execute'),
      causalParentHash: firstHash,
      epoch: 1,
    });
    expect(second.envelope).toMatchObject({ lsn: 2, causalParentHash: firstHash });
    expect(second.envelope!.entry.chain).toMatchObject({ writer: 'platform', seq: 2, prev: firstHash });
    secondPlatformHash = second.envelope!.entry.chain!.hash;

    const tenant = await appendOn(leader, {
      writer: 'tenant/acme',
      idempotencyKey: 'key-3',
      entry: draft('evt-3', 'record.store', { actor: 'tenant:acme' }),
      epoch: 1,
    });
    expect(tenant.envelope).toMatchObject({ lsn: 3 });
    expect(tenant.envelope!.entry.chain).toMatchObject({ writer: 'tenant/acme', seq: 1, prev: GENESIS_DIGEST });

    const beta = await appendOn(leader, {
      writer: 'tenant/beta',
      idempotencyKey: 'key-4',
      entry: draft('evt-4', 'record.store', { actor: 'tenant:beta' }),
      epoch: 1,
    });
    expect(beta.envelope).toMatchObject({ lsn: 4 });
    expect(leader).toBeDefined();

    const expectedHeads = [
      { writer: 'platform', seq: 2, hash: secondPlatformHash },
      { writer: 'tenant/acme', seq: 1, hash: tenant.envelope!.entry.chain!.hash },
      { writer: 'tenant/beta', seq: 1, hash: beta.envelope!.entry.chain!.hash },
    ];
    for (const node of active()) {
      await waitForEntries(node, 4);
      expect(await headsOf(node)).toEqual(expectedHeads);
      const range = await rangeOf(node, 1, 4);
      expect(range.map((envelope) => envelope.lsn)).toEqual([1, 2, 3, 4]);
      expect(await rangeOf(leader, 1, 4)).toEqual(range);
    }
  }, 120_000);

  it('AUD3: every replica verifies the trail and checks anchor floors and external anchors', async () => {
    const reports: CarrierReportShape[] = [];
    for (const node of active()) {
      const report = await verifyOn(node);
      expect(report).toMatchObject({
        ok: true,
        entries: 4,
        firstLsn: 1,
        lastLsn: 4,
        globalOrder: true,
        epochOk: true,
        causalGaps: 0,
        duplicateKeys: 0,
      });
      expect(report.trail).toMatchObject({ ok: true, entries: 4, writers: 3, unchained: 0 });
      expect(report.chains).toHaveLength(3);
      reports.push(report);
    }
    expect(new Set(reports.map((report) => JSON.stringify(report))).size).toBe(1);

    const heads = reports[0]!.chains;
    const leader = await findLeader(active());
    const anchored = await verifyOn(leader, { anchors: heads, requireAnchors: true });
    expect(anchored.ok).toBe(true);
    expect(anchored.external).toMatchObject({
      provided: 3,
      matched: 3,
      unanchored: 0,
      mismatched: [],
      headAnchored: ['platform', 'tenant/acme', 'tenant/beta'],
      headUnanchored: [],
      anchored: true,
    });

    const floor = await verifyOn(leader, { anchor: heads, anchors: heads, requireAnchors: true });
    expect(floor.ok).toBe(true);
    expect(floor.anchorFloor).toHaveLength(3);
    expect(floor.trail).toMatchObject({ anchored: 3, unanchored: 0 });

    const wrong = await verifyOn(leader, {
      anchors: [{ writer: 'platform', seq: 2, hash: 'a'.repeat(64) }],
      requireAnchors: true,
    });
    expect(wrong.ok).toBe(false);
    expect(wrong.external.mismatched).toEqual([
      { writer: 'platform', seq: 2, hash: 'a'.repeat(64), reason: 'hash-mismatch' },
    ]);

    const missing = await verifyOn(leader, {
      anchors: [{ writer: 'platform', seq: 9, hash: 'b'.repeat(64) }],
    });
    expect(missing.ok).toBe(false);
    expect(missing.external).toMatchObject({ unanchored: 1, matched: 0, anchored: false });
    expect(missing.external.headUnanchored).toEqual(['platform', 'tenant/acme', 'tenant/beta']);
  }, 90_000);

  it('AUD4: a conflicting payload for a known key is refused by name and appends nothing', async () => {
    const leader = await findLeader(active());
    const refused = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-1',
      entry: draft('evt-1', 'record.retire'),
      epoch: 1,
    });
    expect(refused.code).toBe('E_AUDIT_KEY_CONFLICT');
    expect(refused.message).toContain("key 'key-1'");
    expect((await stateOf(leader)).entries).toBe(4);
  }, 90_000);

  it('AUD5: a command below the epoch watermark is refused by name', async () => {
    const leader = await findLeader(active());
    const refused = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-5',
      entry: draft('evt-5', 'record.store'),
      epoch: 0,
    });
    expect(refused).toMatchObject({ code: 'E_AUDIT_EPOCH_STALE', currentEpoch: 1 });
    expect((await stateOf(leader)).entries).toBe(4);
  }, 90_000);

  it('AUD6: a causal parent that is not an earlier committed hash is refused by name', async () => {
    const leader = await findLeader(active());
    const refused = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-6',
      entry: draft('evt-6', 'record.store'),
      causalParentHash: 'f'.repeat(64),
      epoch: 1,
    });
    expect(refused.code).toBe('E_AUDIT_CAUSAL_MISSING');
    expect(refused.message).toContain('not an earlier committed entry');
    expect((await stateOf(leader)).entries).toBe(4);
  }, 90_000);

  it('AUD7: a follower asked to append refuses and names the leader', async () => {
    const leader = await findLeader(active());
    const leaderId = (await statusOf(leader)).id;
    const follower = active().find((node) => node !== leader)!;
    const refused = await appendOn(follower, {
      writer: 'platform',
      idempotencyKey: 'key-7',
      entry: draft('evt-7', 'record.store'),
      epoch: 1,
    });
    expect(refused).toMatchObject({ code: 'E_AUDIT_NOT_ORDERED', leaderId });
    expect(refused.message).toContain(`the leader is ${leaderId}`);
    expect((await stateOf(follower)).entries).toBe(4);
  }, 90_000);

  it('AUD8: after the leader is killed survivors read every entry and verifyTrail accepts the export', async () => {
    const leader = await findLeader(active());
    const victimId = (await statusOf(leader)).id;
    await leader.terminate();

    const survivors = active();
    const nextLeader = await findLeader(survivors);
    expect((await statusOf(nextLeader)).id).not.toBe(victimId);
    await waitForEntries(nextLeader, 4);

    for (const node of survivors) {
      await waitForEntries(node, 4);
      const range = await rangeOf(node, 1, 4);
      expect(range.map((envelope) => envelope.entry.id)).toEqual(['evt-1', 'evt-2', 'evt-3', 'evt-4']);
      expect(await headsOf(node)).toEqual(await headsOf(nextLeader));
      expect((await verifyOn(node)).ok).toBe(true);
    }

    const appended = await appendOn(nextLeader, {
      writer: 'platform',
      idempotencyKey: 'key-8',
      entry: draft('evt-8', 'record.approve'),
      causalParentHash: secondPlatformHash,
      epoch: 2,
    });
    expect(appended.envelope).toMatchObject({ lsn: 5, epoch: 2, causalParentHash: secondPlatformHash });
    expect(appended.envelope!.entry.chain).toMatchObject({ writer: 'platform', seq: 3, prev: secondPlatformHash });

    for (const node of active()) await waitForEntries(node, 5);

    // Export the committed entries and hand them to the node-side verifier unchanged.
    const exported = (await rangeOf(nextLeader, 1, 5)).map((envelope) => envelope.entry);
    const verification = verifyTrail(exported);
    expect(verification).toMatchObject({
      ok: true,
      entries: 5,
      chained: 5,
      unchained: 0,
      writers: 3,
      anchored: 3,
      unanchored: 0,
      failures: 0,
    });
    expect(verification.heads).toEqual(await headsOf(nextLeader));
    // The pre-image is the 13-element one the node store seals, recomputed from bytes.
    for (const entry of exported) {
      const link = entry.chain!;
      expect(sealEntry(entry, link.writer, link.seq, link.prev).hash).toBe(link.hash);
    }
  }, 150_000);

  it('AUD9: a whole-cluster restart rebuilds LSN order, heads and idempotency from the log', async () => {
    const before = await headsOf(await findLeader(active()));
    const beforeRange = await rangeOf(await findLeader(active()), 1, 5);

    await Promise.all(nodes.map((node) => node.terminate()));
    nodes = specs.map((spec) => spawnRaftNode(spec));
    await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));

    const leader = await findLeader(active());
    for (const node of nodes) await waitForEntries(node, 5);
    expect(await headsOf(leader)).toEqual(before);
    expect(await rangeOf(leader, 1, 5)).toEqual(beforeRange);
    expect((await verifyOn(leader)).ok).toBe(true);

    // The idempotency table is rebuilt with the trail: a retry is still the original event.
    const retry = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-1',
      entry: firstDraft,
      epoch: 1,
    });
    expect(retry.duplicate).toBe(true);
    expect(retry.envelope).toMatchObject({ lsn: 1, entry: { id: 'evt-1' } });
    expect((await stateOf(leader)).entries).toBe(5);

    const appended = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-9',
      entry: draft('evt-9', 'record.retire'),
      epoch: 2,
    });
    expect(appended.envelope).toMatchObject({ lsn: 6, epoch: 2 });
    expect(appended.envelope!.entry.chain).toMatchObject({ writer: 'platform', seq: 4 });
    for (const node of nodes) await waitForEntries(node, 6);
    const report = await verifyOn(leader);
    expect(report).toMatchObject({ ok: true, entries: 6, firstLsn: 1, lastLsn: 6, causalGaps: 0 });
  }, 180_000);

  it('AUD10: every replica projects the same closed-label digest at the same LSN', async () => {
    const leader = await findLeader(active());
    const seventh = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-10',
      entry: draft('evt-10', 'freeze', { details: { generation: 2 } }),
      epoch: 2,
    });
    expect(seventh.envelope).toMatchObject({ lsn: 7 });
    const eighth = await appendOn(leader, {
      writer: 'platform',
      idempotencyKey: 'key-11',
      entry: draft('evt-11', 'execute', {
        result: 'failure',
        details: { generation: 2, rejectCode: 'E_AUDIT_EPOCH_STALE' },
      }),
      epoch: 2,
    });
    expect(eighth.envelope).toMatchObject({ lsn: 8 });
    for (const node of active()) await waitForEntries(node, 8);

    const vocabulary: ProjectionVocabularyShape = {
      id: 'audit-fixture',
      operations: ['freeze', 'execute'],
      numericFields: [{ name: 'generation', path: 'details.generation' }],
    };
    const atEight = await Promise.all(nodes.map((node) => projectOn(node, 8, vocabulary)));
    expect(new Set(atEight.map((projection) => JSON.stringify(projection))).size).toBe(1);
    const projection = atEight[0]!;
    expect(projection).toMatchObject({
      version: 2,
      vocabulary: { id: 'audit-fixture' },
      lsn: 8,
      entries: 8,
      operations: { freeze: 1, execute: 1, other: 6 },
      results: { success: 7, failure: 1, denied: 0, other: 0 },
      rejectCodes: {
        E_AUDIT_KEY_CONFLICT: 0,
        E_AUDIT_EPOCH_STALE: 1,
        E_AUDIT_CAUSAL_MISSING: 0,
        E_AUDIT_NOT_ORDERED: 0,
        E_AUDIT_TIMEOUT: 0,
        other: 0,
      },
      numeric: [{ name: 'generation', rows: [{ value: 2, count: 2 }] }],
    });
    expect(projection.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(projection.heads).toEqual(await headsOf(leader));
    expect(Object.keys(projection.operations).sort()).toEqual(['execute', 'freeze', 'other']);

    const atFive = await Promise.all(nodes.map((node) => projectOn(node, 5, vocabulary)));
    expect(new Set(atFive.map((entry) => entry.digest)).size).toBe(1);
    expect(atFive[0]).toMatchObject({ lsn: 5, entries: 5, operations: { freeze: 0, other: 5 } });
    expect(atFive[0]!.digest).not.toBe(projection.digest);

    const neutral = await projectOn(leader, 8);
    expect(neutral).toMatchObject({ version: 2, vocabulary: { id: 'default' }, operations: { other: 8 } });
    expect(neutral.digest).not.toBe(projection.digest);
  }, 150_000);

  it('AUD11: heads are anchored to an append-only witness and mismatches fail verification', async () => {
    const leader = await findLeader(active());
    const path = join(baseDir, 'anchors.jsonl');

    const missing = await anchorVerifyOn(leader, path, true);
    expect(missing.ok).toBe(false);
    expect(missing.external).toMatchObject({
      provided: 0,
      matched: 0,
      anchored: false,
      headAnchored: [],
      headUnanchored: ['platform', 'tenant/acme', 'tenant/beta'],
    });

    const heads = await headsOf(leader);
    const publication = await anchorPublishOn(leader, path);
    expect(publication).toMatchObject({ written: 3, existing: 0 });
    expect(publication.heads).toEqual(heads);
    expect(await anchorRecordsOn(leader, path)).toEqual(heads);
    expect(await anchorPublishOn(leader, path)).toMatchObject({ written: 0, existing: 3 });

    const anchored = await anchorVerifyOn(leader, path, true);
    expect(anchored.ok).toBe(true);
    expect(anchored.external).toMatchObject({
      provided: 3,
      matched: 3,
      unanchored: 0,
      mismatched: [],
      anchored: true,
      headAnchored: ['platform', 'tenant/acme', 'tenant/beta'],
      headUnanchored: [],
    });

    const lines = readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as ChainHeadShape);
    lines[0]!.hash = 'a'.repeat(64);
    writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);

    const tampered = await anchorVerifyOn(leader, path, true);
    expect(tampered.ok).toBe(false);
    expect(tampered.external.mismatched).toEqual([
      { writer: 'platform', seq: 6, hash: 'a'.repeat(64), reason: 'hash-mismatch' },
    ]);
    expect(tampered.external).toMatchObject({
      provided: 3,
      matched: 2,
      anchored: false,
      headAnchored: ['tenant/acme', 'tenant/beta'],
      headUnanchored: ['platform'],
    });
  }, 120_000);

  it('AUD12: DBAU/DBAR snapshot frames restore audits and artifacts across a compacted log', async () => {
    const localCerts = makeCertificates(NODE_COUNT);
    const localPorts = await getFreePorts(NODE_COUNT);
    const localDir = join(baseDir, 'compaction');
    const localSpecs: ClusterNodeSpec[] = Array.from({ length: NODE_COUNT }, (_, i) => ({
      id: i + 1,
      host: '127.0.0.1',
      port: localPorts[i]!,
      dataDir: join(localDir, `node-${i + 1}`),
      cert: localCerts.nodes[i]!,
      peers: [],
      electionTick: 10,
      heartbeatTick: 3,
    }));
    for (const spec of localSpecs) {
      spec.peers = localSpecs
        .filter((peer) => peer.id !== spec.id)
        .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
    }
    const nodes2: ChildNode[] = localSpecs.map((spec) => spawnRaftNode(spec));
    try {
      await Promise.all(nodes2.map((node) => node.waitForType('ready', 60_000)));
      const leader2 = await findLeader(nodes2);
      for (const [index, operation] of ['freeze', 'approve', 'execute'].entries()) {
        const appended = await appendOn(leader2, {
          writer: 'platform',
          idempotencyKey: `compact-${index}`,
          entry: draft(`compact-${index}`, operation, { details: { generation: 1 } }),
          epoch: 1,
        });
        expect(appended.envelope).toMatchObject({ lsn: index + 1 });
      }
      const content = Buffer.from('content-addressed artifact across compaction');
      const put = await ask<AuditAnswer>(
        leader2,
        { cmd: 'artifact:put', content: content.toString('base64') },
        'artifact:put',
        nextId('compact-put'),
      );
      expect(put.stored).toBe(true);
      const digest = put.manifest!.digest;
      for (const node of nodes2) {
        await waitForEntries(node, 3);
        await waitUntil(
          async () => {
            const listed = await ask<AuditAnswer>(
              node,
              { cmd: 'artifact:list' },
              'artifact:list',
              nextId('compact-list'),
            ).catch(() => null);
            return (listed?.manifests ?? []).some((manifest) => manifest.digest === digest);
          },
          30_000,
          'artifact manifest to apply',
          200,
        );
      }
      for (const node of nodes2) {
        const answer = await ask<AuditAnswer>(
          node,
          { cmd: 'raft:snapshot' },
          'raft:snapshot',
          nextId('compact-snapshot'),
        );
        expect(answer.snapshot?.lastIncludedIndex).toBeGreaterThanOrEqual(4);
        const wal = await node.request<{ first: number | null; snapshot: unknown }>('wal', {}, 'wal', 20_000);
        expect(wal.snapshot).not.toBeNull();
        expect(wal.first === null || wal.first > 1).toBe(true);
      }
      const headsBefore = await headsOf(leader2);

      await Promise.all(nodes2.map((node) => node.terminate()));
      const restarted = localSpecs.map((spec) => spawnRaftNode(spec));
      nodes2.splice(0, nodes2.length, ...restarted);
      await Promise.all(restarted.map((node) => node.waitForType('ready', 60_000)));
      const leader3 = await findLeader(restarted);
      for (const node of restarted) {
        await waitForEntries(node, 3);
        expect(await headsOf(node)).toEqual(headsBefore);
        expect((await verifyOn(node)).ok).toBe(true);
      }
      const follower = restarted.find((node) => node !== leader3)!;
      const got = await ask<AuditAnswer>(
        follower,
        { cmd: 'artifact:get', digest },
        'artifact:get',
        nextId('compact-get'),
      );
      expect(got.bytes).toBe(content.toString('base64'));
      const verified = await ask<AuditAnswer>(
        follower,
        { cmd: 'artifact:verify', digest, content: content.toString('base64') },
        'artifact:verify',
        nextId('compact-verify'),
      );
      expect(verified).toMatchObject({ valid: true });
    } finally {
      await Promise.all(nodes2.map((node) => node.terminate()));
    }
  }, 240_000);
});

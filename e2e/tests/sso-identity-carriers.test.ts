/**
 * E2E — SSO identity blocks across real processes and real TLS links
 * (issue #19, R1–R5).
 *
 * Four claims, each measured on the wire rather than in one process:
 *
 *   SSO-E1  the shared conformance vectors return the same outcome from the
 *           product verifier, the independent harness oracle, and the packed
 *           product surface running in its own child process;
 *   SSO-E2  a three-process Raft cluster over mTLS replicates typed identity
 *           blocks with all 14 claims intact, every replica agrees byte for
 *           byte and the node-side `verifyTrail` accepts the exported trail;
 *   SSO-E3  editing any identity field in an exported entry breaks the existing
 *           chain check with `content` at that entry's id;
 *   SSO-E4  two independent clusters exchange an identity-bearing audit
 *           envelope through the mTLS carriage mirror, where it still verifies
 *           and still detects tampering.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyTrail } from '@agentix-e/db-node/audit';
import type { AuditEntry } from '@agentix-e/db-node/core/types';
import {
  SSO_CONFORMANCE_FIXTURE,
  SSO_CONFORMANCE_VECTORS,
  SsoVerificationError,
  SsoVerifier,
  StaticJwksSource,
  identityAttributeChangedEvent,
  identityAuthorizeEvent,
  identityBlockFromPrincipal,
  identityKeyRotatedEvent,
  identityVerifyFailureEvent,
  identityVerifySuccessEvent,
  principalToSubject,
  readAuditIdentity,
  ssoClaimsDigest,
  validateAuditIdentityBlock,
  type AuditIdentityBlock,
  type IdentityAuditEvent,
  type SsoJwk,
  type SsoPrincipal,
} from '@agentix-e/db-node/auth';

import { verifyJwt, type Jwk } from '../harness/oidc-jwks';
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

const FIXTURE = SSO_CONFORMANCE_FIXTURE;
const E2E_DIR = fileURLToPath(new URL('..', import.meta.url));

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
  unchained: number;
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
}

interface AuditAnswer {
  envelope?: EnvelopeShape;
  duplicate?: boolean;
  envelopes?: EnvelopeShape[];
  report?: CarrierReportShape;
  entries?: number;
  code?: string | null;
  message?: string;
  request?: string;
}

interface CarriageAnswer {
  ok?: boolean;
  verdicts?: Record<string, { ok: boolean; error?: string }>;
  code?: string | null;
  error?: string;
  request?: string;
  relay?: {
    published: number;
    delivered: number;
    connectedPeers: string[];
    inbox: { audits: number; duplicates: number };
  } | null;
  inbox?: {
    audits: number;
    duplicates: number;
    refused: number;
  } | null;
  verify?: { ok: boolean; homes: Array<{ home: string; entries: number; contiguous: boolean }> } | null;
  audits?: EnvelopeShape[];
}

let sequence = 0;
function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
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

async function appendOn(
  node: ChildNode,
  input: { writer: string; idempotencyKey: string; entry: Record<string, unknown>; epoch?: number },
): Promise<AuditAnswer> {
  return ask<AuditAnswer>(
    node,
    {
      cmd: 'audit:append',
      writer: input.writer,
      idempotencyKey: input.idempotencyKey,
      entry: input.entry,
      epoch: input.epoch ?? 1,
    },
    'audit:append',
    nextId('audit'),
  );
}

async function stateOf(node: ChildNode): Promise<AuditAnswer> {
  return ask<AuditAnswer>(node, { cmd: 'audit:state' }, 'audit:state', nextId('audit-state'));
}

async function rangeOf(node: ChildNode, from: number, to: number): Promise<EnvelopeShape[]> {
  const answer = await ask<AuditAnswer>(node, { cmd: 'audit:range', from, to }, 'audit:range', nextId('audit-range'));
  return answer.envelopes ?? [];
}

async function verifyOn(node: ChildNode): Promise<CarrierReportShape> {
  const answer = await ask<AuditAnswer>(node, { cmd: 'audit:verify' }, 'audit:verify', nextId('audit-verify'));
  return answer.report!;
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

function eventToDraft(event: IdentityAuditEvent, id: string): Record<string, unknown> {
  return {
    id,
    timestamp: '2026-12-17T00:00:00.000Z',
    operation: event.operation,
    actor: event.actor,
    resource: event.resource,
    result: event.result,
    severity: event.severity,
    details: event.details,
    ...(event.traceId === undefined ? {} : { traceId: event.traceId }),
  };
}

function tamperIdentity(entry: AuditEntry, mutate: (identity: Record<string, unknown>) => void): AuditEntry {
  const copy = structuredClone(entry);
  const details = copy.details as { identity: Record<string, unknown> };
  mutate(details.identity);
  return copy;
}

let canonicalPrincipal: SsoPrincipal;
let canonicalBlock: AuditIdentityBlock;
let canonicalToken: string;

async function resolveCanonicalPrincipal(): Promise<void> {
  const vector = SSO_CONFORMANCE_VECTORS.find((entry) => entry.id === 'valid-rs256')!;
  canonicalToken = vector.token;
  const verifier = new SsoVerifier({ jwks: new StaticJwksSource(FIXTURE.jwks.keys as readonly SsoJwk[]) });
  const result = await verifier.verify({
    token: vector.token,
    nowMs: FIXTURE.nowMs,
    expectedIssuer: FIXTURE.expectedIssuer,
    expectedAudience: FIXTURE.expectedAudience,
    algorithms: FIXTURE.algorithms,
  });
  if (!result.ok) throw new Error(`canonical vector refused: ${result.error.code}`);
  canonicalPrincipal = result.principal;
  canonicalBlock = identityBlockFromPrincipal(canonicalPrincipal, { verifiedAt: FIXTURE.nowMs });
}

function identityEvents(): IdentityAuditEvent[] {
  const subject = principalToSubject(canonicalPrincipal);
  return [
    identityVerifySuccessEvent({
      principal: canonicalPrincipal,
      verifiedAt: FIXTURE.nowMs,
      traceId: 'trace-sso-1',
    }),
    identityAuthorizeEvent({
      actor: subject.principalId,
      resource: 'novadb.table:orders',
      decision: 'permit',
      policyIds: ['policy-1', 'policy-2'],
      claimsDigest: subject.claimsDigest,
      identity: canonicalBlock,
      traceId: 'trace-sso-2',
    }),
    identityVerifyFailureEvent({
      error: new SsoVerificationError('E_BAD_SIGNATURE', 'token signature does not verify', {
        segments: 3,
        alg: 'RS256',
        kid: 'k1',
        bytes: 412,
      }),
      traceId: 'trace-sso-3',
    }),
    identityAttributeChangedEvent({
      subject: canonicalPrincipal.subject,
      source: 'idp-sync',
      priorDigest: canonicalPrincipal.claimsDigest,
      nextDigest: ssoClaimsDigest({ ...canonicalPrincipal.claims, department: 'security' }),
      identity: canonicalBlock,
      traceId: 'trace-sso-4',
    }),
    identityKeyRotatedEvent({
      actor: 'sso-admin',
      added: ['k2'],
      retired: ['k1'],
      traceId: 'trace-sso-5',
    }),
  ];
}

describe('SSO-E1: shared conformance vectors across product, oracle and a child process', () => {
  it('agrees on every vector between the product verifier and the independent oracle', async () => {
    await resolveCanonicalPrincipal();
    expect(SSO_CONFORMANCE_VECTORS.length).toBe(22);
    for (const vector of SSO_CONFORMANCE_VECTORS) {
      const jwks = vector.jwks === 'rotated' ? FIXTURE.rotatedJwks : FIXTURE.jwks;
      const product = new SsoVerifier({ jwks: new StaticJwksSource(jwks.keys as readonly SsoJwk[]) });
      const outcome = await product.verify({
        token: vector.token,
        nowMs: FIXTURE.nowMs,
        expectedIssuer: FIXTURE.expectedIssuer,
        expectedAudience: FIXTURE.expectedAudience,
        algorithms: vector.algorithms ?? FIXTURE.algorithms,
        ...(vector.clockSkewSeconds === undefined ? {} : { clockSkewSeconds: vector.clockSkewSeconds }),
      });

      const keyMap: Record<string, Jwk> = {};
      for (const key of jwks.keys) keyMap[key['kid'] as string] = key as unknown as Jwk;
      const oracle = verifyJwt(vector.token, keyMap, {
        issuer: FIXTURE.expectedIssuer,
        audience: FIXTURE.expectedAudience,
        nowMs: FIXTURE.nowMs,
        algorithms: vector.algorithms ?? FIXTURE.algorithms,
        ...(vector.clockSkewSeconds === undefined ? {} : { clockSkewSeconds: vector.clockSkewSeconds }),
      });

      if (vector.expect.ok) {
        expect(outcome.ok, vector.id).toBe(true);
        expect(oracle.valid, vector.id).toBe(true);
      } else {
        expect(outcome.ok, vector.id).toBe(false);
        expect(oracle.valid, vector.id).toBe(false);
        if (!outcome.ok) expect(outcome.error.code, vector.id).toBe(vector.expect.code);
        expect(oracle.reason, vector.id).toBe(vector.expect.code);
      }
    }
  });

  it('verifies the vectors from the packed product surface in an independent process', () => {
    const script = `
      import {
        SSO_CONFORMANCE_FIXTURE as fixture,
        SSO_CONFORMANCE_VECTORS as vectors,
        SsoVerifier,
        StaticJwksSource,
      } from '@agentix-e/db-node/auth';
      const out = [];
      for (const vector of vectors) {
        const jwks = vector.jwks === 'rotated' ? fixture.rotatedJwks : fixture.jwks;
        const verifier = new SsoVerifier({ jwks: new StaticJwksSource(jwks.keys) });
        const result = await verifier.verify({
          token: vector.token,
          nowMs: fixture.nowMs,
          expectedIssuer: fixture.expectedIssuer,
          expectedAudience: fixture.expectedAudience,
          algorithms: vector.algorithms ?? fixture.algorithms,
          ...(vector.clockSkewSeconds === undefined ? {} : { clockSkewSeconds: vector.clockSkewSeconds }),
        });
        out.push({ id: vector.id, ok: result.ok, code: result.ok ? null : result.error.code });
      }
      process.stdout.write(JSON.stringify(out));
    `;
    const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: E2E_DIR,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const results = JSON.parse(raw) as Array<{ id: string; ok: boolean; code: string | null }>;
    expect(results).toHaveLength(SSO_CONFORMANCE_VECTORS.length);
    for (const vector of SSO_CONFORMANCE_VECTORS) {
      const actual = results.find((entry) => entry.id === vector.id);
      expect(actual, vector.id).toBeDefined();
      if (vector.expect.ok) {
        expect(actual!.ok, vector.id).toBe(true);
        expect(actual!.code, vector.id).toBeNull();
      } else {
        expect(actual!.ok, vector.id).toBe(false);
        expect(actual!.code, vector.id).toBe(vector.expect.code);
      }
    }
  });
});

describe('SSO-E2/E3: identity blocks over a real three-process Raft cluster (mTLS)', () => {
  const nodes: ChildNode[] = [];
  const dirs: string[] = [];
  let events: IdentityAuditEvent[] = [];

  beforeAll(async () => {
    await resolveCanonicalPrincipal();
    events = identityEvents();
    const certs = makeCertificates(3);
    const ports = await getFreePorts(3);
    const baseDir = makeTempDir('sso-identity-cluster');
    dirs.push(baseDir);
    const specs: ClusterNodeSpec[] = Array.from({ length: 3 }, (_, index) => ({
      id: index + 1,
      host: '127.0.0.1',
      port: ports[index]!,
      dataDir: join(baseDir, `node-${index + 1}`),
      cert: certs.nodes[index]!,
      peers: [],
      electionTick: 10,
      heartbeatTick: 3,
    }));
    for (const spec of specs) {
      spec.peers = specs
        .filter((peer) => peer.id !== spec.id)
        .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
    }
    for (const spec of specs) nodes.push(spawnRaftNode(spec));
    await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));

    const leader = await findLeader(nodes);
    for (let i = 0; i < events.length; i += 1) {
      const appended = await appendOn(leader, {
        writer: 'sso',
        idempotencyKey: `sso-key-${i + 1}`,
        entry: eventToDraft(events[i]!, `sso-evt-${i + 1}`),
      });
      expect(appended.code, `append ${i + 1}`).toBeUndefined();
      expect(appended.duplicate, `append ${i + 1}`).toBe(false);
      expect(appended.envelope!.lsn, `append ${i + 1}`).toBe(i + 1);
    }
    await Promise.all(nodes.map((node) => waitForEntries(node, events.length)));
  }, 180_000);

  afterAll(async () => {
    await Promise.all(nodes.map((node) => node.terminate()));
    for (const dir of dirs) removeTempDir(dir);
  });

  it('replicates every identity event and every replica agrees byte for byte', async () => {
    const serializedRanges: string[] = [];
    for (const node of nodes) {
      const report = await verifyOn(node);
      expect(report.ok).toBe(true);
      expect(report.entries).toBe(events.length);
      expect(report.firstLsn).toBe(1);
      expect(report.lastLsn).toBe(events.length);
      expect(report.globalOrder).toBe(true);
      expect(report.epochOk).toBe(true);
      expect(report.causalGaps).toBe(0);
      expect(report.duplicateKeys).toBe(0);
      expect(report.trail).toMatchObject({ ok: true, entries: events.length, writers: 1, unchained: 0 });

      const envelopes = await rangeOf(node, 1, events.length);
      expect(envelopes).toHaveLength(events.length);
      serializedRanges.push(JSON.stringify(envelopes));

      const entries = envelopes.map((envelope) => envelope.entry);
      const nodeSide = verifyTrail(entries);
      expect(nodeSide.ok).toBe(true);
      expect(nodeSide.entries).toBe(events.length);

      const successEntry = entries[0]!;
      const block = readAuditIdentity(successEntry);
      expect(block).not.toBeNull();
      expect(block!.version).toBe(1);
      expect(block!.principalId).toBe(canonicalPrincipal.principalId);
      expect(block!.claims).toEqual(FIXTURE.identityClaims);
      expect(Object.keys(block!.claims)).toHaveLength(14);
      expect(block!.claimsDigest).toBe(canonicalPrincipal.claimsDigest);
      expect(block!.verifiedWith).toEqual({ kid: 'k1', alg: 'RS256' });
      expect(validateAuditIdentityBlock(block)).toEqual(block);
      expect(block!.claimsDigest).toBe(ssoClaimsDigest(FIXTURE.identityClaims));
      expect(successEntry.operation).toBe('identity.verify.success');
      expect(successEntry.traceId).toBe('trace-sso-1');

      const authorizeEntry = entries[1]!;
      expect(authorizeEntry.operation).toBe('identity.authorize');
      expect(authorizeEntry.details!['decision']).toBe('permit');
      expect(authorizeEntry.details!['policyIds']).toEqual(['policy-1', 'policy-2']);
      expect(readAuditIdentity(authorizeEntry)!.claims).toEqual(FIXTURE.identityClaims);

      const failureEntry = entries[2]!;
      expect(failureEntry.operation).toBe('identity.verify.failure');
      expect(failureEntry.result).toBe('failure');
      expect(failureEntry.details).toEqual({
        code: 'E_BAD_SIGNATURE',
        shape: { segments: 3, alg: 'RS256', kid: 'k1', bytes: 412 },
      });
      const failureWire = JSON.stringify(failureEntry.details);
      expect(failureWire).not.toContain('eyJ');
      expect(failureWire).not.toContain(canonicalToken.slice(0, 24));
      expect(readAuditIdentity(failureEntry)).toBeNull();

      expect(entries[3]!.operation).toBe('identity.attribute.changed');
      expect(readAuditIdentity(entries[3]!)!.claims).toEqual(FIXTURE.identityClaims);
      expect(entries[4]!.operation).toBe('identity.key.rotated');
      expect(entries[4]!.details).toEqual({ added: ['k2'], retired: ['k1'] });
    }
    expect(new Set(serializedRanges).size).toBe(1);
  }, 90_000);

  it('detects an edit to any identity field through the existing chain check', async () => {
    const envelopes = await rangeOf(nodes[0]!, 1, events.length);
    const entries = envelopes.map((envelope) => envelope.entry);
    expect(verifyTrail(entries).ok).toBe(true);

    const mutations: Array<(identity: Record<string, unknown>) => void> = [
      (identity) => {
        (identity['claims'] as Record<string, unknown>)['email'] = 'mallory@example.test';
      },
      (identity) => {
        (identity['claims'] as Record<string, unknown>)['manager'] = 'user-9';
      },
      (identity) => {
        identity['claimsDigest'] = 'f'.repeat(64);
      },
      (identity) => {
        identity['verifiedWith'] = { kid: 'k2', alg: 'RS256' };
      },
      (identity) => {
        identity['subject'] = 'someone-else';
      },
    ];
    for (const mutate of mutations) {
      const tampered = entries.map((entry, index) => (index === 0 ? tamperIdentity(entry, mutate) : entry));
      const result = verifyTrail(tampered);
      expect(result.ok).toBe(false);
      expect(result.firstFailure).toMatchObject({ reason: 'content', where: entries[0]!.id });
    }
  }, 60_000);
});

describe('SSO-E4: identity envelopes carried across clusters through the mTLS carriage', () => {
  const nodes: ChildNode[] = [];
  const dirs: string[] = [];
  let eastLeader: ChildNode;
  let westLeader: ChildNode;
  let eastCarriage: ChildNode;
  let westCarriage: ChildNode;

  async function carriageOf(
    node: ChildNode,
    cmd: string,
    payload: Record<string, unknown> = {},
  ): Promise<CarriageAnswer> {
    const request = nextId('carriage');
    node.send({ cmd, ...payload, request });
    const message = await node.waitFor(
      (m) => m.type === 'carriage' && (m.data as CarriageAnswer)?.request === request,
      30_000,
      `${cmd} ${request} from ${node.label}`,
    );
    return message.data as CarriageAnswer;
  }

  beforeAll(async () => {
    await resolveCanonicalPrincipal();
    const eastCerts = makeCertificates(3).nodes;
    const westCerts = makeCertificates(3).nodes;
    const carriageCerts = makeCertificates(4).nodes;
    const ports = await getFreePorts(8);
    const baseDir = makeTempDir('sso-identity-carriage');
    dirs.push(baseDir);

    function cluster(prefix: 'east' | 'west', raftPorts: number[], nodeOffset: number): ClusterNodeSpec[] {
      const specs: ClusterNodeSpec[] = [1, 2, 3].map((id, index) => ({
        id,
        host: '127.0.0.1',
        port: raftPorts[index]!,
        dataDir: join(baseDir, `${prefix}-node-${id}`),
        cert: (prefix === 'east' ? eastCerts : westCerts)[index]!,
        peers: [],
        electionTick: index === 0 ? 10 : 60,
        heartbeatTick: index === 0 ? 3 : 10,
      }));
      for (const spec of specs) {
        spec.peers = specs
          .filter((peer) => peer.id !== spec.id)
          .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
      }
      const host = specs[0]!;
      host.carriage = {
        nodeId: prefix === 'east' ? 'dc-east' : 'dc-west',
        transportNodeId: 3 + nodeOffset,
        listen: { host: '127.0.0.1', port: ports[6 + nodeOffset]! },
        peers: [
          {
            nodeId: prefix === 'east' ? 'dc-west' : 'dc-east',
            host: '127.0.0.1',
            port: ports[6 + (1 - nodeOffset)]!,
            transportNodeId: 3 + (1 - nodeOffset),
          },
        ],
        cert: carriageCerts[2 + nodeOffset]!,
        outboxDir: join(baseDir, `${prefix}-carriage`),
        home: 'east',
        epoch: 0,
        ackTimeoutMs: 3_000,
      };
      return specs;
    }

    const specs = [...cluster('east', ports.slice(0, 3), 0), ...cluster('west', ports.slice(3, 6), 1)];
    for (const spec of specs) nodes.push(spawnRaftNode(spec));
    await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));

    eastLeader = await findLeader(nodes.slice(0, 3));
    westLeader = await findLeader(nodes.slice(3, 6));
    eastCarriage = nodes[0]!;
    westCarriage = nodes[3]!;
    await waitUntil(
      async () => {
        const [east, west] = await Promise.all([
          carriageOf(eastCarriage, 'carriage:state'),
          carriageOf(westCarriage, 'carriage:state'),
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

  it('carries a committed identity envelope from east to the west mirror intact', async () => {
    const event = identityVerifySuccessEvent({
      principal: canonicalPrincipal,
      verifiedAt: FIXTURE.nowMs,
      traceId: 'trace-carried-1',
    });
    const appended = await appendOn(eastLeader, {
      writer: 'east-sso',
      idempotencyKey: 'east-sso-1',
      entry: eventToDraft(event, 'east-sso-evt-1'),
    });
    expect(appended.code).toBeUndefined();
    expect(appended.envelope!.lsn).toBe(1);

    const published = await carriageOf(eastCarriage, 'carriage:publish', { kind: 'audit', lsn: 1 });
    expect(published.ok).toBe(true);
    expect(published.verdicts?.['dc-west']).toEqual({ ok: true });

    const mirror = await waitUntil(
      async () => {
        const state = await carriageOf(westCarriage, 'carriage:state');
        return (state.inbox?.audits ?? 0) >= 1 ? state : undefined;
      },
      30_000,
      'the west identity mirror to receive the envelope',
      100,
    );
    expect(mirror.verify?.ok).toBe(true);
    const carried = mirror.audits![0]!;
    expect(carried.lsn).toBe(1);
    expect(carried.entry.chain?.hash).toBe(appended.envelope!.entry.chain?.hash);

    const block = readAuditIdentity(carried.entry);
    expect(block).not.toBeNull();
    expect(block!.claims).toEqual(FIXTURE.identityClaims);
    expect(Object.keys(block!.claims)).toHaveLength(14);
    expect(block!.claimsDigest).toBe(canonicalPrincipal.claimsDigest);
    expect(carried.entry.traceId).toBe('trace-carried-1');

    const carriedTrail = verifyTrail([carried.entry]);
    expect(carriedTrail.ok).toBe(true);

    const tampered = tamperIdentity(carried.entry, (identity) => {
      (identity['claims'] as Record<string, unknown>)['department'] = 'tampered';
    });
    const tamperedTrail = verifyTrail([tampered]);
    expect(tamperedTrail.ok).toBe(false);
    expect(tamperedTrail.firstFailure).toMatchObject({ reason: 'content', where: carried.entry.id });
    expect(readAuditIdentity(carried.entry)!.claims).toEqual(FIXTURE.identityClaims);
  }, 120_000);

  it('replicates a west-local identity event across the west cluster', async () => {
    const event = identityAuthorizeEvent({
      actor: canonicalPrincipal.principalId,
      resource: 'novadb.table:orders',
      decision: 'deny',
      policyIds: ['policy-deny'],
      claimsDigest: canonicalPrincipal.claimsDigest,
      identity: canonicalBlock,
      traceId: 'trace-west-1',
    });
    const appended = await appendOn(westLeader, {
      writer: 'west-sso',
      idempotencyKey: 'west-sso-1',
      entry: eventToDraft(event, 'west-sso-evt-1'),
    });
    expect(appended.code).toBeUndefined();
    expect(appended.envelope!.lsn).toBe(1);

    const westNodes = nodes.slice(3, 6);
    await Promise.all(westNodes.map((node) => waitForEntries(node, 1)));
    const ranges: string[] = [];
    for (const node of westNodes) {
      const report = await verifyOn(node);
      expect(report.ok).toBe(true);
      expect(report.trail).toMatchObject({ ok: true, entries: 1, writers: 1, unchained: 0 });
      const envelopes = await rangeOf(node, 1, 1);
      expect(envelopes).toHaveLength(1);
      const entry = envelopes[0]!.entry;
      expect(entry.operation).toBe('identity.authorize');
      expect(entry.result).toBe('denied');
      expect(entry.severity).toBe('warning');
      expect(readAuditIdentity(entry)!.claims).toEqual(FIXTURE.identityClaims);
      expect(verifyTrail([entry]).ok).toBe(true);
      ranges.push(JSON.stringify(envelopes));
    }
    expect(new Set(ranges).size).toBe(1);
  }, 90_000);
});

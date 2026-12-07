/**
 * E2E — the observability endpoints over HTTP, on a real cluster node process.
 *
 * Acceptance criteria covered:
 *   AC-C46  C-27's dictionary is the one this surface emits: every code a refusal
 *           uses is present, with a meaning and a retryable verdict, and no code is
 *           declared twice
 *   AC-C47  C-28 renders the registry this process fills: the exposition names the
 *           counter the process moves, its value equals the writes it acknowledged,
 *           and the content type is the Prometheus text format
 *   AC-C48  C-29 reads a trail this process wrote to disk: pages with a cursor,
 *           tenant filtering, and events whose actor and resource are the ones the
 *           process recorded
 *   AC-C49  the ports this deployment did not wire refuse by name — a partial
 *           deployment says which capability is missing instead of answering empty
 *
 * Why these three in one process
 * ------------------------------
 * Metrics, audit and errors are the endpoints an operator reads *about* a node
 * rather than *from* it, and each is only a claim if the thing it describes happened
 * in the same process. A registry filled by a fixture, a trail read from a file the
 * test wrote and a dictionary typed into a test would all pass in-process and say
 * nothing about a deployment.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { controlCall, controlCallRaw } from '../harness/control-http';
import {
  type ChildNode,
  type ManagerNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnManagerNode,
} from '../harness/support';

const NODE_COUNT = 3;
const SHARD_ID = 1;
const GROUP_ID = String(SHARD_ID);

interface Addresses {
  controlPort: number;
  peerPort: number;
  pid: number;
  nodeId: number;
}

interface LeaderInfo {
  leaderId: string | null;
  partitioned: boolean | null;
}

const nodes: ChildNode[] = [];
const addresses: Addresses[] = [];
const dirs: string[] = [];
/** Every write this test asked for, so the exposition has a number to match. */
let acknowledged = 0;

function call(index: number, method: string, path: string, body?: unknown) {
  return controlCall(addresses[index]!.controlPort, method, path, body);
}

async function leaderOf(index: number): Promise<LeaderInfo> {
  const answer = await call(index, 'GET', `/control/cluster/groups/${GROUP_ID}/leader`);
  expect(answer.status).toBe(200);
  return answer.body as LeaderInfo;
}

async function findLeaderIndex(timeoutMs = 60_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let seen = '';
  while (Date.now() < deadline) {
    const answers = await Promise.all(nodes.map((_, index) => leaderOf(index)));
    seen = answers.map((answer, at) => `node-${addresses[at]!.nodeId}:${answer.leaderId ?? 'null'}`).join(' ');
    for (const [index, answer] of answers.entries()) {
      if (answer.leaderId === `node-${addresses[index]!.nodeId}` && answer.partitioned !== true) return index;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no node named itself leader within ${timeoutMs} ms (${seen})`);
}

/** One write through the leader, recording the tenant the process will stamp. */
async function write(leader: number, key: string, tenant: string): Promise<void> {
  const answer = await nodes[leader]!.propose(JSON.stringify({ op: 'put', key, value: 'v1' }), 20_000, tenant);
  if (!answer.ok) throw new Error(`the leader refused the write: ${answer.error}`);
  acknowledged += 1;
}

beforeAll(async () => {
  const certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  const specs: ManagerNodeSpec[] = [];
  for (let index = 0; index < NODE_COUNT; index += 1) {
    const dataDir = makeTempDir(`observability-${index + 1}`);
    dirs.push(dataDir);
    specs.push({
      id: index + 1,
      shardId: SHARD_ID,
      host: '127.0.0.1',
      port: ports[index]!,
      dataDir,
      cert: certs.nodes[index]!,
      peers: ports
        .map((port: number, other: number) => ({ id: other + 1, host: '127.0.0.1', port }))
        .filter((peer: { id: number }) => peer.id !== index + 1),
      tickMs: 50,
    });
  }

  for (const spec of specs) nodes.push(spawnManagerNode(spec));
  for (const [index, node] of nodes.entries()) {
    const ready = await node.waitForType('ready', 120_000);
    addresses[index] = ready.data as Addresses;
  }
  await findLeaderIndex(120_000);
}, 240_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
  for (const dir of dirs) removeTempDir(dir);
});

describe('the observability endpoints, over a socket, on a cluster node', () => {
  it('AC-C46: the dictionary describes the codes this surface actually emits', async () => {
    const index = await findLeaderIndex();
    const answer = await call(index, 'GET', '/control/errors');
    expect(answer.status).toBe(200);

    const catalogue = answer.body as Array<{ code: string; meaning: string; retryable: boolean }>;
    const codes = catalogue.map((entry) => entry.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const entry of catalogue) {
      expect(entry.meaning.length).toBeGreaterThan(0);
      expect(typeof entry.retryable).toBe('boolean');
    }
    // The endpoint's own refusal code, and the engine-specific one this host added.
    expect(codes).toContain('E_CAPABILITY_GAP');
    expect(codes).toContain('E_RAFT_NOT_LEADER');

    // A refusal's code must be in the dictionary: a dictionary that omits what the
    // server emits is a page an operator cannot use during an incident.
    const refusal = await call(index, 'GET', '/control/federation/status');
    expect(refusal.status).toBe(501);
    expect(codes).toContain(refusal.body.code);
  }, 60_000);

  it('AC-C47: the exposition reports the counter this process moved', async () => {
    const index = await findLeaderIndex();
    await write(index, 'metrics-1', 'team-a');
    await write(index, 'metrics-2', 'team-a');

    const answer = await controlCallRaw(addresses[index]!.controlPort, 'GET', '/control/metrics');
    expect(answer.status).toBe(200);
    expect(answer.contentType).toContain('text/plain');
    expect(answer.contentType).toContain('version=0.0.4');
    expect(answer.text).toContain('# TYPE dbstack_writes_total counter');

    // The value is the number of writes this process acknowledged, counted by the
    // registry at the moment of the scrape — two measurements of one piece of work.
    const sample = answer.text.split('\n').find((line) => line.startsWith('dbstack_writes_total{'));
    expect(sample).toBeDefined();
    expect(Number(sample!.split(' ').pop())).toBe(acknowledged);

    const gauge = answer.text.split('\n').find((line) => line.startsWith('dbstack_commit_index '));
    expect(gauge).toBeDefined();
    expect(Number(gauge!.split(' ').pop())).toBeGreaterThan(0);
  }, 120_000);

  it('AC-C48: the audit trail pages, filters by tenant, and names the actor this process wrote', async () => {
    const index = await findLeaderIndex();
    await write(index, 'audit-1', 'team-a');
    await write(index, 'audit-2', 'team-b');

    const first = await call(index, 'GET', '/control/audit/events?limit=2');
    expect(first.status).toBe(200);
    const page = first.body as {
      events: Array<{ actor: string; resource: string; operation: string; tenant: string | null }>;
      nextCursor: string | null;
    };
    expect(page.events).toHaveLength(2);
    expect(page.nextCursor).not.toBeNull();
    for (const event of page.events) {
      expect(event.actor).toBe('manager-node');
      expect(event.operation).toBe('kv.put');
      expect(event.resource).toMatch(/^key:/);
    }

    const second = await call(index, 'GET', `/control/audit/events?limit=2&cursor=${page.nextCursor}`);
    expect(second.status).toBe(200);
    const next = second.body as { events: Array<{ resource: string }> };
    expect(next.events).toHaveLength(2);
    // The cursor moved: the two pages share no entry.
    const firstResources = page.events.map((event) => event.resource);
    for (const event of next.events) expect(firstResources).not.toContain(event.resource);

    const filtered = await call(index, 'GET', '/control/audit/events?tenant=team-b&limit=10');
    expect(filtered.status).toBe(200);
    const tenantEvents = (filtered.body as { events: Array<{ tenant: string | null; resource: string }> }).events;
    expect(tenantEvents.length).toBeGreaterThan(0);
    for (const event of tenantEvents) expect(event.tenant).toBe('team-b');
    expect(tenantEvents.every((event) => event.resource !== 'key:audit-1')).toBe(true);

    // A cursor the adapter cannot read is a client error. It used to reach the
    // caller as `500 E_HANDLER_FAILED` — a status that says the node broke and
    // that a 5xx alert cannot distinguish from the disk filling up.
    const unreadable = await call(index, 'GET', '/control/audit/events?cursor=not-a-cursor');
    expect(unreadable.status).toBe(400);
    expect(unreadable.body).toMatchObject({
      code: 'E_PROTOCOL',
      title: 'Malformed request',
      instance: '/control/audit/events',
      detail: expect.stringContaining('not-a-cursor'),
    });
  }, 120_000);

  it('AC-C49: the capabilities this deployment did not wire refuse by name', async () => {
    const index = await findLeaderIndex();
    const paths: Array<[string, string, string]> = [
      ['GET', '/control/policies/views', 'policies.list'],
      ['GET', '/control/quotas', 'quotas.list'],
      ['POST', '/control/verify/experiments', 'experiments.start'],
    ];

    for (const [method, path, capability] of paths) {
      const answer = await call(index, method, path, method === 'POST' ? {} : undefined);
      expect(answer.status).toBe(501);
      expect(answer.body.code).toBe('E_CAPABILITY_GAP');
      expect(answer.body.detail).toContain(capability);
    }
  }, 60_000);

  /**
   * The regression this iteration closes, swept rather than spot-checked.
   *
   * Two different layers can refuse a request: the surface, which knows the shape
   * every endpoint accepts, and a port, which owns values it alone issued — an
   * audit cursor is the only such value on this surface today. Only the first had
   * a way to say `400`; a port could only throw, and every throw became
   * `500 E_HANDLER_FAILED`. The table below is the class rather than the instance:
   * each row is a request a client can produce by mistake, and no row may earn a
   * status that says the node failed.
   */
  it('AC-C50: a request the node cannot decode is a refusal, never a server failure', async () => {
    const index = await findLeaderIndex();
    const cases: Array<{ label: string; method: string; path: string; body?: unknown; status: number; code: string }> =
      [
        {
          label: 'cursor that is not a number',
          method: 'GET',
          path: '/control/audit/events?cursor=abc',
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'negative cursor',
          method: 'GET',
          path: '/control/audit/events?cursor=-1',
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'fractional cursor',
          method: 'GET',
          path: '/control/audit/events?cursor=1.5',
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'empty cursor',
          method: 'GET',
          path: '/control/audit/events?cursor=',
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'limit that is not a number',
          method: 'GET',
          path: '/control/audit/events?limit=ten',
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'empty tenant',
          method: 'GET',
          path: '/control/audit/events?tenant=',
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'array where the body is an object',
          method: 'POST',
          path: '/control/cluster/partitions',
          body: [],
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'partition with no targets',
          method: 'POST',
          path: '/control/cluster/partitions',
          body: { groupId: GROUP_ID, targets: [] },
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'history that is not an array',
          method: 'POST',
          path: '/control/cluster/verify/linearizability',
          body: { history: 'nope' },
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'burst of zero operations',
          method: 'POST',
          path: '/control/cluster/verify/burst',
          body: { operations: 0 },
          status: 400,
          code: 'E_PROTOCOL',
        },
        {
          label: 'group id the node never issued',
          method: 'GET',
          path: '/control/cluster/groups/not-a-number',
          status: 404,
          code: 'E_NOT_FOUND',
        },
        {
          label: 'partition the node never cut',
          method: 'DELETE',
          path: '/control/cluster/partitions/never-cut',
          status: 404,
          code: 'E_NOT_FOUND',
        },
        {
          label: 'unknown path',
          method: 'GET',
          path: '/control/does-not-exist',
          status: 404,
          code: 'E_UNKNOWN_ENDPOINT',
        },
        {
          label: 'method the path does not serve',
          method: 'DELETE',
          path: '/control/audit/events',
          status: 405,
          code: 'E_METHOD_NOT_ALLOWED',
        },
      ];

    const answers: string[] = [];
    for (const one of cases) {
      const answer = await call(index, one.method, one.path, one.body);
      answers.push(`${one.label} -> ${answer.status} ${(answer.body as { code?: string }).code ?? 'no code'}`);
      expect(answer.status, one.label).toBe(one.status);
      expect(answer.body, one.label).toMatchObject({ status: one.status, code: one.code });
      expect(answer.status, one.label).toBeLessThan(500);
    }

    // The control: an offset this node did issue is still served, so the sweep is
    // not passing because every read of this endpoint refuses.
    const served = await call(index, 'GET', '/control/audit/events?cursor=0&limit=1');
    expect(served.status).toBe(200);
    expect(Array.isArray((served.body as { events?: unknown }).events)).toBe(true);

    expect(answers).toHaveLength(cases.length);
  }, 120_000);
});

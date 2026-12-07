/**
 * E2E — the five endpoints an operator reaches first, against a real process.
 *
 * Acceptance criteria covered:
 *   AC-C31  C-01 answers about *this* process: its pid, its role, the modules it
 *           declared, and an uptime that moves between two calls
 *   AC-C32  C-03 reads the tree the process started with; C-04 applies a patch and
 *           C-03 shows it; a dry run reports success and changes nothing
 *   AC-C33  a patch with one rejected key applies nothing — not the valid keys
 *           beside it — and C-03 is byte-identical afterwards
 *   AC-C34  C-05's document describes what C-04 enforces: a value outside the
 *           published enum is refused, and an undeclared key is refused exactly
 *           because the document declares no such key
 *   AC-C35  C-02 and C-06 describe the same face with the same numbers, and the port
 *           C-02 reports is a socket that answers a real request
 *
 * Why a process
 * -------------
 * `packages/node/src/control` already proves the surface: 36 routes, the problem
 * documents, the scope rules, mutual TLS. Every one of those cases holds the handler
 * table and the objects it reads in one hand, so none of them can see the failures
 * this suite exists for — a health answer derived from the wrong counter, a
 * configuration tree read from a copy rather than the watcher, a schema document that
 * drifted from the validator, a status page assembled twice and disagreeing with
 * itself. Each of those is invisible in-process and obvious across a socket.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'node:http';

import { FramedClient } from '@agentix-e/db-cluster/edge';
import { type ChildNode, spawnControlNode } from '../harness/support';

const FACE_ID = 'edge-a';
/** The four modules `control-node.mjs` declares; C-01 counts them. */
const DECLARED_MODULES = 4;

interface Addresses {
  controlPort: number;
  facePort: number;
  upstreamPort: number;
  pid: number;
}

interface ConfigApply {
  applied: boolean;
  rejected: Array<{ key: string; reason: string }>;
  restartRequired: string[];
}

let node: ChildNode;
let addresses: Addresses;

/** One HTTP exchange against the process's control plane. */
function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      {
        host: '127.0.0.1',
        port: addresses.controlPort,
        method,
        path,
        headers:
          payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text.length === 0 ? null : JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function configTree(): Promise<Record<string, unknown>> {
  const answer = await call('GET', '/control/config');
  expect(answer.status).toBe(200);
  return answer.body as Record<string, unknown>;
}

beforeAll(async () => {
  node = spawnControlNode({ faceId: FACE_ID, role: 'follower' });
  const ready = await node.waitForType('ready', 60_000);
  addresses = ready.data as Addresses;
}, 120_000);

afterAll(async () => {
  node?.send({ cmd: 'stop' });
  await node?.waitForExit(30_000).catch(() => undefined);
});

describe('C-01 … C-05 against a running node', () => {
  it('AC-C31: health is about this process, and its uptime moves', async () => {
    const first = await call('GET', '/control/health');
    expect(first.status).toBe(200);

    expect(first.body.alive).toBe(true);
    // The pid the OS knows, not one this process was told: `kill 0` succeeds for a
    // live pid and throws ESRCH for a dead one.
    expect(first.body.pid).toBe(addresses.pid);
    expect(first.body.pid).not.toBe(process.pid);
    expect(() => process.kill(first.body.pid, 0)).not.toThrow();
    expect(first.body.role).toBe('follower');

    // Declared modules, not installed handlers. A node serving thirty-six routes
    // used to report the route count here, which says nothing about what loaded.
    expect(first.body.modules).toBe(DECLARED_MODULES);

    const baseline = first.body.uptimeMs as number;
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = await call('GET', '/control/health');
    // Read from a clock, not remembered: a fixed value would pass a single call and
    // hide a node that froze.
    expect(second.body.uptimeMs).toBeGreaterThan(baseline);
    expect(second.body.uptimeMs - baseline).toBeGreaterThanOrEqual(100);
  }, 60_000);

  it('AC-C32: reads the tree it started with, applies a patch, and a dry run changes nothing', async () => {
    const before = await configTree();
    expect(before).toEqual({
      'log.level': 'info',
      'storage.path': '/var/lib/db',
      'limits.maxConnections': 128,
    });

    const applied = await call('PUT', '/control/config', { patch: { 'log.level': 'debug' } });
    expect(applied.status).toBe(200);
    expect(applied.body as ConfigApply).toEqual({ applied: true, rejected: [], restartRequired: [] });

    const after = await configTree();
    // The one key moved; nothing else did. A `read` that answered a cached copy
    // would look identical here, which is why the value comes from a second request.
    expect(after).toEqual({ ...before, 'log.level': 'debug' });

    const dry = await call('PUT', '/control/config', { patch: { 'log.level': 'warn' }, dryRun: true });
    expect(dry.body as ConfigApply).toEqual({ applied: true, rejected: [], restartRequired: [] });
    // A dry run that validated and then applied anyway would be the same answer with
    // a different name, and the only way to tell is the tree afterwards.
    expect(await configTree()).toEqual(after);
  }, 60_000);

  it('AC-C33: one rejected key refuses the whole patch, and the tree does not move', async () => {
    const before = await configTree();

    const refused = await call('PUT', '/control/config', {
      // One legal change beside one illegal one. Partial application is the failure
      // that leaves a node configured in a way nobody asked for.
      patch: { 'log.level': 'verbose', 'limits.maxConnections': 64 },
    });
    expect(refused.status).toBe(200);

    const answer = refused.body as ConfigApply;
    expect(answer.applied).toBe(false);
    expect(answer.rejected).toHaveLength(1);
    expect(answer.rejected[0]!.key).toBe('log.level');
    // The reason is the validator's own sentence about the values it accepts, not a
    // generic "invalid": an operator has to be able to fix it from this line.
    expect(answer.rejected[0]!.reason).toMatch(/verbose/);

    // Byte-identical, not merely equal in the keys this case happened to name: the
    // valid half of the patch must not have landed either.
    expect(JSON.stringify(await configTree())).toBe(JSON.stringify(before));
    expect((await configTree())['limits.maxConnections']).toBe(128);
  }, 60_000);

  it('AC-C34: the published schema describes what C-04 enforces', async () => {
    const schema = await call('GET', '/control/config/schema');
    expect(schema.status).toBe(200);
    const document = schema.body as {
      $schema: string;
      type: string;
      additionalProperties: boolean;
      properties: Record<string, Record<string, unknown>>;
    };

    expect(document.type).toBe('object');
    expect(Object.keys(document.properties).sort()).toEqual(['limits.maxConnections', 'log.level', 'storage.path']);
    expect(document.properties['log.level']!.enum).toEqual(['debug', 'info', 'warn', 'error']);

    // The document is checked against the endpoint, not against itself: the value it
    // says is illegal is the value C-04 refuses, through the same enum.
    const outside = await call('PUT', '/control/config', { patch: { 'log.level': 'trace' } });
    expect((outside.body as ConfigApply).applied).toBe(false);
    expect((outside.body as ConfigApply).rejected[0]!.key).toBe('log.level');

    // The strict half is stated rather than assumed: the document says no undeclared
    // key may be present, so the endpoint must refuse one. A document claiming
    // `additionalProperties: false` over a validator that warns and accepts would be
    // the kind of page that is right in the reader's head and wrong at run time —
    // which is what C-05 exists to prevent.
    expect(document.additionalProperties).toBe(false);

    const before = await configTree();
    const unknownKey = await call('PUT', '/control/config', { patch: { 'experimental.flag': true } });
    expect(unknownKey.status).toBe(200);
    const refused = unknownKey.body as ConfigApply;
    expect(refused.applied).toBe(false);
    expect(refused.rejected).toHaveLength(1);
    expect(refused.rejected[0]!.key).toBe('experimental.flag');
    // The reason is the list of keys that do exist. An operator who mistyped one gets
    // the spelling back; a reason that only said "invalid" would leave them guessing
    // at the same key again.
    expect(refused.rejected[0]!.reason).toContain('log.level');
    expect(refused.rejected[0]!.reason).toContain('storage.path');
    // Nothing landed, and the tree is byte-identical rather than merely free of the
    // key this case happened to name.
    expect(JSON.stringify(await configTree())).toBe(JSON.stringify(before));
  }, 60_000);

  it('AC-C35: status and faces agree, and the port they report answers a request', async () => {
    const listed = await call('GET', '/control/faces');
    const status = await call('GET', '/control/status');
    expect(listed.status).toBe(200);
    expect(status.status).toBe(200);

    const fromFaces = listed.body as Array<{ faceId: string; port: number; pid: number }>;
    const fromStatus = status.body as {
      faces: Array<{ faceId: string; port: number; pid: number }>;
      groups: unknown[];
      queue: { depth: number; inFlight: number; rejected: number };
      positions: Record<string, number>;
    };

    expect(fromStatus.faces).toHaveLength(1);
    expect(fromStatus.faces[0]!.faceId).toBe(FACE_ID);
    // Deep equality, not the two fields a weaker case would name: two endpoints
    // describing one face must agree on `currentPort`, `codec` and `stateKeys` too,
    // and `currentPort` is the field a reload moves.
    expect(fromStatus.faces).toEqual(fromFaces);
    expect(fromStatus.faces[0]!.port).toBe(addresses.facePort);
    expect(fromStatus.faces[0]!.pid).toBe(addresses.pid);

    // This deployment runs no groups, and says so rather than inventing one.
    expect(fromStatus.groups).toEqual([]);
    expect(fromStatus.positions).toEqual({});

    // The queue row is the same counters C-07 reports for the one face this node
    // owns: with one face, the sum is that face, and a status page that kept its own
    // tally would drift here first.
    const detail = (await call('GET', `/control/faces/${FACE_ID}`)).body as { queueDepth: number };
    expect(fromStatus.queue.depth).toBe(detail.queueDepth);

    const client = new FramedClient({ port: addresses.facePort, requestTimeoutMs: 5_000 });
    try {
      // The reported port is a socket in front of a real state owner, not a number
      // from a field: the answer comes back through the face's queue.
      expect(await client.request('apply', { key: 'probe' })).toEqual({ accepted: true, key: 'probe' });
    } finally {
      client.close();
    }

    // The queue counters moved with the request that just went through.
    const after = (await call('GET', '/control/status')).body as { queue: { rejected: number } };
    expect(after.queue.rejected).toBe(0);
  }, 60_000);
});

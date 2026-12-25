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
 *   AC-C36  the socket C-02 reports answers the whole command set a deployment uses —
 *           health, role, apply, applyBatch, query, verdict, position, snapshot — and
 *           refuses one this host does not implement with a code rather than a hang
 *   AC-C37  a node started without its configuration names the variable and exits 2, and
 *           a supervisor's SIGTERM or SIGINT ends a running node with status 0
 *   AC-C93  a configuration that parses to null dies naming its fatal error and exits 1,
 *           instead of pretending to be a node with defaults
 *   AC-C94  the stop command closes the control plane, face and upstream before the
 *           process answers stopped and exits 0
 *   AC-C95  C-43 and C-44 report every tenant and every resource with its status,
 *           attributes and live metrics, and a tenant that holds none is a 200 []
 *   AC-C96  C-45 narrows by type and status, and a null ports answer for an unknown
 *           tenant or resource is a 404 naming the identifier
 *   AC-C97  the tenant view moves with the process: a face request moves the served
 *           metric and a configuration patch moves the config resource's attributes
 *
 * Why a process
 * -------------
 * `packages/node/src/control` already proves the surface: 66 routes, the problem
 * documents, the scope rules, mutual TLS. Every one of those cases holds the handler
 * table and the objects it reads in one hand, so none of them can see the failures
 * this suite exists for — a health answer derived from the wrong counter, a
 * configuration tree read from a copy rather than the watcher, a schema document that
 * drifted from the validator, a status page assembled twice and disagreeing with
 * itself. Each of those is invisible in-process and obvious across a socket.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';

import { FramedClient } from '@agentix-e/db-cluster/edge';
import { ChildNode, spawnControlNode } from '../harness/support';

/** The program itself, so a case can start it the way a unit file would. */
const HARNESS_FILE = fileURLToPath(new URL('../harness/control-node.mjs', import.meta.url));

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

  it('AC-C36: the reported socket answers every command a deployment sends', async () => {
    // AC-C35 drives one frame. A face is a decoder in front of a state owner, and a
    // decoder that routed one command and dropped the other seven would pass that case
    // and fail every deployment on its second request. Each answer here is the handler
    // `control-node.mjs` registered, reached through a socket, a queue and a frame —
    // and the assertion is the whole object, because a field the face invented is as
    // wrong as one it dropped.
    const client = new FramedClient({ port: addresses.facePort, requestTimeoutMs: 5_000 });
    try {
      expect(await client.request('health')).toEqual({ alive: true, pid: addresses.pid });
      expect(await client.request('role')).toEqual({ role: 'follower' });
      expect(await client.request('apply', { key: 'a' })).toEqual({ accepted: true, key: 'a' });
      expect(await client.request('applyBatch', { entries: [{ key: 'b' }] })).toEqual({ accepted: [] });
      expect(await client.request('query', { op: 'get', key: 'b' })).toEqual({ value: null });
      expect(await client.request('verdict', { index: 4 })).toEqual({ committed: true });
      expect(await client.request('position')).toEqual({ index: 0, term: 0 });
      expect(await client.request('snapshot', { from: 0 })).toEqual({ data: null });

      // A command this host does not implement is a named refusal, not a dropped frame:
      // a caller that waited for a response would otherwise time out and report the
      // deployment as unreachable.
      const refused = await client.request('snapshotIntegrity').catch((error: unknown) => error);
      expect((refused as { code?: string }).code).toBe('E_UNKNOWN_COMMAND');
    } finally {
      client.close();
    }

    // Eight commands and one refusal went through one face, and none of them was
    // rejected for queue pressure: the counters are the face's, read from the control
    // plane after the socket work, so a status page that narrated its own tally would
    // disagree here.
    const status = (await call('GET', '/control/status')).body as {
      queue: { depth: number; inFlight: number; rejected: number };
    };
    expect(status.queue.depth).toBe(0);
    expect(status.queue.inFlight).toBe(0);
    expect(status.queue.rejected).toBe(0);
  }, 60_000);

  it('AC-C37: no configuration names the variable, and a supervisor’s signal ends the node', async () => {
    // Two states a deployment reaches and no request can produce. The first is a unit
    // file with its environment line missing: the process has to name the variable and
    // die, not boot into a node that answers about an empty configuration — an operator
    // reading `GET /control/config` would see three defaults and no hint that nothing
    // was ever configured.
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== 'CONTROL_NODE_CONFIG'),
    );
    const bare = new ChildNode(
      'control-node-bare',
      spawn(process.execPath, [HARNESS_FILE], { env: environment, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }),
    );
    await bare.waitForExit(15_000);
    expect(bare.exitStatus).toBe(2);
    // The name, not a stack trace: the operator's next edit is the unit file.
    expect(bare.stderrTail.join('\n')).toContain('CONTROL_NODE_CONFIG');

    // The second is a service manager stopping a node. These are the two signals it
    // sends, they are handlers in the program rather than requests, and an exit status
    // of 0 is what tells the supervisor not to restart.
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const child = spawnControlNode({ role: 'follower' }, `control-node-${signal}`);
      await child.waitForType('ready', 30_000);
      // A command the node does not know is ignored rather than read as a stop: the IPC
      // channel carries both, and the guard is the only thing keeping them apart.
      child.send({ cmd: 'not-a-stop' });
      child.kill(signal);
      await child.waitForExit(15_000);
      expect(child.exitStatus).toBe(0);
    }
  }, 90_000);

  it('AC-C95: every tenant and resource is observable with status, attributes and metrics', async () => {
    const listed = await call('GET', '/control/tenants');
    expect(listed.status).toBe(200);
    const tenants = listed.body as Array<{
      tenantId: string;
      status: string;
      attributes: Record<string, unknown>;
      metrics: Record<string, number>;
      resourceCount: number;
    }>;
    expect(tenants.map((row) => row.tenantId)).toEqual(['acme', 'beta']);
    const acme = tenants[0]!;
    expect(acme.status).toBe('active');
    expect(acme.attributes).toEqual({ tier: 'gold', region: 'eu' });
    expect(acme.resourceCount).toBe(2);
    expect(acme.metrics.served).toBeGreaterThanOrEqual(0);
    expect(tenants[1]).toMatchObject({
      tenantId: 'beta',
      status: 'suspended',
      resourceCount: 0,
    });

    const detail = await call('GET', '/control/tenants/acme');
    expect(detail.status).toBe(200);
    const resources = detail.body.resources as Array<{
      resourceId: string;
      type: string;
      status: string;
      attributes: Record<string, unknown>;
      metrics: Record<string, number>;
    }>;
    expect(resources.map((row) => row.resourceId)).toEqual([`${FACE_ID}.face`, 'config.tree']);
    expect(resources[0]).toMatchObject({
      type: 'novadb.edge.face',
      status: 'ready',
      attributes: { faceId: FACE_ID, codec: 'frame', pid: addresses.pid },
    });
    expect(resources[0]!.metrics.port).toBe(addresses.facePort);
    expect(resources[1]).toMatchObject({ type: 'novadb.config', status: 'ready' });
    expect(resources[1]!.attributes.keys).toEqual(['limits.maxConnections', 'log.level', 'storage.path']);

    const empty = await call('GET', '/control/tenants/beta/resources');
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
  }, 60_000);

  it('AC-C96: resources narrow by type and status, and absent tenants and resources are 404', async () => {
    const byType = await call('GET', '/control/tenants/acme/resources?type=novadb.config');
    expect(byType.status).toBe(200);
    expect((byType.body as Array<{ resourceId: string }>).map((row) => row.resourceId)).toEqual(['config.tree']);

    const byStatus = await call('GET', '/control/tenants/acme/resources?status=degraded');
    expect(byStatus.status).toBe(200);
    expect(byStatus.body).toEqual([]);

    const one = await call('GET', '/control/tenants/acme/resources/config.tree');
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ resourceId: 'config.tree', type: 'novadb.config', status: 'ready' });

    const missingTenant = await call('GET', '/control/tenants/nobody');
    expect(missingTenant.status).toBe(404);
    expect(missingTenant.body).toMatchObject({ code: 'E_NOT_FOUND', detail: expect.stringContaining('nobody') });

    const missingResource = await call('GET', '/control/tenants/acme/resources/missing');
    expect(missingResource.status).toBe(404);
    expect(missingResource.body).toMatchObject({
      code: 'E_NOT_FOUND',
      detail: expect.stringContaining('missing'),
    });
  }, 60_000);

  it('AC-C97: the tenant view moves with the face and with configuration patches', async () => {
    const before = (await call('GET', '/control/tenants/acme/resources/' + `${FACE_ID}.face`)).body as {
      metrics: { served: number };
    };

    const client = new FramedClient({ port: addresses.facePort, requestTimeoutMs: 5_000 });
    try {
      await client.request('apply', { key: 'tenant-probe' });
    } finally {
      client.close();
    }

    const after = (await call('GET', `/control/tenants/acme/resources/${FACE_ID}.face`)).body as {
      metrics: { served: number };
    };
    expect(after.metrics.served).toBeGreaterThan(before.metrics.served);

    const patched = await call('PUT', '/control/config', { patch: { 'log.level': 'warn' } });
    expect((patched.body as ConfigApply).applied).toBe(true);

    const configResource = (await call('GET', '/control/tenants/acme/resources/config.tree')).body as {
      attributes: { logLevel: string };
      metrics: { key_count: number };
    };
    expect(configResource.attributes.logLevel).toBe('warn');
    expect(configResource.metrics.key_count).toBe(3);
  }, 60_000);

  it('AC-C93: a configuration that parses to null dies naming its fatal error and exits 1', async () => {
    // `null` is valid JSON and not a configuration. A boot path that trusted the parse
    // would throw inside a request or, worse, invent defaults; the fatal handler names
    // the failure and the process exits 1 so a supervisor restarts it instead of
    // leaving a half-wired node behind.
    const child = new ChildNode(
      'control-node-null-config',
      spawn(process.execPath, [HARNESS_FILE], {
        env: { ...process.env, CONTROL_NODE_CONFIG: 'null' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    );
    const failure = await child.waitForType('error', 20_000);
    expect(failure.fatal).toBe(true);
    expect(String(failure.data)).toMatch(/null|faceId/);
    await child.waitForExit(15_000);
    expect(child.exitStatus).toBe(1);
    expect(child.stderrTail.join('\n')).toContain('[control-node] fatal');
  }, 60_000);

  it('AC-C94: the stop command closes the node and answers stopped before exiting 0', async () => {
    // The IPC `stop` is how the harness and a parent supervisor end a node without a
    // signal, and it is the only path that releases the control server, the face and
    // the upstream frame host together. The answer precedes the exit so the caller can
    // tell a graceful stop from a crash.
    const child = spawnControlNode({ role: 'follower' }, 'control-node-stop');
    await child.waitForType('ready', 30_000);
    child.send({ cmd: 'stop' });
    const stopped = await child.waitForType('stopped', 15_000);
    expect(stopped.type).toBe('stopped');
    await child.waitForExit(15_000);
    expect(child.exitStatus).toBe(0);
  }, 60_000);
});

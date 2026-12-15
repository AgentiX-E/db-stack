/**
 * A node process with a real control plane, a real configuration watcher and a
 * real access face — everything C-01 … C-05 report, in its own OS process.
 *
 * The five endpoints are the ones an operator reaches first: is this process alive,
 * what is it running, what is it configured with, can the configuration be changed,
 * and what shape must a change have. Each answer is a fact about *this* process:
 * the pid is `process.pid`, the uptime is measured from the moment this file began,
 * the configuration tree is the one `ConfigWatcher` holds after this process seeded
 * it, and the face is a `FrameFace` answering on a socket the test can connect to.
 *
 * That is the difference from the in-process cases in `packages/node/src/control`:
 * they prove the surface; this proves the surface *of a deployment*. A handler that
 * reads a stale snapshot, or a schema that does not describe what the watcher
 * validates against, is invisible to a test that holds both objects in one hand.
 *
 * IPC contract
 * ------------
 *   parent → node : { cmd: 'stop' }
 *   node → parent : { type: 'ready', data: { controlPort, facePort, upstreamPort, pid } }
 *                   { type: 'stopped' } | { type: 'error', data, fatal? }
 */

import { FrameFace, FrameHost } from '@agentix-e/db-cluster/edge';
import { frameFacePort, statusControlPort } from '@agentix-e/db-cluster/assemblers';
import { ControlServer, configWatcherPort } from '@agentix-e/db-node/control';
import { ConfigWatcher } from '@agentix-e/db-node/configwatcher';

const RAW = process.env.CONTROL_NODE_CONFIG;
if (!RAW) {
  process.stderr.write('[control-node] CONTROL_NODE_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

function send(message) {
  process.send?.(message);
}

/**
 * The configuration this process starts with.
 *
 * Dotted keys, because that is how the watcher stores them: `log.level` is one key
 * whose name contains a dot, not a nested object. A schema that described a nested
 * tree would validate nothing, and C-04 would accept anything — which is exactly the
 * failure the atomicity case is written to catch.
 */
const INITIAL = {
  'log.level': 'info',
  'storage.path': '/var/lib/db',
  'limits.maxConnections': 128,
};

/** What the watcher validates against, keyed the same way. */
const SCHEMA = {
  'log.level': { type: 'string', enum: ['debug', 'info', 'warn', 'error'], description: 'Log verbosity' },
  'storage.path': { type: 'string', pattern: '^/', description: 'Root directory for data files' },
  'limits.maxConnections': { type: 'number', min: 1, max: 10_000, description: 'Admission ceiling' },
};

/**
 * The document C-05 serves.
 *
 * Published from the same `SCHEMA` object the watcher validates with, so a
 * discrepancy between "what the schema says" and "what C-04 accepts" is a defect in
 * this file rather than in a copy of it.
 *
 * `additionalProperties: false` is now true of the endpoint as well as of the page:
 * `configWatcherPort` refuses a key this document does not declare, naming the keys
 * it does. The watcher itself still accepts an undeclared key with a warning — that
 * is the right rule for a schema assembled from the modules a deployment loaded —
 * but a remote patch is not a module announcing a key, and a typo that returns
 * `200 { applied: true }` is a setting an operator believes they made.
 */
const SCHEMA_DOCUMENT = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'node configuration',
  type: 'object',
  additionalProperties: false,
  properties: {
    'log.level': { type: 'string', enum: SCHEMA['log.level'].enum },
    'storage.path': { type: 'string', pattern: SCHEMA['storage.path'].pattern },
    'limits.maxConnections': {
      type: 'number',
      minimum: SCHEMA['limits.maxConnections'].min,
      maximum: SCHEMA['limits.maxConnections'].max,
    },
  },
};

let face;
let upstream;
let server;

async function main() {
  // A state owner the face forwards to, and a face in front of it. The control plane
  // reports the face; the test connects to it, so `port` is a socket and not a field.
  upstream = new FrameHost(
    {
      health: () => ({ alive: true, pid: process.pid }),
      role: () => ({ role: cfg.role ?? 'follower' }),
      apply: async (request) => ({ accepted: true, key: request?.key ?? null }),
      applyBatch: async () => ({ accepted: [] }),
      query: async () => ({ value: null }),
      verdict: async () => ({ committed: true }),
      position: () => ({ index: 0, term: 0 }),
      snapshot: async () => ({ data: null }),
    },
    { listen: { host: '127.0.0.1', port: 0 } },
  );
  await upstream.listen();

  face = new FrameFace({
    listen: { host: '127.0.0.1', port: 0 },
    upstream: { host: '127.0.0.1', port: upstream.port },
    queue: { maxQueueDepth: 256, overflowPolicy: 'reject' },
    requestTimeoutMs: 15_000,
    graceMs: 2_000,
  });
  const bound = await face.listen();

  const watcher = new ConfigWatcher();
  watcher.registerSchema(SCHEMA);
  for (const [key, value] of Object.entries(INITIAL)) await watcher.set(key, value);

  const faces = frameFacePort({ faceId: cfg.faceId ?? 'edge-a', face });
  const config = configWatcherPort(watcher, { schema: () => SCHEMA_DOCUMENT });

  /**
   * C-02, assembled by the package rather than by this file.
   *
   * `statusControlPort` derives the face row with the same `frameFaceSummary` C-06
   * lists with and the queue from the same `stats()` read, so the two endpoints
   * cannot describe one face differently. This deployment runs no groups and no
   * federation, and the assembler says so instead of inventing a report.
   */
  const status = statusControlPort({ faces: [{ faceId: cfg.faceId ?? 'edge-a', face }] });

  /**
   * C-43 … C-46: a tenant view assembled from live process state rather than
   * from constants. The face resource reports the queue stats C-07 also reports
   * and the configuration resource reports the tree the watcher holds, so a
   * request through the face or a patch through C-04 moves the tenant view in
   * the same process. `beta` is suspended and holds nothing, which is the empty
   * list rather than a 404.
   */
  const tenantDetail = (tenantId) => {
    if (tenantId === 'beta') {
      return {
        tenantId: 'beta',
        status: 'suspended',
        attributes: { tier: 'free' },
        metrics: { served: 0 },
        resources: [],
      };
    }
    if (tenantId !== 'acme') return null;
    const stats = face.stats();
    const configTree = watcher.snapshot();
    return {
      tenantId: 'acme',
      status: 'active',
      attributes: { tier: 'gold', region: 'eu' },
      metrics: { served: stats.served, rejected: stats.rejected },
      resources: [
        {
          resourceId: `${cfg.faceId ?? 'edge-a'}.face`,
          type: 'novadb.edge.face',
          status: stats.draining ? 'draining' : 'ready',
          attributes: { faceId: cfg.faceId ?? 'edge-a', codec: 'frame', pid: stats.pid },
          metrics: {
            port: stats.port,
            served: stats.served,
            rejected: stats.rejected,
            queue_depth: stats.queueDepth,
            in_flight: stats.inFlight,
            max_in_flight: stats.maxObservedInFlight,
            upstream_errors: stats.upstreamErrors,
            redirects: stats.redirects,
          },
        },
        {
          resourceId: 'config.tree',
          type: 'novadb.config',
          status: 'ready',
          attributes: { keys: Object.keys(configTree).sort(), logLevel: configTree['log.level'] },
          metrics: { key_count: Object.keys(configTree).length },
        },
      ],
    };
  };
  const tenants = {
    list: () =>
      ['acme', 'beta'].map((tenantId) => {
        const detail = tenantDetail(tenantId);
        return {
          tenantId: detail.tenantId,
          status: detail.status,
          attributes: detail.attributes,
          metrics: detail.metrics,
          resourceCount: detail.resources.length,
        };
      }),
    tenant: (tenantId) => tenantDetail(tenantId),
    resources: (tenantId) => {
      const detail = tenantDetail(tenantId);
      return detail === null ? null : detail.resources;
    },
    resource: (tenantId, resourceId) => {
      const detail = tenantDetail(tenantId);
      if (detail === null) return null;
      return detail.resources.find((row) => row.resourceId === resourceId) ?? null;
    },
  };

  server = new ControlServer({
    port: 0,
    host: '127.0.0.1',
    authorize: () => ['read', 'admin'],
    capabilities: { faces, config, status, tenants },
    identity: {
      role: cfg.role ?? 'follower',
      pid: process.pid,
      // Declared, so C-01's count is a fact about what this process loaded rather
      // than a count of the endpoints it happens to serve.
      modules: ['cluster', 'configwatcher', 'edge', 'control'],
    },
  });
  const controlPort = await server.start();

  send({
    type: 'ready',
    data: { controlPort, facePort: bound.port, upstreamPort: upstream.port, pid: process.pid },
  });
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => process.exit(0));
}

main().catch((error) => {
  process.stderr.write(`[control-node] fatal: ${error?.stack ?? error}\n`);
  send({ type: 'error', data: String(error?.message ?? error), fatal: true });
  process.exit(1);
});

process.on('message', async (msg) => {
  if (!msg || msg.cmd !== 'stop') return;
  // Every listener is released in parallel, and one that has already closed or
  // fails to close must not leave the others bound while the process exits.
  // `allSettled` states that once, without a per-resource catch arm that no
  // shutdown path could ever reach.
  await Promise.allSettled([server?.stop(), face?.close(2_000), upstream?.close()]);
  send({ type: 'stopped' });
  setTimeout(() => process.exit(0), 50);
});

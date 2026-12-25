/**
 * One extension node process: a real lifecycle manager behind a real mTLS control plane.
 *
 * Three claims only a process boundary can make are measured with this harness:
 *
 *   - a lifecycle action is authorised by the SuperAdmin gate over a verified client
 *     certificate, not by an in-process callback;
 *   - an install downloads a real tarball from a real npm registry over HTTP with the
 *     credentials the host configured;
 *   - a rolling update promotes only after the nodes named in a shared ledger confirmed
 *     the new version — the ledger lives in a file every process opens, so no heap is
 *     shared between the nodes.
 *
 * IPC contract
 * ------------
 *   parent -> node : { cmd: 'stop' }
 *   node -> parent : { type: 'ready', data: { port, nodeId, pid, version } }
 *                    { type: 'error', data: { message } }
 */

import { SuperAdminGate } from '@agentix-e/db-node/auth';
import { ControlServer, extensionLifecyclePort } from '@agentix-e/db-node/control';
import { ExtensionLifecycleManager, createExtensionContext } from '@agentix-e/db-node/extension';

import { FileRolloutCoordinator } from './rollout-ledger.mjs';

const RAW = process.env.EXTENSION_LIFECYCLE_NODE_CONFIG;
if (!RAW) {
  process.stderr.write('[extension-lifecycle-node] EXTENSION_LIFECYCLE_NODE_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

process.env.EXTENSION_NODE_ID = cfg.nodeId;
process.env.EXTENSION_LIFECYCLE_TRACE = cfg.traceFile;

let server;
try {
  const context = createExtensionContext({
    host: { name: `e2e-lifecycle-${cfg.nodeId}`, version: '3.4.0' },
    ...(cfg.contract === undefined ? {} : { contract: cfg.contract }),
  });
  const manager = new ExtensionLifecycleManager({
    nodeId: cfg.nodeId,
    context,
    rootDirectory: cfg.rootDirectory,
    registries: cfg.registries,
    defaultRegistry: cfg.defaultRegistry,
    coordinator: new FileRolloutCoordinator(cfg.rolloutFile),
  });

  server = new ControlServer({
    port: 0,
    host: '127.0.0.1',
    tls: { key: cfg.tls.key, cert: cfg.tls.cert, ca: cfg.tls.ca },
    authorize: () => ['read', 'admin', 'audit'],
    superAdmin: new SuperAdminGate({ isSuperAdmin: (principalId) => principalId === cfg.superAdminPrincipal }),
    principal: (peer) => peer.subject,
    capabilities: { extensionLifecycle: extensionLifecyclePort({ manager }) },
    identity: {
      role: 'extension-node',
      pid: process.pid,
      modules: ['extension', 'control'],
    },
  });
  const port = await server.start();
  send({ type: 'ready', data: { port, nodeId: cfg.nodeId, pid: process.pid, version: '3.4.0' } });
} catch (error) {
  send({ type: 'error', data: { message: error instanceof Error ? error.message : String(error) } });
  await server?.stop().catch(() => undefined);
  process.exit(1);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => process.exit(0));
}

process.on('message', async (message) => {
  if (message?.cmd !== 'stop') return;
  try {
    await server?.stop();
    send({ type: 'stopped', data: { failures: [] } });
  } catch (error) {
    send({ type: 'stopped', data: { failures: [String(error?.message ?? error)] } });
  }
  setTimeout(() => process.exit(0), 20);
});

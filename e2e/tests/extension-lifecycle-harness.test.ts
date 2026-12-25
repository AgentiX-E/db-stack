/**
 * The extension-lifecycle harness, measured from processes that import it untransformed.
 *
 * `extension-lifecycle-fixtures.mjs` is imported by the lifecycle suite through Vitest,
 * which rewrites ESM before Node runs it: V8's byte offsets belong to a text larger than
 * the file on disk and `coverage.ts` refuses the record. The rollout ledger is loaded by
 * the spawned node, so only the paths the HTTP surface reaches are measured there. A
 * separate OS process imports both files directly and calls every export and ledger
 * method — including the refusals a control route maps — so both are measured honestly.
 *
 * The matched node cases cover the harness's own refusals: a node without a config, a
 * node whose TLS material cannot start a listener, and a node stopped by a signal.
 */

import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { makeCertificates, makeTempDir, removeTempDir } from '../harness/support';

const HARNESS_DIR = join(import.meta.dirname, '..', 'harness');
const PROBE = join(HARNESS_DIR, 'extension-lifecycle-exercise.mjs');
const NODE = join(HARNESS_DIR, 'extension-lifecycle-node.mjs');

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) removeTempDir(dir);
});

interface Refusal {
  readonly code: string;
  readonly isProductError: boolean;
}

interface RolloutView {
  readonly slotId: string;
  readonly version: string;
  readonly policy: string;
  readonly phase: string;
  readonly nodes: readonly string[];
  readonly confirmed: readonly string[];
  readonly failed: ReadonlyArray<{ readonly nodeId: string; readonly reason?: string }>;
  readonly missing: readonly string[];
  readonly ready: boolean;
  readonly reason?: string;
}

interface ProbeResult {
  readonly packageName: string;
  readonly fixtureName: string;
  readonly versions: readonly string[];
  readonly releaseKeys: readonly string[];
  readonly firstRelease: {
    readonly version: string;
    readonly url: string;
    readonly integrity: string;
    readonly integrityOfBytes: string;
    readonly byteLength: number;
  };
  readonly packument: {
    readonly latest: string;
    readonly versions: readonly string[];
    readonly firstDist: { readonly tarball: string; readonly integrity: string };
  };
  readonly initialList: readonly RolloutView[];
  readonly absentVerdict: RolloutView | null;
  readonly openRefusals: { readonly empty: Refusal; readonly duplicateNode: Refusal };
  readonly quorum: RolloutView;
  readonly duplicateOpen: Refusal;
  readonly full: RolloutView;
  readonly reportRefusals: { readonly unknownRollout: Refusal; readonly unknownNode: Refusal };
  readonly refusedWithReason: RolloutView;
  readonly failedAll: RolloutView;
  readonly closedFailed: Refusal;
  readonly notReadyPromote: Refusal;
  readonly unknownPromote: Refusal;
  readonly unknownFail: Refusal;
  readonly ready: RolloutView;
  readonly promoted: RolloutView;
  readonly promotedAgain: RolloutView;
  readonly closedPromoted: Refusal;
  readonly failPromoted: Refusal;
  readonly manual: RolloutView;
  readonly manualFailed: RolloutView;
  readonly afterClose: readonly RolloutView[];
  readonly closedVerdict: RolloutView | null;
  readonly corruptList: readonly RolloutView[];
  readonly notArrayList: readonly RolloutView[];
}

interface SpawnedNode {
  readonly child: ReturnType<typeof spawn>;
  readonly message: Promise<any>;
  readonly exit: Promise<number | null>;
}

/** Spawn an extension node with a config (or none) and expose its first IPC message and exit. */
function spawnNode(config: unknown): SpawnedNode {
  const env: NodeJS.ProcessEnv = { ...process.env, LOG_LEVEL: 'warn' };
  if (config === undefined) delete env.EXTENSION_LIFECYCLE_NODE_CONFIG;
  else env.EXTENSION_LIFECYCLE_NODE_CONFIG = JSON.stringify(config);
  const child = spawn(process.execPath, [NODE], {
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const message = new Promise<any>((resolve) => {
    child.once('message', (value) => resolve(value));
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  return { child, message, exit };
}

describe('the extension-lifecycle harness measured from spawned processes', () => {
  it('refuses a probe run without a root directory and names what is missing', () => {
    const run = spawnSync(process.execPath, [PROBE], { encoding: 'utf8' });

    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('[extension-lifecycle-exercise] root directory missing');
  });

  it('builds every fixture release and drives every ledger method and refusal', () => {
    const root = makeTempDir('extension-lifecycle-exercise');
    dirs.push(root);
    const run = spawnSync(process.execPath, [PROBE, root], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    const result = JSON.parse(run.stdout) as ProbeResult;

    // Five real releases with matching packument entries, and the integrity callback
    // over the same bytes the registry would serve.
    expect(result.packageName).toBe('@acme/billing-ext');
    expect(result.fixtureName).toBe('@acme/billing-ext');
    expect(result.versions).toEqual(['1.0.0', '2.0.0', '2.1.0', '3.0.0', '4.0.0']);
    expect(result.releaseKeys).toEqual(result.versions);
    expect(result.firstRelease.version).toBe('1.0.0');
    expect(result.firstRelease.url).toBe('https://registry.test/tarballs/1.0.0.tgz');
    expect(result.firstRelease.integrity).toBe(result.firstRelease.integrityOfBytes);
    expect(result.firstRelease.integrity.startsWith('sha512-')).toBe(true);
    expect(result.firstRelease.byteLength).toBeGreaterThan(200);
    expect(result.packument.latest).toBe('1.0.0');
    expect(result.packument.versions).toEqual(result.versions);
    expect(result.packument.firstDist).toEqual({
      tarball: 'https://registry.test/tarballs/1.0.0.tgz',
      integrity: result.firstRelease.integrity,
    });

    // An absent ledger is empty, and a target with no open rollout has no verdict.
    expect(result.initialList).toEqual([]);
    expect(result.absentVerdict).toBeNull();

    // open(): empty targets, duplicate nodes and a duplicate rollout are refused with
    // the product's own error class.
    expect(result.openRefusals).toEqual({
      empty: { code: 'E_ROLLOUT_INVALID_TARGET', isProductError: true },
      duplicateNode: { code: 'E_ROLLOUT_INVALID_TARGET', isProductError: true },
    });
    expect(result.quorum).toEqual({
      slotId: 'billing',
      version: '1.0.0',
      policy: 'quorum',
      phase: 'collecting',
      nodes: ['a', 'b', 'c'],
      confirmed: [],
      failed: [],
      missing: ['a', 'b', 'c'],
      ready: false,
    });
    expect(result.duplicateOpen).toEqual({ code: 'E_ROLLOUT_DUPLICATE', isProductError: true });
    expect(result.full).toMatchObject({
      slotId: 'other',
      version: '9.9.9',
      policy: 'all',
      phase: 'collecting',
      nodes: ['only'],
      missing: ['only'],
    });

    // report(): unknown rollouts and nodes are refused; a refusal with a reason is
    // recorded, and a refusal in an `all` rollout fails the ledger outright.
    expect(result.reportRefusals.unknownRollout.code).toBe('E_ROLLOUT_UNKNOWN');
    expect(result.reportRefusals.unknownNode.code).toBe('E_ROLLOUT_NODE_UNKNOWN');
    expect(result.refusedWithReason).toMatchObject({
      phase: 'collecting',
      confirmed: [],
      failed: [{ nodeId: 'a', reason: 'storage schema refused' }],
      missing: ['b', 'c'],
      ready: false,
    });
    expect(result.failedAll).toMatchObject({
      phase: 'failed',
      confirmed: [],
      failed: [{ nodeId: 'only' }],
      missing: [],
      ready: false,
    });
    expect(result.failedAll.reason).toBeUndefined();
    expect(result.closedFailed).toEqual({ code: 'E_ROLLOUT_CLOSED', isProductError: true });

    // promote() and fail() refuse an absent rollout and one that is not ready.
    expect(result.notReadyPromote).toEqual({ code: 'E_ROLLOUT_NOT_READY', isProductError: true });
    expect(result.unknownPromote).toEqual({ code: 'E_ROLLOUT_UNKNOWN', isProductError: true });
    expect(result.unknownFail).toEqual({ code: 'E_ROLLOUT_UNKNOWN', isProductError: true });

    // Two confirmations out of three reach quorum: the snapshot after the first stays
    // collecting; after the second the ledger is ready; promotion is idempotent and
    // closes it to further reports and to fail().
    expect(result.ready).toMatchObject({
      phase: 'collecting',
      confirmed: ['b'],
      missing: ['c'],
      ready: false,
      failed: [{ nodeId: 'a', reason: 'storage schema refused' }],
    });
    expect(result.promoted).toMatchObject({
      phase: 'promoted',
      confirmed: ['b', 'c'],
      missing: [],
      ready: true,
    });
    expect(result.promotedAgain.phase).toBe('promoted');
    expect(result.closedPromoted).toEqual({ code: 'E_ROLLOUT_CLOSED', isProductError: true });
    expect(result.failPromoted).toEqual({ code: 'E_ROLLOUT_CLOSED', isProductError: true });

    // fail() records a reason; close() removes only the named rollout.
    expect(result.manual).toMatchObject({ policy: 'all', phase: 'collecting' });
    expect(result.manualFailed).toMatchObject({
      phase: 'failed',
      reason: 'operator stopped the rollout',
      ready: false,
    });
    expect(result.afterClose.map((entry) => `${entry.slotId}@${entry.version}`)).toEqual([
      'billing@1.0.0',
      'other@9.9.9',
    ]);
    expect(result.closedVerdict).toBeNull();

    // An unreadable file and a JSON object without a rollouts array both read as empty.
    expect(result.corruptList).toEqual([]);
    expect(result.notArrayList).toEqual([]);
  });

  it('refuses a node started without a config', () => {
    const run = spawnSync(process.execPath, [NODE], {
      encoding: 'utf8',
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'EXTENSION_LIFECYCLE_NODE_CONFIG')),
    });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain('EXTENSION_LIFECYCLE_NODE_CONFIG missing');
  });

  it('reports a listener that cannot start over IPC and exits non-zero', async () => {
    const root = makeTempDir('extension-lifecycle-bad-start');
    dirs.push(root);
    const spawned = spawnNode({
      nodeId: 'bad-tls',
      rootDirectory: join(root, 'extensions'),
      registries: [{ name: 'main', url: 'http://127.0.0.1:9' }],
      rolloutFile: join(root, 'rollouts.json'),
      traceFile: join(root, 'trace.log'),
      tls: { key: 'not a key', cert: 'not a cert', ca: 'not a ca' },
      superAdminPrincipal: 'raft-node-1',
    });

    const message = await spawned.message;
    expect(message.type).toBe('error');
    expect(typeof message.data.message).toBe('string');
    expect(message.data.message.length).toBeGreaterThan(0);
    expect(await spawned.exit).toBe(1);
  }, 30_000);

  it('shuts down cleanly on SIGTERM and SIGINT', async () => {
    const certs = makeCertificates(1);
    const cert = certs.nodes[0]!;
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const root = makeTempDir(`extension-lifecycle-${signal.toLowerCase()}`);
      dirs.push(root);
      const spawned = spawnNode({
        nodeId: `signalled-${signal.toLowerCase()}`,
        rootDirectory: join(root, 'extensions'),
        registries: [{ name: 'main', url: 'http://127.0.0.1:9' }],
        rolloutFile: join(root, 'rollouts.json'),
        traceFile: join(root, 'trace.log'),
        tls: { key: cert.key, cert: cert.cert, ca: cert.ca },
        superAdminPrincipal: 'raft-node-1',
      });

      const ready = await spawned.message;
      expect(ready.type).toBe('ready');
      spawned.child.kill(signal);
      expect(await spawned.exit).toBe(0);
    }
  }, 60_000);
});

/**
 * A host that boots more than once in one process — the shape a plugin reload, two tenants, or
 * a suite that starts one host per case produces, and the shape issue #7 measured.
 *
 * `extension-host.mjs` answers one boot per process, so it could not see the failure the report
 * is about: after the first boot the reach guard is installed, and a diagnosis asked from inside
 * an extension is then refused — and the probe turned that refusal into "absent", so the second
 * boot reported a healthy layout. Three boots in one process is the only arrangement that can
 * tell a diagnosis that looks from one that stopped looking.
 *
 * Everything here is the product: `startExtensionHost` from the workspace package, the app the
 * installer produced, and a real `process.chdir` between boots. Nothing is stubbed.
 *
 * IPC contract
 * ------------
 *   config (env)   : EXTENSION_HOST_TWICE_CONFIG = { app, extensions, boots }
 *                    boots[i] = { label, cwd, sharedPackages?, failOnAnySplit? }
 *   child -> parent : { type: 'result', data: { boots } }
 *                     { type: 'error', data: { message } }
 *
 * Each boot reports `{ label, cwd, ok, code, message, started }`. A boot the layout refused is a
 * *result*, not an error: the refusal is what two of the four cases assert, and a harness that
 * exited on it could not report the second boot at all.
 */

import { join } from 'node:path';

import { startExtensionHost } from '@agentix-e/db-node/extension';

const RAW = process.env.EXTENSION_HOST_TWICE_CONFIG;
if (!RAW) {
  process.stderr.write('[extension-host-twice] EXTENSION_HOST_TWICE_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

const entries = (cfg.extensions ?? []).map((name) => ({
  name,
  entry: join(cfg.app, 'node_modules', '@acme', name, 'index.js'),
}));

/** One boot, refused or not, as the parent can read it. */
async function boot(spec) {
  // The deployment's working directory, for real: issue #7 §4 measured a host whose install
  // root and working directory are different directories.
  process.chdir(spec.cwd);
  try {
    const host = await startExtensionHost({
      host: { name: 'twice-host', version: '1.0.0' },
      extensions: entries,
      ...(spec.sharedPackages === undefined ? {} : { sharedPackages: spec.sharedPackages }),
      ...(spec.failOnAnySplit === true ? { failOnAnySplit: true } : {}),
    });
    return {
      label: spec.label,
      cwd: process.cwd(),
      ok: host.copies?.ok ?? null,
      code: host.copies?.code ?? null,
      message: host.copies?.message ?? null,
      started: host.started.length,
    };
  } catch (error) {
    return {
      label: spec.label,
      cwd: process.cwd(),
      ok: false,
      // The code, not only the sentence: an assertion that matches prose is an assertion about
      // wording, and this suite asserts which refusal happened.
      code: typeof error?.code === 'string' ? error.code : 'E_UNEXPECTED',
      message: error instanceof Error ? error.message : String(error),
      started: 0,
    };
  }
}

const boots = [];
for (const spec of cfg.boots) boots.push(await boot(spec));

// After the last boot, so the parent holds every answer even when the first one refused: the
// stop is the flush acknowledgement, not a signal that the process is still doing work.
// Run by hand — no IPC channel — it prints the same report, which is how a layout gets read
// outside the suite that asserts it.
const result = { boots };
if (process.send) process.send({ type: 'result', data: result }, () => process.exit(0));
else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

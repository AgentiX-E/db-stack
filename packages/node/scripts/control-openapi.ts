/**
 * Emit the control-plane OpenAPI document.
 *
 * The document is generated from `CONTROL_ROUTES`, so this script is also a
 * gate: if the number of operations stops matching the number of declared
 * endpoints, the surface and its contract have diverged and the command fails
 * instead of writing a document that omits part of the API.
 *
 * Usage: tsx scripts/control-openapi.ts [output.json]
 *
 * A lone `--` forwarded by a package manager (`pnpm run ... -- path`) is ignored
 * rather than taken as the output file name.
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { buildControlOpenApi, CONTROL_ROUTES } from '../src/control/controlApi.js';

const document = buildControlOpenApi({ title: 'Control plane', version: '2.0.0' });
const paths = document.paths as Record<string, Record<string, unknown>>;
const operations = Object.entries(paths).flatMap(([path, methods]) =>
  Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
);

if (operations.length !== CONTROL_ROUTES.length) {
  console.error(
    `control-openapi: the document carries ${String(operations.length)} operations but the contract declares ${String(CONTROL_ROUTES.length)}`,
  );
  process.exit(1);
}

const declared = new Set(CONTROL_ROUTES.map((route) => `${route.method} ${route.path}`));
const missing = operations.filter((operation) => !declared.has(operation));
if (missing.length > 0) {
  console.error(`control-openapi: document operations absent from the contract: ${missing.join(', ')}`);
  process.exit(1);
}

const requested = process.argv.slice(2).find((argument) => argument !== '--');
const output = resolve(requested ?? 'control-openapi.json');
writeFileSync(output, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
console.log(`control-openapi: ${String(operations.length)} operations written to ${output}`);

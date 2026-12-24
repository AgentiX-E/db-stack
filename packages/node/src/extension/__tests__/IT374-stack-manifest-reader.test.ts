/**
 * IT-374 — the neutral `stack` block is read first, with the legacy alias as fallback.
 *
 * Issue #25: the manifests declare `stack` as the contract of record and mirror `novadb`
 * as a legacy alias, but both runtime readers still read only `novadb`, so a package
 * that declares only `stack.contract` was refused while the gate accepted its manifest.
 * These cases pin the reader order in both readers — `stack ?? novadb` — including the
 * fallback direction and the neutral refusal wording, and the copy-declaration merge.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { ContractId } from '@agentix-e/db-specs';

import type { CopyEvidence } from '../../health/diagnose-copies.js';
import { readCopyDeclarations } from '../../health/copy-evidence.js';
import type { ExtensionContext, HostContractOffer } from '../ExtensionContext.js';
import { ExtensionLoadError, createExtensionContext, loadExtension } from '../ExtensionContext.js';
import { releaseReachGuard } from '../reach-guard.js';

const HOST_CONTRACT = 'db-node.host';
const EXT = '/app/node_modules/@acme/ext';

const offer = (overrides: Partial<HostContractOffer> = {}): HostContractOffer => ({
  contractId: HOST_CONTRACT as ContractId,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact',
  ...overrides,
});

const context = (contract: HostContractOffer): ExtensionContext =>
  createExtensionContext({
    host: { name: 'it374-host', version: '1.0.0' },
    contract,
  });

const contractDecl = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  contractId: HOST_CONTRACT,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact',
  scope: 'process',
  ownedBy: '@acme/ext',
  ...overrides,
});

interface VirtualIo {
  readSource: (entry: string) => Promise<string | null>;
  importModule: (entry: string) => Promise<unknown>;
}

function loadWith(manifest: Record<string, unknown>): {
  evaluated: string[];
  io: VirtualIo;
  attempt: Promise<unknown>;
} {
  const evaluated: string[] = [];
  const io: VirtualIo = {
    readSource: async (entry: string) => {
      if (entry === `${EXT}/package.json`) return JSON.stringify(manifest);
      if (entry === `${EXT}/index.js`) return "export const activate = () => 'activated';\n";
      return null;
    },
    importModule: async (entry: string) => {
      evaluated.push(entry);
      return { activate: () => 'activated' };
    },
  };
  return { evaluated, io, attempt: loadExtension(`${EXT}/index.js`, context(offer()), io) };
}

const failure = async (attempt: Promise<unknown>): Promise<ExtensionLoadError> =>
  (await attempt.catch((error: unknown) => error)) as ExtensionLoadError;

const baseManifest = (extra: Record<string, unknown>): Record<string, unknown> => ({
  name: '@acme/ext',
  version: '1.0.0',
  main: 'index.js',
  ...extra,
});

describe('IT-374 — the extension manifest reader prefers stack and falls back to novadb', () => {
  it('loads a stack-only manifest before evaluating its module', async () => {
    const result = loadWith(baseManifest({ stack: { contract: contractDecl() } }));
    await expect(result.attempt).resolves.toMatchObject({ activation: 'activated' });
    expect(result.evaluated).toEqual([`${EXT}/index.js`]);
  });

  it('loads a manifest carrying both blocks through the stack block', async () => {
    const block = { contract: contractDecl() };
    const result = loadWith(baseManifest({ stack: block, novadb: block }));
    await expect(result.attempt).resolves.toMatchObject({ activation: 'activated' });
  });

  it('prefers stack when the two blocks differ, so the legacy alias is not consulted', async () => {
    const result = loadWith(
      baseManifest({
        stack: { contract: contractDecl() },
        novadb: { contract: contractDecl({ contractVersion: '1.0.0' }) },
      }),
    );
    await expect(result.attempt).resolves.toMatchObject({ activation: 'activated' });
  });

  it('refuses when stack is incompatible even if the legacy alias is compatible', async () => {
    const result = loadWith(
      baseManifest({
        stack: { contract: contractDecl({ contractVersion: '1.0.0' }) },
        novadb: { contract: contractDecl() },
      }),
    );
    const refused = await failure(result.attempt);
    expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
    expect(refused.message).toContain('db-node.host@1.0.0 against 2.0.0');
    expect(result.evaluated).toEqual([]);
  });

  it('still loads a legacy novadb-only manifest during the deprecation window', async () => {
    const result = loadWith(baseManifest({ novadb: { contract: contractDecl() } }));
    await expect(result.attempt).resolves.toMatchObject({ activation: 'activated' });
  });

  it('falls back to novadb when stack is null', async () => {
    const result = loadWith(baseManifest({ stack: null, novadb: { contract: contractDecl() } }));
    await expect(result.attempt).resolves.toMatchObject({ activation: 'activated' });
  });

  it('names the neutral field and the legacy alias once when no block declares a contract', async () => {
    const result = loadWith(baseManifest({}));
    const refused = await failure(result.attempt);
    expect(refused.message).toContain('declares no stack.contract (legacy novadb alias also absent)');
    expect(refused.message).toContain('db-node.host@2.0.0 (exact)');
    expect(result.evaluated).toEqual([]);
  });

  it('reports malformed stack.contract fields under the neutral name', async () => {
    const result = loadWith(baseManifest({ stack: { contract: contractDecl({ contractId: 7 }) } }));
    const refused = await failure(result.attempt);
    expect(refused.message).toContain('declares a stack.contract whose contractId is not a non-empty string');
    expect(result.evaluated).toEqual([]);
  });
});

describe('IT-374 — the copy declaration reader reads stack first and falls back to novadb', () => {
  const root = mkdtempSync(join(tmpdir(), 'it374-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  let counter = 0;
  function copyWith(manifest: Record<string, unknown>, packageName = '@acme/copy'): CopyEvidence {
    counter += 1;
    const dir = join(root, `copy-${String(counter)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: packageName, version: '1.0.0', ...manifest }));
    return { packageName, version: '1.0.0', path: dir, declaredBy: '@acme/host', declaredRange: '^1.0.0' };
  }

  it('reads a stack-only declaration', async () => {
    const copy = copyWith({ stack: { singleton: true } }, '@acme/stack-only');
    const read = await readCopyDeclarations([copy]);
    expect(read.declarations['@acme/stack-only']).toEqual({ singleton: true });
  });

  it('reads a stack declaration with both fields when both blocks are identical', async () => {
    const block = { singleton: true, moduleScopeState: ['pool'] };
    const copy = copyWith({ stack: block, novadb: block }, '@acme/both');
    const read = await readCopyDeclarations([copy]);
    expect(read.declarations['@acme/both']).toEqual({ singleton: true, moduleScopeState: ['pool'] });
  });

  it('falls back to the legacy novadb block when stack is absent', async () => {
    const copy = copyWith({ novadb: { singleton: true } }, '@acme/legacy');
    const read = await readCopyDeclarations([copy]);
    expect(read.declarations['@acme/legacy']).toEqual({ singleton: true });
  });

  it('prefers stack when both blocks disagree', async () => {
    const copy = copyWith({ stack: { singleton: true }, novadb: { moduleScopeState: ['pool'] } }, '@acme/prefer-stack');
    const read = await readCopyDeclarations([copy]);
    expect(read.declarations['@acme/prefer-stack']).toEqual({ singleton: true });
  });

  it('falls back to novadb when stack is null', async () => {
    const copy = copyWith({ stack: null, novadb: { singleton: true } }, '@acme/null-stack');
    const read = await readCopyDeclarations([copy]);
    expect(read.declarations['@acme/null-stack']).toEqual({ singleton: true });
  });

  it('treats a manifest with neither block as declaring nothing', async () => {
    const copy = copyWith({}, '@acme/none');
    const read = await readCopyDeclarations([copy]);
    expect(read.declarations['@acme/none']).toBeUndefined();
    expect(read.unknown).toEqual([]);
  });
});

afterAll(() => releaseReachGuard());

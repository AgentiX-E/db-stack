/**
 * IT-250 — the contract is read before the module is, or it is not read at all.
 *
 * IT-249 gave the decision one owner and `check-gates` rule 12 made every publishable
 * package declare the contract it implements. Neither of them runs at load time: an
 * extension built against `db-node.host@1.x` loaded into a host serving `2.0.0`,
 * registered its providers, activated, and answered requests with an interface the host
 * had already stopped calling. The manifest that said so was on disk and nobody read it
 * — the same shape as `IT-246` one layer down, where the boot path reported "declare
 * none" about a package that had declared four exports.
 *
 * These cases are about the *order* as much as the answer, so every refusal asserts
 * `evaluated.length === 0`: a check that runs after `importModule` has already let the
 * extension write whatever it writes at module scope, and "we refused it" would then be
 * true of an object that exists.
 *
 * The default is a refusal, which is `FAIL_CLOSED.onMissingManifest: REJECTED` applied
 * where it can still prevent something. `allowUndeclared` is the one sentence that lifts
 * it, it belongs to the host rather than to the extension, and it is asserted here so
 * that a migration does not have to be guessed at from the code.
 *
 * @module @agentix-e/db-node/extension/__tests__/IT250-the-load-path-reads-the-contract
 */

import { afterAll, describe, expect, it } from 'vitest';

import type { ContractId } from '@agentix-e/db-specs';

import { compatibilityOf } from '../../contract/adjudicator.js';
import type { ContractOffer } from '../../contract/adjudicator.js';
import type { ExtensionContext, HostContractOffer } from '../ExtensionContext.js';
import { ExtensionLoadError, createExtensionContext, loadExtension } from '../ExtensionContext.js';
import { releaseReachGuard } from '../reach-guard.js';

const HOST_CONTRACT = 'db-node.host';

const offer = (overrides: Partial<HostContractOffer> = {}): HostContractOffer => ({
  contractId: HOST_CONTRACT as ContractId,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact',
  ...overrides,
});

const context = (contract?: HostContractOffer): ExtensionContext =>
  createExtensionContext({
    host: { name: 'it250-host', version: '1.0.0' },
    ...(contract === undefined ? {} : { contract }),
  });

/** A filesystem a case can state, with the evaluated modules recorded in order. */
function virtualIo(files: Readonly<Record<string, string>>, evaluated: string[] = []) {
  return {
    readSource: async (entry: string): Promise<string | null> => files[entry] ?? null,
    importModule: async (entry: string): Promise<unknown> => {
      evaluated.push(entry);
      return { activate: () => 'activated' };
    },
  };
}

const EXT = '/app/node_modules/@acme/ext';

const manifestWith = (novadb: unknown): string =>
  JSON.stringify({ name: '@acme/ext', version: '1.0.0', main: 'index.js', novadb });

const contractDecl = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  contractId: HOST_CONTRACT,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact',
  scope: 'process',
  ownedBy: '@acme/ext',
  ...overrides,
});

/** A loadable extension whose manifest declares `novadb`. */
function extensionWith(novadb: unknown) {
  const evaluated: string[] = [];
  const io = virtualIo(
    {
      [`${EXT}/package.json`]: manifestWith(novadb),
      [`${EXT}/index.js`]: "export const activate = () => 'activated';\n",
    },
    evaluated,
  );
  return { evaluated, io };
}

const failure = async (attempt: Promise<unknown>): Promise<ExtensionLoadError> =>
  (await attempt.catch((error: unknown) => error)) as ExtensionLoadError;

describe('IT-250 — an extension whose contract the host does not serve is refused before it runs', () => {
  describe('the declaration is read, and the matching one loads', () => {
    it('loads an extension that declares exactly the contract the host offers', async () => {
      const { evaluated, io } = extensionWith({ contract: contractDecl() });

      const loaded = await loadExtension(`${EXT}/index.js`, context(offer()), io);

      expect(loaded.activation).toBe('activated');
      expect(evaluated).toEqual([`${EXT}/index.js`]);
    });

    it('carries the offer on the context, so an extension can read what it was loaded against', () => {
      expect(context(offer()).contract).toEqual(offer());
      expect(context().contract).toBeUndefined();
    });

    it("accepts a declaration at or below the offer when the host's level is 'backward'", async () => {
      const older = extensionWith({ contract: contractDecl({ contractVersion: '1.4.0' }) });
      await expect(
        loadExtension(`${EXT}/index.js`, context(offer({ compatibilityLevel: 'backward' })), older.io),
      ).resolves.toMatchObject({ activation: 'activated' });
    });

    it("accepts a declaration at or above the offer when the host's level is 'forward'", async () => {
      const newer = extensionWith({ contract: contractDecl({ contractVersion: '2.1.0' }) });
      await expect(
        loadExtension(`${EXT}/index.js`, context(offer({ compatibilityLevel: 'forward' })), newer.io),
      ).resolves.toMatchObject({ activation: 'activated' });
    });

    it("treats 'none' as an identity-only contract: any version of the same name is served", async () => {
      const anyVersion = extensionWith({ contract: contractDecl({ contractVersion: '0.3.1' }) });
      await expect(
        loadExtension(`${EXT}/index.js`, context(offer({ compatibilityLevel: 'none' })), anyVersion.io),
      ).resolves.toMatchObject({ activation: 'activated' });
    });

    it('sorts a prerelease below its release, so a candidate build is accepted going forward only', async () => {
      const candidate = extensionWith({ contract: contractDecl({ contractVersion: '2.0.0-rc.1' }) });
      await expect(
        loadExtension(`${EXT}/index.js`, context(offer({ compatibilityLevel: 'backward' })), candidate.io),
      ).resolves.toMatchObject({ activation: 'activated' });

      const released = extensionWith({ contract: contractDecl({ contractVersion: '2.0.0' }) });
      const refused = await failure(
        loadExtension(
          `${EXT}/index.js`,
          context(offer({ contractVersion: '2.0.0-rc.1', compatibilityLevel: 'backward' })),
          released.io,
        ),
      );
      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(released.evaluated).toEqual([]);
    });

    it('checks nothing at all when the host states no contract', async () => {
      const silent = extensionWith(undefined);
      await expect(loadExtension(`${EXT}/index.js`, context(), silent.io)).resolves.toMatchObject({
        activation: 'activated',
      });
    });
  });

  describe('a declaration the host does not serve is a refusal, not a warning', () => {
    it('refuses another version under an exact contract, and never evaluates the module', async () => {
      const { evaluated, io } = extensionWith({ contract: contractDecl({ contractVersion: '1.0.0' }) });

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused).toBeInstanceOf(ExtensionLoadError);
      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('@acme/ext@1.0.0');
      expect(refused.message).toContain('db-node.host@1.0.0 against 2.0.0');
      expect(refused.message).toContain("'exact'");
      // The claim the case exists for: the module was never imported, so nothing it
      // does at module scope happened.
      expect(evaluated).toEqual([]);
    });

    it('refuses a different contract id, because two names are two contracts', async () => {
      const { evaluated, io } = extensionWith({
        contract: contractDecl({ contractId: 'db-node.sidecar' }),
      });

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('declares db-node.sidecar@2.0.0');
      expect(refused.message).toContain('two names are two contracts');
      expect(evaluated).toEqual([]);
    });

    it("refuses a declaration above the offer under 'backward'", async () => {
      const { evaluated, io } = extensionWith({ contract: contractDecl({ contractVersion: '2.2.0' }) });

      const refused = await failure(
        loadExtension(`${EXT}/index.js`, context(offer({ compatibilityLevel: 'backward' })), io),
      );

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('at or below the offer');
      expect(evaluated).toEqual([]);
    });

    it("refuses a declaration below the offer under 'forward'", async () => {
      const { evaluated, io } = extensionWith({ contract: contractDecl({ contractVersion: '1.9.0' }) });

      const refused = await failure(
        loadExtension(`${EXT}/index.js`, context(offer({ compatibilityLevel: 'forward' })), io),
      );

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('at or above the offer');
      expect(evaluated).toEqual([]);
    });

    it('refuses a version that is not a semantic version rather than guessing an order', async () => {
      const { evaluated, io } = extensionWith({ contract: contractDecl({ contractVersion: '1.x' }) });

      const refused = await failure(
        loadExtension(`${EXT}/index.js`, context(offer({ compatibilityLevel: 'none' })), io),
      );

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('not a semantic version');
      expect(evaluated).toEqual([]);
    });
  });

  describe('declaring nothing is refused, and the host says when it is not', () => {
    it('refuses an extension whose manifest declares no contract, naming what it offered', async () => {
      const { evaluated, io } = extensionWith({ singleton: true });

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('declares no stack.contract');
      expect(refused.message).toContain(`${HOST_CONTRACT}@2.0.0 (exact)`);
      expect(evaluated).toEqual([]);
    });

    it('refuses an extension with no novadb block at all the same way', async () => {
      const { evaluated, io } = extensionWith(undefined);

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('declares no stack.contract');
      expect(evaluated).toEqual([]);
    });

    it('loads it when the host has said, in its own offer, that it will', async () => {
      const { io } = extensionWith(undefined);

      await expect(
        loadExtension(`${EXT}/index.js`, context(offer({ allowUndeclared: true })), io),
      ).resolves.toMatchObject({ activation: 'activated' });
    });
  });

  describe('a declaration that cannot be parsed is its own refusal', () => {
    it('names the version field when it is not a string', async () => {
      const { evaluated, io } = extensionWith({ contract: contractDecl({ contractVersion: 2 }) });

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('contractVersion is not a non-empty string');
      expect(evaluated).toEqual([]);
    });

    it('names the id field when it is empty', async () => {
      const { io } = extensionWith({ contract: contractDecl({ contractId: '' }) });

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.message).toContain('contractId is not a non-empty string');
    });

    it.each([
      [
        'a level outside the closed set',
        contractDecl({ compatibilityLevel: 'strict' }),
        'compatibilityLevel is not one of',
      ],
      ['a contract that is not an object', 'db-node.host', 'not an object'],
    ])('refuses %s', async (_label, contract, expected) => {
      const { io } = extensionWith({ contract });

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain(expected);
    });

    it('refuses a manifest that is not JSON, naming the file', async () => {
      const evaluated: string[] = [];
      const io = virtualIo(
        {
          [`${EXT}/package.json`]: '{ "name": "@acme/ext", ',
          [`${EXT}/index.js`]: "export const activate = () => 'activated';\n",
        },
        evaluated,
      );

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain(`${EXT}/package.json is not valid JSON`);
      expect(evaluated).toEqual([]);
    });

    it('refuses a manifest that is not an object at all', async () => {
      const evaluated: string[] = [];
      const io = virtualIo(
        {
          [`${EXT}/package.json`]: 'null',
          [`${EXT}/index.js`]: "export const activate = () => 'activated';\n",
        },
        evaluated,
      );

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('is not a JSON object');
      expect(evaluated).toEqual([]);
    });

    it('names the entry when the manifest does not identify itself', async () => {
      const viaPackagelessManifest = virtualIo({
        [`${EXT}/package.json`]: JSON.stringify({
          name: '@acme/ext',
          novadb: { contract: contractDecl({ contractVersion: '1.0.0' }) },
        }),
        [`${EXT}/index.js`]: "export const activate = () => 'activated';\n",
      });

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), viaPackagelessManifest));

      // No `version` to print, so the path is the identity — a message that said
      // `@acme/ext@undefined` would be a message an operator has to decode.
      expect(refused.message).toContain(`${EXT}/index.js db-node.host@1.0.0`);
    });

    it('refuses an extension whose manifest cannot be found, rather than assuming compatibility', async () => {
      const evaluated: string[] = [];
      const io = virtualIo({ [`${EXT}/index.js`]: "export const activate = () => 'activated';\n" }, evaluated);

      const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

      expect(refused.code).toBe('E_EXTENSION_CONTRACT_MISMATCH');
      expect(refused.message).toContain('no readable manifest at');
      expect(evaluated).toEqual([]);
    });
  });

  it('reports the import crossing before the contract, because it is the more specific defect', async () => {
    const evaluated: string[] = [];
    const io = virtualIo(
      {
        [`${EXT}/package.json`]: manifestWith({ contract: contractDecl({ contractVersion: '1.0.0' }) }),
        [`${EXT}/index.js`]: "import '@agentix-e/db-node/core';\nexport const activate = () => 'activated';\n",
      },
      evaluated,
    );

    const refused = await failure(loadExtension(`${EXT}/index.js`, context(offer()), io));

    expect(refused.code).toBe('E_EXTENSION_IMPORTS_CORE');
    expect(evaluated).toEqual([]);
  });
});

/**
 * The ordering compatibility is decided on, case by case.
 *
 * The loader cases above exercise the four levels end to end; this table exercises the
 * comparator underneath them, which is where a "compatible" answer is actually computed,
 * and it asserts the sentence as well as the verdict. Semver precedence is short,
 * unglamorous and easy to get subtly wrong — a prerelease that sorts above its release, a
 * numeric identifier that sorts above an alphanumeric one, `1a` read as a number — and
 * the symptom would be an extension loaded into a host it was never built for, with every
 * test in the suite green. The `detail` assertions are not decoration: that string is
 * what an operator reads in the refusal, so it is part of the contract.
 */
describe('IT-250 — the ordering a declaration is judged by', () => {
  const at = (version: string, level: 'exact' | 'backward' | 'forward' | 'none' = 'exact'): ContractOffer => ({
    contractId: 'db-node.host' as ContractId,
    contractVersion: version,
    compatibilityLevel: level,
  });

  const cases: readonly {
    readonly what: string;
    readonly declared: string;
    readonly offered: string;
    readonly level: 'exact' | 'backward' | 'forward' | 'none';
    readonly compatible: boolean;
    readonly reason: string;
    readonly says: string;
  }[] = [
    {
      what: 'the same release under exact',
      declared: '2.0.0',
      offered: '2.0.0',
      level: 'exact',
      compatible: true,
      reason: 'same-version',
      says: "db-node.host@2.0.0 against 2.0.0 under 'exact'",
    },
    {
      what: 'the same release under backward — the boundary is inclusive',
      declared: '2.0.0',
      offered: '2.0.0',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: "against 2.0.0 under 'backward'",
    },
    {
      what: 'the same release under forward — the boundary is inclusive',
      declared: '2.0.0',
      offered: '2.0.0',
      level: 'forward',
      compatible: true,
      reason: 'forward-compatible',
      says: "against 2.0.0 under 'forward'",
    },
    {
      what: 'build metadata, which is not part of precedence',
      declared: '2.0.0+build.7',
      offered: '2.0.0',
      level: 'exact',
      compatible: true,
      reason: 'same-version',
      says: 'db-node.host@2.0.0+build.7 against 2.0.0',
    },
    {
      what: 'a prerelease below the next candidate',
      declared: '2.0.0-rc.1',
      offered: '2.0.0-rc.2',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-rc.2',
    },
    {
      what: 'a prerelease above the previous candidate',
      declared: '2.0.0-rc.2',
      offered: '2.0.0-rc.1',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'which accepts a declaration at or below the offer',
    },
    {
      what: 'two alphanumeric identifiers compared as text',
      declared: '2.0.0-alpha',
      offered: '2.0.0-beta',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-beta',
    },
    {
      // The same pair under `exact`, where the *ordering* is what refuses: `beta` and
      // `alpha` are not compatible by accident of being adjacent, and a comparator that
      // answered "equal" for a lower identifier would have this row accepted as the
      // same version.
      what: 'two alphanumeric identifiers, unequal, refused by exact',
      declared: '2.0.0-alpha',
      offered: '2.0.0-beta',
      level: 'exact',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'which accepts only the version the host offers',
    },
    {
      what: 'two alphanumeric identifiers, the greater one refused',
      declared: '2.0.0-beta',
      offered: '2.0.0-alpha',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or below the offer',
    },
    {
      what: 'the same comparison, the other way',
      declared: '2.0.0-beta',
      offered: '2.0.0-alpha',
      level: 'forward',
      compatible: true,
      reason: 'forward-compatible',
      says: 'against 2.0.0-alpha',
    },
    {
      what: 'a shorter identifier list ranks below its extension',
      declared: '2.0.0-alpha',
      offered: '2.0.0-alpha.1',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-alpha.1',
    },
    {
      what: 'identical identifiers, compared identifier by identifier',
      declared: '2.0.0-alpha.1',
      offered: '2.0.0-alpha.1.2',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-alpha.1.2',
    },
    {
      // The two rows above and below are the only inputs on which "is this identifier
      // equal" can be observed: every other case differs at the first identifier, where
      // `<` and `>` already answer. An equality that returned `-1` would accept an
      // extension built against a *newer* prerelease, which is the one direction
      // `backward` exists to refuse.
      what: 'identical identifiers, the longer list above the shorter one',
      declared: '2.0.0-alpha.1',
      offered: '2.0.0-alpha',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or below the offer',
    },
    {
      what: 'identical identifiers, the shorter list below the longer one, refused going forward',
      declared: '2.0.0-alpha',
      offered: '2.0.0-alpha.1',
      level: 'forward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or above the offer',
    },
    {
      what: 'two numeric identifiers compared numerically, not as text',
      declared: '2.0.0-2',
      offered: '2.0.0-10',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-10',
    },
    {
      what: 'a two-digit numeric identifier above a one-digit one',
      declared: '2.0.0-10',
      offered: '2.0.0-9',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or below the offer',
    },
    {
      what: 'an identifier that starts with a digit is not a number',
      declared: '2.0.0-1a',
      offered: '2.0.0-2',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or below the offer',
    },
    {
      what: 'an identifier that ends with a digit is not a number',
      declared: '2.0.0-a1',
      offered: '2.0.0-2',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or below the offer',
    },
    {
      what: 'an alphanumeric identifier that starts with a digit, against another',
      declared: '2.0.0-1a',
      offered: '2.0.0-0a',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or below the offer',
    },
    {
      what: 'an alphanumeric identifier that ends with a digit, against another',
      declared: '2.0.0-a1',
      offered: '2.0.0-0a',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or below the offer',
    },
    {
      what: 'a two-digit identifier that starts with a digit, against text',
      declared: '2.0.0-10',
      offered: '2.0.0-0a',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-0a',
    },
    {
      what: 'a numeric identifier below one that merely starts with a digit',
      declared: '2.0.0-2',
      offered: '2.0.0-1a',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-1a',
    },
    {
      what: 'a numeric identifier below one that merely ends with a digit',
      declared: '2.0.0-2',
      offered: '2.0.0-a1',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-a1',
    },
    {
      what: 'text above a numeric identifier is above the offer',
      declared: '2.0.0-0a',
      offered: '2.0.0-10',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'at or below the offer',
    },
    {
      what: 'text compared with a single-digit number',
      declared: '2.0.0-a.b',
      offered: '2.0.0-a.c',
      level: 'backward',
      compatible: true,
      reason: 'backward-compatible',
      says: 'against 2.0.0-a.c',
    },
    {
      what: 'a declaration above the offer under forward',
      declared: '3.0.0',
      offered: '2.0.0',
      level: 'forward',
      compatible: true,
      reason: 'forward-compatible',
      says: "against 2.0.0 under 'forward'",
    },
    {
      what: 'a declaration below the offer under forward',
      declared: '1.9.0',
      offered: '2.0.0',
      level: 'forward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'which accepts a declaration at or above the offer',
    },
    {
      what: 'a declaration below the offer under exact',
      declared: '1.0.0',
      offered: '2.0.0',
      level: 'exact',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'which accepts only the version the host offers',
    },
    {
      what: 'any version under an identity-only contract',
      declared: '0.3.1',
      offered: '3.0.0',
      level: 'none',
      compatible: true,
      reason: 'identity-only',
      says: "the host's level is 'none', so the name is the whole agreement",
    },
    {
      what: 'a version that is not semver has no answer',
      declared: '1.x',
      offered: '2.0.0',
      level: 'backward',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'which is not a semantic version, so whether it is compatible has no answer',
    },
    {
      what: 'a version with two components is not semver either',
      declared: '2.0',
      offered: '2.0.0',
      level: 'exact',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'which is not a semantic version, so whether it is compatible has no answer',
    },
    {
      what: 'a host whose own offer is not semver cannot judge anything',
      declared: '2.0.0',
      offered: '2.x',
      level: 'exact',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: "the host's own offer, db-node.host@2.x, is not a semantic version",
    },
    {
      what: 'a version with a leading v is not semver',
      declared: 'v2.0.0',
      offered: '2.0.0',
      level: 'none',
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      says: 'which is not a semantic version, so whether it is compatible has no answer',
    },
  ];

  it.each(cases)('$what', ({ declared, offered, level, compatible, reason, says }) => {
    const verdict = compatibilityOf(at(offered, level), at(declared));

    expect(verdict.compatible).toBe(compatible);
    expect(verdict.reason).toBe(reason);
    expect(verdict.detail).toContain(says);
  });

  it('refuses a manifest that declares nothing, and says what it offered', () => {
    expect(compatibilityOf(at('2.0.0'), null)).toEqual({
      compatible: false,
      reason: 'E_CONTRACT_UNDECLARED',
      detail:
        'declares no stack.contract (legacy novadb alias also absent), and the host offers db-node.host@2.0.0 (exact) — an extension whose ' +
        'contract cannot be read is not one the host has agreed to serve',
    });
  });

  it('refuses another name whatever the level, and prints both sides', () => {
    const other = compatibilityOf(at('2.0.0', 'none'), {
      ...at('1.0.0'),
      contractId: 'db-node.sidecar' as ContractId,
    });

    // `none` is the level that accepts any version, and it still refuses a name it does
    // not serve: an identity-only contract is an identity, not an absence of one.
    expect(other).toStrictEqual({
      compatible: false,
      reason: 'E_CONTRACT_MISMATCH',
      detail: 'declares db-node.sidecar@1.0.0, and the host offers db-node.host@2.0.0 — two names are two contracts',
    });
  });
});

afterAll(() => releaseReachGuard());

/**
 * IT-259 — the scanner under the pressure of one character, and the bounds as numbers.
 *
 * `IT-257` asked whether the scanner reads the shapes a specifier is written in. This
 * suite asks the narrower question the mutation gate kept asking: what happens one
 * character to the left. A comment is recognised by looking at two characters, a
 * template is static unless the `$` is followed by `{`, and a string is a specifier only
 * when the token before it names one — so the cases here are built out of *adjacency*:
 * the comment immediately after a keyword, the multiplication sign that is not a comment
 * opener, and the closing pair of a comment that a search two characters too early would
 * find twice.
 *
 * The bounds are numbers, so they are tested as numbers: the graph refuses its 257th
 * file and admits its 256th, the root walk looks at eight ancestors and not nine, and the
 * depth refusal names the file it stopped at in a sentence an operator can act on.
 */

import { afterAll, describe, expect, it } from 'vitest';

import type { ContractId } from '@agentix-e/db-specs';

import type { ExtensionContext, IExtensionIo } from '../ExtensionContext.js';
import { releaseReachGuard } from '../reach-guard.js';
import {
  ExtensionLoadError,
  createExtensionContext,
  extensionRoot,
  findCoreImport,
  loadExtension,
  scanModule,
} from '../ExtensionContext.js';

const host = { name: '@acme/host', version: '2.0.0' };

const offer = {
  contractId: 'db-node.host' as ContractId,
  contractVersion: '2.0.0',
  compatibilityLevel: 'exact' as const,
};

function contextWith(contract: Partial<typeof offer> & Record<string, unknown> = {}): ExtensionContext {
  return createExtensionContext({ host, contract: { ...offer, ...contract } });
}

function ioFor(files: Record<string, string>, module: unknown = { activate: () => ({ ok: true }) }): IExtensionIo {
  return {
    readSource: async (file: string) => files[file] ?? null,
    importModule: async () => module,
  };
}

const readFrom = (files: Record<string, string>) => async (file: string) => files[file] ?? null;

/** The literals in import position — what the graph walk follows. */
const specifiersOf = (source: string): readonly string[] => scanModule(source).specifiers;

describe('the scanner looks one character to the left', () => {
  it('reads a specifier whose comment sits between the keyword and the literal', () => {
    // The token before the string is what makes it a specifier, and the token before that
    // is what makes a call. A comment between them is whitespace, so the answer is the
    // same — unless the comment is recorded as a token, which is what a scanner that
    // pushes every `/` it sees would do.
    expect(specifiersOf("import// why\n'@acme/kit';")).toEqual(['@acme/kit']);
  });

  it('does not read a multiplication as the start of a block comment', () => {
    // `source[index + 1] === '*'` is the whole test for a block comment; the character
    // *before* the star is what tells one apart, and only a `/` can.
    expect(specifiersOf("const total = a * b;\nimport '@acme/kit';")).toEqual(['@acme/kit']);
  });

  it('ends a block comment at its own `*/`, not at a `*/` two characters earlier', () => {
    // `/*/` is a comment whose first line contains a slash-star; a scanner that searches
    // from two characters *before* the comment would end it at the `/*` and then read the
    // comment's own contents as code — which is how a commented-out core import comes
    // back to life.
    expect(specifiersOf("/*/ import '@agentix-e/db-core' */ import '@acme/kit';")).toEqual(['@acme/kit']);
  });

  it('reads a literal that ends at the end of the text, rather than appending what is not there', () => {
    // An unterminated string is a syntax error, and a scanner is not a parser: what it
    // must not do is append the string `undefined` to the specifier it found, which is
    // what indexing one character past the end does.
    expect(specifiersOf("import '@acme/kit")).toEqual(['@acme/kit']);
  });

  it('does not read a division as the start of a block comment', () => {
    // The other half of the same test: `/*` needs a star, and a lone `/` starts nothing.
    expect(specifiersOf("const half = total / 2;\nimport '@acme/kit';")).toEqual(['@acme/kit']);
  });

  it('reads a template that mentions a dollar without interpolating', () => {
    expect(specifiersOf('import(`@acme/kit$`);')).toEqual(['@acme/kit$']);
  });

  it('reads a template whose brace is not an interpolation', () => {
    expect(specifiersOf('import(`@acme/{kit}`);')).toEqual(['@acme/{kit}']);
  });

  it('reads the dollar-brace inside a quoted literal, where it is three characters of text', () => {
    expect(specifiersOf("import '@acme/${name}';")).toEqual(['@acme/${name}']);
  });

  it('does not read an argument as a specifier when the call is not a require or an import', () => {
    // The token before `(` decides, and only `require` or `import` may be on the other
    // side of it. An ordinary call is the case that says so.
    expect(specifiersOf("kit('@acme/kit');")).toEqual([]);
  });

  it('does not read a literal after `require` as a call when no parenthesis follows it', () => {
    // `require` is a function object, so `require + 'x'` is legal JavaScript that calls
    // nothing. The rule is the parenthesis, not the name.
    expect(specifiersOf("const weird = require + '@acme/kit';")).toEqual([]);
  });
});

describe('the graph bound is a count, and the refusal is a sentence', () => {
  it('admits 256 modules and refuses the 257th', async () => {
    // One file importing its siblings: every one is a distinct module, so the walk reaches
    // the bound in a single level rather than through depth. The entry counts, so 255
    // siblings is 256 modules — admitted — and one more is the refusal.
    const files: Record<string, string> = {};
    const specifiers: string[] = [];
    for (let index = 0; index < 255; index += 1) {
      files[`/ext/m${String(index)}.js`] = 'export const n = 1;';
      specifiers.push(`import './m${String(index)}.js';`);
    }
    files['/ext/index.js'] = specifiers.join('\n');

    expect(await findCoreImport('/ext/index.js', readFrom(files))).toBeNull();
  });

  it('names the bound, the file it stopped at, and what the guard can no longer vouch for', async () => {
    const files: Record<string, string> = {};
    const specifiers: string[] = [];
    for (let index = 0; index < 300; index += 1) {
      files[`/ext/m${String(index)}.js`] = 'export const n = 1;';
      specifiers.push(`import './m${String(index)}.js';`);
    }
    files['/ext/index.js'] = specifiers.join('\n');

    const attempt = findCoreImport('/ext/index.js', readFrom(files));

    await expect(attempt).rejects.toThrow(ExtensionLoadError);
    await expect(attempt).rejects.toThrow(
      '/ext/index.js reaches more than 256 modules through its own relative imports (stopped at /ext/m255.js), ' +
        'so the import guard cannot vouch for all of it',
    );
  });

  it('says how deep a graph may nest, in the sentence the operator has to act on', async () => {
    const files: Record<string, string> = {};
    for (let level = 0; level <= 17; level += 1) {
      files[`/ext/n${String(level)}.js`] = `import './n${String(level + 1)}.js';`;
    }

    const attempt = findCoreImport('/ext/n0.js', readFrom(files));

    await expect(attempt).rejects.toThrow(
      '/ext/n0.js nests relative imports more than 16 levels deep (at /ext/n16.js), ' +
        'so the import guard cannot vouch for the bottom of the graph',
    );
  });

  it('walks on when the entry cannot be read, instead of asking the scanner about nothing', async () => {
    // A module that resolves but cannot be read is a file that changed between the
    // resolution and the read. There is nothing to scan, and refusing the extension for it
    // would report the wrong file.
    expect(await findCoreImport('/ext/index.js', async () => null)).toBeNull();
  });
});

describe('the root walk stops where it says it stops', () => {
  it('stops at the filesystem root, which is its own parent', async () => {
    // The walk terminates on the bound or on the root, whichever comes first. At the root
    // the parent is the directory itself, and continuing would ask for `/package.json`
    // eight more times — the same answer, at eight times the cost, from a walk that says
    // it stops when it reaches the root.
    const asked: string[] = [];

    expect(
      await extensionRoot('/index.js', async (file) => {
        asked.push(file);
        return null;
      }),
    ).toBe('/');
    expect(asked).toEqual(['/package.json']);
  });

  it('does not look at a ninth ancestor, even when one has a manifest', async () => {
    let dir = '/ext';
    for (let level = 0; level < 9; level += 1) dir = `${dir}/d${String(level)}`;
    const files: Record<string, string> = { '/ext/d0/package.json': '{}' };

    // Eight ancestors are inspected: d8 through d1. `d0` is the ninth, and finding it
    // would make the bound a suggestion.
    expect(await extensionRoot(`${dir}/index.js`, readFrom(files))).toBe(dir);
  });

  it('does not walk past the bound looking for a manifest further up', async () => {
    let dir = '/ext';
    for (let level = 0; level < 9; level += 1) dir = `${dir}/d${String(level)}`;
    const files: Record<string, string> = { '/ext/package.json': '{}' };

    expect(await extensionRoot(`${dir}/index.js`, readFrom(files))).toBe(dir);
  });
});

describe('the load path reads each file once and says which file imported the core', () => {
  it('reads a module the walk reached once, even when the contract check asks again', async () => {
    // The entry was cached before the walk started; every other file is cached the first
    // time the walk reads it. Without the cache a deep graph is read twice per level, and
    // a manifest that changed in between would be read as two different packages.
    const reads: string[] = [];
    const files: Record<string, string> = {
      '/app/ext/a/index.mjs': "import './bridge.mjs';\nexport const activate = () => 1;",
      '/app/ext/a/bridge.mjs': 'export const n = 1;',
      '/app/ext/a/package.json': '{}',
    };
    const io: IExtensionIo = {
      readSource: async (file: string) => {
        reads.push(file);
        return files[file] ?? null;
      },
      importModule: async () => ({ activate: () => undefined }),
    };

    await loadExtension('/app/ext/a/index.mjs', createExtensionContext({ host }), io);

    expect(reads.filter((file) => file === '/app/ext/a/bridge.mjs')).toHaveLength(1);
    expect(reads.filter((file) => file === '/app/ext/a/index.mjs')).toHaveLength(1);
  });

  it('names the file, the specifier, and what constructing a second registry costs', async () => {
    const files: Record<string, string> = {
      '/app/ext/b/index.mjs': "import { Registry } from '@agentix-e/db-node/core';\nexport const activate = () => 1;",
      '/app/ext/b/package.json': '{}',
    };

    const attempt = loadExtension('/app/ext/b/index.mjs', contextWith(), ioFor(files));

    await expect(attempt).rejects.toThrow(
      "/app/ext/b/index.mjs imports '@agentix-e/db-node/core' — an extension takes its registries and its " +
        'shared store from the context it is given; constructing its own gives it a second registry that ' +
        "shares nothing with the host's, and nothing reports the difference",
    );
  });
});

describe('a specifier that names the package itself is not followed', () => {
  it('does not ask a reader for the root directory, or for anything above it', async () => {
    // `import '.'` resolves to the package root, which is a directory: the resolver's job
    // ends before asking a file reader about it. The assertion is on what was *asked*,
    // because that is the only place the difference shows — a reader that answers null for
    // a directory would hide the walk's mistake.
    const asked: string[] = [];
    const files: Record<string, string> = { '/ext/index.js': "import '.';\nimport '..';" };

    expect(
      await findCoreImport('/ext/index.js', async (file) => {
        asked.push(file);
        return files[file] ?? null;
      }),
    ).toBeNull();
    expect(asked).not.toContain('/ext');
    expect(asked).not.toContain('/ext.js');
  });

  it('does not ask for a file the resolver could not name', async () => {
    // A specifier that names nothing readable resolves to `null`, and the queue must not
    // learn about it: the entry after this one is a `{ file: null }` the walk would either
    // skip by accident or hand to a reader that has no answer for it.
    const files: Record<string, string> = { '/ext/index.js': "import './nowhere.js';" };

    const attempt = findCoreImport('/ext/index.js', async (file: string) => {
      if (typeof file !== 'string') throw new TypeError(`a reader was asked for ${String(file)}`);
      return files[file] ?? null;
    });

    expect(await attempt).toBeNull();
  });
});

describe('a manifest that declares nothing is not a manifest that declares something wrong', () => {
  const entry = '/app/ext/c/index.mjs';
  const files: Record<string, string> = { [entry]: 'export const activate = () => 1;' };

  it('treats `novadb: null` as no declaration rather than as an object to read', async () => {
    const io = ioFor({ ...files, '/app/ext/c/package.json': '{"novadb": null}' });

    await expect(loadExtension(entry, contextWith(), io)).rejects.toThrow('declares no stack.contract');
  });

  it('treats a null contract as a value the host cannot parse, not as an absent one', async () => {
    const io = ioFor({ ...files, '/app/ext/c/package.json': '{"novadb": {"contract": null}}' });

    await expect(loadExtension(entry, contextWith(), io)).rejects.toThrow(
      'declares a stack.contract that is not an object',
    );
  });
});

describe('a context without a contract has no contract key at all', () => {
  it('leaves the property out rather than setting it to undefined', () => {
    // `exactOptionalPropertyTypes` says an optional property is absent or a value, never
    // `undefined`: an extension that checks `'contract' in context` must get the same
    // answer as one that compares to `undefined`, and a host that serialises the context
    // must not ship a key with nothing in it.
    const context = createExtensionContext({ host });

    expect(Object.hasOwn(context, 'contract')).toBe(false);
    expect(context.contract).toBeUndefined();
  });
});

afterAll(() => releaseReachGuard());

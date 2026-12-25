/**
 * IT-396 — the default npm extension downloader.
 *
 * Every case drives a real temporary directory and a fake HTTP transport, so
 * the tar parser, the integrity check, the manifest check and the staging
 * rename are exercised as code rather than described. The refusals are named by
 * code: a download that cannot prove what it unpacked must not leave half a
 * version behind or send a credential to a host that did not issue it.
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import {
  ExtensionDownloadError,
  NpmExtensionDownloader,
  createStagingDirectory,
  type ExtensionDownloadErrorCode,
  type ExtensionFetch,
  type ExtensionFetchResponse,
  type NpmRegistryConfig,
} from '../ExtensionDownloader.js';

const roots: string[] = [];

function root(): string {
  const directory = mkdtempSync(join(tmpdir(), 'it396-downloader-'));
  roots.push(directory);
  return directory;
}

afterAll(() => {
  for (const directory of roots) rmSync(directory, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface TarSpec {
  readonly name: string;
  readonly content?: string;
  readonly type?: string;
  readonly prefix?: string;
  readonly rawSize?: string;
  readonly size?: number;
}

function tarHeader(
  name: string,
  size: number,
  type: string,
  options: { readonly prefix?: string; readonly rawSize?: string } = {},
): Buffer {
  const block = Buffer.alloc(512, 0);
  block.write(name, 0, 100, 'utf8');
  block.write('0000644\0', 100, 8, 'ascii');
  block.write('0000000\0', 108, 8, 'ascii');
  block.write('0000000\0', 116, 8, 'ascii');
  block.write(options.rawSize ?? `${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  block.write('00000000000\0', 136, 12, 'ascii');
  block.write('        ', 148, 8, 'ascii');
  block.write(type, 156, 1, 'ascii');
  if (options.prefix !== undefined) block.write(options.prefix, 345, 155, 'utf8');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

function tarBuffer(specs: readonly TarSpec[], endZeros = 2): Buffer {
  const chunks: Buffer[] = [];
  for (const spec of specs) {
    const data = Buffer.from(spec.content ?? '', 'utf8');
    const size = spec.size ?? data.length;
    chunks.push(
      tarHeader(spec.name, size, spec.type ?? '0', {
        ...(spec.prefix === undefined ? {} : { prefix: spec.prefix }),
        ...(spec.rawSize === undefined ? {} : { rawSize: spec.rawSize }),
      }),
    );
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  for (let index = 0; index < endZeros; index += 1) chunks.push(Buffer.alloc(512, 0));
  return Buffer.concat(chunks);
}

function tgz(specs: readonly TarSpec[], endZeros = 2): Buffer {
  return gzipSync(tarBuffer(specs, endZeros));
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let total = body.length + 1;
  while (String(total).length + body.length !== total) total = String(total).length + body.length;
  return `${total}${body}`;
}

function sha(buffer: Buffer, algorithm: 'sha512' | 'sha256' = 'sha512'): string {
  return `${algorithm}-${createHash(algorithm).update(buffer).digest('base64')}`;
}

function respond(status: number, body?: unknown, binary?: Buffer): ExtensionFetchResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    arrayBuffer: async () => {
      const buffer = binary ?? Buffer.alloc(0);
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
    },
  };
}

function packageSpec(
  options: {
    readonly name?: string;
    readonly version?: string;
    readonly extra?: readonly TarSpec[];
    readonly manifest?: string;
  } = {},
): TarSpec[] {
  const name = options.name ?? 'billing-ext';
  const version = options.version ?? '2.0.0';
  return [
    {
      name: 'package/package.json',
      content: options.manifest ?? JSON.stringify({ name, version, module: 'dist/index.js' }),
    },
    { name: 'package/dist/index.js', content: 'export function activate() { return 1; }\n' },
    ...(options.extra ?? []),
  ];
}

function packument(
  name: string,
  version: string,
  tarball: string,
  integrity: string | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    versions: {
      [version]: {
        name,
        version,
        dist: { tarball, ...(integrity === undefined ? {} : { integrity }) },
        ...extra,
      },
    },
  };
}

/** A fake registry serving one package version, capturing every request. */
function fakeRegistry(options: {
  readonly tarball: Buffer;
  readonly packageName?: string;
  readonly version?: string;
  readonly integrity?: string | undefined;
  readonly tarballUrl?: string;
  readonly packumentStatus?: number;
  readonly packumentOverride?: unknown;
}): {
  readonly fetch: ExtensionFetch;
  readonly requests: Array<{ readonly url: string; readonly headers: Record<string, string> }>;
} {
  const packageName = options.packageName ?? 'billing-ext';
  const version = options.version ?? '2.0.0';
  const tarballUrl = options.tarballUrl ?? `https://registry.example/${packageName}/-/${packageName}-${version}.tgz`;
  const body =
    options.packumentOverride ??
    packument(
      packageName,
      version,
      tarballUrl,
      options.integrity === undefined ? sha(options.tarball) : options.integrity,
    );
  const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
  const fetch: ExtensionFetch = async (url, init) => {
    requests.push({ url, headers: init?.headers ?? {} });
    if (url.includes('/-/')) return respond(200, undefined, options.tarball);
    if (options.packumentStatus !== undefined) return respond(options.packumentStatus, body);
    return respond(200, body);
  };
  return { fetch, requests };
}

const REGISTRY: readonly NpmRegistryConfig[] = [
  {
    name: 'primary',
    url: 'https://registry.example',
    scope: '@agentix-e',
    auth: { type: 'bearer', token: 'secret-token' },
  },
];

async function refusal(promise: Promise<unknown>): Promise<ExtensionDownloadError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ExtensionDownloadError);
    expect((error as ExtensionDownloadError).name).toBe('ExtensionDownloadError');
    return error as ExtensionDownloadError;
  }
  throw new Error('expected the download to be refused');
}

function constructionError(run: () => unknown): ExtensionDownloadError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ExtensionDownloadError);
    return error as ExtensionDownloadError;
  }
  throw new Error('expected construction to be refused');
}

async function codeOf(promise: Promise<unknown>): Promise<ExtensionDownloadErrorCode> {
  return (await refusal(promise)).code;
}

const ref = { slotId: 'billing-ext', version: '2.0.0' };

describe('NpmExtensionDownloader configuration', () => {
  it('refuses to construct without a registry or with an unknown default registry', () => {
    const missing = constructionError(() => new NpmExtensionDownloader({ registries: [] }));
    expect(missing.code).toBe('E_EXTENSION_REGISTRY_NOT_FOUND');
    expect(missing.message).toContain('at least one npm registry');
    const unknown = constructionError(
      () =>
        new NpmExtensionDownloader({
          registries: REGISTRY,
          defaultRegistry: 'missing',
        }),
    );
    expect(unknown.code).toBe('E_EXTENSION_REGISTRY_NOT_FOUND');
    expect(unknown.message).toContain('default registry "missing" is not configured');
    expect(
      new NpmExtensionDownloader({
        registries: REGISTRY,
        defaultRegistry: 'https://registry.example',
      }),
    ).toBeInstanceOf(NpmExtensionDownloader);
  });

  it('trims every trailing registry slash and only resolves scopes on scoped names', async () => {
    const requests: string[] = [];
    const stop: ExtensionFetch = async (url) => {
      requests.push(url);
      throw new Error('stop');
    };
    const trailing = new NpmExtensionDownloader({
      registries: [{ name: 'trailing', url: 'https://trailing.example///' }],
      fetch: stop,
    });
    await refusal(trailing.download(ref, { rootDirectory: root() }));
    expect(requests[0]).toBe('https://trailing.example/billing-ext');

    requests.length = 0;
    const slashNamed = new NpmExtensionDownloader({
      registries: [
        { name: 'slash-scope', url: 'https://slash.example', scope: 'pkg' },
        { name: 'fallback', url: 'https://fallback.example' },
      ],
      defaultRegistry: 'fallback',
      fetch: stop,
    });
    await refusal(
      slashNamed.download({ slotId: 'thing', version: '2.0.0', packageName: 'pkg/thing' }, { rootDirectory: root() }),
    );
    expect(requests[0]).toBe('https://fallback.example/pkg%2Fthing');

    requests.length = 0;
    const bareName = new NpmExtensionDownloader({
      registries: [
        { name: 'bare-scope', url: 'https://bare.example', scope: '@bar' },
        { name: 'fallback', url: 'https://fallback.example' },
      ],
      defaultRegistry: 'fallback',
      fetch: stop,
    });
    await refusal(
      bareName.download({ slotId: 'thing', version: '2.0.0', packageName: '@bare' }, { rootDirectory: root() }),
    );
    expect(requests[0]).toBe('https://fallback.example/%40bare');
  });

  it('selects a registry by explicit name, explicit URL, package scope and fallback', async () => {
    const names = ['pkg', '@agentix-e/thing', '@other/thing', '@bare'];
    const tarballs = new Map(names.map((name) => [name, tgz(packageSpec({ name }))]));
    const requests: string[] = [];
    const tarballByUrl = new Map<string, Buffer>();
    for (const name of names) {
      const short = name.split('/').at(-1)!;
      tarballByUrl.set(`https://mirror.example/${encodeURIComponent(name)}/-/${short}-2.0.0.tgz`, tarballs.get(name)!);
    }
    const fetch: ExtensionFetch = async (url) => {
      requests.push(url);
      const served = tarballByUrl.get(url);
      if (served !== undefined) return respond(200, undefined, served);
      const name = decodeURIComponent(url.split('/').at(-1)!);
      const tarball = tarballs.get(name)!;
      const short = name.split('/').at(-1)!;
      return respond(
        200,
        packument(
          name,
          '2.0.0',
          `https://mirror.example/${encodeURIComponent(name)}/-/${short}-2.0.0.tgz`,
          sha(tarball),
        ),
      );
    };
    const downloader = new NpmExtensionDownloader({
      registries: [
        {
          name: 'primary',
          url: 'https://registry.example/',
          scope: '@agentix-e',
          auth: { type: 'bearer', token: 'tok' },
        },
        { name: 'mirror', url: 'https://mirror.example', auth: { type: 'basic', username: 'u', password: 'p' } },
      ],
      defaultRegistry: 'mirror',
      fetch,
    });
    const rootDirectory = root();

    // fallback registry is the named default; trailing slash on primary is trimmed
    await downloader.download({ slotId: 'pkg', version: '2.0.0' }, { rootDirectory });
    expect(requests[0]).toMatch(/^https:\/\/mirror\.example\/pkg$/);

    await downloader.download(
      { slotId: 'pkg', version: '2.0.0', packageName: '@agentix-e/thing', registry: 'primary' },
      { rootDirectory },
    );
    expect(requests.at(-2)).toBe('https://registry.example/%40agentix-e%2Fthing');

    await downloader.download(
      { slotId: 'pkg', version: '2.0.0', registry: 'https://mirror.example' },
      { rootDirectory },
    );
    expect(requests.at(-2)).toBe('https://mirror.example/pkg');

    // A scope with no configured registry and a bare `@name` both fall back.
    await downloader.download({ slotId: 'pkg', version: '2.0.0', packageName: '@other/thing' }, { rootDirectory });
    expect(requests.at(-2)).toBe('https://mirror.example/%40other%2Fthing');
    await downloader.download({ slotId: 'pkg', version: '2.0.0', packageName: '@bare' }, { rootDirectory });
    expect(requests.at(-2)).toBe('https://mirror.example/%40bare');

    const error = await refusal(
      downloader.download({ slotId: 'pkg', version: '2.0.0', registry: 'nope' }, { rootDirectory }),
    );
    expect(error.code).toBe('E_EXTENSION_REGISTRY_NOT_FOUND');
    expect(error.message).toContain('"nope" is not configured');
  });

  it('uses the scope registry when no explicit registry or default is named', async () => {
    const tarball = tgz(packageSpec({ name: '@agentix-e/ext' }));
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetch: ExtensionFetch = async (url, init) => {
      requests.push({ url, headers: init?.headers ?? {} });
      if (url.includes('/-/')) return respond(200, undefined, tarball);
      return respond(
        200,
        packument('@agentix-e/ext', '2.0.0', 'https://scoped.example/@agentix-e/ext/-/ext-2.0.0.tgz', sha(tarball)),
      );
    };
    const downloader = new NpmExtensionDownloader({
      registries: [
        { name: 'public', url: 'https://public.example' },
        {
          name: 'scoped',
          url: 'https://scoped.example',
          scope: '@agentix-e',
          auth: { type: 'bearer', token: 'scope-secret' },
        },
      ],
      fetch,
    });
    const result = await downloader.download(
      { slotId: 'ext', version: '2.0.0', packageName: '@agentix-e/ext' },
      { rootDirectory: root() },
    );
    expect(requests[0]!.url).toBe('https://scoped.example/%40agentix-e%2Fext');
    expect(requests[0]!.headers['Accept']).toBe('application/json');
    expect(requests[0]!.headers['Authorization']).toBe('Bearer scope-secret');
    // The tarball is on the same origin as the registry, so it receives the header.
    expect(requests[1]!.headers['Accept']).toBe('*/*');
    expect(requests[1]!.headers['Authorization']).toBe('Bearer scope-secret');
    expect(result.packageName).toBe('@agentix-e/ext');
  });

  it('never sends registry credentials to a tarball on another origin', async () => {
    const tarball = tgz(packageSpec());
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetch: ExtensionFetch = async (url, init) => {
      requests.push({ url, headers: init?.headers ?? {} });
      if (url.startsWith('https://cdn.other.example/')) return respond(200, undefined, tarball);
      return respond(
        200,
        packument('billing-ext', '2.0.0', 'https://cdn.other.example/billing-ext-2.0.0.tgz', sha(tarball)),
      );
    };
    const downloader = new NpmExtensionDownloader({
      registries: [{ url: 'https://registry.example', auth: { type: 'basic', username: 'user', password: 'pass' } }],
      fetch,
    });
    await downloader.download(ref, { rootDirectory: root() });
    expect(requests[0]!.headers['Authorization']).toBe(`Basic ${Buffer.from('user:pass').toString('base64')}`);
    expect(requests[1]!.headers['Accept']).toBe('*/*');
    expect(requests[1]!.headers['Authorization']).toBeUndefined();
  });

  it('treats a malformed registry URL as another origin too', async () => {
    const tarball = tgz(packageSpec());
    const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
    const fetch: ExtensionFetch = async (url, init) => {
      requests.push({ url, headers: init?.headers ?? {} });
      if (url === 'https://good.example/t.tgz') return respond(200, undefined, tarball);
      return respond(200, packument('billing-ext', '2.0.0', 'https://good.example/t.tgz', sha(tarball)));
    };
    const downloader = new NpmExtensionDownloader({
      registries: [{ url: '::not-a-url', auth: { type: 'bearer', token: 'secret' } }],
      fetch,
    });
    await downloader.download(ref, { rootDirectory: root() });
    expect(requests[1]!.headers['Authorization']).toBeUndefined();
  });

  it('treats a malformed tarball URL as another origin', async () => {
    const tarball = tgz(packageSpec());
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetch: ExtensionFetch = async (url, init) => {
      requests.push({ url, headers: init?.headers ?? {} });
      if (url === '::not-a-url') return respond(200, undefined, tarball);
      return respond(200, packument('billing-ext', '2.0.0', '::not-a-url', sha(tarball)));
    };
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch });
    await downloader.download(ref, { rootDirectory: root() });
    expect(requests[1]!.headers['Authorization']).toBeUndefined();
  });

  it('uses the global fetch when no transport is injected', async () => {
    const fake = vi.fn(async (_url: string) => respond(404));
    vi.stubGlobal('fetch', fake);
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY });
    const error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_PACKAGE_NOT_FOUND');
    expect(fake).toHaveBeenCalledTimes(1);
    expect(fake.mock.calls[0]![0]).toBe('https://registry.example/billing-ext');
  });
});

describe('NpmExtensionDownloader packument refusals', () => {
  const cases: readonly {
    readonly name: string;
    readonly setup: (request: () => number) => ExtensionFetch;
    readonly code: ExtensionDownloadErrorCode;
    readonly message: string;
    readonly prefix?: string;
    readonly cause?: string;
  }[] = [
    {
      name: 'a transport that throws an Error',
      setup: () => async () => {
        throw new Error('connection refused');
      },
      code: 'E_EXTENSION_REGISTRY_FAILED',
      message: 'connection refused',
      prefix: 'requesting the packument from',
      cause: 'connection refused',
    },
    {
      name: 'a transport that rejects with a string',
      setup: () => async () => {
        // eslint-disable-next-line no-throw-literal
        throw 'plain failure';
      },
      code: 'E_EXTENSION_REGISTRY_FAILED',
      message: 'plain failure',
    },
    {
      name: 'a 404 package',
      setup: () => async () => respond(404),
      code: 'E_EXTENSION_PACKAGE_NOT_FOUND',
      message: 'has no package',
    },
    {
      name: 'a 500 registry response',
      setup: () => async () => respond(500),
      code: 'E_EXTENSION_REGISTRY_FAILED',
      message: 'answered 500',
    },
    {
      name: 'a body that is not JSON',
      setup: () => async () => ({
        status: 200,
        ok: true,
        json: async () => {
          throw new Error('bad json');
        },
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
      code: 'E_EXTENSION_REGISTRY_FAILED',
      message: 'is not JSON',
      cause: 'bad json',
    },
    {
      name: 'a packument that is null',
      setup: () => async () => respond(200, null),
      code: 'E_EXTENSION_REGISTRY_FAILED',
      message: 'not a JSON object',
    },
    {
      name: 'a packument that is an array',
      setup: () => async () => respond(200, []),
      code: 'E_EXTENSION_REGISTRY_FAILED',
      message: 'not a JSON object',
    },
    {
      name: 'a packument that is a string',
      setup: () => async () => respond(200, 'text'),
      code: 'E_EXTENSION_REGISTRY_FAILED',
      message: 'not a JSON object',
    },
    {
      name: 'a packument with no versions',
      setup: () => async () => respond(200, { name: 'billing-ext' }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'lists no versions',
    },
    {
      name: 'a packument whose versions is an array',
      setup: () => async () => respond(200, { versions: [] }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'lists no versions',
    },
    {
      name: 'a packument whose versions is null',
      setup: () => async () => respond(200, { versions: null }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'lists no versions',
    },
    {
      name: 'a packument whose versions is a string',
      setup: () => async () => respond(200, { versions: 'none' }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'lists no versions',
    },
    {
      name: 'a packument missing the requested version',
      setup: () => async () => respond(200, { versions: {} }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no version "2.0.0"',
    },
    {
      name: 'a version entry that is an array',
      setup: () => async () => respond(200, { versions: { '2.0.0': [] } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no version "2.0.0"',
    },
    {
      name: 'a version entry that is null',
      setup: () => async () => respond(200, { versions: { '2.0.0': null } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no version "2.0.0"',
    },
    {
      name: 'a version without dist',
      setup: () => async () => respond(200, { versions: { '2.0.0': { name: 'billing-ext' } } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no dist metadata',
    },
    {
      name: 'a dist that is an array',
      setup: () => async () => respond(200, { versions: { '2.0.0': { dist: [] } } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no dist metadata',
    },
    {
      name: 'a dist that is null',
      setup: () => async () => respond(200, { versions: { '2.0.0': { dist: null } } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no dist metadata',
    },
    {
      name: 'a dist that is a string',
      setup: () => async () => respond(200, { versions: { '2.0.0': { dist: 'none' } } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no dist metadata',
    },
    {
      name: 'a dist without a tarball',
      setup: () => async () => respond(200, { versions: { '2.0.0': { dist: {} } } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no dist.tarball',
    },
    {
      name: 'a dist whose tarball is not a string',
      setup: () => async () => respond(200, { versions: { '2.0.0': { dist: { tarball: 7 } } } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no dist.tarball',
    },
    {
      name: 'a dist whose tarball is empty',
      setup: () => async () => respond(200, { versions: { '2.0.0': { dist: { tarball: '' } } } }),
      code: 'E_EXTENSION_VERSION_NOT_FOUND',
      message: 'has no dist.tarball',
    },
  ];

  for (const testCase of cases) {
    it(`refuses ${testCase.name} with ${testCase.code}`, async () => {
      const downloader = new NpmExtensionDownloader({
        registries: REGISTRY,
        fetch: testCase.setup(() => 0),
      });
      const error = await refusal(downloader.download(ref, { rootDirectory: root() }));
      expect(error.code).toBe(testCase.code);
      expect(error.message).toContain(testCase.message);
      if (testCase.prefix !== undefined) expect(error.message).toContain(testCase.prefix);
      if (testCase.cause !== undefined) {
        expect(error.cause).toBeInstanceOf(Error);
        expect((error.cause as Error).message).toContain(testCase.cause);
      }
    });
  }
});

describe('NpmExtensionDownloader tarball integrity', () => {
  it('accepts sha512 and sha256 integrity and picks sha512 when both are listed', async () => {
    const tarball = tgz(packageSpec());
    for (const algorithm of ['sha512', 'sha256'] as const) {
      const registry = fakeRegistry({ tarball, integrity: sha(tarball, algorithm) });
      const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
      const result = await downloader.download(ref, { rootDirectory: root() });
      expect(result.version).toBe('2.0.0');
    }
    const both = `sha256-${createHash('sha256').update(tarball).digest('base64')} ${sha(tarball, 'sha512')}`;
    const registry = fakeRegistry({ tarball, integrity: both });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    expect((await downloader.download(ref, { rootDirectory: root() })).slotId).toBe('billing-ext');
    const padded = fakeRegistry({ tarball, integrity: `  ${sha(tarball, 'sha512')}  ` });
    const paddedDownloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: padded.fetch });
    expect((await paddedDownloader.download(ref, { rootDirectory: root() })).slotId).toBe('billing-ext');
  });

  it('refuses missing or unsupported integrity before fetching the tarball', async () => {
    const tarball = tgz(packageSpec());
    const cases: readonly { readonly integrity: unknown; readonly message: string }[] = [
      { integrity: undefined, message: 'declares no integrity' },
      { integrity: '', message: 'declares no integrity' },
      { integrity: '   ', message: 'declares no integrity' },
      { integrity: 7, message: 'declares no integrity' },
      { integrity: 'md5-abc', message: 'uses no supported sha512 or sha256 digest' },
    ];
    for (const testCase of cases) {
      const registry = fakeRegistry({ tarball, integrity: testCase.integrity as string | undefined });
      // When the value is undefined the helper computes a valid integrity, so
      // build the packument explicitly instead.
      const fetch =
        testCase.integrity === undefined
          ? async (url: string) => {
              if (url.includes('/-/')) throw new Error('the tarball must not be fetched');
              return respond(200, packument('billing-ext', '2.0.0', 'https://registry.example/x.tgz', undefined));
            }
          : registry.fetch;
      const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch });
      const error = await refusal(downloader.download(ref, { rootDirectory: root() }));
      expect(error.code).toBe('E_EXTENSION_INTEGRITY_MISSING');
      expect(error.message).toContain(testCase.message);
    }
  });

  it('refuses a tarball whose digest does not match', async () => {
    const tarball = tgz(packageSpec());
    const wrong = `sha512-${createHash('sha512').update('other bytes').digest('base64')}`;
    const registry = fakeRegistry({ tarball, integrity: wrong });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    const error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_INTEGRITY_MISMATCH');
    expect(error.message).toContain('sha512');
  });

  it('refuses tarball fetch failures, oversize tarballs and non-gzip bytes', async () => {
    const tarball = tgz(packageSpec());

    const throwFetch: ExtensionFetch = async (url) => {
      if (url.endsWith('.tgz')) throw new Error('cdn down');
      return respond(200, packument('billing-ext', '2.0.0', 'https://registry.example/billing-ext.tgz', sha(tarball)));
    };
    let downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: throwFetch });
    let error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_TARBALL_FETCH_FAILED');
    expect(error.message).toContain('downloading the tarball from');
    expect(error.message).toContain('cdn down');
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toBe('cdn down');

    const missingFetch: ExtensionFetch = async (url) => {
      if (url.endsWith('.tgz')) return respond(404);
      return respond(200, packument('billing-ext', '2.0.0', 'https://registry.example/billing-ext.tgz', sha(tarball)));
    };
    downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: missingFetch });
    error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_TARBALL_FETCH_FAILED');
    expect(error.message).toContain('answered 404');

    const small = fakeRegistry({ tarball });
    downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: small.fetch, maxTarballBytes: 10 });
    error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_TARBALL_TOO_LARGE');
    expect(error.message).toContain('above the 10-byte limit');

    // Exactly at the configured limit is accepted, proving the check is strict.
    const exact = new NpmExtensionDownloader({
      registries: REGISTRY,
      fetch: small.fetch,
      maxTarballBytes: tarball.byteLength,
    });
    expect((await exact.download(ref, { rootDirectory: root() })).packageName).toBe('billing-ext');

    // The default limit is 64 MiB.
    const huge = Buffer.alloc(64 * 1024 * 1024 + 1);
    const hugeFetch: ExtensionFetch = async (url) => {
      if (url === 'https://registry.example/billing-ext.tgz') {
        return {
          status: 200,
          ok: true,
          json: async () => ({}),
          arrayBuffer: async () => huge.buffer as ArrayBuffer,
        };
      }
      return respond(200, packument('billing-ext', '2.0.0', 'https://registry.example/billing-ext.tgz', 'sha512-AAAA'));
    };
    downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: hugeFetch });
    error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_TARBALL_TOO_LARGE');
    expect(error.message).toContain('67108864-byte limit');

    const notGzip = Buffer.from('definitely not gzip');
    const badGzip = fakeRegistry({ tarball: notGzip });
    downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: badGzip.fetch });
    error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_TARBALL_INVALID');
    expect(error.message).toContain('not a readable gzip stream');
    expect(error.cause).toBeInstanceOf(Error);

    const emptyTar = gzipSync(Buffer.alloc(1024, 0));
    const emptyRegistry = fakeRegistry({ tarball: emptyTar });
    downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: emptyRegistry.fetch });
    error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_TARBALL_INVALID');
    expect(error.message).toContain('contains no package files');
  });
});

describe('NpmExtensionDownloader extraction and manifest checks', () => {
  it('unpacks a valid package, resolves its entry and replaces an earlier install', async () => {
    const tarball = tgz(
      packageSpec({
        extra: [
          { name: 'package/', type: '5' },
          { name: 'package/README.md', content: 'hello' },
          { name: 'package/lib/', type: '5' },
          { name: 'package/multi///', type: '5' },
          { name: 'package/lib/util.js', content: 'export const x = 1;\n' },
          { name: 'package/nul.js', content: 'export const nul = 1;\n', type: '\0' },
          { name: '././package/twice.js', content: 'export const twice = 1;\n' },
        ],
      }),
    );
    const registry = fakeRegistry({ tarball });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    const rootDirectory = root();
    const result = await downloader.download(ref, { rootDirectory });
    expect(result).toEqual({
      slotId: 'billing-ext',
      version: '2.0.0',
      packageName: 'billing-ext',
      directory: join(rootDirectory, 'billing-ext', '2.0.0'),
      entry: join(rootDirectory, 'billing-ext', '2.0.0', 'dist', 'index.js'),
    });
    expect(readFileSync(join(result.directory, 'package.json'), 'utf8')).toContain('billing-ext');
    expect(readFileSync(join(result.directory, 'lib', 'util.js'), 'utf8')).toBe('export const x = 1;\n');
    expect(readFileSync(join(result.directory, 'nul.js'), 'utf8')).toBe('export const nul = 1;\n');
    expect(readFileSync(join(result.directory, 'twice.js'), 'utf8')).toBe('export const twice = 1;\n');
    expect(statSync(result.entry).isFile()).toBe(true);
    expect(readdirSync(rootDirectory)).toEqual(['billing-ext']);

    // A second install replaces the directory rather than merging into it.
    writeFileSync(join(result.directory, 'stale.txt'), 'stale');
    const again = await downloader.download(ref, { rootDirectory });
    expect(again.directory).toBe(result.directory);
    expect(() => statSync(join(result.directory, 'stale.txt'))).toThrow();
  });

  it('honours main, explicit entry and module fallback', async () => {
    const mainTar = tgz([
      {
        name: 'package/package.json',
        content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'main.js' }),
      },
      { name: 'package/main.js', content: 'export function activate() {}' },
    ]);
    let registry = fakeRegistry({ tarball: mainTar });
    let downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    let result = await downloader.download(ref, { rootDirectory: root() });
    expect(result.entry.endsWith(join('billing-ext', '2.0.0', 'main.js'))).toBe(true);

    const explicitTar = tgz([
      {
        name: 'package/package.json',
        content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'main.js' }),
      },
      { name: 'package/other.js', content: 'export function activate() {}' },
    ]);
    registry = fakeRegistry({ tarball: explicitTar });
    downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    result = await downloader.download({ ...ref, entry: 'other.js' }, { rootDirectory: root() });
    expect(result.entry.endsWith('other.js')).toBe(true);

    // module wins over main, while an empty or non-string module falls back to main.
    const bothTar = tgz([
      {
        name: 'package/package.json',
        content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', module: 'mod.js', main: 'main.js' }),
      },
      { name: 'package/mod.js', content: 'export function activate() {}' },
      { name: 'package/main.js', content: 'export function activate() {}' },
    ]);
    registry = fakeRegistry({ tarball: bothTar });
    downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    result = await downloader.download(ref, { rootDirectory: root() });
    expect(result.entry.endsWith('mod.js')).toBe(true);

    for (const fallback of [
      { module: '', main: 'main.js' },
      { module: 7, main: 'main.js' },
    ]) {
      const fallbackTar = tgz([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', ...fallback }),
        },
        { name: 'package/main.js', content: 'export function activate() {}' },
      ]);
      registry = fakeRegistry({ tarball: fallbackTar });
      downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
      result = await downloader.download(ref, { rootDirectory: root() });
      expect(result.entry.endsWith('main.js')).toBe(true);
    }

    // An explicit empty entry is refused rather than coerced to the package root.
    const emptyEntry = fakeRegistry({ tarball: explicitTar });
    downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: emptyEntry.fetch });
    const error = await refusal(downloader.download({ ...ref, entry: '' }, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_ENTRY_MISSING');
    expect(error.message).toContain('declares no entry point');
  });

  it('refuses a missing manifest, an unreadable manifest and mismatched identity', async () => {
    const cases: readonly {
      readonly specs: readonly TarSpec[];
      readonly code: ExtensionDownloadErrorCode;
      readonly message: string;
      readonly cause?: boolean;
    }[] = [
      {
        specs: [{ name: 'package/index.js', content: 'export function activate() {}' }],
        code: 'E_EXTENSION_MANIFEST_INVALID',
        message: 'ships no readable package.json',
        cause: true,
      },
      {
        specs: [{ name: 'package/package.json', content: 'not json' }],
        code: 'E_EXTENSION_MANIFEST_INVALID',
        message: 'package.json that is not JSON',
        cause: true,
      },
      {
        specs: [{ name: 'package/package.json', content: '[]' }],
        code: 'E_EXTENSION_MANIFEST_INVALID',
        message: 'package.json that is not an object',
      },
      {
        specs: [{ name: 'package/package.json', content: 'null' }],
        code: 'E_EXTENSION_MANIFEST_INVALID',
        message: 'package.json that is not an object',
      },
      {
        specs: [{ name: 'package/package.json', content: '"text"' }],
        code: 'E_EXTENSION_MANIFEST_INVALID',
        message: 'package.json that is not an object',
      },
      {
        specs: [{ name: 'package/package.json', content: '5' }],
        code: 'E_EXTENSION_MANIFEST_INVALID',
        message: 'package.json that is not an object',
      },
      {
        specs: packageSpec({ name: 'other-name' }),
        code: 'E_EXTENSION_PACKAGE_MISMATCH',
        message: 'declares "other-name@2.0.0"',
      },
      {
        specs: packageSpec({ version: '9.9.9' }),
        code: 'E_EXTENSION_PACKAGE_MISMATCH',
        message: 'declares "billing-ext@9.9.9"',
      },
      {
        specs: [
          { name: 'package/package.json', content: JSON.stringify({ name: 'billing-ext', version: '2.0.0' }) },
          { name: 'package/index.js', content: '' },
        ],
        code: 'E_EXTENSION_ENTRY_MISSING',
        message: 'declares no entry point',
      },
      {
        specs: [
          {
            name: 'package/package.json',
            content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: '../evil.js' }),
          },
          { name: 'package/index.js', content: '' },
        ],
        code: 'E_EXTENSION_ENTRY_OUTSIDE',
        message: 'resolves outside the package',
      },
      {
        specs: [
          {
            name: 'package/package.json',
            content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'lib' }),
          },
          { name: 'package/lib/inside.js', content: '' },
        ],
        code: 'E_EXTENSION_ENTRY_MISSING',
        message: 'does not exist',
      },
      {
        specs: [
          {
            name: 'package/package.json',
            content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 7 }),
          },
          { name: 'package/index.js', content: '' },
        ],
        code: 'E_EXTENSION_ENTRY_MISSING',
        message: 'declares no entry point',
      },
    ];
    for (const testCase of cases) {
      const tarball = tgz(testCase.specs);
      const registry = fakeRegistry({ tarball });
      const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
      const rootDirectory = root();
      const error = await refusal(downloader.download(ref, { rootDirectory }));
      expect(error.code).toBe(testCase.code);
      expect(error.message).toContain(testCase.message);
      if (testCase.cause === true) expect(error.cause).toBeInstanceOf(Error);
      // A refused install leaves no staging directory and no version directory.
      expect(readdirSync(rootDirectory)).toEqual([]);
    }
  });

  it('reports a directory entry as missing with the non-file reason', async () => {
    const tarball = tgz([
      { name: 'package/package.json', content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'lib' }) },
      { name: 'package/lib/inside.js', content: '' },
    ]);
    const registry = fakeRegistry({ tarball });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    const error = await refusal(downloader.download(ref, { rootDirectory: root() }));
    expect(error.code).toBe('E_EXTENSION_ENTRY_MISSING');
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toBe('the entry is not a file');
  });

  it('creates staging directories strictly inside the requested root', async () => {
    const parent = root();
    const rootDirectory = join(parent, 'nested', 'root');
    const staging = await createStagingDirectory(rootDirectory);
    expect(dirname(staging)).toBe(rootDirectory);
    expect(basename(staging).startsWith('.staging-')).toBe(true);
    rmSync(staging, { recursive: true, force: true });
    expect(readdirSync(rootDirectory)).toEqual([]);
  });

  it('refuses unsafe slot and version path segments before writing anything', async () => {
    const tarball = tgz(packageSpec());
    const registry = fakeRegistry({ tarball });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    for (const slotId of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) {
      const rootDirectory = root();
      const error = await refusal(downloader.download({ slotId, version: '2.0.0' }, { rootDirectory }));
      expect(error.code).toBe('E_EXTENSION_PATH_UNSAFE');
      expect(error.message).toContain('slot');
      expect(readdirSync(rootDirectory)).toEqual([]);
    }
    for (const version of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) {
      const rootDirectory = root();
      const registryForVersion = fakeRegistry({ tarball, version });
      const versioned = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registryForVersion.fetch });
      const error = await refusal(versioned.download({ slotId: 'billing', version }, { rootDirectory }));
      expect(error.code).toBe('E_EXTENSION_PATH_UNSAFE');
      expect(error.message).toContain('version');
    }
  });

  it('removes an installed directory and tolerates one that is already gone', async () => {
    const tarball = tgz(packageSpec());
    const registry = fakeRegistry({ tarball });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    const result = await downloader.download(ref, { rootDirectory: root() });
    await downloader.remove(result.directory);
    expect(() => statSync(result.directory)).toThrow();
    await downloader.remove(result.directory);
  });
});

describe('NpmExtensionDownloader tar parser', () => {
  async function parse(
    specsOrBuffer: readonly TarSpec[] | Buffer,
  ): Promise<{ code?: ExtensionDownloadErrorCode; message?: string; directory: string; rootDirectory: string }> {
    const tarball = Array.isArray(specsOrBuffer) ? tgz(specsOrBuffer as readonly TarSpec[]) : (specsOrBuffer as Buffer);
    const registry = fakeRegistry({ tarball });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    const rootDirectory = root();
    try {
      const result = await downloader.download(ref, { rootDirectory });
      return { directory: result.directory, rootDirectory };
    } catch (error) {
      const downloadError = error as ExtensionDownloadError;
      return { code: downloadError.code, message: downloadError.message, directory: '', rootDirectory };
    }
  }

  it('accepts a prefix field, a 100-character name, a pax path and a global header', async () => {
    const longName = `package/${'a'.repeat(60)}.js`;
    const exactHundred = `package/${'b'.repeat(88)}.txt`;
    const manifest = JSON.stringify({ name: 'billing-ext', version: '2.0.0', module: 'dist/index.js' });
    const specs: TarSpec[] = [
      { name: 'PaxHeaders/billing', type: 'x', content: paxRecord('path', longName) },
      { name: 'short.js', content: 'export const long = true;\n' },
      { name: exactHundred, content: 'hundred' },
      { name: 'package/package.json', content: manifest },
      { name: 'dist/index.js', prefix: 'package', content: 'export function activate() {}' },
      { name: 'PaxHeaders/global', type: 'g', content: paxRecord('mtime', '1') },
      { name: 'package/noop.txt', content: 'x' },
      { name: 'PaxHeaders/mtime', type: 'x', content: paxRecord('mtime', '2') },
      { name: 'package/mtime.txt', content: 'y' },
      { name: 'PaxHeaders/root/', type: 'x', content: paxRecord('path', 'package/nested/') },
      { name: 'ignored-dir', type: '5' },
      { name: 'package', type: '0', content: '' },
      { name: './package/dot.js', content: 'export const dot = 1;\n' },
    ];
    const parsed = await parse(specs);
    expect(parsed.code).toBeUndefined();
    expect(readFileSync(join(parsed.directory, 'a'.repeat(60) + '.js'), 'utf8')).toContain('long');
    expect(readFileSync(join(parsed.directory, 'b'.repeat(88) + '.txt'), 'utf8')).toBe('hundred');
    expect(readFileSync(join(parsed.directory, 'dist', 'index.js'), 'utf8')).toContain('activate');
    expect(readFileSync(join(parsed.directory, 'noop.txt'), 'utf8')).toBe('x');
    expect(readFileSync(join(parsed.directory, 'mtime.txt'), 'utf8')).toBe('y');
    expect(readFileSync(join(parsed.directory, 'dot.js'), 'utf8')).toContain('dot');
    expect(readdirSync(join(parsed.directory, 'dist'))).toEqual(['index.js']);
  });

  it('treats an empty octal size field as a zero-byte file', async () => {
    const tarball = tgz([
      {
        name: 'package/package.json',
        content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'empty.js' }),
      },
      { name: 'package/empty.js', rawSize: '           \0', content: '' },
    ]);
    const registry = fakeRegistry({ tarball });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    const result = await downloader.download(ref, { rootDirectory: root() });
    expect(readFileSync(join(result.directory, 'empty.js'), 'utf8')).toBe('');
  });

  it('uses the raw header name when a pax header names no path', async () => {
    const parsed = await parse([
      { name: 'PaxHeaders/no-path', type: 'x', content: paxRecord('mtime', '5') },
      {
        name: 'package/package.json',
        content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'index.js' }),
      },
      { name: 'package/index.js', content: 'export function activate() {}' },
    ]);
    expect(parsed.code).toBeUndefined();
  });

  it('refuses malformed pax records and unsupported tar types', async () => {
    const unsafe = async (specs: readonly TarSpec[]): Promise<void> => {
      const parsed = await parse(specs);
      expect(parsed.code).toBe('E_EXTENSION_TARBALL_UNSAFE');
    };
    await unsafe([{ name: 'other/x.txt', content: 'x' }]);
    await unsafe([{ name: 'package/../escape.js', content: 'x' }]);
    await unsafe([{ name: 'package/a//b.js', content: 'x' }]);
    await unsafe([{ name: 'package/./x.js', content: 'x' }]);
    await unsafe([{ name: 'package/a\\b.js', content: 'x' }]);
    await unsafe([{ name: '/package/abs.js', content: 'x' }]);
    await unsafe([{ name: 'package/foo/', content: 'x' }]);
    await unsafe([{ name: 'package/../dir', type: '5' }]);
    await unsafe([{ name: 'package/link', type: '2', content: '' }]);
    // A pax path that itself escapes the package root.
    await unsafe([
      { name: 'PaxHeaders/bad', type: 'x', content: paxRecord('path', 'package/../../x') },
      { name: 'short.js', content: 'x' },
    ]);

    const invalid = async (content: string, message: string): Promise<void> => {
      const parsed = await parse([
        { name: 'PaxHeaders/bad', type: 'x', content },
        { name: 'package/x.json', content: '{}' },
      ]);
      expect(parsed.code).toBe('E_EXTENSION_TARBALL_INVALID');
      expect(parsed.message).toContain(message);
    };
    await invalid('nospace', 'no length separator');
    await invalid('abc x=y\n', 'is not numeric');
    await invalid('12x x=y\n', 'is not numeric');
    await invalid('x12 x=y\n', 'is not numeric');
    await invalid('0 x=y\n', 'invalid length');
    await invalid('1 x\n', 'invalid length');
    await invalid('999 path=a\n', 'invalid length');
    await invalid('5 abc\n', 'no "=" separator');

    const unsafeMessage = await parse([{ name: 'other/x.txt', content: 'x' }]);
    expect(unsafeMessage.message).toContain('is outside the package/ root');
    const unsafePath = await parse([{ name: 'package/../escape.js', content: 'x' }]);
    expect(unsafePath.message).toContain('has an unsafe path');
    const unsupported = await parse([{ name: 'package/link', type: '2', content: '' }]);
    expect(unsupported.message).toContain('has unsupported type');
  });

  it('refuses a non-octal size, a truncated stream and an entry past the end', async () => {
    for (const rawSize of ['zzzzzzzzzzz\0', '1x\0', 'x1\0']) {
      const badOctal = await parse([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'a.js' }),
        },
        { name: 'package/a.js', rawSize, content: '' },
      ]);
      expect(badOctal.code).toBe('E_EXTENSION_TARBALL_INVALID');
      expect(badOctal.message).toContain('not octal');
    }

    const truncated = gzipSync(
      Buffer.concat([
        tarBuffer(
          [
            {
              name: 'package/package.json',
              content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'a.js' }),
            },
          ],
          0,
        ),
        Buffer.alloc(10, 1),
      ]),
    );
    const truncatedResult = await parse(truncated);
    expect(truncatedResult.code).toBe('E_EXTENSION_TARBALL_INVALID');
    expect(truncatedResult.message).toContain('ends inside a header block');

    // A trailing fragment with both zero and non-zero bytes is still a torn header.
    const mixed = gzipSync(
      Buffer.concat([
        tarBuffer(
          [
            {
              name: 'package/package.json',
              content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'a.js' }),
            },
          ],
          0,
        ),
        Buffer.from([0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
      ]),
    );
    const mixedResult = await parse(mixed);
    expect(mixedResult.code).toBe('E_EXTENSION_TARBALL_INVALID');
    expect(mixedResult.message).toContain('ends inside a header block');

    // A short zero tail is ordinary tar padding and ends the stream cleanly.
    const padded = gzipSync(
      Buffer.concat([
        tarBuffer(
          [
            {
              name: 'package/package.json',
              content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'a.js' }),
            },
            { name: 'package/a.js', content: 'export function activate() {}' },
          ],
          0,
        ),
        Buffer.alloc(10, 0),
      ]),
    );
    const paddedResult = await parse(padded);
    expect(paddedResult.code).toBeUndefined();

    const pastEnd = gzipSync(Buffer.concat([tarHeader('package/package.json', 1_000, '0'), Buffer.from('{}', 'utf8')]));
    const pastEndResult = await parse(pastEnd);
    expect(pastEndResult.code).toBe('E_EXTENSION_TARBALL_INVALID');
    expect(pastEndResult.message).toContain('extends past the end');
  });

  it('reads multiple pax records, ignores unknown keys and keeps a path across pathless headers', async () => {
    const longName = `package/${'m'.repeat(20)}.js`;
    const content =
      paxRecord('a', 'b') + paxRecord('mtime', '7') + paxRecord('path', longName) + paxRecord('size', '1');
    const parsed = await parse([
      {
        name: 'package/package.json',
        content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: longName.slice('package/'.length) }),
      },
      { name: 'PaxHeaders/multi', type: 'x', content },
      { name: 'PaxHeaders/no-path', type: 'x', content: paxRecord('mtime', '9') },
      { name: 'short.js', content: 'export const multi = 1;\n' },
    ]);
    expect(parsed.code).toBeUndefined();
    expect(readFileSync(join(parsed.directory, `${'m'.repeat(20)}.js`), 'utf8')).toContain('multi');
  });

  it('parses a final zero-byte header with no trailing zero blocks', async () => {
    const tarball = gzipSync(
      tarBuffer(
        [
          {
            name: 'package/package.json',
            content: JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'empty.js' }),
          },
          { name: 'package/empty.js', rawSize: '           \0', content: '' },
        ],
        0,
      ),
    );
    const registry = fakeRegistry({ tarball });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    const result = await downloader.download(ref, { rootDirectory: root() });
    expect(readFileSync(join(result.directory, 'empty.js'), 'utf8')).toBe('');
  });

  it('accepts a package whose last entry ends exactly at the end of the stream', async () => {
    const manifest = JSON.stringify({ name: 'billing-ext', version: '2.0.0', main: 'package.json' });
    const bytes = Buffer.from(manifest, 'utf8');
    const tarball = gzipSync(Buffer.concat([tarHeader('package/package.json', bytes.length, '0'), bytes]));
    const registry = fakeRegistry({ tarball });
    const downloader = new NpmExtensionDownloader({ registries: REGISTRY, fetch: registry.fetch });
    const result = await downloader.download(ref, { rootDirectory: root() });
    expect(result.entry.endsWith('package.json')).toBe(true);
  });
});

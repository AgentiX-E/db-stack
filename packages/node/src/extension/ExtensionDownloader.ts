/**
 * IT-396 — pluggable extension downloading with a default npm registry client.
 *
 * The lifecycle manager never fetches bytes itself: it asks an injected
 * `ExtensionDownloader` for one package version and receives a directory with
 * the unpacked files and the entry point inside it. A host with its own artifact
 * store supplies its own downloader; a host without one gets
 * `NpmExtensionDownloader`, which reads a packument, selects a configured
 * registry, verifies the tarball integrity and unpacks it safely.
 *
 * Multiple registries are first-class: each entry carries its own URL, optional
 * scope (`@agentix-e`) and its own authentication. Credentials are sent to the
 * packument registry and to a tarball only when it shares that registry's
 * origin; a presigned tarball on another host never receives them. Error
 * messages name the package, version and URL but never a token.
 *
 * @module @agentix-e/db-node/extension
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

/** One package version the manager wants on disk. */
export interface ExtensionPackageRef {
  readonly slotId: string;
  readonly version: string;
  /** npm package name; defaults to the slot id when omitted. */
  readonly packageName?: string;
  /** Registry name or URL; the configured default is used when omitted. */
  readonly registry?: string;
  /** Entry file relative to the package root; `module` / `main` are used when omitted. */
  readonly entry?: string;
}

/** Where the downloader may write. */
export interface ExtensionDownloadOptions {
  readonly rootDirectory: string;
}

/** What a downloader returns after a successful, verified unpack. */
export interface DownloadedExtension {
  readonly slotId: string;
  readonly version: string;
  readonly packageName: string;
  readonly directory: string;
  readonly entry: string;
}

/** The boundary a host implements or gets by default. */
export interface ExtensionDownloader {
  download(ref: ExtensionPackageRef, options: ExtensionDownloadOptions): Promise<DownloadedExtension>;
  /** Remove an installed version directory; the manager falls back to `rm` when absent. */
  remove?(directory: string): Promise<void>;
}

/** Why a download or unpack was refused. */
export type ExtensionDownloadErrorCode =
  | 'E_EXTENSION_REGISTRY_NOT_FOUND'
  | 'E_EXTENSION_REGISTRY_FAILED'
  | 'E_EXTENSION_PACKAGE_NOT_FOUND'
  | 'E_EXTENSION_VERSION_NOT_FOUND'
  | 'E_EXTENSION_TARBALL_FETCH_FAILED'
  | 'E_EXTENSION_TARBALL_TOO_LARGE'
  | 'E_EXTENSION_INTEGRITY_MISSING'
  | 'E_EXTENSION_INTEGRITY_MISMATCH'
  | 'E_EXTENSION_TARBALL_INVALID'
  | 'E_EXTENSION_TARBALL_UNSAFE'
  | 'E_EXTENSION_PATH_UNSAFE'
  | 'E_EXTENSION_MANIFEST_INVALID'
  | 'E_EXTENSION_PACKAGE_MISMATCH'
  | 'E_EXTENSION_ENTRY_MISSING'
  | 'E_EXTENSION_ENTRY_OUTSIDE';

/** A refused download, unpack or manifest check. */
export class ExtensionDownloadError extends Error {
  readonly code: ExtensionDownloadErrorCode;

  constructor(code: ExtensionDownloadErrorCode, message: string, options: { readonly cause?: unknown } = {}) {
    super(message, options);
    this.name = 'ExtensionDownloadError';
    this.code = code;
  }
}

/** How one registry authenticates requests. */
export type NpmRegistryAuth =
  | { readonly type: 'bearer'; readonly token: string }
  | { readonly type: 'basic'; readonly username: string; readonly password: string };

/** One npm registry the downloader may talk to. */
export interface NpmRegistryConfig {
  readonly name?: string;
  readonly url: string;
  /** npm scope this registry serves, e.g. `@agentix-e`. */
  readonly scope?: string;
  readonly auth?: NpmRegistryAuth;
}

/** The minimal fetch surface the downloader uses; the global fetch matches it. */
export interface ExtensionFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type ExtensionFetch = (
  url: string,
  init?: { readonly headers?: Record<string, string> },
) => Promise<ExtensionFetchResponse>;

export interface NpmExtensionDownloaderOptions {
  readonly registries: readonly NpmRegistryConfig[];
  /** Registry name or URL used when the package scope and ref name neither match. */
  readonly defaultRegistry?: string;
  /** Replaced in tests with a local registry server. */
  readonly fetch?: ExtensionFetch;
  /** Refuse a tarball larger than this many bytes; 64 MiB when omitted. */
  readonly maxTarballBytes?: number;
}

const DEFAULT_MAX_TARBALL_BYTES = 64 * 1024 * 1024;
const TAR_BLOCK = 512;

const defaultFetch: ExtensionFetch = (url, init) => fetch(url, init);

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function authHeaders(auth: NpmRegistryAuth | undefined): Record<string, string> {
  if (auth === undefined) return {};
  if (auth.type === 'bearer') return { Authorization: `Bearer ${auth.token}` };
  const credentials = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
  return { Authorization: `Basic ${credentials}` };
}

function sameOrigin(left: string, right: string): boolean {
  if (!URL.canParse(left) || !URL.canParse(right)) return false;
  return new URL(left).origin === new URL(right).origin;
}

function assertSegment(value: string, label: string): string {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_PATH_UNSAFE',
      `the ${label} "${value}" cannot be used as one directory name`,
    );
  }
  return value;
}

interface ExpectedIntegrity {
  readonly algorithm: 'sha512' | 'sha256';
  readonly digest: string;
}

function parseIntegrity(value: unknown): ExpectedIntegrity {
  if (typeof value !== 'string') {
    throw new ExtensionDownloadError(
      'E_EXTENSION_INTEGRITY_MISSING',
      'the version declares no integrity; refusing to install an unverified tarball',
    );
  }
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_INTEGRITY_MISSING',
      'the version declares no integrity; refusing to install an unverified tarball',
    );
  }
  const tokens = normalized.split(' ');
  const sha512 = tokens.find((token) => token.startsWith('sha512-'));
  if (sha512 !== undefined) return { algorithm: 'sha512', digest: sha512.slice('sha512-'.length) };
  const sha256 = tokens.find((token) => token.startsWith('sha256-'));
  if (sha256 !== undefined) return { algorithm: 'sha256', digest: sha256.slice('sha256-'.length) };
  throw new ExtensionDownloadError(
    'E_EXTENSION_INTEGRITY_MISSING',
    `the declared integrity "${value}" uses no supported sha512 or sha256 digest`,
  );
}

function cString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return (end === -1 ? slice : slice.subarray(0, end)).toString('utf8');
}

function parseOctal(block: Buffer, start: number, length: number): number {
  const text = cString(block, start, length).trim();
  if (text.length === 0) return 0;
  if (!/^[0-7]+$/u.test(text)) {
    throw new ExtensionDownloadError('E_EXTENSION_TARBALL_INVALID', `tar size field "${text}" is not octal`);
  }
  return Number.parseInt(text, 8);
}

function normalizeTarPath(raw: string, directory: boolean): string | null {
  let relative = raw;
  while (relative.startsWith('./')) relative = relative.slice(2);
  if (relative === 'package' || relative === 'package/') return null;
  if (!relative.startsWith('package/')) {
    throw new ExtensionDownloadError('E_EXTENSION_TARBALL_UNSAFE', `tar entry "${raw}" is outside the package/ root`);
  }
  relative = relative.slice('package/'.length);
  if (directory) {
    const parts = relative.split('/');
    while (parts[parts.length - 1] === '') parts.pop();
    relative = parts.join('/');
  }
  const segments = relative.split('/');
  if (
    segments.some(
      (segment) =>
        segment.length === 0 || segment === '.' || segment === '..' || segment.includes('\\') || segment.includes('\0'),
    )
  ) {
    throw new ExtensionDownloadError('E_EXTENSION_TARBALL_UNSAFE', `tar entry "${raw}" has an unsafe path`);
  }
  return directory ? null : segments.join('/');
}

function paxPath(data: Buffer): string | undefined {
  let offset = 0;
  let found: string | undefined;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) {
      throw new ExtensionDownloadError('E_EXTENSION_TARBALL_INVALID', 'a pax header record has no length separator');
    }
    const digits = data.subarray(offset, space).toString('utf8');
    if (!/^\d+$/u.test(digits)) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_TARBALL_INVALID',
        `a pax header record length "${digits}" is not numeric`,
      );
    }
    const length = Number.parseInt(digits, 10);
    const end = offset + length;
    if (length <= space - offset || end > data.length) {
      throw new ExtensionDownloadError('E_EXTENSION_TARBALL_INVALID', 'a pax header record has an invalid length');
    }
    const record = data
      .subarray(space + 1, end)
      .toString('utf8')
      .trimEnd();
    const equals = record.indexOf('=');
    if (equals === -1) {
      throw new ExtensionDownloadError('E_EXTENSION_TARBALL_INVALID', 'a pax header record has no "=" separator');
    }
    if (record.slice(0, equals) === 'path') found = record.slice(equals + 1);
    offset = end;
  }
  return found;
}

interface TarFile {
  readonly path: string;
  readonly data: Buffer;
}

function parseTar(tar: Buffer): readonly TarFile[] {
  const files: TarFile[] = [];
  let offset = 0;
  let pendingPath: string | undefined;
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) return files;
    const size = parseOctal(header, 124, 12);
    const type = String.fromCharCode(header.readUInt8(156));
    const dataStart = offset + TAR_BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new ExtensionDownloadError('E_EXTENSION_TARBALL_INVALID', 'a tar entry extends past the end of the stream');
    }
    const data = tar.subarray(dataStart, dataEnd);
    const rawName = cString(header, 0, 100);
    const prefix = cString(header, 345, 155);
    const headerPath = prefix.length > 0 ? `${prefix}/${rawName}` : rawName;
    offset = dataEnd + ((TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK);
    if (type === 'x') {
      const declared = paxPath(data);
      if (declared !== undefined) pendingPath = declared;
      continue;
    }
    if (type === 'g') continue;
    if (type === '5') {
      normalizeTarPath(pendingPath ?? headerPath, true);
      pendingPath = undefined;
      continue;
    }
    if (type === '0' || type === '\0') {
      const normalized = normalizeTarPath(pendingPath ?? headerPath, false);
      pendingPath = undefined;
      if (normalized !== null) files.push({ path: normalized, data });
      continue;
    }
    throw new ExtensionDownloadError(
      'E_EXTENSION_TARBALL_UNSAFE',
      `tar entry "${headerPath}" has unsupported type "${type}"`,
    );
  }
  if (!tar.subarray(offset).every((byte) => byte === 0)) {
    throw new ExtensionDownloadError('E_EXTENSION_TARBALL_INVALID', 'the tar stream ends inside a header block');
  }
  return files;
}

async function extractPackage(tarball: Buffer, staging: string): Promise<void> {
  let tar: Buffer;
  try {
    tar = gunzipSync(tarball);
  } catch (cause) {
    throw new ExtensionDownloadError('E_EXTENSION_TARBALL_INVALID', 'the tarball is not a readable gzip stream', {
      cause,
    });
  }
  const entries = parseTar(tar);
  if (entries.length === 0) {
    throw new ExtensionDownloadError('E_EXTENSION_TARBALL_INVALID', 'the tarball contains no package files');
  }
  for (const entry of entries) {
    const destination = join(staging, entry.path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, entry.data);
  }
}

function entryField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Creates the root directory when needed and one fresh staging directory inside
 * it. Temporary files never live outside the root, so a failed install can only
 * ever clean itself up.
 */
export async function createStagingDirectory(rootDirectory: string): Promise<string> {
  await mkdir(rootDirectory, { recursive: true });
  return mkdtemp(join(rootDirectory, '.staging-'));
}

/**
 * The default downloader: npm registry packument, integrity check, safe unpack.
 *
 * A tarball is unpacked into a temporary directory under the same root, its
 * `package.json` is checked against the requested name and version, the entry
 * point is resolved inside the package, and only then is the directory renamed
 * into place — so a failed unpack leaves no half-installed version behind.
 */
export class NpmExtensionDownloader implements ExtensionDownloader {
  private readonly registries: readonly NpmRegistryConfig[];
  private readonly fallback: NpmRegistryConfig;
  private readonly fetchImpl: ExtensionFetch;
  private readonly maxTarballBytes: number;

  constructor(options: NpmExtensionDownloaderOptions) {
    const first = options.registries[0];
    if (first === undefined) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_REGISTRY_NOT_FOUND',
        'at least one npm registry must be configured',
      );
    }
    if (options.defaultRegistry === undefined) {
      this.fallback = first;
    } else {
      const chosen = options.registries.find(
        (registry) => registry.url === options.defaultRegistry || registry.name === options.defaultRegistry,
      );
      if (chosen === undefined) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_REGISTRY_NOT_FOUND',
          `the default registry "${options.defaultRegistry}" is not configured`,
        );
      }
      this.fallback = chosen;
    }
    this.registries = options.registries;
    this.fetchImpl = options.fetch ?? defaultFetch;
    this.maxTarballBytes = options.maxTarballBytes ?? DEFAULT_MAX_TARBALL_BYTES;
  }

  private selectRegistry(ref: ExtensionPackageRef, packageName: string): NpmRegistryConfig {
    if (ref.registry !== undefined) {
      const chosen = this.registries.find(
        (registry) => registry.url === ref.registry || registry.name === ref.registry,
      );
      if (chosen === undefined) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_REGISTRY_NOT_FOUND',
          `the registry "${ref.registry}" is not configured`,
        );
      }
      return chosen;
    }
    if (packageName.startsWith('@')) {
      const slash = packageName.indexOf('/');
      if (slash !== -1) {
        const scope = packageName.slice(0, slash);
        const scoped = this.registries.find((registry) => registry.scope === scope);
        if (scoped !== undefined) return scoped;
      }
    }
    return this.fallback;
  }

  private async request(
    url: string,
    headers: Record<string, string>,
    code: ExtensionDownloadErrorCode,
    what: string,
  ): Promise<ExtensionFetchResponse> {
    try {
      return await this.fetchImpl(url, { headers });
    } catch (cause) {
      throw new ExtensionDownloadError(code, `${what} ${url} failed: ${reasonOf(cause)}`, { cause });
    }
  }

  async download(ref: ExtensionPackageRef, options: ExtensionDownloadOptions): Promise<DownloadedExtension> {
    const packageName = ref.packageName ?? ref.slotId;
    const registry = this.selectRegistry(ref, packageName);
    const base = registry.url.replace(/\/+$/u, '');
    const auth = authHeaders(registry.auth);
    const packumentUrl = `${base}/${encodeURIComponent(packageName)}`;
    const packument = await this.request(
      packumentUrl,
      { Accept: 'application/json', ...auth },
      'E_EXTENSION_REGISTRY_FAILED',
      'requesting the packument from',
    );
    if (packument.status === 404) {
      throw new ExtensionDownloadError('E_EXTENSION_PACKAGE_NOT_FOUND', `the registry has no package "${packageName}"`);
    }
    if (!packument.ok) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_REGISTRY_FAILED',
        `the registry answered ${String(packument.status)} for "${packageName}"`,
      );
    }
    let document: unknown;
    try {
      document = await packument.json();
    } catch (cause) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_REGISTRY_FAILED',
        `the packument for "${packageName}" is not JSON`,
        { cause },
      );
    }
    if (typeof document !== 'object' || document === null || Array.isArray(document)) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_REGISTRY_FAILED',
        `the packument for "${packageName}" is not a JSON object`,
      );
    }
    const versions = (document as Record<string, unknown>)['versions'];
    if (typeof versions !== 'object' || versions === null || Array.isArray(versions)) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_VERSION_NOT_FOUND',
        `the packument for "${packageName}" lists no versions`,
      );
    }
    const version = (versions as Record<string, unknown>)[ref.version];
    if (typeof version !== 'object' || version === null || Array.isArray(version)) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_VERSION_NOT_FOUND',
        `"${packageName}" has no version "${ref.version}"`,
      );
    }
    const distValue = (version as Record<string, unknown>)['dist'];
    if (typeof distValue !== 'object' || distValue === null || Array.isArray(distValue)) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_VERSION_NOT_FOUND',
        `"${packageName}@${ref.version}" has no dist metadata`,
      );
    }
    const dist = distValue as Record<string, unknown>;
    const tarball = dist['tarball'];
    if (typeof tarball !== 'string' || tarball.length === 0) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_VERSION_NOT_FOUND',
        `"${packageName}@${ref.version}" has no dist.tarball`,
      );
    }
    const integrity = parseIntegrity(dist['integrity']);

    const tarballHeaders: Record<string, string> = { Accept: '*/*' };
    if (sameOrigin(tarball, registry.url)) Object.assign(tarballHeaders, auth);
    const tarballResponse = await this.request(
      tarball,
      tarballHeaders,
      'E_EXTENSION_TARBALL_FETCH_FAILED',
      'downloading the tarball from',
    );
    if (!tarballResponse.ok) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_TARBALL_FETCH_FAILED',
        `the tarball for "${packageName}@${ref.version}" answered ${String(tarballResponse.status)}`,
      );
    }
    const tarballBytes = Buffer.from(await tarballResponse.arrayBuffer());
    if (tarballBytes.byteLength > this.maxTarballBytes) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_TARBALL_TOO_LARGE',
        `the tarball for "${packageName}@${ref.version}" is ${String(tarballBytes.byteLength)} bytes, above the ${String(this.maxTarballBytes)}-byte limit`,
      );
    }
    const actual = createHash(integrity.algorithm).update(tarballBytes).digest('base64');
    if (actual !== integrity.digest) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_INTEGRITY_MISMATCH',
        `the tarball for "${packageName}@${ref.version}" does not match its declared ${integrity.algorithm} integrity`,
      );
    }

    const slotSegment = assertSegment(ref.slotId, 'slot');
    const versionSegment = assertSegment(ref.version, 'version');
    const staging = await createStagingDirectory(options.rootDirectory);
    try {
      await extractPackage(tarballBytes, staging);
      const manifestPath = join(staging, 'package.json');
      let manifestText: string;
      try {
        manifestText = (await readFile(manifestPath)).toString();
      } catch (cause) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_MANIFEST_INVALID',
          `"${packageName}@${ref.version}" ships no readable package.json`,
          { cause },
        );
      }
      let manifest: unknown;
      try {
        manifest = JSON.parse(manifestText);
      } catch (cause) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_MANIFEST_INVALID',
          `"${packageName}@${ref.version}" has a package.json that is not JSON`,
          { cause },
        );
      }
      if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_MANIFEST_INVALID',
          `"${packageName}@${ref.version}" has a package.json that is not an object`,
        );
      }
      const fields = manifest as Record<string, unknown>;
      if (fields['name'] !== packageName || fields['version'] !== ref.version) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_PACKAGE_MISMATCH',
          `the tarball for "${packageName}@${ref.version}" declares "${String(fields['name'])}@${String(fields['version'])}"`,
        );
      }
      const declared = ref.entry ?? entryField(fields['module']) ?? entryField(fields['main']);
      if (declared === undefined || declared.length === 0) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_ENTRY_MISSING',
          `"${packageName}@${ref.version}" declares no entry point; pass entry or set module/main`,
        );
      }
      const root = resolve(staging);
      const rootPrefix = `${root}${sep}`;
      const entryAbsolute = resolve(root, declared);
      if (!entryAbsolute.startsWith(rootPrefix)) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_ENTRY_OUTSIDE',
          `the entry "${declared}" of "${packageName}@${ref.version}" resolves outside the package`,
        );
      }
      try {
        const info = await stat(entryAbsolute);
        if (!info.isFile()) throw new Error('the entry is not a file');
      } catch (cause) {
        throw new ExtensionDownloadError(
          'E_EXTENSION_ENTRY_MISSING',
          `the entry "${declared}" of "${packageName}@${ref.version}" does not exist`,
          { cause },
        );
      }
      const entryRelative = entryAbsolute.slice(rootPrefix.length);
      const target = join(options.rootDirectory, slotSegment, versionSegment);
      await mkdir(dirname(target), { recursive: true });
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
      return {
        slotId: ref.slotId,
        version: ref.version,
        packageName,
        directory: target,
        entry: join(target, entryRelative),
      };
    } catch (error) {
      await rm(staging, { recursive: true });
      throw error;
    }
  }

  async remove(directory: string): Promise<void> {
    await rm(directory, { recursive: true, force: true });
  }
}

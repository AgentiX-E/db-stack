/**
 * Real npm tarballs for the extension-lifecycle suites.
 *
 * The lifecycle manager installs from an npm packument over HTTP, verifies the
 * tarball's integrity and unpacks it. A fixture laid out as a directory would
 * skip every one of those steps, so each release here is a real gzipped tar with
 * a `package/` root, a `package.json` the downloader checks, and an entry module
 * whose lifecycle hooks record what ran and release the resources they opened.
 *
 * Every release writes one JSON line per hook to `EXTENSION_LIFECYCLE_TRACE`:
 * the node (`EXTENSION_NODE_ID`) says which process ran it, the version says
 * which build, and `event` names the hook or the resource release. The suites
 * read that file back to assert order, ownership and cleanup across processes.
 *
 * @module e2e/harness/extension-lifecycle-fixtures
 */

import { gzipSync } from 'node:zlib';

const PACKAGE_NAME = '@acme/billing-ext';

/** Behaviour flags a release may carry; everything else is the happy path. */
const RELEASES = [
  { version: '1.0.0', failLoad: false, failActivate: false },
  { version: '2.0.0', failLoad: false, failActivate: false },
  { version: '2.1.0', failLoad: false, failActivate: false },
  { version: '3.0.0', failLoad: true, failActivate: false },
  { version: '4.0.0', failLoad: false, failActivate: true },
];

/** The source of one release's entry module. CommonJS: `require` is the only loader it needs. */
function entrySource(release) {
  return `'use strict';
const fs = require('node:fs');
const VERSION = ${JSON.stringify(release.version)};
const BEHAVIOUR = ${JSON.stringify({ failLoad: release.failLoad, failActivate: release.failActivate })};

function trace(event, extra) {
  const file = process.env.EXTENSION_LIFECYCLE_TRACE;
  if (!file) return;
  const record = {
    node: process.env.EXTENSION_NODE_ID ?? null,
    version: VERSION,
    event,
    ...(extra ?? {}),
  };
  fs.appendFileSync(file, JSON.stringify(record) + '\\n');
}

function hold(scope, name, kind, event) {
  scope.resources.register({
    name,
    kind,
    release: () => trace(event, { resource: name }),
  });
}

exports.beforeLoad = (context, scope) => {
  trace('beforeLoad', { slot: scope.slotId, phase: scope.phase });
  hold(scope, 'standby-pool', 'pool', 'release:standby-pool');
};

exports.load = (context, scope) => {
  trace('load', { slot: scope.slotId, phase: scope.phase });
  if (BEHAVIOUR.failLoad) throw new Error('billing storage schema is not supported by ' + VERSION);
  return { version: VERSION, slot: scope.slotId };
};

exports.afterLoad = (context, scope, loaded) => {
  trace('afterLoad', { loaded: loaded ? loaded.version : null });
};

exports.beforeStart = (context, scope) => {
  trace('beforeStart', { slot: scope.slotId, phase: scope.phase });
  hold(scope, 'serving-timer', 'timer', 'release:serving-timer');
};

exports.activate = (context) => {
  trace('activate');
  if (BEHAVIOUR.failActivate) throw new Error('billing engine refused to activate ' + VERSION);
  return { version: VERSION, node: process.env.EXTENSION_NODE_ID ?? null };
};

exports.afterStart = (context, scope, activation) => {
  trace('afterStart', { activated: activation ? activation.version : null });
};

exports.beforeStop = (context, scope) => {
  trace('beforeStop', { slot: scope.slotId, phase: scope.phase });
};

exports.deactivate = (context, activation) => {
  trace('deactivate', { activated: activation ? activation.version : null });
};

exports.afterStop = (context, scope) => {
  trace('afterStop', { slot: scope.slotId, phase: scope.phase });
};

exports.beforeUnload = (context, scope) => {
  trace('beforeUnload', { slot: scope.slotId, phase: scope.phase });
};

exports.unload = (context, scope) => {
  trace('unload', { slot: scope.slotId, phase: scope.phase });
};

exports.afterUnload = (context, scope) => {
  trace('afterUnload', { slot: scope.slotId, phase: scope.phase });
};
`;
}

/** One 512-byte ustar header for a regular file. */
function tarHeader(name, size) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, 'utf8');
  block.write('0000644\0', 100, 8, 'ascii');
  block.write('0000000\0', 108, 8, 'ascii');
  block.write('0000000\0', 116, 8, 'ascii');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  block.write('00000000000\0', 136, 12, 'ascii');
  block.fill(0x20, 148, 156);
  block.write('0', 156, 1, 'ascii');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

/** Build one npm tarball: files under `package/`, padded and gzipped like `npm pack`. */
function tarball(files) {
  const parts = [];
  for (const [path, text] of files) {
    const data = Buffer.from(text, 'utf8');
    parts.push(tarHeader(`package/${path}`, data.length));
    parts.push(data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding > 0) parts.push(Buffer.alloc(padding));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

/** The package.json one release ships. `main` is the entry the downloader reads. */
function manifestOf(release) {
  return JSON.stringify(
    {
      name: PACKAGE_NAME,
      version: release.version,
      description: 'Billing lifecycle fixture for the extension suites',
      main: 'index.js',
    },
    null,
    2,
  );
}

/**
 * Every release as an npm tarball plus the packument that points at them.
 *
 * The registry stub serves `tarball` bytes and computes `integrity` from those
 * same bytes, so the downloader's check compares against what the registry
 * actually shipped rather than against a number written by hand.
 *
 * @param {(version: string) => string} tarballUrl
 * @param {(tarball: Buffer, version: string) => string} integrityOf
 */
export function buildExtensionReleases(tarballUrl, integrityOf) {
  const releases = new Map();
  const versions = {};
  for (const release of RELEASES) {
    const bytes = tarball([
      ['package.json', manifestOf(release)],
      ['index.js', entrySource(release)],
    ]);
    const url = tarballUrl(release.version);
    releases.set(release.version, { version: release.version, bytes, url, integrity: integrityOf(bytes) });
    versions[release.version] = {
      name: PACKAGE_NAME,
      version: release.version,
      main: 'index.js',
      dist: { tarball: url, integrity: releases.get(release.version).integrity },
    };
  }
  return {
    name: PACKAGE_NAME,
    releases,
    packument: { name: PACKAGE_NAME, 'dist-tags': { latest: '1.0.0' }, versions },
  };
}

export const EXTENSION_PACKAGE_NAME = PACKAGE_NAME;
export const EXTENSION_RELEASE_VERSIONS = RELEASES.map((release) => release.version);

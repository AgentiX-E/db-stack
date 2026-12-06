/**
 * The dependency reader, over manifests rather than over the live package.
 *
 * The endpoint's whole value is that it shows what the build declares; these
 * cases pin the four shapes a manifest can have — runtime only, peers without
 * metadata, optional peers, and a dependency with no note — plus the default
 * that reads this package's real manifest.
 */

import { describe, expect, it } from 'vitest';
import { describeManifest, manifestDependencies } from '../server/dependencies.js';

describe('reading a manifest', () => {
  it('reports runtime dependencies as required', () => {
    expect(describeManifest({ dependencies: { pino: '^9.0.0' } })).toEqual([
      { name: 'pino', kind: 'runtime', required: true, purpose: 'Structured logging' },
    ]);
  });

  it('treats a peer without metadata as required, and an optional peer as not', () => {
    expect(
      describeManifest({
        peerDependencies: { alpha: '1', beta: '2' },
        peerDependenciesMeta: { beta: { optional: true } },
      }),
    ).toEqual([
      { name: 'alpha', kind: 'peer', required: true, purpose: null },
      { name: 'beta', kind: 'optional', required: false, purpose: null },
    ]);
  });

  it('marks an unannotated dependency with a null purpose instead of hiding it', () => {
    const rows = describeManifest({ dependencies: { 'some-new-store': '1.0.0' } });
    expect(rows).toEqual([{ name: 'some-new-store', kind: 'runtime', required: true, purpose: null }]);
  });

  it('returns nothing for a manifest that declares nothing', () => {
    expect(describeManifest({})).toEqual([]);
  });

  it('sorts by name so two runs of the endpoint are comparable', () => {
    const rows = describeManifest({ dependencies: { zeta: '1', alpha: '1' }, peerDependencies: { middle: '1' } });
    expect(rows.map((row) => row.name)).toEqual(['alpha', 'middle', 'zeta']);
  });

  it('reads this package’s own manifest, and annotates every dependency it declares', () => {
    const rows = manifestDependencies();
    expect(rows.length).toBeGreaterThan(0);
    // An notated-only assertion would pass vacuously on an empty list; this one
    // fails when the manifest grows a dependency nobody described.
    expect(rows.filter((row) => row.purpose === null)).toEqual([]);
  });
});

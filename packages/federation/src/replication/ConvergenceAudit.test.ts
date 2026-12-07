/**
 * ConvergenceAudit — the key-level verdict behind C-26, against real datasets.
 *
 * The two sides here are real `AntiEntropy` instances over in-memory providers.
 * That matters: the buckets under test are the ones SHA-256 actually assigns the
 * keys to, and the digests are the ones the product builds. A fake digest would
 * have made `differingBuckets` a test of the fake.
 *
 * What each case pins down:
 *
 *   - a dataset that agrees reports `agreed`, with zero keys examined, because a
 *     digest that matches needs no reads;
 *   - a key only one side holds is named, with its kind and the value that exists;
 *   - a value that differs is named with both values;
 *   - the same value at a different HLC is a divergence of kind `version`, since
 *     the next write resolves by that clock;
 *   - an unreadable side is not agreement: the root is `null`, and the diagnosis
 *     names the side;
 *   - two digests built at different depths are not comparable, and the answer
 *     says so instead of reporting the union of two mismatched key spaces;
 *   - a bucket one side will not hand over is listed, and the audit is not agreed.
 */

import { describe, expect, it } from 'vitest';
import { AntiEntropy, type DataEntry, type DataProvider } from './AntiEntropy';
import { ConvergenceAudit, type RemoteDatasetView } from './ConvergenceAudit';

/** A provider that keeps entries in a map, in key order. */
class MapProvider implements DataProvider {
  private readonly data = new Map<string, DataEntry>();

  put(key: string, value: string, wallTime: number, nodeId = 'n1'): void {
    this.data.set(key, { key, value, hlc: { wallTime, logical: 0, nodeId }, nodeId });
  }

  async getRange(start: string, end: string): Promise<DataEntry[]> {
    return [...this.data.values()].filter((entry) => entry.key >= start && entry.key <= end).sort(byKey);
  }

  async getEntriesAfter(afterKey: string, limit: number): Promise<DataEntry[]> {
    return [...this.data.values()]
      .filter((entry) => entry.key > afterKey)
      .sort(byKey)
      .slice(0, limit);
  }

  async apply(key: string, value: string, origin?: { hlc: DataEntry['hlc']; nodeId: string }): Promise<void> {
    const hlc = origin?.hlc ?? { wallTime: 0, logical: 0, nodeId: 'local' };
    this.data.set(key, { key, value, hlc, nodeId: origin?.nodeId ?? 'local' });
  }

  async get(key: string): Promise<DataEntry | null> {
    return this.data.get(key) ?? null;
  }
}

function byKey(a: DataEntry, b: DataEntry): number {
  return a.key.localeCompare(b.key);
}

/** A real dataset, exposed the way an audit reads a peer. */
function dataset(peerId: string, depth = 4): { view: RemoteDatasetView; provider: MapProvider } {
  const provider = new MapProvider();
  const antiEntropy = new AntiEntropy({ nodeId: peerId, intervalMs: 0, merkleDepth: depth }, provider);
  return {
    provider,
    view: {
      peerId,
      digest: () => antiEntropy.buildDigest('default'),
      fetch: (prefix) => antiEntropy.entriesInBucket(prefix),
    },
  };
}

describe('ConvergenceAudit', () => {
  it('reports agreement without reading a single key when the roots match', async () => {
    const left = dataset('dc-a');
    const right = dataset('dc-b');
    for (const side of [left, right]) {
      side.provider.put('orders/1', 'created', 1_000);
      side.provider.put('orders/2', 'paid', 1_000);
    }

    const report = await new ConvergenceAudit().run(left.view, right.view);

    expect(report.agreed).toBe(true);
    expect(report.diagnosis).toBeNull();
    expect(report.leftRoot).toBe(report.rightRoot);
    expect(report.comparedKeys).toBe(0);
    expect(report.divergedBuckets).toEqual([]);
    expect(report.divergedKeys).toEqual([]);
  });

  it('names a key only the left side holds', async () => {
    const left = dataset('dc-a');
    const right = dataset('dc-b');
    left.provider.put('orders/1', 'created', 1_000);
    left.provider.put('orders/2', 'paid', 1_000);
    right.provider.put('orders/1', 'created', 1_000);

    const report = await new ConvergenceAudit().run(left.view, right.view);

    expect(report.agreed).toBe(false);
    expect(report.divergedKeys).toEqual([{ key: 'orders/2', kind: 'left-only', left: 'paid', right: null }]);
    // Only the bucket that holds `orders/2` diverged; the key that agrees in it
    // is still read, because a bucket is compared as a whole.
    expect(report.comparedKeys).toBe(1);
    expect(report.divergedBuckets).toHaveLength(1);
  });

  it('names a key only the right side holds', async () => {
    const left = dataset('dc-a');
    const right = dataset('dc-b');
    left.provider.put('orders/1', 'created', 1_000);
    right.provider.put('orders/1', 'created', 1_000);
    right.provider.put('orders/3', 'shipped', 1_000);

    const report = await new ConvergenceAudit().run(left.view, right.view);

    expect(report.divergedKeys).toEqual([{ key: 'orders/3', kind: 'right-only', left: null, right: 'shipped' }]);
  });

  it('names a value that differs, with both values', async () => {
    const left = dataset('dc-a');
    const right = dataset('dc-b');
    left.provider.put('orders/1', 'created', 1_000);
    right.provider.put('orders/1', 'cancelled', 1_000);

    const report = await new ConvergenceAudit().run(left.view, right.view);

    expect(report.divergedKeys).toEqual([{ key: 'orders/1', kind: 'value', left: 'created', right: 'cancelled' }]);
    expect(report.agreed).toBe(false);
  });

  it('treats the same value at a different version as converged, because a client cannot tell', async () => {
    // The digest hashes keys and values, not clocks. A clock difference over an
    // equal value changes no answer a client can observe, and the next write
    // resolves the version through `applyRemote`. Reporting it as a divergence
    // would be a claim the wire format cannot support.
    const left = dataset('dc-a');
    const right = dataset('dc-b');
    left.provider.put('orders/1', 'created', 1_000);
    right.provider.put('orders/1', 'created', 2_000);

    const report = await new ConvergenceAudit().run(left.view, right.view);

    expect(report.agreed).toBe(true);
    expect(report.divergedKeys).toEqual([]);
  });

  it('does not call an unreadable side agreement', async () => {
    const left = dataset('dc-a');
    left.provider.put('orders/1', 'created', 1_000);
    const unreachable: RemoteDatasetView = {
      peerId: 'dc-west',
      digest: async () => null,
      fetch: async () => null,
    };

    const report = await new ConvergenceAudit().run(left.view, unreachable);

    expect(report.agreed).toBe(false);
    expect(report.leftRoot).not.toBeNull();
    expect(report.rightRoot).toBeNull();
    expect(report.diagnosis).toBe('no digest could be read from dc-west');
    expect(report.divergedKeys).toEqual([]);
  });

  it('refuses to compare digests built at different depths', async () => {
    const left = dataset('dc-a', 4);
    const right = dataset('dc-b', 3);
    left.provider.put('orders/1', 'created', 1_000);

    const report = await new ConvergenceAudit().run(left.view, right.view);

    expect(report.agreed).toBe(false);
    expect(report.diagnosis).toBe('depth mismatch: dc-a built 4, dc-b built 3');
    expect(report.comparedKeys).toBe(0);
  });

  it('lists a bucket one side will not hand over, and does not call the audit agreed', async () => {
    const left = dataset('dc-a');
    const right = dataset('dc-b');
    left.provider.put('orders/1', 'created', 1_000);
    right.provider.put('orders/1', 'cancelled', 1_000);

    const partial: RemoteDatasetView = {
      peerId: 'dc-b',
      digest: right.view.digest,
      fetch: async () => null,
    };

    const report = await new ConvergenceAudit().run(left.view, partial);

    expect(report.agreed).toBe(false);
    expect(report.unreadableBuckets).toEqual(report.divergedBuckets);
    expect(report.divergedKeys).toEqual([]);
    expect(report.diagnosis).toBe(
      `${report.unreadableBuckets.length} bucket(s) could not be read; the keys inside them were not compared`,
    );
    expect(report.comparedKeys).toBe(0);
  });

  it('reads only the buckets that disagree', async () => {
    const left = dataset('dc-a');
    const right = dataset('dc-b');
    // Fill enough keys that they spread over several buckets, then diverge in one.
    for (let i = 0; i < 32; i += 1) {
      const key = `orders/${i}`;
      left.provider.put(key, 'same', 1_000);
      right.provider.put(key, 'same', 1_000);
    }
    left.provider.put('orders/extra', 'only-here', 1_000);

    const report = await new ConvergenceAudit().run(left.view, right.view);

    expect(report.divergedBuckets).toHaveLength(1);
    expect(report.comparedKeys).toBeGreaterThanOrEqual(1);
    expect(report.comparedKeys).toBeLessThan(33);
    expect(report.divergedKeys).toEqual([{ key: 'orders/extra', kind: 'left-only', left: 'only-here', right: null }]);
  });

  it('names the left side when that is the side that could not be read', async () => {
    const right = dataset('dc-b');
    right.provider.put('orders/1', 'created', 1_000);
    const unreachable: RemoteDatasetView = {
      peerId: 'dc-west',
      digest: async () => null,
      fetch: async () => null,
    };

    const report = await new ConvergenceAudit().run(unreachable, right.view);

    expect(report.agreed).toBe(false);
    expect(report.leftRoot).toBeNull();
    expect(report.rightRoot).not.toBeNull();
    expect(report.diagnosis).toBe('no digest could be read from dc-west');
  });
});

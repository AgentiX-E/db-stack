/**
 * AntiEntropy — order-insensitive digests.
 *
 * The production data provider returns entries in Map insertion order, so two
 * replicas that received the same facts in a different order must still agree.
 * These tests seed the same {key, value} set into two providers in opposite
 * orders and use a provider that deliberately does NOT sort in getRange(), so
 * the bug is exercised rather than hidden by the fixture.
 */

import { describe, it, expect } from 'vitest';
import { AntiEntropy, type DataEntry, type DataProvider, type ApplyOrigin } from './AntiEntropy';

/** Provider that hands back entries in insertion order, as production does. */
class InsertionOrderDataProvider implements DataProvider {
  private readonly data: DataEntry[] = [];

  seed(entries: DataEntry[]): void {
    for (const entry of entries) this.data.push(entry);
  }

  async getRange(_start: string, _end: string): Promise<DataEntry[]> {
    // No sort: insertion order is exactly the case that must be handled.
    return [...this.data];
  }

  async getEntriesAfter(afterKey: string, limit: number): Promise<DataEntry[]> {
    return this.data.filter((entry) => entry.key > afterKey).slice(0, limit);
  }

  async apply(key: string, value: string, origin?: ApplyOrigin): Promise<void> {
    const existing = this.data.find((entry) => entry.key === key);
    if (existing) {
      existing.value = value;
      if (origin) {
        existing.hlc = origin.hlc;
        existing.nodeId = origin.nodeId;
      }
      return;
    }
    this.data.push({
      key,
      value,
      hlc: origin?.hlc ?? { wallTime: 1, logical: 0, nodeId: origin?.nodeId ?? 'n1' },
      nodeId: origin?.nodeId ?? 'n1',
    });
  }

  async get(key: string): Promise<DataEntry | null> {
    return this.data.find((entry) => entry.key === key) ?? null;
  }
}

const entry = (key: string): DataEntry => ({
  key,
  value: `v-${key}`,
  hlc: { wallTime: 1, logical: 0, nodeId: 'n1' },
  nodeId: 'n1',
});

// Keys chosen so that several of them share a bucket at depth 3: bucket '000'
// holds d/j/n/p/s/u and bucket '101' holds h/l/y. Reversing the order therefore
// changes the order entries are hashed inside a non-empty bucket.
const KEYS = ['d', 'j', 'n', 'p', 's', 'u', 'h', 'l', 'y'];

function makeInstance(nodeId: string, order: DataEntry[]): AntiEntropy {
  const provider = new InsertionOrderDataProvider();
  provider.seed(order);
  return new AntiEntropy({ nodeId, intervalMs: 60_000, merkleDepth: 3 }, provider);
}

function makeOppositePair(): { a: AntiEntropy; b: AntiEntropy } {
  const forward = KEYS.map(entry);
  return {
    a: makeInstance('n1', forward),
    b: makeInstance('n2', [...forward].reverse()),
  };
}

describe('AntiEntropy — digest is independent of insertion order', () => {
  it('gives the same digest root to identical facts inserted in opposite order', async () => {
    const { a, b } = makeOppositePair();

    expect((await a.buildDigest()).root).toBe((await b.buildDigest()).root);
  });

  it('reports no divergence in either direction for identical facts in opposite order', async () => {
    const { a, b } = makeOppositePair();
    const digestA = await a.buildDigest();
    const digestB = await b.buildDigest();

    expect(a.diff(digestA, digestB)).toEqual({ push: [], want: [] });
    expect(b.diff(digestB, digestA)).toEqual({ push: [], want: [] });
  });

  it('keeps digest root equal to buildMerkleTree().hash in both insertion orders', async () => {
    const { a, b } = makeOppositePair();

    expect((await a.buildDigest()).root).toBe((await a.buildMerkleTree()).hash);
    expect((await b.buildDigest()).root).toBe((await b.buildMerkleTree()).hash);
  });
});

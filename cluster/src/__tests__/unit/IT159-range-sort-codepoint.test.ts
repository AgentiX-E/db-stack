/**
 * IT-159 — range boundaries must be sorted with the same comparison the
 * lookup uses, or the binary search silently routes keys to the wrong shard.
 *
 * Contract (ShardStrategy.ts): "All strategies are deterministic and
 * replayable" and getShardForKey is a "Binary search for the range containing
 * key" over ranges whose start is inclusive and end is exclusive. The lookup
 * compares with JS code-point operators (< / >=), so the sort must as well;
 * localeCompare orders mixed-case keys differently and breaks the search.
 */

import { describe, it, expect } from 'vitest';
import { RangeShardStrategy } from '../../shard/ShardStrategy';

describe('IT-159: range sort matches lookup comparison', () => {
  it('routes a mixed-case key to the shard whose code-point range contains it', async () => {
    const strategy = new RangeShardStrategy([
      { shardId: 'A', rangeStart: 'a', rangeEnd: 'z' },
      { shardId: 'B', rangeStart: 'B', rangeEnd: 'a' },
    ]);

    // By code point: 'B' <= 'C' < 'a', so 'C' belongs to shard B.
    const result = await strategy.getShardForKey('C', 2);
    expect(result.success).toBe(true);
    expect(result.data).toBe('B');
  });

  it('CONTROL: lowercase ranges still route correctly', async () => {
    const strategy = new RangeShardStrategy([
      { shardId: 'A', rangeStart: 'a', rangeEnd: 'm' },
      { shardId: 'B', rangeStart: 'm', rangeEnd: 'z' },
    ]);
    expect((await strategy.getShardForKey('c', 2)).data).toBe('A');
    expect((await strategy.getShardForKey('t', 2)).data).toBe('B');
  });
});

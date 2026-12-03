/**
 * IT-158 — custom-resolver selection is independent of registration order.
 *
 * docs/api-reference.md:1141-1143: "Custom-resolver selection is deterministic
 * and independent of registration order. An exact table match wins first ...
 * If no table matches, the longest matching key prefix wins."
 *
 * findCustomResolver() returned the first tableName match in map order, so two
 * table predicates that both matched one key (`user` and `user:1` for
 * `user:1:2`) resolved differently depending on which was registered first.
 * Like prefix selection, table selection must choose deterministically.
 */

import { describe, it, expect } from 'vitest';
import { ConflictResolver, type ConflictValue, type CustomResolver } from '../ConflictResolver';

function cv(key: string, value: string, nodeId: string): ConflictValue {
  const wt = BigInt(1000);
  return {
    key,
    value,
    nodeId,
    hlc: {
      wallTime: wt,
      logical: 0,
      nodeId,
      compare: (other: { wallTime: bigint; logical: number; nodeId: string }) => {
        if (wt !== other.wallTime) return wt > other.wallTime ? 1 : -1;
        if (0 !== other.logical) return 0 > other.logical ? 1 : -1;
        return nodeId > other.nodeId ? 1 : nodeId < other.nodeId ? -1 : 0;
      },
      serialize: () => `1000:0:${nodeId}`,
      deserialize: () => {
        throw new Error('not used');
      },
    },
  };
}

const resolverA: CustomResolver = async () => ({
  resolvedValue: 'A',
  strategyUsed: 'custom',
  loserNodeIds: [],
  merged: true,
});
const resolverB: CustomResolver = async () => ({
  resolvedValue: 'B',
  strategyUsed: 'custom',
  loserNodeIds: [],
  merged: true,
});

async function resolvedValueFor(order: 'broad-first' | 'narrow-first'): Promise<string> {
  const r = new ConflictResolver('n1');
  if (order === 'broad-first') {
    r.registerCustomResolver({ tableName: 'user' }, resolverA);
    r.registerCustomResolver({ tableName: 'user:1' }, resolverB);
  } else {
    r.registerCustomResolver({ tableName: 'user:1' }, resolverB);
    r.registerCustomResolver({ tableName: 'user' }, resolverA);
  }
  const result = await r.resolve('user:1:2', cv('user:1:2', 'local', 'n1'), cv('user:1:2', 'remote', 'n2'));
  return result.resolvedValue as string;
}

describe('IT-158: custom table-resolver selection is registration-order independent', () => {
  it('selects the same resolver regardless of registration order', async () => {
    const broadFirst = await resolvedValueFor('broad-first');
    const narrowFirst = await resolvedValueFor('narrow-first');
    expect(broadFirst).toBe(narrowFirst);
  });

  it('selects the most specific table match', async () => {
    // `user:1` is the more specific token matching `user:1:2`, so it wins in
    // both registration orders.
    expect(await resolvedValueFor('broad-first')).toBe('B');
    expect(await resolvedValueFor('narrow-first')).toBe('B');
  });
});

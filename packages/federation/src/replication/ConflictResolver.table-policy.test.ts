/**
 * ConflictResolver — explicit per-table strategy policy.
 *
 * F-12 asked for a per-table selection policy with LWW documented as the
 * default rather than a fall-through. These cases pin the selection order
 * (custom resolver → longest matching table policy → caller's explicit
 * strategy → DEFAULT_CONFLICT_STRATEGY), the table-name boundary, longest-match
 * determinism, the refusals, and that `resolve()` applies the selected policy.
 */

import { describe, it, expect } from 'vitest';
import {
  BUILTIN_CONFLICT_STRATEGIES,
  ConflictResolver,
  DEFAULT_CONFLICT_STRATEGY,
  type ConflictResult,
  type ConflictValue,
} from './ConflictResolver';
import { makeHLC } from '../hlc/HLC';

function value(nodeId: string, wallTime: number, payload: string): ConflictValue {
  return {
    key: 'k',
    value: payload,
    hlc: makeHLC(BigInt(wallTime), 0, nodeId),
    nodeId,
  };
}

const COUNTER_LOCAL = value('node-a', 100, JSON.stringify({ p: { 'node-a': 5 }, n: {} }));
const COUNTER_REMOTE = value('node-b', 200, JSON.stringify({ p: { 'node-b': 3 }, n: {} }));

describe('ConflictResolver — documented default and explicit selection', () => {
  it('selects LWW as the documented default with its source named', async () => {
    const resolver = new ConflictResolver('local');
    expect(DEFAULT_CONFLICT_STRATEGY).toBe('lww');
    expect(BUILTIN_CONFLICT_STRATEGIES).toEqual(['lww', 'crdt-counter', 'crdt-set', 'crdt-map']);

    expect(resolver.selectStrategy('orders:1')).toEqual({ strategy: 'lww', source: 'default' });
    const result = await resolver.resolve('orders:1', value('node-a', 100, 'old'), value('node-b', 200, 'new'));
    expect(result.strategyUsed).toBe('lww');
    expect(result.resolvedValue).toBe('new');
  });

  it('uses an explicit caller strategy when no table policy names the key', async () => {
    const resolver = new ConflictResolver('local');
    expect(resolver.selectStrategy('counters:1', 'crdt-counter')).toEqual({
      strategy: 'crdt-counter',
      source: 'explicit',
    });

    const result = await resolver.resolve('counters:1', COUNTER_LOCAL, COUNTER_REMOTE, 'crdt-counter');
    expect(result.strategyUsed).toBe('crdt-counter');
    expect(JSON.parse(result.resolvedValue)).toEqual({ p: { 'node-a': 5, 'node-b': 3 }, n: {} });
  });
});

describe('ConflictResolver — per-table selection policy', () => {
  it('applies a table policy to colon and slash keys without a caller strategy', async () => {
    const resolver = new ConflictResolver('local');
    resolver.setTableStrategy('counters', 'crdt-counter');
    expect(resolver.getTableStrategy('counters')).toBe('crdt-counter');

    for (const key of ['counters:1', 'counters/2', 'counters']) {
      expect(resolver.selectStrategy(key), key).toEqual({
        strategy: 'crdt-counter',
        source: 'table',
        table: 'counters',
      });
    }

    const result = await resolver.resolve('counters:1', COUNTER_LOCAL, COUNTER_REMOTE);
    expect(result.strategyUsed).toBe('crdt-counter');
    expect(JSON.parse(result.resolvedValue).p).toEqual({ 'node-a': 5, 'node-b': 3 });
  });

  it('does not let a table policy capture a longer table sharing its prefix', () => {
    const resolver = new ConflictResolver('local');
    resolver.setTableStrategy('user', 'crdt-counter');

    expect(resolver.selectStrategy('users_archive:1')).toEqual({ strategy: 'lww', source: 'default' });
    expect(resolver.selectStrategy('user:1').source).toBe('table');
  });

  it('picks the longest matching table policy regardless of registration order', () => {
    const first = new ConflictResolver('local');
    first.setTableStrategy('orders', 'crdt-set');
    first.setTableStrategy('orders:eu', 'crdt-map');

    const second = new ConflictResolver('local');
    second.setTableStrategy('orders:eu', 'crdt-map');
    second.setTableStrategy('orders', 'crdt-set');

    for (const resolver of [first, second]) {
      expect(resolver.selectStrategy('orders:eu:7')).toEqual({
        strategy: 'crdt-map',
        source: 'table',
        table: 'orders:eu',
      });
      expect(resolver.selectStrategy('orders:us:7')).toEqual({
        strategy: 'crdt-set',
        source: 'table',
        table: 'orders',
      });
    }
  });

  it('prefers the table policy over the caller fallback and keeps custom resolvers first', async () => {
    const resolver = new ConflictResolver('local');
    resolver.setTableStrategy('counters', 'crdt-counter');
    resolver.registerCustomResolver({ keyPrefix: 'counters:reset' }, async (): Promise<ConflictResult> => ({
      resolvedValue: 'reset-wins',
      strategyUsed: 'custom',
      loserNodeIds: [],
      merged: false,
    }));

    expect(resolver.selectStrategy('counters:1', 'lww')).toEqual({
      strategy: 'crdt-counter',
      source: 'table',
      table: 'counters',
    });
    const tableResolved = await resolver.resolve('counters:1', COUNTER_LOCAL, COUNTER_REMOTE, 'lww');
    expect(tableResolved.strategyUsed).toBe('crdt-counter');

    const customResolved = await resolver.resolve('counters:reset:1', COUNTER_LOCAL, COUNTER_REMOTE, 'lww');
    expect(customResolved.resolvedValue).toBe('reset-wins');
    expect(customResolved.strategyUsed).toBe('custom');
  });

  it('unset restores the documented default and leaves other tables alone', () => {
    const resolver = new ConflictResolver('local');
    resolver.setTableStrategy('orders', 'crdt-set');
    resolver.setTableStrategy('counters', 'crdt-counter');

    resolver.unsetTableStrategy('orders');
    expect(resolver.getTableStrategy('orders')).toBeUndefined();
    expect(resolver.selectStrategy('orders:1')).toEqual({ strategy: 'lww', source: 'default' });
    expect(resolver.selectStrategy('counters:1')).toEqual({
      strategy: 'crdt-counter',
      source: 'table',
      table: 'counters',
    });
  });

  it('refuses an empty table, custom, and unknown strategies by name', () => {
    const resolver = new ConflictResolver('local');

    expect(() => resolver.setTableStrategy('', 'lww')).toThrow('table name must be a non-empty string');
    expect(() => resolver.setTableStrategy('orders', 'custom' as never)).toThrow(
      'table "orders" cannot select "custom": register a resolver with registerCustomResolver instead',
    );
    expect(() => resolver.setTableStrategy('orders', 'majority' as never)).toThrow(
      'unknown conflict strategy "majority" for table "orders"',
    );
    expect(resolver.getTableStrategy('orders')).toBeUndefined();
  });
});

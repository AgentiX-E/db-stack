/**
 * IT-310 — the admission guard (issue #15, ask 2).
 *
 * `QuotaTree` is registry-free by design: it knows limits, not tenants. That is
 * right for a pure governance primitive and leaves one question to every caller
 * — may this root scope run work at all? A suspended tenant and a tenant that
 * never existed were both admitted as long as their limits (or no declaration at
 * all) allowed it.
 *
 * `admissionGuard` is an optional host-injected port consulted once per
 * `admit()` with the root segment, before any limits are read. Absent, behaviour
 * is unchanged.
 */
import { describe, it, expect } from 'vitest';
import { QuotaTree } from '../impl/QuotaTree.js';
import type { QuotaLimits } from '../interfaces/types.js';

const limits = (concurrency: number, rows = 100, bytes = 1_000): QuotaLimits => ({
  concurrency,
  rows,
  bytes,
});

describe('IT-310.4 — an admission guard decides the root scope first', () => {
  it('is consulted once per admit with the root segment of a nested scope', async () => {
    const seen: string[] = [];
    const tree = new QuotaTree({
      admissionGuard: (root) => {
        seen.push(root);
        return { admitted: true };
      },
    });
    await tree.set('acme', limits(2));
    const decision = tree.admit('acme/reporting/daily', { rows: 1, bytes: 1 });
    expect(decision.admitted).toBe(true);
    expect(seen).toEqual(['acme']);
    if (decision.admitted) decision.release();
  });

  it('refuses a suspended tenant with the guard reason, leaving counters untouched', async () => {
    const suspended = new Set(['acme']);
    const tree = new QuotaTree({
      admissionGuard: (root) =>
        suspended.has(root) ? { admitted: false, reason: 'E_TENANT_SUSPENDED' } : { admitted: true },
    });
    await tree.set('acme', limits(4));
    await tree.set('other', limits(4));

    expect(tree.admit('acme/reporting', { rows: 1, bytes: 1 })).toEqual({
      admitted: false,
      reason: 'E_TENANT_SUSPENDED',
    });
    expect(tree.inFlight('acme')).toBe(0);

    const allowed = tree.admit('other/reporting', { rows: 1, bytes: 1 });
    expect(allowed.admitted).toBe(true);
    if (allowed.admitted) allowed.release();
  });

  it('refuses before limits are read, even when the root scope declares nothing', () => {
    let calls = 0;
    const tree = new QuotaTree({
      admissionGuard: () => {
        calls += 1;
        return { admitted: false, reason: 'E_TENANT_ARCHIVED' };
      },
    });
    // No declaration at all: without the guard this was UNLIMITED / admitted.
    expect(tree.admit('archived', { rows: 1, bytes: 1 })).toEqual({
      admitted: false,
      reason: 'E_TENANT_ARCHIVED',
    });
    expect(calls).toBe(1);
    expect(tree.inFlight('archived')).toBe(0);
  });

  it('names E_QUOTA_GUARD when the guard refuses without a reason', async () => {
    const tree = new QuotaTree({ admissionGuard: () => ({ admitted: false }) });
    await tree.set('acme', limits(1));
    expect(tree.admit('acme/x', { rows: 1, bytes: 1 })).toEqual({ admitted: false, reason: 'E_QUOTA_GUARD' });
  });

  it('a guard that admits only its own tenant is called once even when a limit refuses', async () => {
    const seen: string[] = [];
    const tree = new QuotaTree({
      admissionGuard: (root) => {
        seen.push(root);
        return { admitted: true };
      },
    });
    await tree.set('acme', limits(1, 10, 100));
    expect(tree.admit('acme/x', { rows: 11, bytes: 1 })).toEqual({ admitted: false, reason: 'E_QUOTA_ROWS' });
    expect(seen).toEqual(['acme']);
  });

  it('without a guard the tree behaves exactly as before', async () => {
    const tree = new QuotaTree();
    await tree.set('acme', limits(1));
    expect(tree.admit('never-created', { rows: 1, bytes: 1 }).admitted).toBe(true);
    const held = tree.admit('acme', { rows: 1, bytes: 1 });
    expect(held.admitted).toBe(true);
    expect(tree.inFlight('acme')).toBe(1);
    if (held.admitted) held.release();
  });

  it('a guard sees the whole root even for a single-segment scope', async () => {
    const seen: string[] = [];
    const tree = new QuotaTree({
      admissionGuard: (root) => {
        seen.push(root);
        return { admitted: true };
      },
    });
    await tree.set('acme', limits(2));
    const decision = tree.admit('acme', { rows: 1, bytes: 1 });
    expect(decision.admitted).toBe(true);
    if (decision.admitted) decision.release();
    expect(seen).toEqual(['acme']);
  });
});

/**
 * IT-378 — residual cases for the in-memory security compliance scorer.
 *
 * The score is what a compliance report prints, and the check list is handed
 * back to callers. These cases pin the arithmetic (PASS, WARN and anything
 * else), the rounding, the copy semantics and the exact category match.
 */

import { describe, it, expect, vi } from 'vitest';
import { InMemorySecurityCompliance } from '../impl/InMemorySecurityCompliance.js';
import type { SecurityCheck } from '../../core/types.js';

function check(over: Partial<SecurityCheck> = {}): SecurityCheck {
  return {
    id: 'C1',
    category: 'tls',
    description: 'description',
    severity: 'PASS',
    message: 'ok',
    timestamp: '',
    ...over,
  };
}

describe('InMemorySecurityCompliance residuals', () => {
  it('appends checks across register calls in order', async () => {
    const comp = new InMemorySecurityCompliance();
    comp.registerChecks([check({ id: 'a' }), check({ id: 'b', category: 'auth' })]);
    comp.registerChecks([check({ id: 'c', category: 'encryption' })]);
    const results = await comp.runChecks();
    expect(results.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('returns copies with a fresh ISO timestamp and leaves stored checks untouched', async () => {
    vi.useFakeTimers();
    try {
      const comp = new InMemorySecurityCompliance();
      comp.registerChecks([check({ id: 'a', timestamp: 'stored' })]);
      vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
      const first = await comp.runChecks();
      expect(first[0]!.timestamp).toBe('2026-01-02T03:04:05.000Z');
      first[0]!.severity = 'FAIL';
      first[0]!.message = 'changed';

      vi.setSystemTime(new Date('2026-01-02T03:04:06.000Z'));
      const second = await comp.runChecks();
      expect(second[0]!.timestamp).toBe('2026-01-02T03:04:06.000Z');
      expect(second[0]!.severity).toBe('PASS');
      expect(second[0]!.message).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters categories by exact match with a fresh timestamp', async () => {
    vi.useFakeTimers();
    try {
      const comp = new InMemorySecurityCompliance();
      comp.registerChecks([
        check({ id: 'lower', category: 'tls' }),
        check({ id: 'upper', category: 'TLS' }),
        check({ id: 'auth', category: 'auth' }),
      ]);
      vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
      const tls = await comp.runCategory('tls');
      expect(tls.map((r) => r.id)).toEqual(['lower']);
      expect(tls[0]!.timestamp).toBe('2026-01-02T03:04:05.000Z');
      expect((await comp.runCategory('TLS')).map((r) => r.id)).toEqual(['upper']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('scores PASS, WARN and other severities with exact rounding', () => {
    const comp = new InMemorySecurityCompliance();

    comp.registerChecks([check({ severity: 'WARN' })]);
    expect(comp.getScore()).toBe(50);

    comp.registerChecks([check({ severity: 'PASS' })]);
    expect(comp.getScore()).toBe(75);

    const mixed = new InMemorySecurityCompliance();
    mixed.registerChecks([
      check({ severity: 'PASS' }),
      check({ severity: 'PASS' }),
      check({ severity: 'WARN' }),
      check({ severity: 'FAIL' }),
    ]);
    expect(mixed.getScore()).toBe(63);

    const onlyFailing = new InMemorySecurityCompliance();
    onlyFailing.registerChecks([check({ severity: 'PASS' }), check({ severity: 'FAIL' }), check({ severity: 'FAIL' })]);
    expect(onlyFailing.getScore()).toBe(33);

    const twoOfThree = new InMemorySecurityCompliance();
    twoOfThree.registerChecks([check({ severity: 'PASS' }), check({ severity: 'PASS' }), check({ severity: 'FAIL' })]);
    expect(twoOfThree.getScore()).toBe(67);

    const unknownSeverity = new InMemorySecurityCompliance();
    unknownSeverity.registerChecks([check({ severity: 'INFO' as SecurityCheck['severity'] })]);
    expect(unknownSeverity.getScore()).toBe(0);
  });
});

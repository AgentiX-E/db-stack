/**
 * InMemoryCertMonitor — residual decisions the mutation run left open.
 *
 * Three questions the existing suite never asked: whether a second `start()`
 * replaces the running interval or is refused, whether an `'ok'` certificate
 * stays silent on a tick, and whether `stop()` actually clears the interval it
 * started (so no callback arrives after the monitor was told to stop).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryCertMonitor } from '../impl/InMemoryCertMonitor.js';
import type { CertInfo, CertWarningLevel } from '../../core/types.js';

function cert(serial: string): CertInfo {
  return {
    subject: `CN=${serial}`,
    issuer: 'CN=test-ca',
    serialNumber: serial,
    validFrom: '2026-01-01T00:00:00Z',
    validTo: '2027-01-01T00:00:00Z',
    daysRemaining: 30,
    path: `/certs/${serial}.pem`,
    fingerprint: `fp-${serial}`,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('InMemoryCertMonitor — interval lifecycle and warning filter', () => {
  it('delivers warnings on each tick but leaves ok certificates silent', () => {
    vi.useFakeTimers();
    const monitor = new InMemoryCertMonitor();
    monitor.addExpiryStatus(cert('ok-1'), 'ok');
    monitor.addExpiryStatus(cert('warn-1'), 'warning');
    const seen: Array<[string, CertWarningLevel]> = [];
    monitor.onWarning((info, level) => seen.push([info.serialNumber, level]));

    monitor.start(1_000);
    vi.advanceTimersByTime(1_000);
    expect(seen).toEqual([['warn-1', 'warning']]);

    vi.advanceTimersByTime(1_000);
    expect(seen).toEqual([
      ['warn-1', 'warning'],
      ['warn-1', 'warning'],
    ]);
    monitor.stop();
  });

  it('ignores a second start so the tick is delivered once per interval', () => {
    vi.useFakeTimers();
    const monitor = new InMemoryCertMonitor();
    monitor.addExpiryStatus(cert('warn-1'), 'warning');
    let calls = 0;
    monitor.onWarning(() => {
      calls += 1;
    });

    monitor.start(1_000);
    monitor.start(1_000);
    vi.advanceTimersByTime(1_000);
    expect(calls).toBe(1);
    monitor.stop();
  });

  it('stops delivering warnings after stop() and tolerates stopping twice', () => {
    vi.useFakeTimers();
    const monitor = new InMemoryCertMonitor();
    // Stopping before start is a no-op rather than a crash, and it does not
    // call the host timer API with a null handle.
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    expect(() => monitor.stop()).not.toThrow();
    expect(clearSpy).not.toHaveBeenCalled();
    clearSpy.mockRestore();

    monitor.addExpiryStatus(cert('crit-1'), 'critical');
    let calls = 0;
    monitor.onWarning(() => {
      calls += 1;
    });
    monitor.start(1_000);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(calls).toBe(1);

    monitor.stop();
    // The interval itself is cleared, not merely starved of entries.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5_000);
    expect(calls).toBe(1);
    expect(monitor.getExpiryStatus()).toEqual([]);
    expect(() => monitor.stop()).not.toThrow();
  });
});

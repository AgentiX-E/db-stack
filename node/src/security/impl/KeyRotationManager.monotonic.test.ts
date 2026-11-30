import { describe, it, expect } from 'vitest';
import { KeyRotationManager } from './KeyRotationManager.js';
import { AES256GCMEncryptionProvider } from './AES256GCMEncryptionProvider.js';
import { createMonotonicClock, type MonotonicClock } from '../../core/index.js';
import type { KeyRotationPolicy } from '../interfaces/IKeyRotationManager.js';

/**
 * A key's age is a duration: `now - lastRotatedAt`. `Date.now()` is not a
 * duration source — an NTP correction or a VM migration can step it backwards,
 * turning an overdue key into one that appears never to age. The scheduler then
 * stops rotating forever and the key stays past its crypto-compliance `maxAgeMs`.
 *
 * These cases drive a real epoch source through the manager's clock seam. The
 * watermark is pinned with real observations at the peak before the source steps
 * back, because a clamp can only hold a maximum it has actually seen. No host
 * clock is touched and no timers are faked: the manager itself must do the
 * clamping, both when it stamps a rotation and when it decides one is due.
 *
 * The `schedule` deadline case is deliberately not here: it is a deadline versus
 * a freshly read clock, not a duration, and stays on the wall clock.
 */
async function makeManager(clock: MonotonicClock): Promise<KeyRotationManager> {
  const encryption = new AES256GCMEncryptionProvider();
  await encryption.initialize({ algorithm: 'aes-256-gcm', keyDerivation: 'pbkdf2' });
  return new KeyRotationManager(encryption, undefined, { clock });
}

function timePolicy(id: string, maxAgeMs: number): KeyRotationPolicy {
  return {
    id,
    name: `Time policy ${id}`,
    trigger: { kind: 'time', maxAgeMs },
    reEncrypt: false,
    reEncryptBatchSize: 0,
    maxKeyVersions: 0,
    priority: 'normal',
    enabled: true,
  };
}

describe('KeyRotationManager wall-clock rollback', () => {
  it('KR.1 keeps a time policy due after the host clock steps back before the rotation', async () => {
    // Anchored ahead of the host clock so that the un-clamped host reading is
    // *before* the rotation — exactly the state a backward NTP step leaves.
    const T0 = Date.now() + 86_400_000;
    const MAX_AGE_MS = 60_000;
    const PEAK = T0 + MAX_AGE_MS + 1;
    let t = T0;
    const manager = await makeManager(createMonotonicClock(() => t));
    manager.registerPolicy(timePolicy('rollback-time', MAX_AGE_MS));

    await manager.rotate('rollback-time');
    // The stamp is in the same clamped domain as the due check. Under the wall
    // clock it was the host's current epoch, never T0.
    expect((await manager.getState('rollback-time'))!.lastRotatedAt).toBe(T0);
    expect((await manager.checkPolicies()).map((p) => p.id)).toEqual([]);

    // Real time passes the max age; this check is a real observation that lifts
    // the watermark to PEAK.
    t = PEAK;
    expect((await manager.checkPolicies()).map((p) => p.id)).toEqual(['rollback-time']);

    // NTP correction / VM migration: the source is back before the rotation.
    t = T0 - 1_000;
    expect((await manager.checkPolicies()).map((p) => p.id)).toEqual(['rollback-time']);

    // The scheduler rotates what checkPolicies reported, and the resulting stamp
    // must use the observed peak rather than the rolled-back source.
    await manager.rotate('rollback-time');
    expect((await manager.getState('rollback-time'))!.lastRotatedAt).toBe(PEAK);
  });

  it('KR.2 wraps an injected epoch source so the clamp cannot be bypassed', async () => {
    const T0 = Date.now() + 172_800_000;
    const MAX_AGE_MS = 60_000;
    const PEAK = T0 + MAX_AGE_MS + 1;
    let t = T0;
    // Deliberately non-monotonic source: an injected clock must not become an
    // escape hatch around the clamp the manager applies to its default source.
    const source: MonotonicClock = { now: () => t };
    const manager = await makeManager(source);
    manager.registerPolicy(timePolicy('raw-source-time', MAX_AGE_MS));

    await manager.rotate('raw-source-time');
    expect((await manager.getState('raw-source-time'))!.lastRotatedAt).toBe(T0);

    t = PEAK;
    expect((await manager.checkPolicies()).map((p) => p.id)).toEqual(['raw-source-time']);

    t = T0 - 5_000;
    expect((await manager.checkPolicies()).map((p) => p.id)).toEqual(['raw-source-time']);

    await manager.rotate('raw-source-time');
    expect((await manager.getState('raw-source-time'))!.lastRotatedAt).toBe(PEAK);
  });
});

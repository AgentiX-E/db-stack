/**
 * IT-147 — a schedule trigger uses the cron expression it was given.
 *
 * KeyRotationManager used to answer every `schedule` trigger with "one hour
 * from now", regardless of the cron string. A monthly `0 0 1 * *` policy
 * therefore rotated every hour. The existing hourly-cron case could not see it
 * because the approximation happened to agree with the expression.
 *
 * Both cases below use a fake wall clock; no real time or sleep is involved.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { KeyRotationManager } from '../impl/KeyRotationManager.js';
import type { IEncryptionManager } from '../interfaces/index.js';
import type { EncryptionConfig } from '../interfaces/index.js';
import type { KeyRotationPolicy } from '../interfaces/IKeyRotationManager.js';

const ENCRYPTION_CONFIG: EncryptionConfig = { algorithm: 'aes-256-gcm', keyDerivation: 'pbkdf2' };
const HOUR_MS = 3_600_000;

class CountingKms implements IEncryptionManager {
  rotations = 0;
  async initialize(_config: EncryptionConfig): Promise<void> {}
  async encrypt(plaintext: Buffer): Promise<Buffer> {
    return plaintext;
  }
  async decrypt(ciphertext: Buffer): Promise<Buffer> {
    return Buffer.from(ciphertext);
  }
  async rotateKey(): Promise<void> {
    this.rotations++;
  }
  isEnabled(): boolean {
    return true;
  }
}

function policy(id: string, cron: string): KeyRotationPolicy {
  return {
    id,
    name: `policy ${id}`,
    trigger: { kind: 'schedule', cron },
    reEncrypt: false,
    reEncryptBatchSize: 0,
    maxKeyVersions: 0,
    priority: 'normal',
    enabled: true,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('IT-147: schedule trigger honours its cron expression', () => {
  it('a monthly cron is due on the first of the next month, not in an hour', async () => {
    vi.useFakeTimers();
    const start = new Date('2026-11-16T00:00:00.000Z');
    vi.setSystemTime(start);

    const rotation = new KeyRotationManager(new CountingKms());
    rotation.registerPolicy(policy('monthly', '0 0 1 * *'));
    const state = (await rotation.getState('monthly'))!;

    // The old approximation produced start + 1h here.
    expect(state.nextRotationDue).toBe(Date.parse('2026-12-01T00:00:00.000Z'));

    vi.setSystemTime(new Date(state.nextRotationDue! - 1));
    expect(await rotation.checkPolicies()).toEqual([]);
    vi.setSystemTime(new Date(state.nextRotationDue!));
    expect((await rotation.checkPolicies()).map((p) => p.id)).toEqual(['monthly']);
  });

  it('an hourly cron still resolves to the next top of hour (control)', async () => {
    vi.useFakeTimers();
    const start = new Date('2026-11-16T00:30:00.000Z');
    vi.setSystemTime(start);

    const rotation = new KeyRotationManager(new CountingKms());
    rotation.registerPolicy(policy('hourly', '0 * * * *'));
    const state = (await rotation.getState('hourly'))!;

    // 00:30 → 01:00, i.e. 30 minutes away — not a blanket one hour.
    expect(state.nextRotationDue).toBe(Date.parse('2026-11-16T01:00:00.000Z'));
  });

  it('recomputes the next monthly slot after a rotation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-16T00:00:00.000Z'));

    const rotation = new KeyRotationManager(new CountingKms());
    rotation.registerPolicy(policy('monthly', '0 0 1 * *'));
    await rotation.rotate('monthly');

    const state = (await rotation.getState('monthly'))!;
    expect(state.nextRotationDue).toBe(Date.parse('2026-12-01T00:00:00.000Z'));
  });

  it('does not go due for an unreachable cron', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-16T00:00:00.000Z'));

    const rotation = new KeyRotationManager(new CountingKms());
    rotation.registerPolicy(policy('never', '0 0 30 2 *'));
    const state = (await rotation.getState('never'))!;

    expect(state.nextRotationDue).toBeNull();
    expect(await rotation.checkPolicies()).toEqual([]);
  });
});

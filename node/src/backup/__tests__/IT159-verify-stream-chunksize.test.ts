/**
 * IT-159 — verifyStream must refuse an invalid chunkSize just like verify.
 *
 * Contract (docs/backup/api/production.md): `VerifyOptions.chunkSize` —
 * "A non-positive or fractional value is refused." verifyStream accepts the
 * same VerifyOptions as verify, so the same refusal applies.
 */

import { describe, it, expect } from 'vitest';
import { BackupVerifier } from '../impl/BackupVerifier.js';

describe('IT-159: verifyStream chunkSize validation', () => {
  it('rejects a non-positive or fractional chunkSize before reading the stream', async () => {
    const verifier = new BackupVerifier();

    for (const chunkSize of [0, -1, 1.5]) {
      let pulled = false;
      const stream = async function* () {
        pulled = true;
        yield Buffer.from('x');
      };

      await expect(verifier.verifyStream(stream(), { chunkSize })).rejects.toThrow(/positive integer/);
      expect(pulled, `stream must not be consumed for chunkSize=${chunkSize}`).toBe(false);
    }
  });

  it('keeps accepting a valid chunkSize and counts the pieces handed to it', async () => {
    const verifier = new BackupVerifier();
    const stream = async function* () {
      yield Buffer.from('ab');
      yield Buffer.from('cd');
    };

    const result = await verifier.verifyStream(stream(), { chunkSize: 1024 });
    expect(result.valid).toBe(true);
    expect(result.chunkCount).toBe(2);
  });
});

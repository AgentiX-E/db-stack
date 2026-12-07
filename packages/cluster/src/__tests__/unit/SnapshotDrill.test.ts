/**
 * The snapshot drill: the three outcomes that call for different actions.
 *
 * A held envelope that does not decode is a finding about this node. A flipped
 * envelope that decodes is a finding about this build's decoder. A clean refusal
 * is the pass. The cases below cover all three, plus the two ways the drill can
 * fail to reach the flip at all — a host that throws, and a codec that accepts
 * anything — because each of them must be reported rather than swallowed.
 */

import { describe, it, expect } from 'vitest';

import { encodeSnapshotEnvelope, SNAPSHOT_ENVELOPE_VERSION } from '../../engines/EngineBackedReplica';
import { runSnapshotEnvelopeDrill } from '../../snapshot/SnapshotDrill';

const envelope = (payload: string): Buffer =>
  encodeSnapshotEnvelope({ shardId: 0, index: 7, term: 3, payload: Buffer.from(payload, 'utf8') });

describe('the snapshot drill', () => {
  it('synthesizes an envelope when the host has none, and still proves the checksum', () => {
    const report = runSnapshotEnvelopeDrill();

    expect(report.version).toBe(SNAPSHOT_ENVELOPE_VERSION);
    expect(report.corruptRejected).toBe(true);
    expect(report.detail).toContain('a synthesized envelope, because this host has no snapshot bytes to hand over');
    expect(report.detail).toContain('flipping the payload');
    expect(report.detail).toContain('CRC32');
  });

  it('drills the envelope this node holds when the host can hand it over', () => {
    const report = runSnapshotEnvelopeDrill({ read: () => envelope('live state') });

    expect(report.corruptRejected).toBe(true);
    expect(report.detail).toContain('the envelope this node holds');
    expect(report.detail).toContain('flipping the payload');
  });

  it('flips the stored checksum when the payload is empty', () => {
    // No payload byte exists to corrupt, so the drill targets the checksum it
    // would otherwise be checking against: a mismatch is still a mismatch.
    const report = runSnapshotEnvelopeDrill({ read: () => envelope('') });

    expect(report.corruptRejected).toBe(true);
    expect(report.detail).toContain('the stored CRC32 (offset 26)');
  });

  it('reports a held envelope that does not decode, rather than hiding it', () => {
    const corruptFile = envelope('live state');
    const at = corruptFile.length - 1;
    corruptFile.writeUInt8(corruptFile.readUInt8(at) ^ 0xff, at);

    const report = runSnapshotEnvelopeDrill({ read: () => corruptFile });

    expect(report.corruptRejected).toBe(true);
    expect(report.detail).toContain('the envelope this node holds does not decode');
    expect(report.detail).toContain('CRC32');
  });

  it('reports a snapshot it cannot read at all', () => {
    const report = runSnapshotEnvelopeDrill({
      read: () => {
        throw new Error('EACCES: permission denied');
      },
    });

    expect(report.corruptRejected).toBe(false);
    expect(report.detail).toBe('the snapshot could not be read: EACCES: permission denied');
  });

  it('reports a decoder that accepts the flipped envelope', () => {
    // The failure this drill exists to catch, made observable without waiting for
    // the decoder to develop it: an injected decoder that accepts anything.
    const report = runSnapshotEnvelopeDrill({}, { decode: () => ({ accepted: true }) });

    expect(report.corruptRejected).toBe(false);
    expect(report.detail).toContain('was accepted, so the envelope');
    expect(report.detail).toContain('integrity check did not run');
  });
});

/**
 * IT-343 — carried records, the home epoch fence and the receiving mirror.
 *
 * Unit acceptance for the three engine-agnostic halves of cross-datacenter
 * carriage: the strict wire codec, the home/epoch fence with its three named
 * refusals, and the mirror that enforces per-home audit continuity, content
 * digests and duplicate/conflict behaviour.
 */

import { describe, expect, it } from 'vitest';
import { computeDigest } from '@agentix-e/db-cluster';
import type { AuditEnvelope } from '@agentix-e/db-cluster';

import {
  CARRIAGE_ACK_TIMEOUT,
  CARRIAGE_ARTIFACT_MISMATCH,
  CARRIAGE_AUDIT_ORDER,
  CARRIAGE_CONFLICT,
  CARRIAGE_ENTRY_TYPE,
  CARRIAGE_EPOCH_STALE,
  CARRIAGE_EPOCH_UNLEASED,
  CARRIAGE_MARKER,
  CARRIAGE_NOT_HOME,
  CARRIAGE_PROMOTION,
  CARRIAGE_VERSION,
  CARRIAGE_WIRE,
  CarriageArtifactMismatchError,
  CarriageAuditOrderError,
  CarriageConflictError,
  CarriageEpochStaleError,
  CarriageEpochUnleasedError,
  CarriageFence,
  CarriageInbox,
  CarriageNotHomeError,
  CarriagePromotionError,
  CarriageWireError,
  decodeCarriedRecord,
  encodeCarriedRecord,
  type CarriedArtifact,
  type CarriedRecord,
} from '../../carriage/index';

function envelope(lsn: number, epoch = 0, idempotencyKey = `key-${lsn}`): AuditEnvelope {
  return {
    lsn,
    epoch,
    idempotencyKey,
    causalParentHash: null,
    entry: {
      id: `entry-${lsn}`,
      timestamp: '2026-12-17T00:00:00.000Z',
      operation: 'write',
      actor: 'tester',
      resource: 'table',
      result: 'success',
      severity: 'info',
    },
  } as unknown as AuditEnvelope;
}

function artifactOf(content: string): CarriedArtifact {
  const bytes = Buffer.from(content, 'utf8');
  return { digest: computeDigest(bytes), sizeBytes: bytes.byteLength, content: bytes.toString('base64') };
}

function wireError(text: string): CarriageWireError {
  try {
    decodeCarriedRecord(text);
  } catch (error) {
    return error as CarriageWireError;
  }
  throw new Error(`expected ${text} to be refused`);
}

describe('carried record codec', () => {
  it('round-trips an audit record and an artifact record', () => {
    const audit: CarriedRecord = { kind: 'audit', home: 'east', epoch: 2, envelope: envelope(1, 2) };
    expect(decodeCarriedRecord(encodeCarriedRecord(audit))).toEqual(audit);
    const artifact: CarriedRecord = { kind: 'artifact', home: 'east', epoch: 2, artifact: artifactOf('bytes') };
    expect(decodeCarriedRecord(encodeCarriedRecord(artifact))).toEqual(artifact);
    expect(CARRIAGE_MARKER).toBe('__dbCarriage');
    expect(CARRIAGE_VERSION).toBe(1);
    expect(CARRIAGE_ENTRY_TYPE).toBe('cluster-carriage');
  });

  it('refuses non-JSON, missing markers, wrong versions and unknown kinds', () => {
    expect(wireError('not json')).toMatchObject({ code: CARRIAGE_WIRE, reason: 'shape' });
    expect(wireError('null').reason).toBe('marker');
    expect(wireError('[]').reason).toBe('marker');
    expect(wireError(JSON.stringify({ home: 'east' })).reason).toBe('marker');
    expect(wireError(JSON.stringify({ [CARRIAGE_MARKER]: 2, kind: 'audit' })).reason).toBe('version');
    expect(wireError(JSON.stringify({ [CARRIAGE_MARKER]: 1, home: '', epoch: 0, kind: 'audit' })).reason).toBe('shape');
    expect(wireError(JSON.stringify({ [CARRIAGE_MARKER]: 1, home: 'east', epoch: -1, kind: 'audit' })).reason).toBe(
      'shape',
    );
    const unknown = wireError(JSON.stringify({ [CARRIAGE_MARKER]: 1, home: 'east', epoch: 0, kind: 'blob' }));
    expect(unknown.reason).toBe('shape');
    expect(unknown.message).toContain('unknown carriage kind');
  });

  it('refuses every malformed audit envelope shape by field', () => {
    const base = envelope(1);
    const body = (envelopeField: unknown) =>
      JSON.stringify({ [CARRIAGE_MARKER]: 1, home: 'east', epoch: 0, kind: 'audit', envelope: envelopeField });
    expect(wireError(body(null)).reason).toBe('shape');
    expect(wireError(body({ ...base, lsn: 0 })).reason).toBe('shape');
    expect(wireError(body({ ...base, epoch: -1 })).reason).toBe('shape');
    expect(wireError(body({ ...base, idempotencyKey: '' })).reason).toBe('shape');
    expect(wireError(body({ ...base, causalParentHash: 7 })).reason).toBe('shape');
    expect(wireError(body({ ...base, entry: null })).reason).toBe('shape');
    expect(wireError(body({ ...base, entry: { id: 5 } })).reason).toBe('shape');
    // A well-formed envelope with a string causal parent decodes.
    expect(decodeCarriedRecord(body({ ...base, entry: { id: 'ok' }, causalParentHash: 'hash' }))).toMatchObject({
      kind: 'audit',
      home: 'east',
      epoch: 0,
    });
  });

  it('refuses every malformed artifact shape, including non-canonical base64', () => {
    const good = artifactOf('payload');
    const body = (artifactField: unknown) =>
      JSON.stringify({ [CARRIAGE_MARKER]: 1, home: 'east', epoch: 0, kind: 'artifact', artifact: artifactField });
    expect(wireError(body('x')).reason).toBe('shape');
    expect(wireError(body({ ...good, digest: 'ABC' })).reason).toBe('shape');
    expect(wireError(body({ ...good, sizeBytes: -1 })).reason).toBe('shape');
    expect(wireError(body({ ...good, content: 4 })).reason).toBe('shape');
    // `AA==` is canonical; `AB==` decodes to bytes whose re-encoding is `AA==`.
    const nonCanonical = Buffer.from('AB==', 'base64').toString('base64');
    expect(nonCanonical).not.toBe('AB==');
    expect(wireError(body({ ...good, content: 'AB==' })).reason).toBe('shape');
    expect(decodeCarriedRecord(body(good))).toMatchObject({ kind: 'artifact', home: 'east', epoch: 0 });
  });
});

describe('home epoch fence', () => {
  it('refuses invalid constructor state', () => {
    expect(() => new CarriageFence('', 0)).toThrow(CarriagePromotionError);
    expect(() => new CarriageFence('east', -1)).toThrow(CarriagePromotionError);
    expect(() => new CarriageFence('east', 1.5)).toThrow(CarriagePromotionError);
  });

  it('admits only the current home at the current epoch and names each refusal', () => {
    const fence = new CarriageFence('east', 2);
    expect(fence.home).toBe('east');
    expect(fence.epoch).toBe(2);
    expect(fence.state()).toEqual({ home: 'east', epoch: 2, promotions: 0 });
    expect(() => fence.admits({ home: 'west', epoch: 2 })).toThrow(CarriageNotHomeError);
    try {
      fence.admits({ home: 'west', epoch: 2 });
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_NOT_HOME, home: 'west', currentHome: 'east' });
    }
    try {
      fence.admits({ home: 'east', epoch: 1 });
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_EPOCH_STALE, epoch: 1, currentEpoch: 2 });
    }
    try {
      fence.admits({ home: 'east', epoch: 3 });
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_EPOCH_UNLEASED, epoch: 3, currentEpoch: 2 });
    }
    expect(() => fence.admits({ home: 'east', epoch: 2 })).not.toThrow();
    expect(() => new CarriageFence('east', 2)).not.toThrow();
    expect(new CarriageEpochStaleError(1, 2).code).toBe(CARRIAGE_EPOCH_STALE);
    expect(new CarriageEpochUnleasedError(3, 2).code).toBe(CARRIAGE_EPOCH_UNLEASED);
  });

  it('promotes only to a non-empty home at a strictly higher epoch', () => {
    const fence = new CarriageFence('east', 0);
    expect(() => fence.promote('', 1)).toThrow(CarriagePromotionError);
    expect(() => fence.promote('west', 0)).toThrow(CarriagePromotionError);
    expect(() => fence.promote('west', -1)).toThrow(CarriagePromotionError);
    try {
      fence.promote('west', 0);
    } catch (error) {
      expect(error).toMatchObject({
        code: CARRIAGE_PROMOTION,
        home: 'west',
        epoch: 0,
        currentHome: 'east',
        currentEpoch: 0,
      });
    }
    fence.promote('west', 1);
    expect(fence.state()).toEqual({ home: 'west', epoch: 1, promotions: 1 });
    fence.promote('west', 2);
    expect(fence.state()).toEqual({ home: 'west', epoch: 2, promotions: 2 });
    const copy = fence.state();
    expect(copy.home).toBe('west');
  });
});

describe('carriage inbox mirror', () => {
  it('applies audit envelopes through the sink once and reports duplicates', async () => {
    const applied: number[] = [];
    const artifacts: string[] = [];
    const inbox = new CarriageInbox({
      home: 'east',
      epoch: 0,
      sink: {
        applyAudit: (entry) => {
          applied.push(entry.lsn);
        },
        applyArtifact: (record) => {
          artifacts.push(record.digest);
        },
      },
    });
    const first = await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(1) });
    expect(first).toEqual({ status: 'applied', kind: 'audit', key: 'east:1' });
    const second = await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(2) });
    expect(second.status).toBe('applied');
    const duplicate = await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(1) });
    expect(duplicate).toEqual({ status: 'duplicate', kind: 'audit', key: 'east:1' });
    expect(applied).toEqual([1, 2]);
    expect(inbox.auditEntries().map((item) => item.lsn)).toEqual([1, 2]);
    expect(inbox.auditEntries('east')).toHaveLength(2);
    expect(inbox.auditEntries('west')).toHaveLength(0);
    expect(inbox.verify()).toEqual({
      ok: true,
      homes: [{ home: 'east', entries: 2, firstLsn: 1, lastLsn: 2, contiguous: true }],
      artifacts: 0,
      applied: 2,
      duplicates: 1,
      refused: 0,
    });
    expect(inbox.state()).toEqual({
      home: 'east',
      epoch: 0,
      promotions: 0,
      audits: 2,
      artifacts: 0,
      applied: 2,
      duplicates: 1,
      refused: 0,
    });
    const record = artifactOf('artifact-one');
    expect(await inbox.receive({ kind: 'artifact', home: 'east', epoch: 0, artifact: record })).toEqual({
      status: 'applied',
      kind: 'artifact',
      key: `east:${record.digest}`,
    });
    expect(await inbox.receive({ kind: 'artifact', home: 'east', epoch: 0, artifact: record })).toEqual({
      status: 'duplicate',
      kind: 'artifact',
      key: `east:${record.digest}`,
    });
    expect(artifacts).toEqual([record.digest]);
    expect(inbox.artifacts()).toHaveLength(1);
    expect(inbox.artifacts('east')).toHaveLength(1);
    expect(inbox.artifacts('west')).toHaveLength(0);
  });

  it('works without a sink and with a sink that implements neither call', async () => {
    const bare = new CarriageInbox({ home: 'east', epoch: 0 });
    expect((await bare.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(1) })).status).toBe(
      'applied',
    );
    const record = artifactOf('no-sink');
    expect((await bare.receive({ kind: 'artifact', home: 'east', epoch: 0, artifact: record })).status).toBe('applied');
    const emptySink = new CarriageInbox({ home: 'east', epoch: 0, sink: {} });
    expect((await emptySink.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(1) })).status).toBe(
      'applied',
    );
    expect((await emptySink.receive({ kind: 'artifact', home: 'east', epoch: 0, artifact: record })).status).toBe(
      'applied',
    );
  });

  it('refuses a conflicting envelope for a committed LSN and counts the refusal', async () => {
    const inbox = new CarriageInbox({ home: 'east', epoch: 0 });
    await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(1, 0, 'first') });
    try {
      await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(1, 0, 'other') });
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(CarriageConflictError);
      expect((error as CarriageConflictError).code).toBe(CARRIAGE_CONFLICT);
    }
    expect(inbox.state()).toMatchObject({ applied: 1, refused: 1 });
  });

  it('refuses audit gaps and rewinds with the expected position named', async () => {
    const inbox = new CarriageInbox({ home: 'east', epoch: 0 });
    try {
      await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(2) });
      throw new Error('expected order refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(CarriageAuditOrderError);
      expect(error).toMatchObject({ code: CARRIAGE_AUDIT_ORDER, home: 'east', expectedLsn: 1, lsn: 2 });
    }
    await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(1) });
    try {
      await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(3) });
      throw new Error('expected order refusal');
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_AUDIT_ORDER, expectedLsn: 2, lsn: 3 });
    }
    expect(inbox.state()).toMatchObject({ applied: 1, refused: 2 });
  });

  it('refuses artifacts whose size or digest does not match their bytes', async () => {
    const inbox = new CarriageInbox({ home: 'east', epoch: 0 });
    const good = artifactOf('mismatch');
    try {
      await inbox.receive({
        kind: 'artifact',
        home: 'east',
        epoch: 0,
        artifact: { ...good, sizeBytes: good.sizeBytes + 1 },
      });
      throw new Error('expected size refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(CarriageArtifactMismatchError);
      expect(error).toMatchObject({ code: CARRIAGE_ARTIFACT_MISMATCH, digest: good.digest, reason: 'size' });
    }
    try {
      await inbox.receive({
        kind: 'artifact',
        home: 'east',
        epoch: 0,
        artifact: { ...good, digest: '0'.repeat(64) },
      });
      throw new Error('expected digest refusal');
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_ARTIFACT_MISMATCH, reason: 'digest' });
    }
    expect(inbox.state()).toMatchObject({ applied: 0, refused: 2 });
  });

  it('fences records through receive and accepts the new home after promotion', async () => {
    const inbox = new CarriageInbox({ home: 'east', epoch: 0 });
    await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(1) });
    try {
      await inbox.receive({ kind: 'audit', home: 'west', epoch: 1, envelope: envelope(1) });
      throw new Error('expected home refusal');
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_NOT_HOME });
    }
    try {
      await inbox.receive({ kind: 'audit', home: 'east', epoch: 1, envelope: envelope(2) });
      throw new Error('expected unleased refusal');
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_EPOCH_UNLEASED });
    }
    inbox.promote('west', 1);
    expect(inbox.state()).toMatchObject({ home: 'west', epoch: 1, promotions: 1 });
    try {
      await inbox.receive({ kind: 'audit', home: 'east', epoch: 0, envelope: envelope(2) });
      throw new Error('expected not-home refusal');
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_NOT_HOME });
    }
    try {
      await inbox.receive({ kind: 'audit', home: 'west', epoch: 0, envelope: envelope(1) });
      throw new Error('expected stale refusal');
    } catch (error) {
      expect(error).toMatchObject({ code: CARRIAGE_EPOCH_STALE });
    }
    expect((await inbox.receive({ kind: 'audit', home: 'west', epoch: 1, envelope: envelope(1) })).status).toBe(
      'applied',
    );
    const report = inbox.verify();
    expect(report.ok).toBe(true);
    expect(report.homes.map((home) => home.home)).toEqual(['east', 'west']);
    expect(report).toMatchObject({ applied: 2, refused: 4 });
    expect(inbox.auditEntries()).toHaveLength(2);
  });

  it('keeps artifacts sorted by digest across homes and the verifier honest', async () => {
    const inbox = new CarriageInbox({ home: 'east', epoch: 0 });
    const first = artifactOf('alpha');
    const second = artifactOf('beta');
    await inbox.receive({ kind: 'artifact', home: 'east', epoch: 0, artifact: first });
    await inbox.receive({ kind: 'artifact', home: 'east', epoch: 0, artifact: second });
    const sorted = inbox.artifacts().map((item) => item.digest);
    expect(sorted).toEqual([...sorted].sort((left, right) => left.localeCompare(right)));
    expect(sorted).toEqual([first.digest, second.digest].sort((left, right) => left.localeCompare(right)));
    expect(inbox.verify()).toEqual({
      ok: true,
      homes: [],
      artifacts: 2,
      applied: 2,
      duplicates: 0,
      refused: 0,
    });
  });
});

/**
 * IT-344 — external anchors for the replicated audit trail.
 *
 * A witness only ever appends `{ writer, seq, hash }`. The publisher confirms the trail
 * through its barrier and refuses to anchor a trail that does not verify; the witness
 * refuses a re-signed position and a rollback below the anchored head. The cases cover
 * both witnesses (in memory and JSON lines on disk), the publisher, and the named
 * refusals that keep truncation from looking like a fresh publication.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { ReadProof } from '../../consensus/core/RaftAdapter';
import {
  ANCHOR_CONFLICT,
  ANCHOR_RECORD,
  ANCHOR_ROLLBACK,
  ANCHOR_TRAIL_INVALID,
  AnchorConflictError,
  AnchorRecordError,
  AnchorRollbackError,
  AnchorTrailInvalidError,
  AnchorWitness,
  AuditAnchorPublisher,
  ClusterAuditTrail,
  verifyAuditEnvelopes,
  type AuditCarrierVerification,
  type AuditProposal,
  type AuditReplicationPort,
  type IAuditCarrier,
} from '../../index';
import { AuditRegister } from '../../audit/AuditRegister';
import type { AuditEntryDraft } from '../../audit/AuditCommand';

const HEAD_A = { writer: 'platform', seq: 1, hash: 'a'.repeat(64) };
const HEAD_B = { writer: 'platform', seq: 2, hash: 'b'.repeat(64) };
const HEAD_C = { writer: 'platform', seq: 3, hash: 'c'.repeat(64) };

const tempDirs: string[] = [];

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'it344-anchors-'));
  tempDirs.push(dir);
  return join(dir, 'anchors.jsonl');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function draft(overrides: Partial<AuditEntryDraft> = {}): AuditEntryDraft {
  return {
    id: 'entry-1',
    timestamp: '2026-12-17T00:00:00.000Z',
    operation: 'freeze',
    actor: 'control-plane',
    resource: 'kernel/k-1',
    result: 'success',
    severity: 'info',
    ...overrides,
  };
}

/** One member's replication loop for a real trail behind the publisher. */
class Loop implements AuditReplicationPort {
  readonly register = new AuditRegister();
  #index = 0;
  barrierCalls = 0;

  async proposeAt(entry: AuditProposal): Promise<{ index: number; term: number }> {
    const index = ++this.#index;
    this.register.absorbProposed(
      JSON.stringify({ msgId: entry.msgId, command: entry.command, type: entry.type, data: entry.data }),
      index,
    );
    return { index, term: 1 };
  }

  async waitForApplied(): Promise<void> {}
  async isLeader(): Promise<boolean> {
    return true;
  }
  async leaderId(): Promise<number | null> {
    return 0;
  }
  async readBarrier(): Promise<ReadProof> {
    this.barrierCalls += 1;
    return { proven: true, index: this.#index };
  }
}

async function realTrail(): Promise<{ trail: ClusterAuditTrail; loop: Loop }> {
  const loop = new Loop();
  const trail = new ClusterAuditTrail({ port: loop, register: loop.register });
  await trail.append({ writer: 'platform', idempotencyKey: 'k-1', entry: draft({ id: 'a' }) });
  await trail.append({ writer: 'platform', idempotencyKey: 'k-2', entry: draft({ id: 'b' }) });
  await trail.append({ writer: 'tenant/t-1', idempotencyKey: 'k-3', entry: draft({ id: 'c' }) });
  return { trail, loop };
}

/** A trail port whose verification fails, to drive the publisher's pre-publication refusal. */
function invalidTrail(): IAuditCarrier {
  const base = verifyAuditEnvelopes([]);
  const report: AuditCarrierVerification = {
    ...base,
    ok: false,
    entries: 3,
    firstLsn: 1,
    lastLsn: 3,
    trail: { ...base.trail, failures: 1 },
  };
  return {
    append: () => {
      throw new Error('not used');
    },
    entry: async () => undefined,
    range: async () => [],
    entries: async () => [],
    head: async () => undefined,
    heads: async () => [],
    verify: async () => report,
    project: async () => {
      throw new Error('not used');
    },
    state: () => ({
      entries: 0,
      appliedIndex: 0,
      discarded: 0,
      waiting: 0,
      epoch: 0,
      writers: 0,
    }),
  };
}

describe('AnchorWitness', () => {
  it('appends heads idempotently and refuses conflicts and rollback', async () => {
    const witness = new AnchorWitness();
    expect(await witness.publish(HEAD_A)).toBe(true);
    expect(await witness.publish({ writer: 'other', seq: 7, hash: 'd'.repeat(64) })).toBe(true);
    expect(await witness.publish(HEAD_A)).toBe(false);
    await expect(witness.publish({ ...HEAD_A, hash: 'e'.repeat(64) })).rejects.toMatchObject({
      name: 'AnchorConflictError',
      code: ANCHOR_CONFLICT,
      writer: 'platform',
      seq: 1,
    });
    expect(await witness.publish(HEAD_C)).toBe(true);
    await expect(witness.publish(HEAD_B)).rejects.toMatchObject({
      name: 'AnchorRollbackError',
      code: ANCHOR_ROLLBACK,
      writer: 'platform',
      seq: 2,
      anchoredSeq: 3,
    });
    const records = await witness.records();
    expect(records).toEqual([HEAD_A, { writer: 'other', seq: 7, hash: 'd'.repeat(64) }, HEAD_C]);
    records[0]!.hash = 'f'.repeat(64);
    expect((await witness.records())[0]).toEqual(HEAD_A);
    const conflict = new AnchorConflictError('w', 1, 'a', 'b');
    expect(conflict).toMatchObject({ code: ANCHOR_CONFLICT, writer: 'w', seq: 1, hash: 'a', existingHash: 'b' });
    expect(conflict.message).toMatch(/refusing/);
    const rollback = new AnchorRollbackError('w', 1, 2);
    expect(rollback).toMatchObject({ code: ANCHOR_ROLLBACK, writer: 'w', seq: 1, anchoredSeq: 2 });
    expect(rollback.message).toMatch(/behind the anchored head/);
    expect(new AnchorRecordError('bad').message).toBe('bad');
    const invalid = new AnchorTrailInvalidError(2, 1);
    expect(invalid).toMatchObject({ code: ANCHOR_TRAIL_INVALID, entries: 2, failures: 1 });
    expect(invalid.message).toMatch(/refusing to anchor/);
  });

  it('validates the record shape strictly', async () => {
    const witness = new AnchorWitness();
    const bad: unknown[] = [
      null,
      [],
      {},
      { writer: 'platform', seq: 1 },
      { writer: 'platform', seq: 1, hash: 'a'.repeat(64), extra: true },
      { writer: '', seq: 1, hash: 'a'.repeat(64) },
      { writer: 7, seq: 1, hash: 'a'.repeat(64) },
      { writer: 'platform', seq: '1', hash: 'a'.repeat(64) },
      { writer: 'platform', seq: 1.5, hash: 'a'.repeat(64) },
      { writer: 'platform', seq: 0, hash: 'a'.repeat(64) },
      { writer: 'platform', seq: 1, hash: 5 },
      { writer: 'platform', seq: 1, hash: 'ABCD' },
    ];
    for (const record of bad) {
      await expect(witness.publish(record as never)).rejects.toBeInstanceOf(AnchorRecordError);
    }
    expect(await witness.records()).toEqual([]);
  });

  it('serialises concurrent publications of the same head', async () => {
    const witness = new AnchorWitness();
    const answers = await Promise.all([witness.publish(HEAD_A), witness.publish(HEAD_A)]);
    expect(answers).toEqual([true, false]);
  });

  it('persists JSON lines and replays them on reopen through the same rules', async () => {
    const path = tempFile();
    const first = new AnchorWitness({ path });
    expect(await first.records()).toEqual([]);
    expect(await first.publish(HEAD_A)).toBe(true);
    expect(await first.publish(HEAD_B)).toBe(true);
    expect(readFileSync(path, 'utf8').trimEnd().split('\n')).toHaveLength(2);

    const reopened = new AnchorWitness({ path });
    expect(await reopened.records()).toEqual([HEAD_A, HEAD_B]);
    expect(await reopened.publish(HEAD_B)).toBe(false);
    await expect(reopened.publish({ ...HEAD_B, hash: 'e'.repeat(64) })).rejects.toMatchObject({
      code: ANCHOR_CONFLICT,
    });

    // An identical replay of an older anchored position stays idempotent; a position
    // that was never anchored behind the head is a rollback. A failed publication
    // leaves the witness able to accept the next valid one.
    expect(await reopened.publish(HEAD_A)).toBe(false);
    expect(await reopened.publish(HEAD_C)).toBe(true);

    const rollbackPath = tempFile();
    const firstWriter = new AnchorWitness({ path: rollbackPath });
    expect(await firstWriter.publish(HEAD_C)).toBe(true);
    const reloaded = new AnchorWitness({ path: rollbackPath });
    await expect(reloaded.publish(HEAD_B)).rejects.toMatchObject({ code: ANCHOR_ROLLBACK, anchoredSeq: 3 });
  });

  it('accepts an identical duplicate line while loading and refuses damaged lines', async () => {
    const duplicate = tempFile();
    writeFileSync(duplicate, `${JSON.stringify(HEAD_A)}\n${JSON.stringify(HEAD_A)}\n`);
    expect(await new AnchorWitness({ path: duplicate }).records()).toEqual([HEAD_A]);

    const notJson = tempFile();
    writeFileSync(notJson, 'not json\n');
    await expect(new AnchorWitness({ path: notJson }).records()).rejects.toMatchObject({
      name: 'AnchorRecordError',
      code: ANCHOR_RECORD,
    });

    const badShape = tempFile();
    writeFileSync(badShape, `${JSON.stringify({ writer: 'platform', seq: 0, hash: 'a'.repeat(64) })}\n`);
    await expect(new AnchorWitness({ path: badShape }).records()).rejects.toBeInstanceOf(AnchorRecordError);

    const conflicting = tempFile();
    writeFileSync(conflicting, `${JSON.stringify(HEAD_A)}\n${JSON.stringify({ ...HEAD_A, hash: 'e'.repeat(64) })}\n`);
    await expect(new AnchorWitness({ path: conflicting }).records()).rejects.toBeInstanceOf(AnchorConflictError);
  });

  it('propagates a read failure that is not a missing file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'it344-anchors-dir-'));
    tempDirs.push(dir);
    await expect(new AnchorWitness({ path: dir }).records()).rejects.toThrow();
  });
});

describe('AuditAnchorPublisher', () => {
  it('confirms the trail, anchors every head, and reports missing or stale anchors', async () => {
    const { trail, loop } = await realTrail();
    const witness = new AnchorWitness();
    const publisher = new AuditAnchorPublisher({ trail, witness });

    const before = await publisher.verify();
    expect(before.ok).toBe(true);
    expect(before.external).toMatchObject({
      provided: 0,
      anchored: false,
      headAnchored: [],
      headUnanchored: ['platform', 'tenant/t-1'],
    });
    const strict = await publisher.verify({ requireAnchors: true });
    expect(strict.ok).toBe(false);
    expect(strict.external.anchored).toBe(false);

    const callsBefore = loop.barrierCalls;
    const first = await publisher.publish();
    expect(loop.barrierCalls).toBeGreaterThanOrEqual(callsBefore + 2);
    expect(first.written).toBe(2);
    expect(first.existing).toBe(0);
    expect(first.heads.map((head) => head.writer)).toEqual(['platform', 'tenant/t-1']);
    expect(await publisher.anchors()).toEqual(first.heads);

    const after = await publisher.verify({ requireAnchors: true });
    expect(after.ok).toBe(true);
    expect(after.external).toMatchObject({
      provided: 2,
      matched: 2,
      anchored: true,
      headAnchored: ['platform', 'tenant/t-1'],
      headUnanchored: [],
    });

    const again = await publisher.publish();
    expect(again).toMatchObject({ written: 0, existing: 2 });

    await trail.append({ writer: 'platform', idempotencyKey: 'k-4', entry: draft({ id: 'd' }) });
    const stale = await publisher.verify();
    expect(stale.external).toMatchObject({
      provided: 2,
      anchored: false,
      headAnchored: ['tenant/t-1'],
      headUnanchored: ['platform'],
    });
    const updated = await publisher.publish();
    expect(updated).toMatchObject({ written: 1, existing: 1 });
    expect((await publisher.verify({ requireAnchors: true })).external.anchored).toBe(true);
  });

  it('refuses to anchor a trail whose verification failed', async () => {
    const witness = new AnchorWitness();
    const publisher = new AuditAnchorPublisher({ trail: invalidTrail(), witness });
    await expect(publisher.publish()).rejects.toMatchObject({
      name: 'AnchorTrailInvalidError',
      code: ANCHOR_TRAIL_INVALID,
      entries: 3,
      failures: 1,
    });
    await expect(publisher.publish()).rejects.toBeInstanceOf(AnchorTrailInvalidError);
    expect(await witness.records()).toEqual([]);
  });

  it('propagates the witness refusal when a trail head was re-signed or moved back', async () => {
    const { trail } = await realTrail();
    const conflictWitness = new AnchorWitness();
    await conflictWitness.publish({ writer: 'platform', seq: 2, hash: 'e'.repeat(64) });
    const conflicting = new AuditAnchorPublisher({ trail, witness: conflictWitness });
    await expect(conflicting.publish()).rejects.toMatchObject({ code: ANCHOR_CONFLICT });

    const rollbackWitness = new AnchorWitness();
    await rollbackWitness.publish({ writer: 'platform', seq: 5, hash: 'e'.repeat(64) });
    const rolling = new AuditAnchorPublisher({ trail, witness: rollbackWitness });
    await expect(rolling.publish()).rejects.toMatchObject({ code: ANCHOR_ROLLBACK });
  });

  it('reports an anchor mismatch against the committed trail', async () => {
    const { trail } = await realTrail();
    const witness = new AnchorWitness();
    const publisher = new AuditAnchorPublisher({ trail, witness });
    await publisher.publish();
    const path = tempFile();
    writeFileSync(
      path,
      `${JSON.stringify({ writer: 'platform', seq: 1, hash: 'e'.repeat(64) })}\n` +
        `${JSON.stringify({ writer: 'platform', seq: 2, hash: 'f'.repeat(64) })}\n` +
        `${JSON.stringify({ writer: 'tenant/t-1', seq: 1, hash: 'd'.repeat(64) })}\n`,
    );
    const tampered = new AuditAnchorPublisher({ trail, witness: new AnchorWitness({ path }) });
    const report = await tampered.verify();
    expect(report.ok).toBe(false);
    expect(report.external.mismatched).toHaveLength(3);
    expect(report.external.anchored).toBe(false);
    expect(report.external.unanchored).toBe(0);
  });
});

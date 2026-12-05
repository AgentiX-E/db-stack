/**
 * IT-179 lane C — engine-agnostic cross-group transaction coordinator.
 *
 * A saga-style state machine: the coordinator decides phase transitions while
 * every side effect is performed through optional callback ports backed here
 * by real in-memory maps and call logs. No mock modules and no behaviour-
 * faking stubs are used. Missing capabilities refuse by a stable named reason
 * instead of silently degrading.
 */

import { describe, it, expect } from 'vitest';
import { CrossGroupTxn, type TxnParticipant, type ICrossGroupTxnPorts } from '../../multiraft/CrossGroupTxn';

/** Real in-memory port implementation with an ordered call log. */
class MemoryPorts implements ICrossGroupTxnPorts {
  readonly calls: string[] = [];
  readonly prepareResults = new Map<string, boolean>();
  readonly commitResults = new Map<string, boolean>();
  readonly compensateResults = new Map<string, boolean>();
  onCompensate?: (participant: TxnParticipant) => void;

  prepare(participant: TxnParticipant): boolean {
    this.calls.push(`prepare:${participant.opId}`);
    return this.prepareResults.get(participant.opId) ?? true;
  }

  commit(participant: TxnParticipant): boolean {
    this.calls.push(`commit:${participant.opId}`);
    return this.commitResults.get(participant.opId) ?? true;
  }

  compensate(participant: TxnParticipant): boolean {
    this.onCompensate?.(participant);
    this.calls.push(`compensate:${participant.opId}`);
    return this.compensateResults.get(participant.opId) ?? true;
  }
}

function participants(...opIds: string[]): TxnParticipant[] {
  return opIds.map((opId) => ({ groupId: `g-${opId}`, opId }));
}

describe('IT-179 CrossGroupTxn', () => {
  describe('happy path', () => {
    it('prepares and commits every participant in order', () => {
      const ports = new MemoryPorts();
      const txn = new CrossGroupTxn('t-1', ports);
      const prepared = txn.prepare(participants('a', 'b', 'c'));

      expect(prepared.phase).toBe('prepared');
      expect(prepared.prepared).toEqual(['a', 'b', 'c']);
      expect(prepared.committed).toEqual([]);
      expect(txn.getPhase()).toBe('prepared');

      const committed = txn.commit();
      expect(committed.phase).toBe('committed');
      expect(committed.prepared).toEqual(['a', 'b', 'c']);
      expect(committed.committed).toEqual(['a', 'b', 'c']);
      expect(committed.aborted).toEqual([]);
      expect(committed.reason).toBeUndefined();
      expect(txn.getPhase()).toBe('committed');
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b', 'prepare:c', 'commit:a', 'commit:b', 'commit:c']);
    });

    it('prepares and commits an empty participant list', () => {
      const ports = new MemoryPorts();
      const txn = new CrossGroupTxn('t-empty', ports);
      expect(txn.prepare([]).phase).toBe('prepared');
      const committed = txn.commit();
      expect(committed.phase).toBe('committed');
      expect(committed.prepared).toEqual([]);
      expect(committed.committed).toEqual([]);
      expect(ports.calls).toEqual([]);
    });
  });

  describe('prepare failure and compensation', () => {
    it('aborts and compensates previously prepared participants in reverse order', () => {
      const ports = new MemoryPorts();
      ports.prepareResults.set('c', false);
      const txn = new CrossGroupTxn('t-2', ports);

      const outcome = txn.prepare(participants('a', 'b', 'c'));
      expect(outcome.phase).toBe('aborted');
      expect(outcome.reason).toBe('E_PREPARE_REFUSED');
      expect(outcome.prepared).toEqual([]);
      expect(outcome.committed).toEqual([]);
      expect(outcome.aborted).toEqual(['b', 'a']);
      expect(txn.getPhase()).toBe('aborted');
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b', 'prepare:c', 'compensate:b', 'compensate:a']);
    });

    it('does not compensate when the first prepare fails', () => {
      const ports = new MemoryPorts();
      ports.prepareResults.set('a', false);
      const outcome = new CrossGroupTxn('t-3', ports).prepare(participants('a', 'b'));
      expect(outcome.reason).toBe('E_PREPARE_REFUSED');
      expect(outcome.aborted).toEqual([]);
      expect(ports.calls).toEqual(['prepare:a']);
    });

    it('reports E_CAPABILITY_GAP when the prepare port is missing', () => {
      const outcome = new CrossGroupTxn('t-4').prepare(participants('a'));
      expect(outcome.phase).toBe('aborted');
      expect(outcome.reason).toBe('E_CAPABILITY_GAP');
      expect(outcome.prepared).toEqual([]);
    });

    it('keeps uncompensated participants when the compensate port is missing', () => {
      const ports = new MemoryPorts();
      ports.prepareResults.set('b', false);
      const prepareOnly: ICrossGroupTxnPorts = { prepare: (p) => ports.prepare(p) };
      const outcome = new CrossGroupTxn('t-5', prepareOnly).prepare(participants('a', 'b'));
      expect(outcome.phase).toBe('aborted');
      expect(outcome.reason).toBe('E_CAPABILITY_GAP');
      expect(outcome.prepared).toEqual(['a']);
      expect(outcome.aborted).toEqual([]);
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b']);
    });

    it('reports E_COMPENSATION_REFUSED and continues best-effort rollback', () => {
      const ports = new MemoryPorts();
      ports.prepareResults.set('c', false);
      ports.compensateResults.set('b', false);
      const outcome = new CrossGroupTxn('t-6', ports).prepare(participants('a', 'b', 'c'));
      expect(outcome.reason).toBe('E_COMPENSATION_REFUSED');
      expect(outcome.prepared).toEqual(['b']);
      expect(outcome.aborted).toEqual(['a']);
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b', 'prepare:c', 'compensate:b', 'compensate:a']);
    });

    it('exposes the compensating phase to compensation callbacks', () => {
      const ports = new MemoryPorts();
      ports.prepareResults.set('b', false);
      const seenPhases: string[] = [];
      ports.onCompensate = () => seenPhases.push(txn.getPhase());
      const txn = new CrossGroupTxn('t-7', ports);
      const outcome = txn.prepare(participants('a', 'b'));
      expect(seenPhases).toEqual(['compensating']);
      expect(outcome.phase).toBe('aborted');
    });
  });

  describe('commit failure and compensation', () => {
    it('refuses by name and compensates all prepared participants when commit is missing', () => {
      const ports = new MemoryPorts();
      const commitless: ICrossGroupTxnPorts = {
        prepare: (p) => ports.prepare(p),
        compensate: (p) => ports.compensate(p),
      };
      const txn = new CrossGroupTxn('t-8', commitless);
      txn.prepare(participants('a', 'b'));
      const outcome = txn.commit();
      expect(outcome.phase).toBe('compensated');
      expect(outcome.reason).toBe('E_CAPABILITY_GAP');
      expect(outcome.prepared).toEqual([]);
      expect(outcome.committed).toEqual([]);
      expect(outcome.aborted).toEqual(['b', 'a']);
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b', 'compensate:b', 'compensate:a']);
    });

    it('compensates in reverse order when a commit call returns false', () => {
      const ports = new MemoryPorts();
      ports.commitResults.set('b', false);
      const txn = new CrossGroupTxn('t-9', ports);
      txn.prepare(participants('a', 'b', 'c'));
      const outcome = txn.commit();
      expect(outcome.phase).toBe('compensated');
      expect(outcome.reason).toBe('E_COMMIT_REFUSED');
      expect(outcome.committed).toEqual([]);
      expect(outcome.prepared).toEqual([]);
      expect(outcome.aborted).toEqual(['c', 'b', 'a']);
      expect(ports.calls).toEqual([
        'prepare:a',
        'prepare:b',
        'prepare:c',
        'commit:a',
        'commit:b',
        'compensate:c',
        'compensate:b',
        'compensate:a',
      ]);
    });
  });

  describe('idempotency and phase guards', () => {
    it('does not double-commit when commit is called twice', () => {
      const ports = new MemoryPorts();
      const txn = new CrossGroupTxn('t-10', ports);
      txn.prepare(participants('a', 'b'));
      const first = txn.commit();
      const second = txn.commit();
      expect(second).toEqual(first);
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b', 'commit:a', 'commit:b']);
    });

    it('deduplicates participants by opId during prepare', () => {
      const ports = new MemoryPorts();
      const outcome = new CrossGroupTxn('t-11', ports).prepare(participants('a', 'b', 'a', 'b'));
      expect(outcome.prepared).toEqual(['a', 'b']);
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b']);
    });

    it('does not double-prepare when prepare is repeated with the same participants', () => {
      const ports = new MemoryPorts();
      const txn = new CrossGroupTxn('t-12', ports);
      const first = txn.prepare(participants('a', 'b'));
      const second = txn.prepare(participants('a', 'b'));
      expect(second).toEqual(first);
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b']);
    });

    it('refuses a changed participant set after prepare by name', () => {
      const ports = new MemoryPorts();
      const txn = new CrossGroupTxn('t-13', ports);
      txn.prepare(participants('a', 'b'));
      const outcome = txn.prepare(participants('a', 'c'));
      expect(outcome.phase).toBe('prepared');
      expect(outcome.reason).toBe('E_INVALID_PHASE');
      expect(outcome.prepared).toEqual(['a', 'b']);
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b']);
    });

    it('refuses a changed participant count after prepare by name', () => {
      const ports = new MemoryPorts();
      const txn = new CrossGroupTxn('t-14', ports);
      txn.prepare(participants('a', 'b'));
      expect(txn.prepare(participants('a')).reason).toBe('E_INVALID_PHASE');
      expect(ports.calls).toEqual(['prepare:a', 'prepare:b']);
    });

    it('refuses commit before prepare by name without side effects', () => {
      const ports = new MemoryPorts();
      const txn = new CrossGroupTxn('t-15', ports);
      const outcome = txn.commit();
      expect(outcome.phase).toBe('pending');
      expect(outcome.reason).toBe('E_COMMIT_BEFORE_PREPARE');
      expect(ports.calls).toEqual([]);
    });

    it('refuses commit after an abort by name', () => {
      const ports = new MemoryPorts();
      ports.prepareResults.set('a', false);
      const txn = new CrossGroupTxn('t-16', ports);
      txn.prepare(participants('a'));
      const before = txn.getOutcome();
      const outcome = txn.commit();
      expect(outcome.phase).toBe('aborted');
      expect(outcome.reason).toBe('E_INVALID_PHASE');
      expect(txn.getOutcome()).toEqual(before);
    });

    it('refuses prepare after commit by name', () => {
      const ports = new MemoryPorts();
      const txn = new CrossGroupTxn('t-17', ports);
      txn.prepare(participants('a'));
      txn.commit();
      const outcome = txn.prepare(participants('a'));
      expect(outcome.phase).toBe('committed');
      expect(outcome.reason).toBe('E_INVALID_PHASE');
      expect(ports.calls).toEqual(['prepare:a', 'commit:a']);
    });

    it('returns a defensive outcome snapshot', () => {
      const txn = new CrossGroupTxn('t-18', new MemoryPorts());
      txn.prepare(participants('a'));
      const snapshot = txn.getOutcome();
      snapshot.prepared.push('injected');
      snapshot.aborted.push('injected');
      expect(txn.getOutcome()).toEqual({
        txnId: 't-18',
        phase: 'prepared',
        prepared: ['a'],
        committed: [],
        aborted: [],
      });
    });
  });
});

/**
 * IT-278 — the move, and the four ways it can be refused.
 *
 * A migration is tested by what it does when it fails, because that is the half a deployment
 * cannot rehearse: `quiesce` failing must leave the key where it was, `adopt` failing must put
 * it back, and a failure to put it back must be reported as the outage it is rather than as
 * the failed move it started as. Every case asserts the call *sequence*, not only the result —
 * an `adopt` before a `quiesce` would pass a result-only assertion and lose a grant.
 */

import { describe, expect, it } from 'vitest';

import {
  DecisionMigrationFailed,
  decodeDecisionSnapshot,
  migrateDecision,
  type DecisionSnapshot,
  type DecisionTransferPort,
} from '../DecisionMigration';
import { DecisionWireError } from '../RemoteDecisionLog';

/** A port that records what it was asked, in order, and answers with whatever it was told to. */
function recordingPort(answers: {
  quiesce?: () => Promise<DecisionSnapshot>;
  adopt?: () => Promise<void>;
  resume?: () => Promise<void>;
}): { port: DecisionTransferPort; calls: string[] } {
  const calls: string[] = [];
  const port: DecisionTransferPort = {
    quiesce: async (site, key) => {
      calls.push(`quiesce:${site}:${key}`);
      return answers.quiesce === undefined ? { present: true, value: { taken: 60 } } : answers.quiesce();
    },
    adopt: async (site, key, snapshot) => {
      calls.push(`adopt:${site}:${key}:${JSON.stringify(snapshot)}`);
      await answers.adopt?.();
    },
    resume: async (site, key) => {
      calls.push(`resume:${site}:${key}`);
      await answers.resume?.();
    },
  };
  return { port, calls };
}

describe('IT-278 migrateDecision — the order it refuses to change', () => {
  it('quiesces before it adopts, and answers with the value that survived', async () => {
    const { port, calls } = recordingPort({});

    const snapshot = await migrateDecision({ key: 'orders:budget', from: 'dc-a', to: 'dc-b', transfer: port });

    expect(snapshot).toEqual({ present: true, value: { taken: 60 } });
    // The sequence is the safety property: an adopt that ran first would have copied a value
    // the old owner might still have been changing.
    expect(calls).toEqual([
      'quiesce:dc-a:orders:budget',
      'adopt:dc-b:orders:budget:{"present":true,"value":{"taken":60}}',
    ]);
  });

  it('carries absence as absence, not as a null the new owner would compare against', async () => {
    const { port, calls } = recordingPort({ quiesce: async () => ({ present: false }) });

    await migrateDecision({ key: 'orders:budget', from: 'dc-a', to: 'dc-b', transfer: port });

    // `{present: false}` and `{present: true, value: null}` are different starting points, and
    // the second one is a grant of 60 to whoever asks first.
    expect(calls[1]).toBe('adopt:dc-b:orders:budget:{"present":false}');
  });

  it('refuses a move to the site that already owns the key, before touching anyone', async () => {
    const { port, calls } = recordingPort({});

    const failed = migrateDecision({ key: 'k', from: 'dc-a', to: 'dc-a', transfer: port });

    await expect(failed).rejects.toBeInstanceOf(DecisionMigrationFailed);
    await expect(failed).rejects.toMatchObject({ stage: 'plan', code: 'E_DECISION_MIGRATION', from: 'dc-a' });
    // The sentence names the site and the reason: a move refused for being a no-op must not read
    // like a move refused for being unsafe.
    await expect(failed).rejects.toThrow(/site 'dc-a' already owns 'k', so there is nothing to move/);
    expect(calls).toEqual([]);
  });
});

describe('IT-278 migrateDecision — a quiesce that failed moves nothing', () => {
  it('reports the key as still served where it is', async () => {
    const { port, calls } = recordingPort({
      quiesce: async () => {
        throw new Error('socket closed');
      },
    });

    const failed = migrateDecision({ key: 'orders:budget', from: 'dc-a', to: 'dc-b', transfer: port });

    await expect(failed).rejects.toMatchObject({ stage: 'quiesce', code: 'E_DECISION_MIGRATION' });
    await expect(failed).rejects.toThrow(/still served there/);
    // No adopt and no resume: nothing was stopped, so there is nothing to put back.
    expect(calls).toEqual(['quiesce:dc-a:orders:budget']);
  });

  it('keeps the transport diagnosis as the cause rather than replacing it', async () => {
    const closed = new Error('socket closed');
    const { port } = recordingPort({
      quiesce: async () => {
        throw closed;
      },
    });

    await expect(migrateDecision({ key: 'k', from: 'dc-a', to: 'dc-b', transfer: port })).rejects.toMatchObject({
      cause: closed,
    });
  });

  it('refuses a snapshot that does not say whether it holds anything', async () => {
    const { port, calls } = recordingPort({
      quiesce: async () => ({ value: { taken: 60 } }) as unknown as DecisionSnapshot,
    });

    const failed = migrateDecision({ key: 'k', from: 'dc-a', to: 'dc-b', transfer: port });

    await expect(failed).rejects.toMatchObject({ stage: 'quiesce', cause: expect.any(DecisionWireError) });
    // The `what` passed to the decoder is in the cause, so an operator knows which peer answered
    // badly. Without it the message is a sentence with no subject.
    await expect(failed).rejects.toMatchObject({
      cause: { message: expect.stringContaining("quiesce reply from 'dc-a'") },
    });
    expect(calls).toHaveLength(1);
  });

  it('refuses a snapshot that says nothing and carries something', async () => {
    const { port } = recordingPort({
      quiesce: async () => ({ present: false, value: { taken: 60 } }) as unknown as DecisionSnapshot,
    });

    const failed = migrateDecision({ key: 'k', from: 'dc-a', to: 'dc-b', transfer: port });

    await expect(failed).rejects.toMatchObject({ stage: 'quiesce', cause: expect.any(DecisionWireError) });
    // The contradiction is named on the cause: the move's message says what the deployment must
    // do, the wire error says what the peer sent.
    await expect(failed).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/present: false.*carries a 'value'/) },
    });
  });

  it('does not wrap a refusal that is already a migration failure', async () => {
    const own = new DecisionMigrationFailed('something the port decided', 'quiesce', 'k', 'dc-a', 'dc-b');
    const { port } = recordingPort({
      quiesce: async () => {
        throw own;
      },
    });

    // Double-wrapping would name sites twice and put a `cause` in front of the diagnosis.
    await expect(migrateDecision({ key: 'k', from: 'dc-a', to: 'dc-b', transfer: port })).rejects.toBe(own);
  });
});

describe('IT-278 migrateDecision — an adopt that failed puts the key back', () => {
  it('resumes the old owner, and says the key is serving again', async () => {
    const { port, calls } = recordingPort({
      adopt: async () => {
        throw new Error('no route to dc-b');
      },
    });

    const failed = migrateDecision({ key: 'orders:budget', from: 'dc-a', to: 'dc-b', transfer: port });

    await expect(failed).rejects.toMatchObject({ stage: 'adopt' });
    await expect(failed).rejects.toThrow(/serving it again/);
    // The adopt failure is the diagnosis for *this* page: the rollback succeeded, so the reason
    // the move stopped is the only thing left to read.
    await expect(failed).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'no route to dc-b' }),
    });
    // Third call is the rollback: the old owner had stopped, and a key nobody serves is an
    // outage that a refused move must not leave behind.
    expect(calls).toEqual([
      'quiesce:dc-a:orders:budget',
      'adopt:dc-b:orders:budget:{"present":true,"value":{"taken":60}}',
      'resume:dc-a:orders:budget',
    ]);
  });

  it('reports an outage when the rollback fails too, with both causes kept', async () => {
    const adoptCause = new Error('no route to dc-b');
    const resumeCause = new Error('no route to dc-a');
    const { port } = recordingPort({
      adopt: async () => {
        throw adoptCause;
      },
      resume: async () => {
        throw resumeCause;
      },
    });

    const failed = migrateDecision({ key: 'orders:budget', from: 'dc-a', to: 'dc-b', transfer: port });

    await expect(failed).rejects.toMatchObject({ stage: 'resume' });
    await expect(failed).rejects.toThrow(/out of service/);
    const error: DecisionMigrationFailed = await failed.then(
      () => {
        throw new Error('the move was expected to fail');
      },
      (reason: unknown) => reason as DecisionMigrationFailed,
    );
    // Both halves are in the aggregate: the adopt failure explains the move, the resume failure
    // explains why nobody is serving the budget now.
    expect(error.cause).toBeInstanceOf(AggregateError);
    expect((error.cause as AggregateError).errors).toEqual([adoptCause, resumeCause]);
    // The aggregate's own sentence says what was aggregated. An `AggregateError` with no message
    // prints as a list of causes, which is a stack trace rather than a report.
    expect((error.cause as AggregateError).message).toBe('adopt and resume both failed');
  });
});

describe('IT-278 migrateDecision — a retry is the same move', () => {
  it('succeeds on a second attempt after a quiesce that failed once', async () => {
    let attempts = 0;
    const { port, calls } = recordingPort({
      quiesce: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('timeout');
        return { present: true, value: { taken: 60 } };
      },
    });

    await expect(
      migrateDecision({ key: 'orders:budget', from: 'dc-a', to: 'dc-b', transfer: port }),
    ).rejects.toMatchObject({ stage: 'quiesce' });

    const snapshot = await migrateDecision({ key: 'orders:budget', from: 'dc-a', to: 'dc-b', transfer: port });

    expect(snapshot).toEqual({ present: true, value: { taken: 60 } });
    // The retry re-asks the old owner rather than assuming the first half happened.
    expect(calls.filter((call) => call.startsWith('quiesce'))).toHaveLength(2);
    expect(calls.filter((call) => call.startsWith('adopt'))).toHaveLength(1);
  });
});

describe('IT-278 DecisionMigrationFailed', () => {
  it('names itself and its code, because both are grepped', () => {
    const error = new DecisionMigrationFailed('a key that did not move', 'adopt', 'k', 'dc-a', 'dc-b');

    expect(error.name).toBe('DecisionMigrationFailed');
    expect(error.code).toBe('E_DECISION_MIGRATION');
    expect(error.message).toBe('E_DECISION_MIGRATION: a key that did not move');
    expect([error.stage, error.key, error.from, error.to]).toEqual(['adopt', 'k', 'dc-a', 'dc-b']);
  });
});

describe('IT-278 decodeDecisionSnapshot', () => {
  it('keeps a held null as a value, because a released reservation is null', () => {
    expect(decodeDecisionSnapshot({ present: true, value: null })).toEqual({ present: true, value: null });
  });

  it('carries absence without a value field', () => {
    expect(decodeDecisionSnapshot({ present: false })).toEqual({ present: false });
  });

  it('refuses a reply that is not an object, naming the operation and the value', () => {
    for (const reply of [null, 'present', 42, [true]]) {
      expect(() => decodeDecisionSnapshot(reply, 'transfer reply')).toThrow(DecisionWireError);
    }
    expect(() => decodeDecisionSnapshot(undefined, 'quiesce reply')).toThrow(
      /^E_DECISION_WIRE: quiesce reply is not an object: undefined$/,
    );
  });

  it('names itself a snapshot when the caller did not say what it was', () => {
    // The default is what every deployment that forgets the second argument gets, and a message
    // beginning with a space is a message with no subject.
    expect(() => decodeDecisionSnapshot(null)).toThrow(/^E_DECISION_WIRE: snapshot is not an object: null$/);
  });

  it('refuses a presence it cannot read', () => {
    expect(() => decodeDecisionSnapshot({})).toThrow(/no boolean 'present'/);
    expect(() => decodeDecisionSnapshot({ present: 'yes', value: 1 })).toThrow(/no boolean 'present'/);
  });

  it('refuses present-and-no-value, which is not a state this port has', () => {
    expect(() => decodeDecisionSnapshot({ present: true })).toThrow(/present: true.*no 'value'/);
  });
});

/**
 * The wire half, judged at the boundary where its two bugs live.
 *
 * A decision that crosses a datacenter loses its meaning in two places: an expectation of
 * "nothing" that becomes `null` in JSON, and a lost comparison whose reply carries no value
 * so the retry computes against nothing. Both are asserted by inspecting the request that
 * left and the reply that was refused — the transport is a stub here on purpose, because what
 * is under test is the contract, not the socket.
 */

import {
  DECISION_WIRE_ERROR,
  DecisionWireError,
  RemoteDecisionLog,
  decodeDecisionCasReply,
  decodeDecisionReadReply,
} from '../RemoteDecisionLog';
import type { DecisionRequest, DecisionTransport } from '../RemoteDecisionLog';

import { describe, expect, it } from 'vitest';

/** A transport that answers whatever the case says, and records what it was asked. */
function stubTransport(reply: unknown): DecisionTransport & { readonly calls: Array<[string, DecisionRequest]> } {
  const calls: Array<[string, DecisionRequest]> = [];
  return {
    calls,
    call: async (site, request) => {
      calls.push([site, request]);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
}

describe('RemoteDecisionLog.read', () => {
  it('asks the bound site, and no other', async () => {
    const transport = stubTransport({ found: false });
    const log = new RemoteDecisionLog(transport, 'dc-a');

    await log.read('budget');
    expect(transport.calls).toEqual([['dc-a', { op: 'read', key: 'budget' }]]);
    expect(log.site).toBe('dc-a');
  });

  it('answers the value the owner holds', async () => {
    const log = new RemoteDecisionLog(stubTransport({ found: true, value: { taken: 60 } }), 'dc-a');
    await expect(log.read('budget')).resolves.toEqual({ taken: 60 });
  });

  it('answers a held null as null, not as absence', async () => {
    const log = new RemoteDecisionLog(stubTransport({ found: true, value: null }), 'dc-a');
    await expect(log.read('budget')).resolves.toBeNull();
  });

  it('answers undefined only when the owner says it holds nothing', async () => {
    const log = new RemoteDecisionLog(stubTransport({ found: false }), 'dc-a');
    await expect(log.read('budget')).resolves.toBeUndefined();
  });
});

describe('RemoteDecisionLog.compareAndSet', () => {
  it('states absence rather than sending null for it', async () => {
    const transport = stubTransport({ applied: true, valuePresent: true, value: 60, attempts: 1 });
    const log = new RemoteDecisionLog(transport, 'dc-a');

    await log.compareAndSet('budget', undefined, 60);
    const [, request] = transport.calls[0] as [string, DecisionRequest];
    expect(request).toEqual({ op: 'cas', key: 'budget', expectPresent: false, next: 60 });
    expect('expect' in request).toBe(false);
  });

  it('sends a held null as present, because null is a value the log can hold', async () => {
    const transport = stubTransport({ applied: true, valuePresent: true, value: 60, attempts: 1 });
    const log = new RemoteDecisionLog(transport, 'dc-a');

    await log.compareAndSet('budget', null, 60);
    expect(transport.calls[0]?.[1]).toEqual({ op: 'cas', key: 'budget', expectPresent: true, expect: null, next: 60 });
  });

  it('carries the committed value of a lost comparison', async () => {
    const log = new RemoteDecisionLog(
      stubTransport({ applied: false, valuePresent: true, value: 60, attempts: 3 }),
      'dc-a',
    );
    await expect(log.compareAndSet('budget', 0, 60)).resolves.toEqual({ applied: false, value: 60, attempts: 3 });
  });

  it('answers a comparison lost to absence as absent, not as null', async () => {
    // Two callers create one key; the loser finds nothing there. The retry has to compute
    // from absent — a `null` would make `held?.taken ?? 0` right by luck and a `held.taken`
    // read wrong by crash.
    const log = new RemoteDecisionLog(stubTransport({ applied: false, valuePresent: false }), 'dc-a');
    await expect(log.compareAndSet('budget', 0, 60)).resolves.toEqual({
      applied: false,
      value: undefined,
      attempts: 1,
    });
  });

  it('reports one attempt when the site does not count them', async () => {
    const log = new RemoteDecisionLog(stubTransport({ applied: true, valuePresent: true, value: 1 }), 'dc-a');
    await expect(log.compareAndSet('budget', undefined, 1)).resolves.toEqual({ applied: true, value: 1, attempts: 1 });
  });
});

describe('decodeDecisionReadReply', () => {
  it('refuses a reply that is not an object, and says which operation and value', () => {
    for (const reply of [null, 'found', 42, [true]]) {
      expect(() => decodeDecisionReadReply(reply)).toThrow(DecisionWireError);
    }
    // The operation and the offending value are in the message: an operator's next step is
    // to open the process that answered, and "malformed reply" does not say which one.
    expect(() => decodeDecisionReadReply(undefined)).toThrow(
      /^E_DECISION_WIRE: read reply is not an object: undefined$/,
    );
    expect(() => decodeDecisionReadReply(['found'])).toThrow(/read reply is not an object: \["found"\]/);
  });

  it('refuses a reply with no boolean found', () => {
    expect(() => decodeDecisionReadReply({})).toThrow(/no boolean 'found'/);
    expect(() => decodeDecisionReadReply({ found: 'yes', value: 1 })).toThrow(/no boolean 'found'/);
  });

  it('refuses "found" with no value, because a log cannot hold undefined', () => {
    expect(() => decodeDecisionReadReply({ found: true })).toThrow(/carries no 'value'/);
  });

  it('accepts "not found" with no value, and drops a stray one', () => {
    expect(decodeDecisionReadReply({ found: false, value: 1 })).toEqual({ found: false });
  });
});

describe('decodeDecisionCasReply', () => {
  it('refuses a reply that is not an object, naming the comparison', () => {
    expect(() => decodeDecisionCasReply(undefined)).toThrow(DECISION_WIRE_ERROR);
    expect(() => decodeDecisionCasReply([])).toThrow(/cas reply is not an object: \[\]/);
  });

  it('refuses a reply with no boolean applied', () => {
    expect(() => decodeDecisionCasReply({ valuePresent: true, value: 1 })).toThrow(/no boolean 'applied'/);
    expect(() => decodeDecisionCasReply({ applied: 1, valuePresent: true, value: 1 })).toThrow(/no boolean 'applied'/);
  });

  it('refuses a reply that will not state whether the log holds anything', () => {
    expect(() => decodeDecisionCasReply({ applied: false })).toThrow(/no boolean 'valuePresent'/);
    expect(() => decodeDecisionCasReply({ applied: true, value: 1 })).toThrow(/no boolean 'valuePresent'/);
  });

  it('refuses a lost comparison that says it holds something and does not say what', () => {
    expect(() => decodeDecisionCasReply({ applied: false, valuePresent: true })).toThrow(/carries no 'value'/);
  });

  it('refuses a won comparison that does not say what was written', () => {
    expect(() => decodeDecisionCasReply({ applied: true, valuePresent: true })).toThrow(/carries no 'value'/);
  });

  it('refuses a value on a reply that says there is none', () => {
    expect(() => decodeDecisionCasReply({ applied: false, valuePresent: false, value: 60 })).toThrow(
      /carries a 'value'/,
    );
  });

  it('refuses a counting that cannot be a count', () => {
    for (const attempts of [0, -1, 1.5, '2']) {
      expect(() => decodeDecisionCasReply({ applied: true, valuePresent: true, value: 1, attempts })).toThrow(
        /non-positive integer 'attempts'/,
      );
    }
  });

  it('keeps a count it can believe, and leaves an absent one out entirely', () => {
    expect(decodeDecisionCasReply({ applied: true, valuePresent: true, value: 1, attempts: 4 })).toStrictEqual({
      applied: true,
      valuePresent: true,
      value: 1,
      attempts: 4,
    });
    // `toStrictEqual` rather than `toEqual`: an `attempts: undefined` key is a field the
    // remote log would then spread into an outcome, and `toEqual` cannot see the difference.
    expect(decodeDecisionCasReply({ applied: true, valuePresent: true, value: 1 })).toStrictEqual({
      applied: true,
      valuePresent: true,
      value: 1,
    });
  });
});

describe('DecisionWireError', () => {
  it('names itself and its code, because both are grepped', () => {
    const error = new DecisionWireError('a reply nobody can read');
    expect(error.name).toBe('DecisionWireError');
    expect(error.code).toBe('E_DECISION_WIRE');
    expect(error.message).toBe('E_DECISION_WIRE: a reply nobody can read');
  });
});

describe('RemoteDecisionLog failures', () => {
  it('lets a transport rejection through as itself, so the router can name the site', async () => {
    const failure = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const log = new RemoteDecisionLog(stubTransport(failure), 'dc-a');

    await expect(log.read('budget')).rejects.toBe(failure);
    await expect(log.compareAndSet('budget', undefined, 1)).rejects.toBe(failure);
  });

  it('refuses a malformed reply on both operations rather than answering undefined', async () => {
    const readLog = new RemoteDecisionLog(stubTransport({}), 'dc-a');
    await expect(readLog.read('budget')).rejects.toBeInstanceOf(DecisionWireError);

    const casLog = new RemoteDecisionLog(stubTransport({ applied: false }), 'dc-a');
    await expect(casLog.compareAndSet('budget', undefined, 1)).rejects.toBeInstanceOf(DecisionWireError);
  });
});

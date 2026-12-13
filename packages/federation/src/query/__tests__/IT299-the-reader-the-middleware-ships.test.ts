/**
 * IT-299 — the reader the middleware ships, so a host does not parse a status page.
 *
 * `ClosedTimestampLedger` takes a `ClosedTimestampReader` and `ClosedTimestampPoller` calls
 * it on a cadence, and between them a deployment still had to write the parse: find the
 * group row, take four numbers, stamp `observedAt` from its own clock, and decide what a
 * page that is not a status page means. Three suites in this repository had already written
 * that parse slightly differently, which is the evidence that a fourth copy was coming.
 *
 * These cases hold every decision the parse makes, and the divisions of labour around it:
 * the page's shape is this file's question, the numbers are the ledger's, and the transport
 * stays the port's. The last case is the one that matters for a deployment — a member
 * pointed at the wrong endpoint is reported as a node that failed, not as a lagging cluster.
 */

import { describe, it, expect } from 'vitest';

import {
  ClosedTimestampLedger,
  ControlTimestampRefusal,
  controlTimestampReader,
  type MemberStatusPort,
} from '../index.js';

const NOW = 1_767_000_000_000;

/** A status page in the shape C-02 declares, with one group. */
function page(groups: unknown[]): unknown {
  return { alive: true, pid: 41, groups };
}

/** One group row. `over` is merged over a healthy row, so a case states only what it changes. */
function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    groupId: '7',
    replicas: ['node-1', 'node-2', 'node-3'],
    leaderId: 'node-1',
    term: 3,
    commitIndex: 128,
    // The node's own clock, which is not the instant the fact carries: `closedTs` is this
    // minus the margin, and this process stamps `observedAt` when the page arrives.
    closedTimestamp: { closedTs: NOW - 900, closedIndex: 128, observedAt: NOW - 850, marginMs: 50 },
    ...over,
  };
}

function portOf(answer: (member: string) => unknown): MemberStatusPort {
  return {
    status: async (member: string) => {
      const value = answer(member);
      if (value instanceof Error) throw value;
      return value;
    },
  };
}

describe('IT-299 the reader the middleware ships', () => {
  it('turns a member’s page into a fact, with this process’s clock as the age', async () => {
    const reader = controlTimestampReader(
      portOf(() => page([row()])),
      { now: () => NOW + 5 },
    );
    const fact = await reader('east');

    expect(fact).toEqual({
      nodeId: 'east',
      closedTs: NOW - 900,
      closedIndex: 128,
      // Not the page's `observedAt` (NOW - 850): the age a router can act on is its own age
      // for the evidence, and mixing two clocks is how a distributed system acquires an
      // opinion it cannot defend.
      observedAt: NOW + 5,
      marginMs: 50,
    });
  });

  it('matches a numbered group on the wire against a named group in the configuration', async () => {
    // A control plane numbers its groups; a configuration names them. Comparing strictly
    // would make the reader miss every row a real cluster publishes.
    const reader = controlTimestampReader(
      portOf(() => page([row({ groupId: 7 })])),
      { groupId: '7' },
    );

    expect((await reader('east'))?.closedIndex).toBe(128);
  });

  it('takes the only group when the member hosts one, and no group is configured', async () => {
    const reader = controlTimestampReader(portOf(() => page([row()])));

    expect(await reader('east')).toMatchObject({ nodeId: 'east', closedIndex: 128 });
  });

  it('refuses to guess between groups, rather than reporting one shard’s freshness as another’s', async () => {
    const reader = controlTimestampReader(
      portOf(() => page([row({ groupId: '7' }), row({ groupId: '8', commitIndex: 900 })])),
    );

    const refusal = await reader('east').catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ControlTimestampRefusal);
    expect((refusal as ControlTimestampRefusal).code).toBe('E_GROUP_AMBIGUOUS');
    // The message has to be enough to fix the deployment without reading this file.
    expect((refusal as Error).message).toContain('hosts 2 groups');
    expect((refusal as Error).message).toContain('no groupId was configured');
  });

  it('reads the configured group out of a page that carries several', async () => {
    const reader = controlTimestampReader(
      portOf(() =>
        page([
          row({ groupId: '7' }),
          row({
            groupId: '8',
            commitIndex: 900,
            closedTimestamp: { closedTs: NOW - 100, closedIndex: 900, observedAt: NOW - 50, marginMs: 50 },
          }),
        ]),
      ),
      { groupId: '8' },
    );

    expect((await reader('east'))?.closedIndex).toBe(900);
  });

  it('answers “nothing to prove” for a group the page does not carry, and for a row without a proof', async () => {
    const elsewhere = controlTimestampReader(
      portOf(() => page([row({ groupId: '7' })])),
      { groupId: '9' },
    );
    expect(await elsewhere('east')).toBeNull();

    // A row whose `closedTimestamp` is absent is what a node that has not learned a position
    // publishes; the contract says the field disappears rather than being zeroed.
    const { closedTimestamp: _omitted, ...withoutProof } = row();
    const unproven = controlTimestampReader(portOf(() => page([withoutProof])));
    expect(await unproven('east')).toBeNull();

    // And a node hosting no group at all answered, and cannot prove anything.
    const empty = controlTimestampReader(portOf(() => page([])));
    expect(await empty('east')).toBeNull();
  });

  it('refuses a document that is not a status page, naming the array it reads', async () => {
    // The misconfiguration this exists for: a member pointed at `/control/health` — a real
    // endpoint, a real 200, a real JSON document. Read as "nothing to prove" it would make a
    // wrong URL look like a cluster that is merely behind, and the read would be refused for
    // staleness forever with nothing pointing at the fault.
    const reader = controlTimestampReader(portOf(() => ({ alive: true, pid: 41, role: 'member' })));

    const refusal = await reader('east').catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ControlTimestampRefusal);
    expect((refusal as ControlTimestampRefusal).code).toBe('E_CONTROL_PAGE_UNRECOGNIZED');
    expect((refusal as Error).message).toContain('has no groups[] array');
    expect((refusal as Error).message).toContain('/control/status');
  });

  it('refuses a page whose groups are not rows, and a proof that is not an object', async () => {
    for (const document of [
      { groups: 'seven' },
      { groups: [1, 2] },
      // `null` is a statement a foreign control plane can write, and it is not the shape the
      // contract declares: absent means "cannot prove", and a present null means something
      // this reader is not allowed to interpret.
      page([row({ closedTimestamp: null })]),
      // A bare array is a JSON document and not a status page.
      [row()],
      null,
    ]) {
      const refusal = await controlTimestampReader(portOf(() => document))('east').catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(ControlTimestampRefusal);
      expect((refusal as ControlTimestampRefusal).code).toBe('E_CONTROL_PAGE_UNRECOGNIZED');
    }
  });

  it('leaves the numbers to the ledger, which reports the field that is not a fact', async () => {
    // The division of labour, measured through the two modules: this file decides what the
    // page means, the ledger decides whether what it says is a fact — and says which field
    // was not.
    const ledger = new ClosedTimestampLedger();
    const reader = controlTimestampReader(portOf(() => page([row({ closedTimestamp: { closedTs: 'soon' } })])));

    const report = await ledger.refresh(['east'], reader);

    expect(report.rejected).toEqual([{ nodeId: 'east', field: 'closedTs', reason: 'closedTs is not a finite number' }]);
    expect(report.observed).toEqual([]);
    expect(report.failed).toEqual([]);
  });

  it('stays out of the transport’s way: what the port rejects is reported as that node’s failure', async () => {
    const ledger = new ClosedTimestampLedger();
    const reader = controlTimestampReader(
      portOf((member) => {
        if (member === 'west') {
          // A socket error carries the code every operator dashboard counts; a plain
          // `Error` does not, and the report must not invent one.
          throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.4:9600'), { code: 'ECONNREFUSED' });
        }
        if (member === 'north') throw new Error('no route to host');
        return page([row()]);
      }),
    );

    const report = await ledger.refresh(['east', 'west', 'north'], reader);

    expect(report.observed).toEqual(['east']);
    expect(report.failed).toEqual([
      // The code is carried beside the message, because a message is prose and a code is
      // what a dashboard can count.
      { nodeId: 'west', reason: 'connect ECONNREFUSED 10.0.0.4:9600', code: 'ECONNREFUSED' },
      // And an error that carries none is reported without one, rather than with `undefined`.
      { nodeId: 'north', reason: 'no route to host' },
    ]);
    expect(ledger.signal('east')).toEqual({ closedTs: NOW - 900 });
  });
});

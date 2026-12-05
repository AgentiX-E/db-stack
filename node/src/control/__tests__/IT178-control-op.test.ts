/**
 * IT-178-B — generic control-operation protocol.
 *
 * The blueprint (K-26…K-30) requires one cross-cutting protocol for control
 * commands: an opaque command that the host executes, four fixed gates in a
 * fixed order (token -> barrier -> conservation -> coverage), an 11-state
 * lifecycle, idempotency by opId, and a single consensus-log commit point.
 *
 * The processor is engine-agnostic: it never interprets a command and never
 * carries SQL, a driver or a connection in its decision plan. A lexical gate
 * rejects such primitives by name. Hosts supply every capability through
 * injected ports; a missing port fails closed with `E_CAPABILITY_GAP`.
 *
 * No module mocking: ports are real in-memory objects that record their calls.
 */

import { describe, it, expect } from 'vitest';
import {
  ControlOpProcessor,
  CONTROL_STATES,
  type ControlOp,
  type IControlPorts,
  type GateVerdict,
  type ControlState,
} from '../ControlOp';

function op(over: Partial<ControlOp> = {}): ControlOp {
  return {
    opId: 'op-1',
    type: 'create_role',
    command: { kind: 'create_role', roles: ['reader'], threshold: 3 },
    targets: ['G0000'],
    ...over,
  };
}

function pass(): GateVerdict {
  return { passed: true };
}

/** A real in-memory commit log + materializer that count their invocations. */
function fullPorts(): IControlPorts & {
  calls: string[];
  commits: number;
  materializations: number;
} {
  const state = {
    calls: [] as string[],
    commits: 0,
    materializations: 0,
    tokenGate: (_: ControlOp): GateVerdict => {
      state.calls.push('token');
      return pass();
    },
    barrierGate: (_: ControlOp): GateVerdict => {
      state.calls.push('barrier');
      return pass();
    },
    conservationGate: (_: ControlOp): GateVerdict => {
      state.calls.push('conservation');
      return pass();
    },
    coverageGate: (_: ControlOp): GateVerdict => {
      state.calls.push('coverage');
      return pass();
    },
    commit: async (_: ControlOp): Promise<{ index: number }> => {
      state.calls.push('commit');
      state.commits += 1;
      return { index: state.commits };
    },
    materialize: (): void => {
      state.calls.push('materialize');
      state.materializations += 1;
    },
  };
  return state;
}

describe('IT-178-B ControlOpProcessor', () => {
  it('defines exactly eleven named lifecycle states', () => {
    expect(CONTROL_STATES).toHaveLength(11);
    expect(new Set(CONTROL_STATES).size).toBe(11);
  });

  it('drives a valid op through all gates to completed in fixed gate order', async () => {
    const ports = fullPorts();
    const receipt = await new ControlOpProcessor(ports).submit(op());
    expect(receipt.state).toBe('completed');
    expect(receipt.committedIndex).toBe(1);
    expect(ports.calls).toEqual(['token', 'barrier', 'conservation', 'coverage', 'commit', 'materialize']);
  });

  it('emits an ordered transition trace through the eleven states', async () => {
    const processor = new ControlOpProcessor(fullPorts());
    await processor.submit(op());
    const visited = processor.getEvents().map((event) => event.to);
    expect(visited).toEqual([...CONTROL_STATES.filter((state) => state !== 'rejected')]);
    expect(processor.getState('op-1')).toBe('completed');
  });

  it('refuses at the token gate by name without committing', async () => {
    const ports = fullPorts();
    ports.tokenGate = () => ({ passed: false, reason: 'stale token' });
    const receipt = await new ControlOpProcessor(ports).submit(op());
    expect(receipt.state).toBe('rejected');
    expect(receipt.reason).toBe('E_TOKEN_REFUSED');
    expect(receipt.detail).toMatch(/stale token/);
    expect(ports.commits).toBe(0);
  });

  it('refuses at the barrier gate by name without committing', async () => {
    const ports = fullPorts();
    ports.barrierGate = () => ({ passed: false, reason: 'epoch moved' });
    const receipt = await new ControlOpProcessor(ports).submit(op());
    expect(receipt.reason).toBe('E_BARRIER_REFUSED');
    expect(ports.commits).toBe(0);
  });

  it('refuses at the conservation gate by name without committing', async () => {
    const ports = fullPorts();
    ports.conservationGate = () => ({ passed: false, reason: 'quota would drop' });
    const receipt = await new ControlOpProcessor(ports).submit(op());
    expect(receipt.reason).toBe('E_CONSERVATION_REFUSED');
    expect(ports.commits).toBe(0);
  });

  it('refuses at the coverage gate by name without committing', async () => {
    const ports = fullPorts();
    ports.coverageGate = () => ({ passed: false, reason: 'group G0001 uncovered' });
    const receipt = await new ControlOpProcessor(ports).submit(op());
    expect(receipt.reason).toBe('E_COVERAGE_REFUSED');
    expect(ports.commits).toBe(0);
  });

  it('stops at the first failing gate (fixed order is not reordered)', async () => {
    const ports = fullPorts();
    ports.coverageGate = () => {
      ports.calls.push('coverage');
      return { passed: false, reason: 'coverage' };
    };
    ports.tokenGate = () => {
      ports.calls.push('token');
      return { passed: false, reason: 'token' };
    };
    await new ControlOpProcessor(ports).submit(op());
    expect(ports.calls).toEqual(['token']);
  });

  it('fails closed with a named gap when any gate port is absent', async () => {
    const ports = fullPorts();
    delete ports.coverageGate;
    const receipt = await new ControlOpProcessor(ports).submit(op());
    expect(receipt.reason).toBe('E_CAPABILITY_GAP');
    expect(receipt.detail).toMatch(/coverage/i);
    expect(ports.commits).toBe(0);
  });

  it('fails closed with no ports at all', async () => {
    const receipt = await new ControlOpProcessor().submit(op());
    expect(receipt.state).toBe('rejected');
    expect(receipt.reason).toBe('E_CAPABILITY_GAP');
    expect(receipt.committedIndex).toBeUndefined();
  });

  it('rejects a plan carrying an execution primitive by name before commit', async () => {
    const ports = fullPorts();
    const receipt = await new ControlOpProcessor(ports).submit(op({ command: { kind: 'x', sql: 'DROP TABLE users' } }));
    expect(receipt.reason).toBe('E_PLAN_NOT_OPAQUE');
    expect(receipt.detail).toMatch(/sql/);
    expect(ports.commits).toBe(0);
    expect(ports.calls).toEqual([]);
  });

  it('rejects nested execution primitives (driver, connection, dsn)', async () => {
    for (const forbidden of ['driver', 'connection', 'connectionString', 'dsn', 'execute', 'query']) {
      const ports = fullPorts();
      const receipt = await new ControlOpProcessor(ports).submit(
        op({ command: { kind: 'x', nested: { [forbidden]: 'primitive' } } }),
      );
      expect(receipt.reason, `forbidden key ${forbidden}`).toBe('E_PLAN_NOT_OPAQUE');
      expect(ports.commits).toBe(0);
    }
  });

  it('collapses 1000 duplicate deliveries into one commit and one materialization', async () => {
    const ports = fullPorts();
    const processor = new ControlOpProcessor(ports);
    const first = await processor.submit(op());
    let last = first;
    for (let i = 0; i < 999; i += 1) {
      last = await processor.submit(op());
    }
    expect(ports.commits).toBe(1);
    expect(ports.materializations).toBe(1);
    expect(last.committedIndex).toBe(first.committedIndex);
    expect(processor.getState('op-1')).toBe('completed');
    expect(processor.getEvents()).toHaveLength(10); // ten forward transitions, not 10000
  });

  it('names an opId reused with a different command as a conflict', async () => {
    const ports = fullPorts();
    const processor = new ControlOpProcessor(ports);
    await processor.submit(op());
    const conflict = await processor.submit(op({ command: { kind: 'delete_role' } }));
    expect(conflict.reason).toBe('E_OP_ID_CONFLICT');
    expect(ports.commits).toBe(1);
  });

  it('a conflicting duplicate does not corrupt the original terminal state or cache', async () => {
    const ports = fullPorts();
    const processor = new ControlOpProcessor(ports);
    const first = await processor.submit(op());
    const conflict = await processor.submit(op({ command: { kind: 'delete_role' } }));
    expect(conflict.reason).toBe('E_OP_ID_CONFLICT');
    // The committed operation must stay completed; a bad re-delivery is refused
    // by name but must not rewrite history or poison the idempotency cache.
    expect(processor.getState('op-1')).toBe('completed');
    const replay = await processor.submit(op());
    expect(replay.state).toBe('completed');
    expect(replay.committedIndex).toBe(first.committedIndex);
    expect(ports.commits).toBe(1);
    expect(processor.getEvents()).toHaveLength(10);
  });

  it('carries arbitrary engine-specific opaque fields without interpreting them', async () => {
    const ports = fullPorts();
    const receipt = await new ControlOpProcessor(ports).submit(
      op({ command: { engineVendor: 'arbitrary', payload: [1, 2, 3], nested: { x: true } } }),
    );
    expect(receipt.state).toBe('completed');
    expect(ports.commits).toBe(1);
  });

  it('exposes an unknown state as undefined for inspection', () => {
    const processor = new ControlOpProcessor(fullPorts());
    expect(processor.getState('never-submitted')).toBeUndefined();
    expect(processor.getEvents()).toEqual([]);
  });

  it('names a missing commit port even when all gates pass', async () => {
    const ports = fullPorts();
    delete ports.commit;
    const receipt = await new ControlOpProcessor(ports).submit(op());
    expect(receipt.reason).toBe('E_CAPABILITY_GAP');
    expect(receipt.detail).toMatch(/commit/i);
    expect(ports.commits).toBe(0);
  });

  it('uses a named default detail when a gate refuses without a reason', async () => {
    const ports = fullPorts();
    ports.tokenGate = () => ({ passed: false });
    const receipt = await new ControlOpProcessor(ports).submit(op());
    expect(receipt.reason).toBe('E_TOKEN_REFUSED');
    expect(receipt.detail).toMatch(/token gate refused/i);
  });

  it('scans arrays for forbidden keys, not just object properties', async () => {
    const ports = fullPorts();
    const receipt = await new ControlOpProcessor(ports).submit(
      op({ command: { kind: 'x', list: [{ safe: 1 }, { dsn: 'hidden' }] } }),
    );
    expect(receipt.reason).toBe('E_PLAN_NOT_OPAQUE');
    expect(receipt.detail).toMatch(/dsn/);
  });

  it('fingerprints keys in both sort directions and undefined primitives', async () => {
    const ports = fullPorts();
    const processor = new ControlOpProcessor(ports);
    // Two commands whose keys appear in opposite insertion order, both with
    // an undefined field, must fingerprint identically (stable ordering).
    await processor.submit(op({ opId: 'order-a', command: { z: undefined, a: 1 } }));
    const reordered = await processor.submit(op({ opId: 'order-a', command: { a: 1, z: undefined } }));
    expect(reordered.state).toBe('completed');
    expect(ports.commits).toBe(1);
  });
});

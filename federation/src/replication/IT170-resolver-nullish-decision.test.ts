/**
 * IT-170 — an engine's nullish conflict decision must be stored verbatim.
 *
 * `EdgeReplica`'s engine-agnostic contract promises it "hands the two payloads
 * at a repeated LSN to resolveConflict and stores whichever one comes back",
 * and that the replica knows nothing about the engine's value format. A CRDT
 * tombstone or delete marker is legitimately `null`/`undefined`. The intake
 * path used `resolveConflict?.(...) ?? existing`, which quietly replaced a
 * nullish decision with the stale value — imposing a value-format rule on the
 * engine and disagreeing with `onEvent`. This suite drives the real EdgeReplica
 * with a real resolver and asserts the decision is stored and republished.
 */
import { describe, it, expect } from 'vitest';
import { EdgeReplica, type EdgeSourceConfig } from './EdgeReplica';

const SOURCE: EdgeSourceConfig = { url: 'ws://edge:9001', protocol: 'websocket' };

async function replicaWith(resolveConflict: (lsn: number, existing: unknown, incoming: unknown) => unknown) {
  const edge = new EdgeReplica({ resolveConflict });
  await edge.connect(SOURCE);
  return edge;
}

describe('IT-170 EdgeReplica nullish conflict decisions', () => {
  it('stores and republishes a null decision from the engine', async () => {
    const edge = await replicaWith(() => null);
    const seen: unknown[] = [];
    edge.onEvent((e) => seen.push(e.payload));

    edge.receive(7, { key: 'k', value: 1 });
    edge.receive(7, { key: 'k', value: 2 });

    expect(edge.getAllData()).toEqual([{ lsn: 7, payload: null }]);
    expect(seen).toEqual([{ key: 'k', value: 1 }, null]);
    edge.disconnect();
  });

  it('stores an undefined decision without falling back to the stale payload', async () => {
    const edge = await replicaWith(() => undefined);
    edge.receive(7, 'existing');
    edge.receive(7, 'incoming');

    expect(edge.getAllData()).toEqual([{ lsn: 7, payload: undefined }]);
    edge.disconnect();
  });

  it('keeps the first payload when no resolver is configured', async () => {
    const edge = new EdgeReplica();
    await edge.connect(SOURCE);
    edge.receive(7, 'first');
    edge.receive(7, 'second');

    expect(edge.getAllData()).toEqual([{ lsn: 7, payload: 'first' }]);
    edge.disconnect();
  });

  it('still forwards a genuine decision to onEvent exactly once', async () => {
    const edge = await replicaWith(() => ({ key: 'k', value: 'winner' }));
    const seen: unknown[] = [];
    edge.onEvent((e) => seen.push(e.payload));

    edge.receive(7, { key: 'k', value: 'old' });
    edge.receive(7, { key: 'k', value: 'new' });

    expect(edge.getAllData()).toEqual([{ lsn: 7, payload: { key: 'k', value: 'winner' } }]);
    expect(seen).toEqual([
      { key: 'k', value: 'old' },
      { key: 'k', value: 'winner' },
    ]);
    edge.disconnect();
  });
});

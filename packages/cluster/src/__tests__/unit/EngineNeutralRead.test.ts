/**
 * The engine-neutral read seam on a real RaftGroup.
 *
 * Kept in a separate file from the forwarding cases because that file stubs
 * RaftGroup itself; here the production class is exercised, with only the
 * Raft transport adapter replaced.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../consensus/core/RaftAdapter', () => ({
  RaftAdapter: class MockRaftAdapter {
    static encodeSnapshotData(meta: any) {
      return Buffer.from(JSON.stringify(meta));
    }
    constructor(_config: any) {}
    setStorage() {}
    stop() {}
  },
}));

const CONFIG = {
  id: 1,
  peers: [1, 2, 3],
  electionTick: 10,
  heartbeatTick: 2,
  tickIntervalMs: 100,
  snapshotInterval: 100,
  maxLogEntries: 0,
};

describe('RaftGroup — engine-neutral read', () => {
  let RaftGroupCtor: any;

  beforeEach(async () => {
    vi.resetModules();
    RaftGroupCtor = (await import('../../consensus/core/RaftGroup')).RaftGroup;
  });

  it('routes opaque request bytes through the installed handler and never touches the replica', async () => {
    const replicaQuery = vi.fn();
    const group = new RaftGroupCtor(7, CONFIG, { query: replicaQuery }, { append: vi.fn() }) as any;
    const request = Buffer.from([0x01, 0x02, 0xff]);
    const response = Buffer.from([0xaa, 0x55]);
    const handler = vi.fn().mockResolvedValue(response);

    group.setReadHandler(handler);
    const result = await group.readBytes(request);

    expect(result).toBe(response);
    expect(handler).toHaveBeenCalledWith(request);
    expect(replicaQuery).not.toHaveBeenCalled();
  });

  it('refuses an opaque read loudly when no engine handler is installed', async () => {
    const group = new RaftGroupCtor(7, CONFIG, {}, { append: vi.fn() }) as any;

    await expect(group.readBytes(Buffer.from('x'))).rejects.toThrow(/no read handler/i);
  });

  it('propagates a read failure from the engine instead of returning empty data', async () => {
    const group = new RaftGroupCtor(7, CONFIG, {}, { append: vi.fn() }) as any;
    group.setReadHandler(vi.fn().mockRejectedValue(new Error('engine offline')));

    await expect(group.readBytes(Buffer.from('x'))).rejects.toThrow('engine offline');
  });

  // IT-140: once an engine read handler is installed, the legacy SQL read()
  // must fail loudly. Handing a SQL string to an opaque engine (or silently
  // bypassing the handler) is the failure mode this guards.
  it('refuses legacy SQL read() once an engine read handler is installed', async () => {
    const replicaQuery = vi.fn().mockResolvedValue([]);
    const group = new RaftGroupCtor(7, CONFIG, { query: replicaQuery }, { append: vi.fn() }) as any;
    group.setReadHandler(vi.fn().mockResolvedValue(Buffer.from('ok')));

    await expect(group.read('SELECT 1')).rejects.toThrow(/readBytes|engine read/i);
    expect(replicaQuery).not.toHaveBeenCalled();
  });

  it('keeps the legacy SQL read() working when no engine handler is installed', async () => {
    const replicaQuery = vi.fn().mockResolvedValue([{ one: 1 }]);
    const group = new RaftGroupCtor(7, CONFIG, { query: replicaQuery }, { append: vi.fn() }) as any;

    const rows = await group.read('SELECT 1', []);

    expect(rows).toEqual([{ one: 1 }]);
    expect(replicaQuery).toHaveBeenCalledWith('SELECT 1', []);
  });
});

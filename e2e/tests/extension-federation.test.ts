/**
 * E2E — two datacenters, one key, and the write that loses.
 *
 * S13 is the case issue #2 asked for: two datacenters write one key without seeing each
 * other, and the deployment must end with **one** agreed value plus a record of the write
 * that was displaced. Everything here is a real process: two hosts, each with its own
 * `MirroredStore`, its own clock and its own view of a shared volume, reached over mutual
 * TLS. What is not real is the volume itself — it is one directory, the model of the
 * replicated storage both sites write to, because the DC-to-DC backend is the harness's
 * rather than the product's (issue #2, Boundaries).
 *
 * The shape of the measurement:
 *
 *   claim    the row goes to the volume and into this datacenter's own cell; what the
 *            other datacenter believes is not yet knowable — this is the partition
 *   settle   one anti-entropy round: read the shared location, apply what is greater,
 *            write the winner back. Both sides read after the round, so "agreed" means
 *            agreed, not "settled in an order the test happened to pick"
 *
 * The clock is fixed per datacenter (`dc-a` at 1000, `dc-b` at 2000) so the winner is a
 * property of the stamp order rather than of which rename landed last. That distinction
 * is the whole point of the fix this case guards.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import https from 'node:https';
import { mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { HOST_CONTRACT, buildStoreFixtures } from '../harness/extension-fixtures.mjs';
import { makeCertificates, makeTempDir, removeTempDir } from '../harness/support';

const DATACENTER = join(import.meta.dirname, '..', 'harness', 'extension-datacenter.mjs');

interface Datacenter {
  child: ChildProcess;
  port: number;
  scope: string;
  warnings: string[];
}

interface Claim {
  dc: string;
  local: unknown;
  conflicts: number;
  failures: number;
}

interface Stamp {
  wall: string;
  logical: number;
  by: string;
}

interface Conflict {
  key: string;
  resolution: 'local' | 'remote';
  local: { value: unknown; stamp: Stamp | null };
  remote: { value: unknown; stamp: Stamp | null };
}

interface Settled {
  dc: string;
  value: unknown;
  conflicts: Conflict[];
  dropped: number;
  failures: Array<{ operation: string; key: string }>;
  pending: number;
}

interface State {
  dc: string;
  writer: string;
  scope: string;
  warnings: string[];
  keys: string[];
  rows: Record<string, unknown>;
  conflicts: Conflict[];
  dropped: number;
  failures: number;
}

let dir: string;
let certs: ReturnType<typeof makeCertificates>;
let app: string;

/** The configuration one datacenter process receives. */
function datacenterConfig(dc: string, wall: number, volume: string, port = 0) {
  return {
    port,
    dc,
    wall,
    volume,
    app,
    extension: 'ext-writer',
    federation: 'orders',
    contract: HOST_CONTRACT,
    cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
  };
}

/** Spawn one datacenter process from a configuration. */
function spawnDatacenter(config: Record<string, unknown>): ChildProcess {
  return spawn(process.execPath, [DATACENTER], {
    env: { ...process.env, EXTENSION_DC_CONFIG: JSON.stringify(config) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

/** Spawn one datacenter's host, wait for its `ready` line, and return it. */
function startDatacenter(dc: string, wall: number, volume: string): Promise<Datacenter> {
  const child = spawnDatacenter(datacenterConfig(dc, wall, volume));

  const tail: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk.toString().trim());
    if (tail.length > 20) tail.shift();
  });

  return new Promise<Datacenter>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${dc} did not start: ${tail.join(' | ')}`));
    }, 30_000);
    child.on('message', (message: unknown) => {
      const typed = message as {
        type?: string;
        data?: { port: number; scope: string; warnings: string[]; message?: string };
      };
      if (typed.type === 'ready' && typed.data) {
        clearTimeout(timer);
        resolve({ child, port: typed.data.port, scope: typed.data.scope, warnings: typed.data.warnings });
        return;
      }
      if (typed.type === 'error') {
        clearTimeout(timer);
        reject(new Error(`${dc} failed: ${typed.data?.message}`));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${dc} exited with ${code}: ${tail.join(' | ')}`));
    });
  });
}

/** One mutual-TLS GET against a datacenter, parsed as JSON. */
function call<T>(port: number, path: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      {
        host: '127.0.0.1',
        port,
        path,
        ca: certs.caPem,
        cert: certs.nodes[1]!.cert,
        key: certs.nodes[1]!.key,
        minVersion: 'TLSv1.3',
        // The generated leaf carries `localhost` as a DNS name; the socket is opened on
        // 127.0.0.1, so the name is what has to be checked.
        servername: 'localhost',
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
  });
}

describe('Two datacenters, one key', () => {
  let dcA: Datacenter;
  let dcB: Datacenter;

  beforeAll(async () => {
    dir = makeTempDir('ext-federation');
    certs = makeCertificates(2);
    ({ app } = buildStoreFixtures(join(dir, 'fixtures')));
    const volume = join(dir, 'volume');
    mkdirSync(volume, { recursive: true });
    // Started in order, each hydrating an empty volume: nothing in this case depends on
    // a write that one of them inherited from the other.
    dcA = await startDatacenter('dc-a', 1_000, volume);
    dcB = await startDatacenter('dc-b', 2_000, volume);
  }, 180_000);

  afterAll(() => {
    for (const datacenter of [dcA, dcB]) {
      if (datacenter?.child.exitCode === null) datacenter.child.send?.({ cmd: 'stop' });
    }
    if (dir) removeTempDir(dir);
  });

  it('S13 — a grown store is reported as shared, not as a per-process one', () => {
    // The warning exists for the case where nothing else says so; a host whose store can
    // leave the process must not produce it, or the warning is noise.
    expect(dcA.scope).toBe('shared');
    expect(dcB.scope).toBe('shared');
    expect(dcA.warnings).toEqual([]);
    expect(dcB.warnings).toEqual([]);
  });

  it('S13b — two writes with no knowledge of each other, then one agreed value', async () => {
    const a = await call<Claim>(dcA.port, '/claim?key=row:pool&value=dc-a');
    const b = await call<Claim>(dcB.port, '/claim?key=row:pool&value=dc-b');

    // The partition, observed rather than assumed: both wrote to the shared volume and
    // neither has applied the other's row, so the two answers disagree.
    expect(a.local).toBe('dc-a');
    expect(b.local).toBe('dc-b');
    expect(a.failures).toBe(0);
    expect(b.failures).toBe(0);

    const settledA = await call<Settled>(dcA.port, '/settle?key=row:pool');
    const settledB = await call<Settled>(dcB.port, '/settle?key=row:pool');

    // One value, and it is the greater stamp's — `dc-b` wrote at 2000, `dc-a` at 1000.
    expect(settledA.value).toBe('dc-b');
    expect(settledB.value).toBe('dc-b');
    expect(settledA.pending).toBe(0);
    expect(settledB.pending).toBe(0);
    expect(settledA.failures).toEqual([]);
    expect(settledB.failures).toEqual([]);
  });

  it('S13c — the loser is kept with both values, and says which side it was', async () => {
    const settledA = await call<Settled>(dcA.port, '/settle?key=row:pool');
    const settledB = await call<Settled>(dcB.port, '/settle?key=row:pool');

    // `dc-a` displaced its own row when it applied the greater one; `dc-b` learned
    // nothing, because it already held the winner.
    expect(settledA.conflicts).toHaveLength(1);
    expect(settledA.conflicts[0]).toMatchObject({
      key: 'row:pool',
      resolution: 'remote',
      local: { value: 'dc-a' },
      remote: { value: 'dc-b' },
    });
    expect(settledA.conflicts[0]!.remote.stamp).toMatchObject({ wall: '2000', by: 'dc-b' });
    expect(settledA.conflicts[0]!.local.stamp).toMatchObject({ wall: '1000', by: 'dc-a' });
    expect(settledB.conflicts).toEqual([]);
    expect(settledA.dropped).toBe(0);
  });

  it('S13d — a second round changes nothing and records no second conflict', async () => {
    const again = await call<Settled>(dcA.port, '/settle?key=row:pool');

    expect(again.value).toBe('dc-b');
    expect(again.conflicts).toHaveLength(1);
    expect(again.dropped).toBe(0);
  });

  it('S13e — both datacenters read the same row, and it is the one on the volume', async () => {
    const [stateA, stateB] = await Promise.all([call<State>(dcA.port, '/state'), call<State>(dcB.port, '/state')]);

    expect(stateA.rows['row:pool']).toBe('dc-b');
    expect(stateB.rows['row:pool']).toBe('dc-b');
    expect(stateA.keys).toEqual(['row:pool']);
    expect(stateB.keys).toEqual(['row:pool']);
    // The identity each store stamps its writes with is the datacenter, not a pid: two
    // processes that both called themselves `store-1234-abc` would tie forever.
    expect(stateA.writer).toBe('dc-a');
    expect(stateB.writer).toBe('dc-b');
  });
});

/**
 * S17 — the transport sends what the store believes, not what the volume holds.
 *
 * The hazard is one sentence long: a record on the shared volume is a write *before* the
 * receiving store has decided about it, so a transport that pushes the volume can carry a
 * loser back. The store refuses the loser — correctly — and the deployment pays a tick per
 * divergence, which is the cost `snapshot()` removes by answering with one row per key.
 *
 * The measurement needs a volume that holds a loser while both stores believe the winner,
 * and that state is produced the way a real deployment produces it: a writer that was
 * behind re-putting the row it still holds.
 */
describe('Two datacenters, one belief', () => {
  let dcA: Datacenter;
  let dcB: Datacenter;
  let env: string;

  beforeAll(async () => {
    env = makeTempDir('ext-belief');
    const local = makeCertificates(2);
    const fixtures = buildStoreFixtures(join(env, 'fixtures'));
    const volume = join(env, 'volume');
    mkdirSync(volume, { recursive: true });
    // The suite's `call` reads these two, so the block's own credentials go there rather
    // than into a second copy of the request code.
    dir = env;
    certs = local;
    app = fixtures.app;
    dcA = await startDatacenter('dc-a', 1_000, volume);
    dcB = await startDatacenter('dc-b', 2_000, volume);
  }, 180_000);

  afterAll(() => {
    for (const datacenter of [dcA, dcB]) {
      if (datacenter?.child.exitCode === null) datacenter.child.send?.({ cmd: 'stop' });
    }
    if (env) removeTempDir(env);
  });

  interface Belief {
    dc: string;
    rows: Array<{ key: string; value: unknown; stamp: Stamp | null; deleted: boolean }>;
  }
  interface Location {
    dc: string;
    rows: Array<{ key: string; value: unknown; wall: string | null; by: string | null }>;
  }
  interface Adopted {
    dc: string;
    from: string;
    adopted: number;
    skipped: number;
    belief: Belief['rows'];
    conflicts: number;
    newConflicts: number;
    peerConflicts: number;
    repairConflicts: number;
    pending: number;
  }

  it('S17a — the volume can hold a loser while both stores believe the winner', async () => {
    const key = 'row:belief';
    // a writes first, then b — and b's stamp is greater, so b wins the order and a has not
    // heard from it. The volume ends on b's row, which is what a's settle will read.
    await call<Claim>(dcA.port, `/claim?key=${key}&value=dc-a`);
    await call<Claim>(dcB.port, `/claim?key=${key}&value=dc-b`);
    // One round on a: it adopts b's row and repairs the volume with the winner.
    await call<Settled>(dcA.port, `/settle?key=${key}`);

    // Now a writer that was behind re-puts what it still holds. This is the record a
    // location-based transport would read and send.
    await call<{ wall: number }>(dcA.port, `/replay?key=${key}&value=dc-a&wall=1000`);

    const location = await call<Location>(dcA.port, '/location');
    const [onVolume] = location.rows.filter((row) => row.key === key);
    const beliefA = await call<Belief>(dcA.port, '/belief');
    const beliefB = await call<Belief>(dcB.port, '/belief');

    // The volume holds the older write; neither store believes it.
    expect(onVolume?.value).toBe('dc-a');
    expect(onVolume?.wall).toBe('1000');
    expect(beliefA.rows.filter((row) => row.key === key)).toEqual([
      { key, value: 'dc-b', stamp: { wall: '2000', logical: 0, by: 'dc-b' }, deleted: false },
    ]);
    expect(beliefB.rows).toEqual(beliefA.rows);
  });

  it('S17b — one tick from that state converges, and converging changes no belief', async () => {
    const key = 'row:belief';
    const before = await call<Belief>(dcB.port, '/belief');
    // b pulls a's belief and applies it: one round, and no second one is needed.
    const adopted = await call<Adopted>(dcB.port, `/adopt?from=${dcA.port}`);

    expect(adopted.from).toBe('dc-a');
    // Every row that arrived is one b already believed, so none is applied. Pushing the
    // *volume* instead would have delivered a's older row, which b would refuse while
    // recording a conflict — the tick would still converge, and it would cost a conflict
    // per divergence to do it.
    expect(adopted.adopted).toBe(0);
    expect(adopted.skipped).toBe(1);
    expect(adopted.pending).toBe(0);
    // The difference between the two transports, as a number: a's belief costs b nothing,
    // because there is nothing in it b has not seen.
    expect(adopted.peerConflicts).toBe(0);
    // And the one conflict this round does record is about the volume, not the peer: a's
    // older write is still lying there from `S17a`, and b has already superseded it. That
    // is the row read repair removes, so the cost is paid once rather than per tick.
    expect(adopted.repairConflicts).toBe(1);
    expect(adopted.belief).toEqual(before.rows);

    // And the volume is repaired by the same tick: the loser is gone from the location too.
    const location = await call<Location>(dcB.port, '/location');
    const [onVolume] = location.rows.filter((row) => row.key === key);
    expect(onVolume?.value).toBe('dc-b');
    expect(onVolume?.wall).toBe('2000');
  });
});

/**
 * S24 — two datacenters that share nothing but a transport.
 *
 * S13–S17 give both sites one volume, which models the backend the two of them replicate
 * onto. That arrangement answers the stamp order and the conflict log, and it cannot answer
 * the question `adopt` exists for: what a site learns from a *peer* rather than from its own
 * storage. Here each datacenter has its own directory. Nothing crosses between them except
 * one mTLS request, so a row that arrives was carried, and a row that a third process reads
 * afterwards was written down by the receiver.
 *
 * The clock is the second half of the design. `dc-b` is started at wall 500 and `dc-a` at
 * 1000, so b is behind the row it adopts. Its next write has to beat 1000 — by the counter,
 * because its wall clock cannot — or the site is silently read-only: every write it makes
 * loses to a row that is already on its own volume, and the loser is reported as a conflict
 * nobody can act on.
 */

describe('Two datacenters, two backends, one belief', () => {
  let dcA: Datacenter;
  let dcB: Datacenter;
  let dcC: Datacenter | undefined;
  let env: string;

  beforeAll(async () => {
    env = makeTempDir('ext-transport');
    const local = makeCertificates(2);
    const fixtures = buildStoreFixtures(join(env, 'fixtures'));
    const volumes = [join(env, 'volume-a'), join(env, 'volume-b')];
    for (const volume of volumes) mkdirSync(volume, { recursive: true });
    dir = env;
    certs = local;
    app = fixtures.app;
    dcA = await startDatacenter('dc-a', 1_000, volumes[0]!);
    dcB = await startDatacenter('dc-b', 500, volumes[1]!);
  }, 180_000);

  afterAll(() => {
    for (const datacenter of [dcA, dcB, dcC]) {
      if (datacenter?.child.exitCode === null) datacenter.child.send?.({ cmd: 'stop' });
    }
    if (env) removeTempDir(env);
  });

  interface Row {
    key: string;
    value: unknown;
    stamp: Stamp | null;
    deleted: boolean;
  }
  interface PeerBelief {
    dc: string;
    rows: Row[];
  }
  interface Volume {
    dc: string;
    rows: Array<{
      key: string;
      value: unknown;
      wall: string | null;
      logical: number | null;
      by: string | null;
      deleted: boolean;
    }>;
  }
  interface Adoption {
    dc: string;
    from: string;
    adopted: number;
    skipped: number;
    belief: Row[];
    peerConflicts: number;
    repairConflicts: number;
    pending: number;
  }

  const rowFor = (belief: PeerBelief, key: string): Row | undefined => belief.rows.find((row) => row.key === key);
  const onVolume = (volume: Volume, key: string) => volume.rows.find((row) => row.key === key);
  /** The volume each datacenter was given, so a third process can read the same directory. */
  const volumeOf = (dc: 'a' | 'b'): string => join(env, `volume-${dc}`);

  it('S24a — a write reaches one site’s volume and neither the other’s storage nor its belief', async () => {
    const claimed = await call<Claim>(dcA.port, '/claim?key=row:lease&value=dc-a');
    expect(claimed.local).toBe('dc-a');
    expect(claimed.failures).toBe(0);

    // The two directories are not the same storage: if they were, this block would be
    // measuring a shared volume again and the adoption below would be a no-op.
    const [beliefB, volumeB] = await Promise.all([
      call<PeerBelief>(dcB.port, '/belief'),
      call<Volume>(dcB.port, '/location'),
    ]);
    expect(beliefB.rows).toEqual([]);
    expect(volumeB.rows).toEqual([]);
  });

  it('S24b — adopting a peer’s row applies it and forwards it under the sender’s stamp', async () => {
    const adopted = await call<Adoption>(dcB.port, `/adopt?from=${dcA.port}`);

    expect(adopted.from).toBe('dc-a');
    expect(adopted.adopted).toBe(1);
    expect(adopted.skipped).toBe(0);
    expect(adopted.pending).toBe(0);
    // Nothing arrived that b had already superseded, and b's own volume held nothing to
    // repair: one row crossed one socket in one direction.
    expect(adopted.peerConflicts).toBe(0);
    expect(adopted.repairConflicts).toBe(0);
    expect(adopted.belief).toEqual([
      { key: 'row:lease', value: 'dc-a', stamp: { wall: '1000', logical: 0, by: 'dc-a' }, deleted: false },
    ]);

    // And it is on b's own volume, under `dc-a`'s stamp — not b's. A receiver that
    // re-stamped would be claiming an order its sender performed.
    const volume = await call<Volume>(dcB.port, '/location');
    expect(onVolume(volume, 'row:lease')).toEqual({
      key: 'row:lease',
      wall: '1000',
      logical: 0,
      by: 'dc-a',
      value: 'dc-a',
      deleted: false,
    });
  });

  it('S24c — a third process reads the forwarded row, and who wrote it, from the volume alone', async () => {
    // Booted on b's directory and never told about a. Everything it knows it read at boot.
    dcC = await startDatacenter('dc-c', 100, volumeOf('b'));

    const state = await call<{ rows: Record<string, unknown>; writer: string }>(dcC.port, '/state');
    expect(state.rows['row:lease']).toBe('dc-a');
    expect(state.writer).toBe('dc-c');

    const belief = await call<PeerBelief>(dcC.port, '/belief');
    // The stamp came with the value. A receiver that forwarded the value alone would leave
    // this site unable to order anything against the row it just learned.
    expect(belief.rows).toEqual([
      { key: 'row:lease', value: 'dc-a', stamp: { wall: '1000', logical: 0, by: 'dc-a' }, deleted: false },
    ]);
  });

  it('S24d — the site that adopted a stamp issues its next write above it', async () => {
    // b's wall clock is 500, half of the stamp it adopted. The counter is the only thing
    // that can make its next stamp greater, and `observe` is what moves it.
    await call<Claim>(dcB.port, '/claim?key=row:seq&value=dc-b');
    const beliefB = await call<PeerBelief>(dcB.port, '/belief');
    expect(rowFor(beliefB, 'row:seq')).toEqual({
      key: 'row:seq',
      value: 'dc-b',
      stamp: { wall: '1000', logical: 1, by: 'dc-b' },
      deleted: false,
    });

    // a takes b's row and agrees with it, which is the point: b's write is not refused as
    // stale, because it is not stale.
    const adopted = await call<Adoption>(dcA.port, `/adopt?from=${dcB.port}`);
    expect(adopted.adopted).toBe(1);
    expect(adopted.skipped).toBe(1);
    expect(rowFor({ dc: 'dc-a', rows: adopted.belief }, 'row:seq')).toEqual({
      key: 'row:seq',
      value: 'dc-b',
      stamp: { wall: '1000', logical: 1, by: 'dc-b' },
      deleted: false,
    });
  });

  it('S24e — a second tick from a caught-up peer changes nothing and queues no repair', async () => {
    const before = await call<PeerBelief>(dcB.port, '/belief');
    const adopted = await call<Adoption>(dcB.port, `/adopt?from=${dcA.port}`);

    expect(adopted.adopted).toBe(0);
    expect(adopted.skipped).toBe(2);
    expect(adopted.pending).toBe(0);
    // Silence, in both directions: the peer sent nothing new, and b's own volume holds
    // nothing it has superseded — so the tick costs one request and no write.
    expect(adopted.peerConflicts).toBe(0);
    expect(adopted.repairConflicts).toBe(0);
    expect(adopted.belief).toEqual(before.rows);
  });
});

/**
 * The refusal surface of one datacenter process.
 *
 * Separate from the conflict cases because it ends with a row the backend can never
 * encode: the poison key is how the settle reply is made to carry a write failure rather
 * than an empty list, and a store holding that key cannot answer `/state`.
 */
describe('The datacenter refusal surface', () => {
  let env: string;
  let volume: string;
  let dc: Datacenter;

  beforeAll(async () => {
    env = makeTempDir('ext-dc-surface');
    certs = makeCertificates(2);
    app = buildStoreFixtures(join(env, 'fixtures')).app;
    volume = join(env, 'volume');
    mkdirSync(volume, { recursive: true });
    dc = await startDatacenter('dc-a', 1_000, volume);
  }, 180_000);

  afterAll(() => {
    if (dc?.child.exitCode === null) dc.child.send?.({ cmd: 'stop' });
    if (env) removeTempDir(env);
  });

  it('S30 — forget and prune cross the pull backend, and an unknown route is 404', async () => {
    await call<Claim>(dc.port, '/claim?key=row:gc&value=gc');
    const forgotten = await call<{ dc: string; removed: boolean; keys: string[]; failures: number }>(
      dc.port,
      '/forget?key=row:gc',
    );
    expect(forgotten.removed).toBe(true);
    expect(forgotten.keys).toEqual([]);
    expect(forgotten.failures).toBe(0);

    const pruned = await call<{ dc: string; pruned: number; keys: string[] }>(dc.port, '/prune?wall=1000000');
    expect(pruned.pruned).toBe(1);
    expect(pruned.keys).toEqual([]);

    const missing = await call<{ error: string }>(dc.port, '/no-such-route');
    expect(missing).toEqual({ error: 'not found' });
  });

  it('S31 — a peer whose belief is not JSON is refused with 502, not a hang', async () => {
    const rogue = https.createServer(
      { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('not a json belief');
      },
    );
    await new Promise<void>((resolve) => rogue.listen(0, '127.0.0.1', () => resolve()));
    const roguePort = (rogue.address() as AddressInfo).port;
    try {
      const refused = await call<{ dc: string; error: string }>(dc.port, `/adopt?from=${roguePort}`);
      expect(refused.dc).toBe('dc-a');
      expect(refused.error).toBe('the peer did not answer with JSON');
    } finally {
      await new Promise<void>((resolve) => rogue.close(() => resolve()));
    }
  });

  it('S32 — a settle reports the backend write it refused', async () => {
    const poisoned = await call<{ dc: string; keys: string[]; failures: number }>(dc.port, '/poison?key=row:poison');
    expect(poisoned.failures).toBeGreaterThanOrEqual(1);

    const settled = await call<Settled>(dc.port, '/settle?key=row:pool');
    expect(settled.failures).toContainEqual({ operation: 'put', key: 'row:poison' });
  });

  it('S33 — a taken port reports EADDRINUSE and exits 1', async () => {
    const clash = spawnDatacenter(datacenterConfig('dc-clash', 1_000, volume, dc.port));
    const messages: Array<{ type?: string; data?: { message?: string } }> = [];
    clash.on('message', (message) => messages.push(message as (typeof messages)[number]));
    const code = await new Promise<number | null>((resolve) => clash.once('exit', (exitCode) => resolve(exitCode)));

    expect(code).toBe(1);
    const failure = messages.find((message) => message.type === 'error');
    expect(failure?.data?.message).toMatch(/EADDRINUSE/);
  }, 60_000);
});

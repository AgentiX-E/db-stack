/**
 * E2E — the cluster's two node programs as processes an operator has to start and
 * stop, and that a test has to be able to write to and read from.
 *
 * Acceptance criteria covered:
 *   AC-C52  a node that cannot create its data directory says so before it binds
 *           anything: one `{ type: 'error', fatal: true }`, exit status 1, and no
 *           `ready` — the difference between a deployment that refused and one that
 *           is slow to come up
 *   AC-C53  a node that reached `ready` honours SIGTERM: exit status 0, and the OS
 *           agrees its peer port is free again
 *   AC-C54  every entry the leader commits reaches the outbox exactly once, and the
 *           position the outbox holds is the position raft assigned
 *   AC-C55  a message with no command is not an error and not a wedge: the node
 *           ignores it and answers the next one
 *   AC-C56  a write drill on a node that has won no election is refused, and the
 *           refusal names the reason rather than reporting a write nobody committed
 *   AC-C57  a payload the engine cannot decode is refused, and the applied position
 *           stops at the entry rather than stepping over it
 *   AC-C58  on a SQL replica the read path answers from the table the apply loop
 *           built, not from a copy this harness kept
 *   AC-C59  the adapter-level node refuses the same boot the manager does: a data
 *           directory that is a file is a fatal error naming `EEXIST`, exit 1, no
 *           `ready` — the two programs have different boot trees and one shape of
 *           refusal
 *   AC-C60  `raft-node` honours SIGTERM after `ready`: exit 0, and the TLS peer port
 *           is free again
 *   AC-C61  a message with no command is ignored by `raft-node` too, and the node
 *           answers the next one
 *
 * Why these seven
 * ---------------
 * The cluster suites drive this process through its endpoints, so what they can
 * never ask is how it *ends*, how it *fails*, or what it answers where the HTTP
 * surface has no opinion. A supervisor's SIGTERM, a data directory an operator got
 * wrong, a message the harness itself malformed and a payload no engine can decode
 * are all outside that surface: the first two happen before or after any page
 * exists, and the last two are states the product either refuses or, worse, could
 * paper over. Each of the seven was unmeasured until this suite, and each is a way
 * a deployment breaks quietly — a container that ignores SIGTERM is killed after
 * the grace period, a boot that fails inside `mkdirSync` looks exactly like a boot
 * that is still electing, a write that commits but never reaches the outbox is a
 * change no other data centre will see, and an entry skipped on the way into the
 * state machine is a divergence nothing downstream can see at all.
 *
 * One process per case, on a single-voter group where a case needs a cluster at all.
 * That is not a simplification of the cluster: a group of one commits through the
 * same log, the same apply path and the same outbox seam as a group of three, and
 * the membership and replication claims are asserted by the suites that run three
 * processes. A case that needs a node which never wins an election gets one by
 * asking for an election window longer than the case, which is the same lever
 * `readLeaseMs`/`electionTick` already expose to the lease suites.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { controlCall } from '../harness/control-http';
import {
  type ChildNode,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  probePort,
  removeTempDir,
  spawnManagerNode,
  spawnRaftNode,
  waitUntil,
} from '../harness/support';

const SHARD_ID = 1;

const dirs: string[] = [];
const nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;

beforeAll(() => {
  certs = makeCertificates(2);
});

afterAll(async () => {
  // Processes first, then their directories: a data directory removed while the process
  // that owns it is still running is a race the teardown would lose on a loaded runner.
  await Promise.all(nodes.map((node) => node.terminate().catch(() => undefined)));
  for (const dir of dirs) removeTempDir(dir);
});

/** A data directory this suite owns, remembered so teardown removes it. */
function dataDirFor(label: string): string {
  const dir = makeTempDir(label);
  dirs.push(dir);
  return dir;
}

interface LoneNodeOptions {
  /** `engine` (default) or `sql`: which state machine the process registers. */
  readonly replica?: 'engine' | 'sql';
  /** Ticks to wait before standing for election; long enough to make "no leader" a state. */
  readonly electionTick?: number;
}

/** One single-voter node, spawned and ready, with the two ports it binds. */
async function spawnLoneNode(
  label: string,
  options: LoneNodeOptions = {},
): Promise<{ node: ChildNode; port: number; controlPort: number }> {
  const [port] = await getFreePorts(1);
  const node = spawnManagerNode({
    id: 1,
    shardId: SHARD_ID,
    host: '127.0.0.1',
    port: port!,
    dataDir: dataDirFor(label),
    cert: certs.nodes[0]!,
    peers: [],
    tickMs: 50,
    ...options,
  });
  nodes.push(node);
  const ready = await node.waitForType('ready', 90_000);
  const addresses = ready.data as { peerPort: number; controlPort: number };
  return { node, port: addresses.peerPort, controlPort: addresses.controlPort };
}

/** Wait until this process's group has a leader it is — raft elects on its own tick. */
async function awaitLeadership(node: ChildNode, timeoutMs = 60_000): Promise<void> {
  await waitUntil(
    async () => {
      const answer = await node.request<{ isLeader: boolean }>('leader', {}, 'leader', 10_000);
      return answer.isLeader ? answer : undefined;
    },
    timeoutMs,
    'the single voter to elect itself',
  );
}

/** What the outbox writer in that process was handed. */
interface OutboxReport {
  records: number;
  lastIndex: number;
  distinct: number;
}

describe('a manager node as a process', () => {
  it('S87 / AC-C52: a data directory that cannot be created is a fatal refusal, not a slow boot', async () => {
    // A regular file where the directory belongs. This is what an operator gets from a
    // compose file that mounted a file's *path* as a volume, and it fails inside the
    // process's first `mkdirSync` — before the transport is up, so there is nothing to
    // connect to and nothing to wait for.
    const base = dataDirFor('manager-occupied');
    const occupied = join(base, 'not-a-directory');
    writeFileSync(occupied, 'this path is a file\n');

    const [port] = await getFreePorts(1);
    const node = spawnManagerNode({
      id: 1,
      shardId: SHARD_ID,
      host: '127.0.0.1',
      port: port!,
      dataDir: occupied,
      cert: certs.nodes[1]!,
      peers: [],
      tickMs: 50,
    });
    nodes.push(node);

    const failure = await node.waitFor((message) => message.type === 'error', 30_000, 'the refusal');
    // The flag the harness reads as "this child is not coming up", stated by the child
    // rather than inferred from a deadline: without it a suite waits out the full boot
    // allowance for a process that has already said why it will never answer.
    expect(failure.fatal).toBe(true);
    expect(String(failure.data)).toContain('EEXIST');

    await node.waitForExit(30_000);
    expect(node.exitStatus).toBe(1);
    // The distinction the case exists for: a refusal is not a boot. A node that had
    // reported `ready` and then died would satisfy "it exited" and mean the opposite.
    expect(node.messages.filter((message) => message.type === 'ready')).toEqual([]);
    // Nothing was ever listening, so nothing can be left holding the port.
    expect(await probePort(port!)).toBe('free');
  }, 60_000);

  it('S88 / AC-C53: SIGTERM takes the process down with status 0, and the port with it', async () => {
    const { node, port } = await spawnLoneNode('manager-sigterm');
    expect(await probePort(port)).toBe('busy');

    // A supervisor's signal, not the harness's `stop` command: this is the path a
    // container runtime, systemd and a Kubernetes preStop hook all take, and the one a
    // process that only implemented its own IPC shutdown would leave to a SIGKILL.
    node.process.kill('SIGTERM');
    await node.waitForExit(30_000);

    expect(node.exitStatus).toBe(0);
    // Asked of the OS rather than of the node: a process that exited while its listener
    // survived in a child or a lingering handle would pass an exit-status assertion and
    // still keep the next deployment from binding.
    expect(await probePort(port)).toBe('free');
  }, 60_000);

  it('S89 / AC-C54: every committed entry reaches the outbox once, at the position raft assigned', async () => {
    const { node } = await spawnLoneNode('manager-outbox');
    await awaitLeadership(node);

    const positions: number[] = [];
    for (let index = 1; index <= 4; index += 1) {
      const answer = await node.propose(JSON.stringify({ op: 'put', key: `seam-${index}`, value: String(index) }));
      expect(answer.ok).toBe(true);
      if (!answer.ok) return;
      positions.push(answer.index);
    }

    const report = await node.request<OutboxReport>('outbox', {}, 'outbox', 20_000);
    // Exactly one append per commit: `records` above `distinct` would be an entry
    // delivered twice under two identities, which a downstream consumer has no way to
    // tell from two changes.
    expect(report.records).toBe(positions.length);
    expect(report.distinct).toBe(positions.length);
    // The position a consumer would checkpoint, against the one raft returned to the
    // writer — the only pair of numbers that can disagree without anybody noticing.
    expect(report.lastIndex).toBe(positions[positions.length - 1]);

    // And the state the positions promised is readable in the process that holds it,
    // so "appended" is not a claim about a callback that ran before the apply did.
    const applied = await waitUntil(
      async () => {
        const progress = await node.request<{ applied: number }>('applied', {}, 'applied', 10_000);
        return progress.applied >= positions[positions.length - 1]! ? progress : undefined;
      },
      30_000,
      'the engine to reach the last committed index',
    );
    expect(applied.applied).toBeGreaterThanOrEqual(positions[positions.length - 1]!);
  }, 90_000);

  it('S90 / AC-C55: a message with no command is ignored, and the node answers the next one', async () => {
    const { node } = await spawnLoneNode('manager-malformed');

    // The harness's own dispatch receives whatever the parent sends, including an object
    // a future suite constructs wrongly. The two wrong answers here are a crash and a
    // half-handled message; the case proves neither happened by asking the node a
    // question it can only answer if it is still listening.
    node.send({});
    node.send({ data: 'no command at all' });

    const leader = await node.request<{ isLeader: boolean }>('leader', {}, 'leader', 20_000);
    expect(typeof leader.isLeader).toBe('boolean');
    // No `error` was manufactured for either message: a guard that replied would make a
    // malformed message indistinguishable from a refused command.
    expect(node.messages.filter((message) => message.type === 'error')).toEqual([]);
  }, 60_000);

  it('S91 / AC-C56: a write drill on a node that has won no election is refused by name', async () => {
    // An election window longer than this case: without it the single voter would win on
    // its first tick and there would be no such thing as "a node that is not the leader".
    const { controlPort } = await spawnLoneNode('manager-no-election', { electionTick: 20_000 });

    const before = await controlCall(controlPort, 'GET', '/control/cluster/groups');
    expect(before.status).toBe(200);
    const commitBefore = (before.body as Array<{ commitIndex: number }>)[0]!.commitIndex;

    const answer = await controlCall(controlPort, 'POST', '/control/cluster/verify/burst', {
      operations: 1,
      concurrency: 1,
    });

    // The drill counts what completed rather than throwing: an operator's report says one
    // operation was attempted and none committed, which is a different answer from "the
    // endpoint is broken". A drill that reported `failed: 0` here would be reporting a
    // write to a quorum that does not exist.
    expect(answer.status).toBe(200);
    expect(answer.body.failed).toBe(1);
    expect(answer.body.distinctIndices).toBe(0);

    // And the log the report is about did not move: the refusal happened in the commit
    // path, not after an entry raft had already appended.
    const after = await controlCall(controlPort, 'GET', '/control/cluster/groups');
    expect((after.body as Array<{ commitIndex: number }>)[0]!.commitIndex).toBe(commitBefore);
  }, 60_000);

  it('S92 / AC-C57: a payload the engine cannot decode stops the applied position at its entry', async () => {
    const { node } = await spawnLoneNode('manager-poison');
    await awaitLeadership(node);

    // Drained first, and that is the fix for a real flake rather than for this suite's
    // convenience: a leader appends an empty entry when it takes office, and on a loaded
    // runner that no-op can still be unapplied when the case reads its baseline — so the
    // measurement "commit moved, applied did not" counted the no-op instead of the
    // poison. Measured on CI, one run in six: `applied` 0 → 1 on a node that had refused
    // nothing yet. Waiting for `applied === commit` states the precondition the assertion
    // needs — an empty backlog — instead of assuming the machine was idle.
    const before = await waitUntil(
      async () => {
        const progress = await node.request<{ commit: number; applied: number }>('applied', {}, 'applied', 20_000);
        return progress.applied === progress.commit ? progress : undefined;
      },
      20_000,
      'the log to drain before the poison is proposed',
    );
    // Not JSON, so the engine behind the replica refuses it. `RaftGroup` awaits every
    // apply for exactly this reason: an entry skipped here is a state machine that
    // diverged from its log while every replica reported the same commit index.
    const refused = await node.propose('this is not a command');
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error).toContain('to apply index');

    const after = await node.request<{ commit: number; applied: number }>('applied', {}, 'applied', 20_000);
    // Committed and not applied: the two numbers the process reports separately, and the
    // pair that says the entry was neither lost nor stepped over.
    expect(after.commit).toBeGreaterThan(before.commit);
    expect(after.applied).toBe(before.applied);
  }, 120_000);

  it('S93 / AC-C58: on a SQL replica the read path answers from the table the apply loop built', async () => {
    const { node } = await spawnLoneNode('manager-sql-read', { replica: 'sql' });
    await awaitLeadership(node);

    const written = await node.propose(JSON.stringify({ op: 'put', key: 'read-back', value: 'from-sqlite' }));
    expect(written.ok).toBe(true);

    const read = await node.request<{ key: string; value: string | null }>(
      'read',
      { key: 'read-back' },
      'read',
      20_000,
    );
    // The value the *engine* holds, read through SQLite over the state the apply loop
    // built — not a map this harness kept, which is the arrangement the SQL suites
    // exist to replace.
    expect(read).toEqual({ key: 'read-back', value: 'from-sqlite' });

    // And a key nobody wrote answers null rather than the neighbour's value, which is
    // what a `WHERE key = ?` that lost its parameter binding would do.
    const absent = await node.request<{ key: string; value: string | null }>(
      'read',
      { key: 'never-written' },
      'read',
      20_000,
    );
    expect(absent).toEqual({ key: 'never-written', value: null });
  }, 90_000);
});

/**
 * The same three questions for `raft-node.mjs`, which is a different program with the
 * same obligations.
 *
 * It drives `RaftAdapter` directly rather than a `RaftGroupManager`: no control plane, no
 * transport fan-out, one TLS listener and one log. That is why the manager's cases cannot
 * stand in for it — the code path that creates the data directory, the signal handler and
 * the message dispatcher are separate copies, and a copy is exactly where one of them gets
 * fixed and the other does not.
 */
describe('an adapter-level node as a process', () => {
  it('S94 / AC-C59: a data directory that is a file is refused by name, not by a deadline', async () => {
    const base = dataDirFor('raft-node-occupied');
    const occupied = join(base, 'not-a-directory');
    writeFileSync(occupied, 'this path is a file\n');

    const [port] = await getFreePorts(1);
    const node = spawnRaftNode({
      id: 1,
      host: '127.0.0.1',
      port: port!,
      dataDir: occupied,
      cert: certs.nodes[1]!,
      peers: [],
    });
    nodes.push(node);

    const failure = await node.waitFor((message) => message.type === 'error', 30_000, 'the refusal');
    expect(failure.fatal).toBe(true);
    // The two programs reach it from different calls — this one creates the parent
    // directory first and then its own — and both name the same errno, which is what an
    // operator greps for.
    expect(String(failure.data)).toContain('EEXIST');

    await node.waitForExit(30_000);
    expect(node.exitStatus).toBe(1);
    expect(node.messages.filter((message) => message.type === 'ready')).toEqual([]);
    expect(await probePort(port!)).toBe('free');
  }, 60_000);

  it('S95 / AC-C60: SIGTERM stops the adapter node with status 0 and releases its listener', async () => {
    const [port] = await getFreePorts(1);
    const node = spawnRaftNode({
      id: 1,
      host: '127.0.0.1',
      port: port!,
      dataDir: dataDirFor('raft-node-sigterm'),
      cert: certs.nodes[1]!,
      peers: [],
    });
    nodes.push(node);
    await node.waitForType('ready', 90_000);
    expect(await probePort(port!)).toBe('busy');

    node.process.kill('SIGTERM');
    await node.waitForExit(30_000);

    expect(node.exitStatus).toBe(0);
    expect(await probePort(port!)).toBe('free');
  }, 90_000);

  it('S96 / AC-C61: a message with no command is ignored, and the next one is answered', async () => {
    const [port] = await getFreePorts(1);
    const node = spawnRaftNode({
      id: 1,
      host: '127.0.0.1',
      port: port!,
      dataDir: dataDirFor('raft-node-malformed'),
      cert: certs.nodes[1]!,
      peers: [],
    });
    nodes.push(node);
    await node.waitForType('ready', 90_000);

    node.send({});
    node.send({ data: 'no command at all' });

    const status = await node.request<{ membership: { voters: number[] } }>('status', {}, 'status', 20_000);
    expect(status.membership.voters).toContain(1);
    expect(node.messages.filter((message) => message.type === 'error')).toEqual([]);
  }, 90_000);
});

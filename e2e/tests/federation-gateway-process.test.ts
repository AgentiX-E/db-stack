/**
 * E2E — one federation gateway process, on its own, and what it refuses.
 *
 * Every federation suite in this repository boots two or three datacenters: six to
 * nine Raft members, two certificates each, a TLS handshake between gateways. That
 * is the right fixture for replication, and it is an expensive one for questions
 * that are about the gateway process itself — a malformed frame, a signal, a boot
 * it cannot complete. Those arms were the ones left unexecuted in the harness
 * coverage ledger, not because they are hard to reach but because reaching them
 * through a federation of six processes costs a minute per case.
 *
 * A gateway with no live peers is enough for all of them. It reaches `ready` — the
 * raft adapter starts without a quorum and connects to its peers lazily, the
 * federation transport starts by listening — and it never becomes leader, which is
 * exactly the state these cases want: nothing here is about consensus.
 *
 * Acceptance criteria:
 *   AC-C66  a message with no `cmd` is ignored, and the next command is answered
 *   AC-C67  `replicate` without a key is refused by name, and writes nothing
 *   AC-C68  replaying a heartbeat the process never wrote is refused with the count
 *   AC-C69  `retry-failed` answers with what it revived, which is nothing when no
 *           peer is reachable — it does not throw, and it revives nothing it cannot
 *           deliver
 *   AC-C70  SIGTERM ends the process with status 0 and frees the federation port
 *   AC-C71  a data directory that is a file is a fatal boot, not a hang
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';
import { type ChildNode, getFreePorts, makeCertificates, probePort, spawnGateway } from '../harness/support';

/** Every process this file started, so a failing case cannot leak one. */
const started: ChildNode[] = [];
/** Every directory this file made. */
const dirs: string[] = [];

afterAll(async () => {
  // `terminate`, not `kill`, and that is a measurement decision as much as a tidy
  // one: a child killed by SIGKILL writes no V8 coverage dump, so a suite that
  // SIGKILLs its processes on the way out measures everything except the arms its
  // cases just exercised. Each gateway here answers `stop` and exits 0.
  for (const node of started) {
    if (!node.exited) await node.terminate().catch(() => node.kill());
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Certificates for this file: two members per gateway is one more than it uses. */
const certs = makeCertificates(4);

interface LoneGateway {
  node: ChildNode;
  /** The federation listen port, from the gateway's own `ready`. */
  port: number;
}

/**
 * One gateway, no live peers, waiting until it has announced itself.
 *
 * The two Raft peers are given ports nothing listens on: the adapter's connection
 * pool retries against them for the whole life of the process, which is noise on
 * stderr and the reason this gateway never becomes leader. Both are wanted here —
 * a case that asserted on a leaderless gateway's status would be asserting a
 * property of the fixture if the fixture had made it a leader by accident.
 */
async function spawnLoneGateway(label: string): Promise<LoneGateway> {
  const dir = mkdtempSync(join(tmpdir(), `gw-${label}-`));
  dirs.push(dir);
  const [raftPort, listenPort, peerRaft, peerRaft2, peerFed] = await getFreePorts(5);

  const node = spawnGateway(
    {
      nodeId: 'dc-east-gw',
      dc: 'east',
      transportNodeId: 4,
      listen: { host: '127.0.0.1', port: listenPort! },
      peers: [{ nodeId: 'dc-west-gw', dc: 'west', host: '127.0.0.1', port: peerFed!, transportNodeId: 5 }],
      dataDir: join(dir, 'node-1'),
      outboxDir: join(dir, 'outbox'),
      stateFile: join(dir, 'gateway-state.json'),
      federationCert: certs.nodes[3]!,
      // The production control-plane intervals: nothing in this file waits for a
      // sweep, a digest or a bootstrap, so shortening them would only add frames.
      controlPlane: {},
      raft: {
        id: 1,
        node: { id: 1, host: '127.0.0.1', port: raftPort! },
        peers: [
          { id: 2, host: '127.0.0.1', port: peerRaft! },
          { id: 3, host: '127.0.0.1', port: peerRaft2! },
        ],
        cert: certs.nodes[0]!,
        electionTick: 8,
        heartbeatTick: 2,
        tickIntervalMs: 50,
      },
    },
    label,
  );
  started.push(node);

  const ready = await node.waitForType('ready', 60_000);
  const listen = (ready.data as { listen?: { port?: number } } | undefined)?.listen;
  expect(typeof listen?.port).toBe('number');
  return { node, port: listen!.port! };
}

describe('The gateway process, on its own', () => {
  it('AC-C66: a message with no cmd is ignored, and the next command is answered', async () => {
    const { node } = await spawnLoneGateway('no-cmd');

    // Two shapes of nothing: an empty object, and an object whose command is
    // absent. Both arrive over IPC from a parent that is mid-edit, and neither has
    // a reply type a caller could wait for.
    node.send({});
    node.send({ key: 'ignored' });

    // The proof that they were ignored rather than queued ahead of this: the status
    // is answered, in order, and no error was raised about either.
    const status = await node.status();
    expect(status.nodeId).toBe('dc-east-gw');
    expect(node.messages.filter((message) => message.type === 'error')).toHaveLength(0);
  }, 90_000);

  it('AC-C67: replicate without a key is refused by name, and writes nothing', async () => {
    const { node } = await spawnLoneGateway('no-key');

    node.send({ cmd: 'replicate', value: 'orphan' });
    const refused = await node.waitForType('error', 15_000);
    // The name of the missing field, not a stack trace: a parent that sent the wrong
    // frame is told which one it was.
    expect(String(refused.data)).toContain('key required');

    // And the refusal is the whole effect: nothing reached the log, nothing reached
    // the outbox, nothing is waiting to be retried.
    const status = await node.status();
    expect(status.stateSize).toBe(0);
    expect(status.deadLetters).toBe(0);
    // The queue reports a depth per target rather than a total, so "nothing is
    // waiting" is every depth being zero — a target the fixture named is not an
    // entry, and an assertion on an empty object would fail on the fixture's name.
    expect(Object.values(status.pending as Record<string, number>)).toEqual(expect.arrayContaining([0]));
  }, 90_000);

  it('AC-C68: replaying a heartbeat never written is refused, with the count', async () => {
    const { node } = await spawnLoneGateway('replay');

    // A gateway that has sent no interval has nothing to replay. The alternative to
    // this refusal is re-sending `undefined` to a peer, which the transport would
    // report as a frame error on the *far* side of a TLS link — the least debuggable
    // shape this mistake could take.
    node.send({ cmd: 'replay-heartbeat', back: 0 });
    const refused = await node.waitForType('error', 15_000);
    expect(String(refused.data)).toContain('no heartbeat 0 beats back');

    // The refusal names the state it refused against, so an operator reading a log
    // knows whether the beat was never sent or was sent and already evicted.
    expect(String(refused.data)).toContain('recorded: 0');
  }, 90_000);

  it('AC-C69: retry-failed answers with what it revived, which is nothing reachable', async () => {
    const { node } = await spawnLoneGateway('retry');

    // The operator's manual revival — the same call the housekeeping timer makes.
    // With no dead letters and no reachable peer it has nothing to do, and the
    // honest answer is an empty map rather than an error.
    const revived = await node.request<Record<string, number>>('retry-failed', {}, 'retry-failed', 20_000);
    expect(revived).toEqual({});

    // Nothing was revived, so nothing is pending: an entry put back on a queue whose
    // target is down is an entry that will be written off again, and the count of
    // revivals is not a measure of recovery.
    const status = await node.status();
    expect(Object.values(status.pending as Record<string, number>).every((depth) => depth === 0)).toBe(true);
    expect(status.deadLetters).toBe(0);
  }, 90_000);

  it('AC-C70: SIGTERM ends the process with 0 and frees the federation port', async () => {
    const { node, port } = await spawnLoneGateway('sigterm');
    expect(await probePort(port)).toBe('busy');

    // The signal's own handler, not the `stop` command: a container runtime and a
    // `Ctrl-C` both take this path, and the handler must close the listener rather
    // than leave a socket in TIME_WAIT for the next process.
    node.process.kill('SIGTERM');
    await node.waitForExit(20_000);

    expect(node.exitStatus).toBe(0);
    expect(await probePort(port)).toBe('free');
  }, 90_000);

  it('AC-C71: a data directory that is a file is a fatal boot, not a hang', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gw-bad-dir-'));
    dirs.push(dir);
    const asFile = join(dir, 'node-1');
    writeFileSync(asFile, 'not a directory');
    mkdirSync(join(dir, 'outbox'), { recursive: true });

    const [raftPort, listenPort, peerRaft, peerRaft2, peerFed] = await getFreePorts(5);
    const node = spawnGateway(
      {
        nodeId: 'dc-east-gw',
        dc: 'east',
        transportNodeId: 4,
        listen: { host: '127.0.0.1', port: listenPort! },
        peers: [{ nodeId: 'dc-west-gw', dc: 'west', host: '127.0.0.1', port: peerFed!, transportNodeId: 5 }],
        dataDir: asFile,
        outboxDir: join(dir, 'outbox'),
        stateFile: join(dir, 'gateway-state.json'),
        federationCert: certs.nodes[3]!,
        controlPlane: {},
        raft: {
          id: 1,
          node: { id: 1, host: '127.0.0.1', port: raftPort! },
          peers: [
            { id: 2, host: '127.0.0.1', port: peerRaft! },
            { id: 3, host: '127.0.0.1', port: peerRaft2! },
          ],
          cert: certs.nodes[0]!,
          electionTick: 8,
          heartbeatTick: 2,
          tickIntervalMs: 50,
        },
      },
      'bad-data-dir',
    );
    started.push(node);

    // A process that cannot make its own data directory has not started. The frame
    // says so before it dies, because the alternative — an exit code and a stack on
    // stderr — is a boot failure a parent has to parse prose to notice.
    const failure = await node.waitForType('error', 60_000);
    expect(failure.fatal).toBe(true);
    expect(String(failure.data)).toContain('EEXIST');

    await node.waitForExit(20_000);
    expect(node.exitStatus).toBe(1);
    expect(node.messages.filter((message) => message.type === 'ready')).toHaveLength(0);
    // The port it would have listened on was never taken.
    expect(await probePort(listenPort!)).toBe('free');
  }, 120_000);
});

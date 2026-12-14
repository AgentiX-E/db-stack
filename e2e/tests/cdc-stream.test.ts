/**
 * E2E — CDC from a log one process wrote to a sink in another process.
 *
 * Three real processes per run, no in-process shortcuts:
 *
 *   change-writer  →  appends records to `<dir>/changelog.jsonl` and fsyncs each
 *                     one; it stands in for the database engine's WAL
 *   cdc-relay      →  (sender) tails that file, ships each change to the peer DC
 *                     over TLS 1.3 with mutual verification, and delivers the same
 *                     change to an HTTP sink through the subscription pump
 *   cdc-relay      →  (receiver) deduplicates inbound frames and appends what it
 *                     accepted to a file on disk
 *   cdc-sink-server→  a real HTTP receiver that refuses the first request with 503
 *
 * Acceptance criteria:
 *   AC-C15  every record the writer fsynced reaches the other DC, once
 *   AC-C16  the same change reaches the HTTP sink over a real socket, in order,
 *           and a 503 is retried rather than dropped
 *   AC-C17  the sender's own counters satisfy the conservation identity
 *   AC-C18  a sender killed mid-stream resumes from its checkpoint: no change is
 *           lost, none is applied twice
 *   AC-C19  the exposition the sender renders parses as Prometheus text and
 *           agrees with its counters
 */

import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import {
  type ChildNode,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnCdcRelay,
  spawnCdcSinkServer,
  spawnChangeWriter,
  waitUntil,
} from '../harness/support';

const certs = makeCertificates(2);
const dirs: string[] = [];
const processes: ChildNode[] = [];

interface SenderStatus {
  engine: { position: string | null; emitted: number; readErrors: number; skipped: number };
  pump: {
    accepted: number;
    delivered: number;
    failed: number;
    dropped: number;
    pending: Record<string, number>;
    projectionFailed: number;
  } | null;
  pumpConservation: { unaccounted: number; balanced: boolean } | null;
  metrics: {
    totalProduced: number;
    outboxDelivered: number;
    pendingCount: number;
    deadLetterCount: number;
  };
  pipelineConservation: { unaccounted: number; balanced: boolean };
  checkpoint: { lastConfirmedLSN: Record<string, string> };
  resumePosition: string | null;
  exposition: string;
  transport: { peersConnected: number } | null;
}

interface ReceiverStatus {
  applied: number;
  deduped: number;
  delivered: number;
}

interface SinkStatus {
  requests: number;
  accepted: number;
  rejected: number;
  events: number;
}

interface AppliedRow {
  lsn: string;
  table: string;
  operation: string;
  txId: string;
  values: { id: number } | null;
}

const TABLE = 'orders';
const FIRST_BURST = 40;
const SECOND_BURST = 10;

function readJsonl<T>(path: string): T[] {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

function track<T extends ChildNode>(child: T): T {
  processes.push(child);
  return child;
}

afterAll(async () => {
  for (const child of processes) {
    if (!child.exited) await child.terminate();
  }
  for (const dir of dirs) removeTempDir(dir);
});

describe('CDC over a real log, TLS and an HTTP sink', () => {
  it('boots the writer, the sink, and both relays', async () => {
    const [eastPort, westPort, sinkPort] = await getFreePorts(3);
    const logDir = makeTempDir('cdc-log');
    const eastDir = makeTempDir('cdc-east');
    const westDir = makeTempDir('cdc-west');
    dirs.push(logDir, eastDir, westDir);

    const writer = track(spawnChangeWriter({ dir: logDir, table: TABLE, nodeId: 'east' }, 'writer'));
    const ready = await writer.waitForType('ready', 30_000);
    expect(ready.data).toMatchObject({ length: 0, lastLsn: null });

    const appliedFile = join(westDir, 'applied.jsonl');
    const receivedFile = join(westDir, 'sink-received.jsonl');
    const sink = track(spawnCdcSinkServer({ port: sinkPort, receivedFile, failFirst: 1 }, 'sink'));
    const sinkReady = await sink.waitForType('ready', 20_000);
    expect((sinkReady.data as { port: number }).port).toBe(sinkPort);

    const receiver = track(
      spawnCdcRelay(
        {
          role: 'receiver',
          nodeId: 'dc-west',
          transportNodeId: 2,
          dir: westDir,
          appliedFile,
          listen: { host: '127.0.0.1', port: westPort },
          peer: {
            nodeId: 'dc-east',
            host: '127.0.0.1',
            port: eastPort,
            transportNodeId: 1,
          },
          tls: certs.nodes[1],
        },
        'receiver',
      ),
    );
    await receiver.waitForType('ready', 40_000);

    const senderConfig = {
      role: 'sender',
      nodeId: 'dc-east',
      transportNodeId: 1,
      dir: eastDir,
      logDir,
      table: TABLE,
      listen: { host: '127.0.0.1', port: eastPort },
      peer: { nodeId: 'dc-west', host: '127.0.0.1', port: westPort, transportNodeId: 2 },
      tls: certs.nodes[0],
      sink: { url: `http://127.0.0.1:${sinkPort}/cdc` },
      pollIntervalMs: 10,
      pumpIntervalMs: 20,
    };
    const sender = track(spawnCdcRelay(senderConfig, 'sender'));
    const senderReady = await sender.waitForType('ready', 40_000);
    expect(senderReady.data).toMatchObject({ resumeFrom: null });

    // Keep the handles for the cases below: this suite is one run of one system.
    Object.assign(state, { writer, sink, receiver, sender, appliedFile, receivedFile, senderConfig });
  }, 120_000);

  it('AC-C15: every record the writer fsynced reaches the other DC, once', async () => {
    state.writer.send({ cmd: 'write', records: FIRST_BURST });
    const done = await state.writer.waitForType('done', 60_000);
    expect(done.data).toMatchObject({ length: FIRST_BURST });

    await waitUntil(
      async () => (await state.receiver.status<ReceiverStatus>()).applied >= FIRST_BURST,
      60_000,
      `${FIRST_BURST} changes applied in dc-west`,
      100,
      () => state.receiver.status<ReceiverStatus>(),
    );

    const applied = readJsonl<AppliedRow>(state.appliedFile);
    expect(applied).toHaveLength(FIRST_BURST);
    const lsns = applied.map((row) => row.lsn);
    expect(new Set(lsns).size).toBe(FIRST_BURST);

    // Two claims, checked separately, because they fail in different places.
    //
    // The writer reports the position of every record as it appends it, so this is the
    // order the *log* assigned — the first claim, and the one the reader cannot be
    // blamed for. A single assertion against `sort()` said "somebody reordered these"
    // and nothing about which side; this run had to be re-read from a CI log to find out.
    const assigned = state.writer.messages
      .filter((message) => message.type === 'written')
      .map((message) => (message.data as { lsn: string }).lsn);
    expect(assigned).toHaveLength(FIRST_BURST);
    expect([...assigned].sort()).toEqual(assigned);

    // The second claim: the order the writer assigned is the order the reader saw and
    // the order the peer committed — the whole point of a single-cursor tail.
    expect(lsns).toEqual(assigned);
    expect(applied[0]).toMatchObject({ table: TABLE, operation: 'insert' });
    expect(applied[0]!.values?.id).toBe(1);
    expect(applied.at(-1)!.values?.id).toBe(FIRST_BURST);
  }, 120_000);

  it('AC-C16: the same changes reach the HTTP sink, in order, and a 503 is retried', async () => {
    await waitUntil(
      async () => (await state.sink.status<SinkStatus>()).events >= FIRST_BURST,
      60_000,
      'the sink to receive every change',
      100,
      () => state.sink.status<SinkStatus>(),
    );

    const sink = await state.sink.status<SinkStatus>();
    // The receiver refused the first request with 503 and the pump tried again:
    // a refused batch is retried, not dropped, and not counted as delivered.
    expect(sink.rejected).toBe(1);
    expect(sink.accepted).toBeGreaterThanOrEqual(FIRST_BURST);

    const received = readJsonl<{ id: string; table: string; data: { id: number } }>(state.receivedFile);
    const ids = received.map((row) => row.id);
    expect(new Set(ids).size).toBe(FIRST_BURST);
    // First-appearance order is the log's order.
    const firstAppearance = received.filter((row, index) => ids.indexOf(row.id) === index);
    const lsnOrder = firstAppearance.map((row) => row.id.split(':')[0]!);
    expect([...lsnOrder].sort()).toEqual(lsnOrder);
    expect(received.every((row) => row.table === TABLE)).toBe(true);
  }, 120_000);

  it('AC-C17: the sender own counters satisfy the conservation identity', async () => {
    // Wait for the last confirmation before reading the checkpoint. The tail reads ahead
    // of the confirmed position by design — that gap is the in-flight window, and it is
    // the window that makes "delivered" mean something the peer said rather than
    // something the local kernel accepted — so comparing the two before the peer has
    // answered compares two different things.
    await waitUntil(
      async () => {
        const status = await state.sender.status<SenderStatus>();
        return status.metrics.outboxDelivered === FIRST_BURST && status.metrics.pendingCount === 0;
      },
      60_000,
      'every change confirmed by the peer',
      50,
      () => state.sender.status<SenderStatus>(),
    );

    const status = await state.sender.status<SenderStatus>();

    expect(status.engine.emitted).toBe(FIRST_BURST);
    expect(status.engine.readErrors).toBe(0);
    // Once nothing is in flight, the confirmed position is the position the tail read to.
    expect(status.engine.position).toBe(status.checkpoint.lastConfirmedLSN[TABLE]);

    expect(status.pump).not.toBeNull();
    expect(status.pumpConservation).toMatchObject({ unaccounted: 0, balanced: true });
    expect(status.pipelineConservation).toMatchObject({ unaccounted: 0, balanced: true });
    // Every change is in exactly one of the three places the outbox can put it.
    expect(status.metrics.totalProduced).toBe(FIRST_BURST);
    expect(status.metrics.pendingCount + status.metrics.outboxDelivered + status.metrics.deadLetterCount).toBe(
      FIRST_BURST,
    );
  }, 60_000);

  it('AC-C19: the exposition parses as Prometheus text and agrees with the counters', async () => {
    const status = await state.sender.status<SenderStatus>();
    const lines = status.exposition.split('\n').filter((line) => line.length > 0);

    const samples: Array<{ name: string; labels: string; value: number }> = [];
    for (const line of lines) {
      if (line.startsWith('#')) continue;
      const match = /^(db_federation_[a-z_]+)(\{[^}]*\}) (-?\d+)$/.exec(line);
      expect(match, `unparseable exposition line: ${line}`).not.toBeNull();
      samples.push({ name: match![1]!, labels: match![2]!, value: Number(match![3]) });
    }

    const value = (name: string): number | undefined =>
      samples.find((sample) => sample.name === name && sample.labels.includes('node="dc-east"'))?.value;

    expect(value('db_federation_cdc_pump_accepted_total')).toBe(status.pump!.accepted);
    expect(value('db_federation_cdc_pump_delivered_total')).toBe(status.pump!.delivered);
    expect(value('db_federation_cdc_pump_unaccounted')).toBe(0);
    expect(value('db_federation_cdc_pipeline_produced_total')).toBe(FIRST_BURST);
    expect(value('db_federation_cdc_pipeline_unaccounted')).toBe(0);
    expect(value('db_federation_cdc_pump_pending')).toBe(0);
  }, 60_000);

  it('AC-C18: a sender killed mid-stream resumes from its checkpoint without loss or double apply', async () => {
    const before = readJsonl<AppliedRow>(state.appliedFile);
    // AC-C17 already waited for the last confirmation, so the checkpoint here is the
    // position of the last change written and not an in-flight one. A resume point read
    // mid-flight would be behind by the window, and the case would then be measuring the
    // window rather than the recovery.
    const checkpoint = (await state.sender.status<SenderStatus>()).checkpoint;
    // The checkpoint names the writer's last position, not the outbox's local
    // sequence — `entry:12`.split(':')[0] is `entry`, which is what the pump
    // used to record and never advanced past.
    expect(checkpoint.lastConfirmedLSN[TABLE]).toBe(`0/${FIRST_BURST.toString(16).toUpperCase().padStart(8, '0')}`);

    state.sender.kill('SIGKILL');
    await state.sender.waitForExit();

    state.writer.send({ cmd: 'write', records: SECOND_BURST });
    await state.writer.waitForType('done', 60_000);

    const resumed = track(spawnCdcRelay(state.senderConfig, 'sender-restarted'));
    const ready = await resumed.waitForType('ready', 40_000);
    expect(ready.data).toMatchObject({ resumeFrom: checkpoint.lastConfirmedLSN[TABLE] });
    state.sender = resumed;

    await waitUntil(
      async () => (await state.receiver.status<ReceiverStatus>()).applied >= FIRST_BURST + SECOND_BURST,
      60_000,
      'the restarted sender to catch up',
      100,
      () => state.receiver.status<ReceiverStatus>(),
    );

    const applied = readJsonl<AppliedRow>(state.appliedFile);
    expect(applied).toHaveLength(FIRST_BURST + SECOND_BURST);
    const lsns = applied.map((row) => row.lsn);
    // No loss: every position from the first to the last is present.
    expect(new Set(lsns).size).toBe(FIRST_BURST + SECOND_BURST);
    // No double apply: the receiver's dedup ring suppressed anything the sender
    // replayed, and it says so.
    const receiverStatus = await state.receiver.status<ReceiverStatus>();
    expect(receiverStatus.delivered).toBe(FIRST_BURST + SECOND_BURST);
    expect(before.length).toBe(FIRST_BURST);
  }, 180_000);
});

/**
 * Shared handles.
 *
 * Declared after the first case so each case reads as a sentence about one
 * property; the suite is a single system under test, booted once, and vitest
 * runs the cases in file order.
 */
const state = {
  writer: null as unknown as ChildNode,
  sink: null as unknown as ChildNode,
  receiver: null as unknown as ChildNode,
  sender: null as unknown as ChildNode,
  appliedFile: '',
  receivedFile: '',
  senderConfig: {} as Record<string, unknown>,
};

describe('the CDC sink refusal surface', () => {
  it('AC-C20: a malformed POST is refused 400, IPC noise is ignored, SIGTERM exits 0, and a bare start exits 2', async () => {
    const [port] = await getFreePorts(1);
    const dir = makeTempDir('cdc-sink-refusal');
    dirs.push(dir);
    const sink = track(spawnCdcSinkServer({ port: port!, receivedFile: join(dir, 'received.jsonl') }, 'sink-refusal'));
    await sink.waitForType('ready', 30_000);

    // Messages without a command are framing noise on the IPC channel.
    sink.send({});
    sink.send({ cmd: '' });

    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: port!,
          method: 'POST',
          path: '/cdc',
          headers: { 'content-type': 'application/json' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      request.on('error', reject);
      request.end('{not-json');
    });
    expect(response.status).toBe(400);
    expect(response.body).toContain('bad json');

    const status = await sink.request<SinkStatus>('status', {}, 'status');
    expect(status.requests).toBe(1);
    expect(status.rejected).toBe(1);
    expect(status.accepted).toBe(0);

    sink.process.kill('SIGTERM');
    await sink.waitForExit(15_000);
    expect(sink.exitStatus).toBe(0);

    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'CDC_SINK_CONFIG'));
    const bare = spawn(process.execPath, [join(import.meta.dirname, '..', 'harness', 'cdc-sink-server.mjs')], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderr: string[] = [];
    bare.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
    const code = await new Promise<number | null>((resolve) => bare.once('exit', (exitCode) => resolve(exitCode)));
    expect(code).toBe(2);
    expect(stderr.join('')).toContain('CDC_SINK_CONFIG');
  }, 60_000);
});

/**
 * The control surface of one relay: the hold/release window, the sinkless status,
 * the IPC guard, the signal that ends a clean process, and the fatal path.
 *
 * Separate from the stream cases because each one ends its relays rather than
 * sharing a running system: the hold case needs a receiver that has already
 * applied one change and refuses the rest, and the remaining cases are about a
 * process that has no peer to ship to.
 */
describe('the CDC relay control surface', () => {
  it('AC-C21: a receiver holds past its apply limit and release admits the rest', async () => {
    const [eastPort, westPort] = await getFreePorts(2);
    const logDir = makeTempDir('cdc-hold-log');
    const eastDir = makeTempDir('cdc-hold-east');
    const westDir = makeTempDir('cdc-hold-west');
    dirs.push(logDir, eastDir, westDir);
    const writer = track(spawnChangeWriter({ dir: logDir, table: TABLE, nodeId: 'east-hold' }, 'writer-hold'));
    await writer.waitForType('ready', 30_000);
    const appliedFile = join(westDir, 'applied.jsonl');
    const receiver = track(
      spawnCdcRelay(
        {
          role: 'receiver',
          nodeId: 'dc-hold-west',
          transportNodeId: 2,
          dir: westDir,
          appliedFile,
          applyLimit: 1,
          listen: { host: '127.0.0.1', port: westPort },
          peer: { nodeId: 'dc-hold-east', host: '127.0.0.1', port: eastPort, transportNodeId: 1 },
          tls: certs.nodes[1],
        },
        'receiver-hold',
      ),
    );
    await receiver.waitForType('ready', 40_000);
    const sender = track(
      spawnCdcRelay(
        {
          role: 'sender',
          nodeId: 'dc-hold-east',
          transportNodeId: 1,
          dir: eastDir,
          logDir,
          table: TABLE,
          listen: { host: '127.0.0.1', port: eastPort },
          peer: { nodeId: 'dc-hold-west', host: '127.0.0.1', port: westPort, transportNodeId: 2 },
          tls: certs.nodes[0],
          pollIntervalMs: 10,
          pumpIntervalMs: 20,
          ackTimeoutMs: 100,
        },
        'sender-hold',
      ),
    );
    await sender.waitForType('ready', 40_000);

    writer.send({ cmd: 'write', records: 3 });
    await writer.waitForType('done', 30_000);

    await waitUntil(
      async () => {
        const status = await receiver.status<ReceiverStatus & { held: number; applyLimit: number }>();
        return status.applied === 1 && status.held >= 1;
      },
      30_000,
      'the receiver to hold past its limit',
      100,
      () => receiver.status<ReceiverStatus & { held: number; applyLimit: number }>(),
    );

    const held = await receiver.status<ReceiverStatus & { held: number; applyLimit: number }>();
    expect(held.applyLimit).toBe(1);

    const released = await receiver.request<{ applied: number; held: number }>('release', {}, 'released');
    expect(released.applied).toBe(1);
    expect(released.held).toBeGreaterThanOrEqual(1);

    await waitUntil(
      async () => (await receiver.status<ReceiverStatus>()).applied === 3,
      30_000,
      'the released frames to be applied',
      100,
      () => receiver.status<ReceiverStatus>(),
    );

    // A sender that lost its checkpoint replays the same frames: the receiver's dedup
    // ring answers them as duplicates and confirms each one, so the sender stops
    // retrying without a second apply.
    await sender.request<unknown>('stop', {}, 'stopped');
    await waitUntil(async () => sender.exited, 20_000, 'the first sender to stop');
    const replayDir = makeTempDir('cdc-hold-replay');
    dirs.push(replayDir);
    const replay = track(
      spawnCdcRelay(
        {
          role: 'sender',
          nodeId: 'dc-hold-east',
          transportNodeId: 1,
          dir: replayDir,
          logDir,
          table: TABLE,
          listen: { host: '127.0.0.1', port: eastPort },
          peer: { nodeId: 'dc-hold-west', host: '127.0.0.1', port: westPort, transportNodeId: 2 },
          tls: certs.nodes[0],
          pollIntervalMs: 10,
          pumpIntervalMs: 20,
          ackTimeoutMs: 100,
        },
        'sender-replay',
      ),
    );
    await replay.waitForType('ready', 40_000);

    await waitUntil(
      async () => (await receiver.status<ReceiverStatus>()).deduped >= 3,
      30_000,
      'the replayed frames to be deduplicated',
      100,
      () => receiver.status<ReceiverStatus>(),
    );
    expect((await receiver.status<ReceiverStatus>()).applied).toBe(3);
  }, 120_000);

  it('AC-C22: a sender without a sink counts refused frames, ignores IPC noise, stops, and SIGTERM exits 0', async () => {
    const [eastPort, closedPort] = await getFreePorts(2);
    const logDir = makeTempDir('cdc-ctl-log');
    const eastDir = makeTempDir('cdc-ctl-east');
    dirs.push(logDir, eastDir);
    const writer = track(spawnChangeWriter({ dir: logDir, table: TABLE, nodeId: 'east-ctl' }, 'writer-ctl'));
    await writer.waitForType('ready', 30_000);

    const base = {
      role: 'sender',
      nodeId: 'dc-ctl-east',
      transportNodeId: 1,
      logDir,
      table: TABLE,
      peer: { nodeId: 'dc-ctl-west', host: '127.0.0.1', port: closedPort, transportNodeId: 2 },
      tls: certs.nodes[0],
      pollIntervalMs: 10,
      pumpIntervalMs: 20,
      ackTimeoutMs: 100,
    };
    const sender = track(
      spawnCdcRelay(
        {
          ...base,
          dir: eastDir,
          listen: { host: '127.0.0.1', port: eastPort },
        },
        'sender-ctl',
      ),
    );
    await sender.waitForType('ready', 40_000);
    writer.send({ cmd: 'write', records: 1 });
    await writer.waitForType('done', 30_000);

    await waitUntil(
      async () => (await sender.status<SenderStatus & { refusals: number }>()).refusals >= 1,
      30_000,
      'a refused outbox send',
      100,
      () => sender.status<SenderStatus & { refusals: number }>(),
    );
    const status = await sender.status<SenderStatus & { refusals: number }>();
    expect(status.pump).toBeNull();
    expect(status.pumpConservation).toBeNull();

    sender.send({});
    sender.send({ cmd: '' });
    const again = await sender.request<SenderStatus>('status', {}, 'status');
    expect(again.pump).toBeNull();

    await sender.request<unknown>('stop', {}, 'stopped');
    await waitUntil(async () => sender.exited, 20_000, 'the sender to stop on command');
    expect(sender.process.exitCode).toBe(0);

    // SIGTERM is the signal a container runtime sends: the relay tears its transport
    // down and exits 0 rather than dying by signal.
    const sigDir = makeTempDir('cdc-sigterm');
    dirs.push(sigDir);
    const sigSender = track(
      spawnCdcRelay(
        {
          ...base,
          dir: sigDir,
          listen: { host: '127.0.0.1', port: 0 },
        },
        'sender-sigterm',
      ),
    );
    await sigSender.waitForType('ready', 40_000);
    sigSender.kill('SIGTERM');
    await waitUntil(async () => sigSender.exited, 20_000, 'the sender to honour SIGTERM');
    expect(sigSender.process.exitCode).toBe(0);
  }, 120_000);

  it('AC-C23: a relay that cannot open its log names a fatal error and exits 1', async () => {
    const dir = makeTempDir('cdc-fatal');
    dirs.push(dir);
    const logFile = join(dir, 'log-is-a-file');
    writeFileSync(logFile, 'not a directory', 'utf8');
    const config = {
      role: 'sender',
      nodeId: 'dc-fatal',
      transportNodeId: 1,
      dir: join(dir, 'outbox'),
      logDir: logFile,
      table: TABLE,
      listen: { host: '127.0.0.1', port: 0 },
      peer: { nodeId: 'dc-fatal-peer', host: '127.0.0.1', port: 1, transportNodeId: 2 },
      tls: certs.nodes[0],
    };
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'harness', 'cdc-relay.mjs')], {
      env: { ...process.env, CDC_RELAY_CONFIG: JSON.stringify(config) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderr: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
    expect(code).toBe(1);
    expect(stderr.join('')).toContain('[relay sender] fatal');
  }, 60_000);

  it('a relay started without CDC_RELAY_CONFIG names the variable and exits 2', async () => {
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'CDC_RELAY_CONFIG'));
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'harness', 'cdc-relay.mjs')], {
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderr: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
    expect(code).toBe(2);
    expect(stderr.join('')).toContain('CDC_RELAY_CONFIG missing');
  }, 60_000);

  it('a receiver ignores cdc_ack frames and refuses an undecodable frame by name', async () => {
    const [eastPort, westPort] = await getFreePorts(2);
    const logDir = makeTempDir('cdc-probe-log');
    const eastDir = makeTempDir('cdc-probe-east');
    const westDir = makeTempDir('cdc-probe-west');
    dirs.push(logDir, eastDir, westDir);

    const writer = track(spawnChangeWriter({ dir: logDir, table: TABLE, nodeId: 'probe' }, 'writer-probe'));
    await writer.waitForType('ready', 30_000);

    const appliedFile = join(westDir, 'applied.jsonl');
    const receiver = track(
      spawnCdcRelay(
        {
          role: 'receiver',
          nodeId: 'dc-probe-west',
          transportNodeId: 2,
          dir: westDir,
          appliedFile,
          listen: { host: '127.0.0.1', port: westPort },
          peer: { nodeId: 'dc-probe-east', host: '127.0.0.1', port: eastPort, transportNodeId: 1 },
          tls: certs.nodes[1],
        },
        'receiver-probe',
      ),
    );
    await receiver.waitForType('ready', 40_000);
    const sender = track(
      spawnCdcRelay(
        {
          role: 'sender',
          nodeId: 'dc-probe-east',
          transportNodeId: 1,
          dir: eastDir,
          logDir,
          table: TABLE,
          listen: { host: '127.0.0.1', port: eastPort },
          peer: { nodeId: 'dc-probe-west', host: '127.0.0.1', port: westPort, transportNodeId: 2 },
          tls: certs.nodes[0],
          pollIntervalMs: 10,
          pumpIntervalMs: 20,
          ackTimeoutMs: 100,
        },
        'sender-probe',
      ),
    );
    await sender.waitForType('ready', 40_000);
    await waitUntil(
      async () => ((await sender.status<SenderStatus>()).transport?.peersConnected ?? 0) >= 1,
      30_000,
      'the sender to connect to the receiver',
      100,
      () => sender.status<SenderStatus>(),
    );

    // The control surface belongs to a sender; a receiver that is asked to send a
    // frame answers with the error the IPC handler's own catch produces.
    const refused = await receiver.request<string>('send', { payload: '' }, 'error');
    expect(refused).toContain('only a sender can send a probe frame');

    const ack = await sender.request<{ messageId: string; sent: boolean }>(
      'send',
      { messageId: 'ack-ignored', type: 'cdc_ack', payload: '{"ok":true}' },
      'sent',
    );
    expect(ack).toEqual({ messageId: 'ack-ignored', sent: true });

    const poison = await sender.request<{ messageId: string; sent: boolean }>(
      'send',
      { messageId: 'poison-1', payload: 'not a change' },
      'sent',
    );
    expect(poison).toEqual({ messageId: 'poison-1', sent: true });

    // Seeing the refusal in the receiver's own stderr proves both frames crossed the
    // TLS socket in order: the ack was ignored, then the poison was named.
    await waitUntil(
      async () => receiver.stderrTail.some((line) => line.includes('undecodable frame poison-1')),
      15_000,
      'the receiver to name the undecodable frame',
      50,
    );
    const status = await receiver.status<ReceiverStatus>();
    expect(status.applied).toBe(0);
    expect(status.delivered).toBe(0);
    expect(status.deduped).toBe(0);
  }, 120_000);
});

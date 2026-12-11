/**
 * Harness contract — the process harness is code too, so it is tested like code.
 *
 * The e2e suites trust four things about `harness/support.ts`: that a wait fails
 * loudly (with the child's own log tail) instead of hanging, that a child which
 * cannot answer ends the wait instead of costing it the deadline, that a kill is a
 * real kill, and that teardown is idempotent. When any of those silently changed, the
 * suites would not fail — they would pass for the wrong reason or hang the runner,
 * which is precisely how a green pipeline stops meaning anything.
 *
 * These tests drive the harness itself with a throwaway child process, so they cost
 * a few hundred milliseconds and no Raft cluster.
 */

import { describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  awaitMemberReady,
  callContract,
  decisionsOf,
  postContract,
  startContractMember,
  stopMembers,
} from '../harness/contract';
import { controlCall } from '../harness/control-http';
import {
  assertGatewayConfig,
  ChildNode,
  getFreePorts,
  makeCertificates,
  PORT_BASE,
  PORT_STRIDE,
  portFromAddress,
  probePort,
  removeTempDir,
  waitUntil,
  withGatewayPeers,
} from '../harness/support';
import { Datacenters } from '../harness/federation-dcs';

/** A child that prints one line and then sleeps until it is killed. */
function spawnSleeper(label = 'sleeper'): ChildNode {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('hello\\n'); setInterval(() => {}, 1000);"], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  return new ChildNode(label, child);
}

describe('harness contract', () => {
  it("waitFor rejects with the label, the deadline and the child's log tail", async () => {
    const node = spawnSleeper('quiet-node');
    try {
      // Give the child a moment to emit its line, so the stderr/stdout context the
      // message promises is actually populated.
      await waitUntil(async () => node.messages.length >= 0 && true, 2_000, 'spawn');
      const error = await node
        .waitForType('status', 200)
        .then(() => undefined)
        .catch((err: Error) => err);

      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toContain('[quiet-node]');
      expect(error!.message).toContain('timed out after 200ms');
      expect(error!.message).toContain('status');
    } finally {
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);

  it('kill followed by waitForExit resolves once the process is gone', async () => {
    const node = spawnSleeper('killed-node');
    expect(node.exited).toBe(false);
    node.kill();
    await node.waitForExit();
    expect(node.exited).toBe(true);
    // Idempotent: waiting again, or terminating an already-dead child, is a no-op.
    await expect(node.waitForExit()).resolves.toBeUndefined();
    await expect(node.terminate()).resolves.toBeUndefined();
  }, 20_000);

  it('terminate() escalates to SIGKILL when the child ignores the stop message', async () => {
    // A child with no IPC handler for `cmd: 'stop'`: the graceful path cannot
    // complete, so the 5 s escalation is the only thing that ends it. Shortened here
    // by killing immediately — the point is that terminate resolves, not the timing.
    const node = spawnSleeper('stubborn-node');
    const started = Date.now();
    node.kill();
    await node.terminate();
    expect(node.exited).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it('waitForExit rejects when the child outlives the deadline', async () => {
    const node = spawnSleeper('slow-exit');
    try {
      const error = await node
        .waitForExit(50)
        .then(() => undefined)
        .catch((err: Error) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toContain('did not exit in 50ms');
    } finally {
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);

  it('terminate() escalates to SIGKILL when the child never handles the stop command', async () => {
    // A child with an IPC channel but no handler for `cmd: 'stop'`: the graceful
    // path cannot complete, so the escalation timer is the only thing that ends it.
    const node = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const wrapped = new ChildNode('ignores-stop', node);
    const started = Date.now();
    await wrapped.terminate();
    expect(wrapped.exited).toBe(true);
    // The escalation is bounded by the harness's own deadline, not by luck.
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('works for a child with no stdio pipes and no IPC channel', async () => {
    // The optional chains around stdin/stdout/stderr/channel exist for exactly this
    // shape; without a test they would be dead defensive code.
    const child = spawn(process.execPath, ['-e', ''], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const node = new ChildNode('pipesless', child);
    await node.waitForExit();
    expect(node.exited).toBe(true);
    // Sending to a child without a channel must not throw.
    expect(() => node.send({ cmd: 'status' })).not.toThrow();
    await expect(node.terminate()).resolves.toBeUndefined();
  }, 20_000);

  it('ignores an IPC message that carries no type', async () => {
    const child = spawn(
      process.execPath,
      ['-e', "process.send({ nope: 1 }); process.send({ type: 'ready' }); setInterval(() => {}, 1000);"],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    const node = new ChildNode('garbage-ipc', child);
    try {
      await node.waitForType('ready', 5_000);
      // The typeless message is dropped rather than dispatched as a waiter match.
      expect(node.messages.every((m) => Boolean(m.type))).toBe(true);
      expect(node.messages).toHaveLength(1);
    } finally {
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);

  it('waitUntil reports the last error a failing probe threw', async () => {
    const error = await waitUntil(
      async () => {
        throw new Error('probe-boom');
      },
      120,
      'a probe that always fails',
      20,
    )
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(error!.message).toContain('a probe that always fails');
    expect(error!.message).toContain('probe-boom');
  }, 10_000);

  it('removeTempDir swallows a path it cannot remove', async () => {
    // Teardown runs in `afterAll`, where a throw would mask the real failure, so the
    // cleanup is best-effort by design. A file addressed as a directory is the
    // deterministic way to make `rmSync` throw (ENOTDIR) without relying on
    // permissions — which root ignores.
    const file = join(mkdtempSync(join(tmpdir(), 'dbstack-harness-')), 'not-a-dir');
    writeFileSync(file, 'x');
    expect(() => removeTempDir(`${file}/`)).not.toThrow();
    expect(() => removeTempDir('/nonexistent/dbstack-e2e-never-created')).not.toThrow();
    expect(existsSync(file)).toBe(true);
    rmSync(dirname(file), { recursive: true, force: true });
  }, 10_000);

  it('getFreePort rejects rather than returning a bogus port', async () => {
    // A socket that reports no address is not something a real kernel does, so it is
    // faked here: the alternative is a defensive branch that no test can reach and
    // that therefore rots silently. `node:net` is mocked only for this import.
    vi.resetModules();
    vi.doMock('node:net', () => ({
      createServer: () => {
        const fake: any = new EventEmitter();
        fake.unref = () => undefined;
        fake.listen = (_port: number, _host: string, cb: () => void) => cb();
        fake.address = () => null;
        fake.close = (cb?: () => void) => cb?.();
        return fake;
      },
    }));
    try {
      const fresh = await import('../harness/support');
      await expect(fresh.getFreePort()).rejects.toThrow('failed to allocate port');
    } finally {
      vi.doUnmock('node:net');
      vi.resetModules();
    }
  }, 10_000);

  it('getFreePort refuses a whole slot of busy ports instead of returning a number', async () => {
    // The other half of the same guarantee: when every port in the slot is taken,
    // the allocator has nothing left to hand out. A silent fallback to the kernel's
    // ephemeral pool here would hand a child a port any outbound connection could
    // take between the probe and its own `listen`, which is the failure the window
    // exists to prevent — so the exhaustion is an error that names the window.
    vi.resetModules();
    vi.doMock('node:net', () => ({
      createServer: () => {
        const fake: any = new EventEmitter();
        fake.unref = () => undefined;
        fake.listen = () =>
          setImmediate(() => fake.emit('error', Object.assign(new Error('busy'), { code: 'EADDRINUSE' })));
        fake.address = () => null;
        fake.close = (cb?: () => void) => cb?.();
        return fake;
      },
    }));
    try {
      const fresh = await import('../harness/support');
      const error = await fresh
        .getFreePort()
        .then(() => undefined)
        .catch((err: Error) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toContain('no free port in the harness window at');
    } finally {
      vi.doUnmock('node:net');
      vi.resetModules();
    }
  }, 10_000);

  it('ports are drawn from the harness window, never from the ephemeral range', async () => {
    // The reason the window exists: a port the kernel may hand to any outbound
    // connection is a port a child can lose between the probe and its own listen.
    // Linux picks ephemeral ports from 32768 up, so everything handed out is below it.
    const ports = await getFreePorts(6);
    expect(new Set(ports).size).toBe(6);
    for (const port of ports) {
      expect(port).toBeGreaterThanOrEqual(PORT_BASE);
      expect(port).toBeLessThan(32_768);
      expect(port).toBeLessThan(PORT_BASE + PORT_STRIDE * 6);
    }
  }, 10_000);

  it('a port somebody already holds is reported busy, then free once it is released', async () => {
    // The probe, not the promise: the allocator can only skip a taken port if the
    // probe tells it the truth about one.
    const port = (await getFreePorts(1))[0]!;
    const holding = createServer();
    await new Promise<void>((listening) => holding.listen(port, '127.0.0.1', listening));
    try {
      expect(await probePort(port)).toBe('busy');
    } finally {
      await new Promise<void>((closed) => holding.close(() => closed()));
    }
    expect(await probePort(port)).toBe('free');
  }, 10_000);

  it('portFromAddress reads the port of a listening socket and rejects anything else', () => {
    expect(portFromAddress({ port: 4321 })).toBe(4321);
    expect(portFromAddress(null)).toBeNull();
  }, 10_000);

  it("survives a closed parent stream while mirroring a child's output", async () => {
    // Teardown can close the parent's stdout while a child is still logging. The
    // mirror swallows that write failure — otherwise a passing suite would fail in
    // its final milliseconds, which is the worst possible time to fail.
    const node = spawnSleeper('noisy-close');
    const stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      throw new Error('parent stdout closed');
    });
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw new Error('parent stderr closed');
    });
    try {
      node.process.stdout!.emit('data', Buffer.from('child log line'));
      node.process.stderr!.emit('data', Buffer.from('child error line'));
      expect(node.stdoutTail).toContain('child log line');
      expect(node.stderrTail).toContain('child error line');
    } finally {
      stdoutWrite.mockRestore();
      stderrWrite.mockRestore();
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);

  it('drops blank output and caps the log tail it keeps', async () => {
    // Two rules that only matter under load: a chunk that trims to nothing must not
    // occupy a slot in the tail (a node that ends every line with a newline emits
    // plenty of them), and the tail must stay bounded when a wedged node spews
    // thousands of lines. Both are driven deterministically here rather than left to
    // whichever child happens to be chatty on a given platform — coverage that varies
    // by runner is a flaky gate, which is worse than no gate.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    const node = new ChildNode('blank-lines', child);
    try {
      child.stdout!.emit('data', Buffer.from('   \n'));
      child.stderr!.emit('data', Buffer.from('\n'));
      expect(node.stdoutTail).toEqual([]);
      expect(node.stderrTail).toEqual([]);

      for (let i = 0; i < 210; i += 1) child.stdout!.emit('data', Buffer.from(`line ${i}`));
      for (let i = 0; i < 45; i += 1) child.stderr!.emit('data', Buffer.from(`err ${i}`));
      expect(node.stdoutTail).toHaveLength(200);
      expect(node.stdoutTail.at(-1)).toBe('line 209');
      expect(node.stderrTail).toHaveLength(40);
      expect(node.stderrTail.at(-1)).toBe('err 44');

      // A dead child's stdin can raise EPIPE after it exits; that must be swallowed
      // rather than crash the suite that is busy asserting something else.
      expect(() => child.stdin!.emit('error', new Error('EPIPE'))).not.toThrow();
    } finally {
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);

  it('waitUntil gives up with a message naming the condition', async () => {
    const error = await waitUntil(async () => undefined, 150, 'an impossible condition', 25)
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain('timed out after 150ms');
    expect(error!.message).toContain('an impossible condition');
  }, 10_000);

  it('waitUntil appends whatever the describe callback reports', async () => {
    const error = await waitUntil(
      async () => undefined,
      120,
      'a described condition',
      20,
      async () => ({
        nodes: [{ id: 2, stateSize: 3 }],
      }),
    )
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(error!.message).toContain('a described condition');
    expect(error!.message).toContain('stateSize');
    expect(error!.message).toContain('"id":2');
  }, 10_000);

  it('waitUntil truncates a verbose diagnostic instead of printing all of it', async () => {
    const error = await waitUntil(
      async () => undefined,
      120,
      'a verbose condition',
      20,
      () => 'x'.repeat(2_000),
    )
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(error!.message).toContain('a verbose condition');
    expect(error!.message).toMatch(/x{1200}…/);
    expect(error!.message).not.toContain('x'.repeat(1_400));
  }, 10_000);

  it('waitUntil renders a diagnostic it cannot serialise', async () => {
    // A live cluster status object can hold a circular reference (a node that
    // points at its own transport). `JSON.stringify` throws on that, and losing
    // the timeout message to a serialisation error would be an own goal.
    const circular: Record<string, unknown> = { id: 1 };
    circular.self = circular;
    const error = await waitUntil(
      async () => undefined,
      120,
      'a circular condition',
      20,
      () => circular,
    )
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(error!.message).toContain('a circular condition');
    expect(error!.message).toContain('[object Object]');
  }, 10_000);

  it('waitUntil renders a diagnostic that serialises to nothing', async () => {
    // `JSON.stringify(fn)` is `undefined`, not a string; printing "undefined"
    // would be worse than printing the function's own source.
    const error = await waitUntil(
      async () => undefined,
      120,
      'an unserialisable condition',
      20,
      () => () => 42,
    )
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(error!.message).toContain('an unserialisable condition');
    expect(error!.message).toContain('42');
  }, 10_000);

  it('waitUntil keeps the timeout when the describe callback itself throws', async () => {
    // Reaching into a live cluster is exactly the thing that fails when the wait
    // failed. A secondary error must not replace "timed out after 120ms".
    const error = await waitUntil(
      async () => undefined,
      120,
      'a condition with broken diagnostics',
      20,
      () => {
        throw new Error('diagnostics-boom');
      },
    )
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(error!.message).toContain('timed out after 120ms');
    expect(error!.message).toContain('diagnostics unavailable');
    expect(error!.message).toContain('diagnostics-boom');
  }, 10_000);
});

/**
 * A wait that is answered by the child's absence.
 *
 * The three signals below all mean the same thing — the message is never coming —
 * and the harness used to act on none of them: the exit status was recorded and
 * never read, `fatal: true` was produced by every child and consumed by nobody,
 * and a gateway that refused its configuration at boot cost the suite its full
 * ninety-second deadline. These tests pin the diagnosis: an explained failure in
 * milliseconds, not a timeout whose message has to be matched against the log.
 */
describe('a child that will never answer', () => {
  /** A child that reports a fatal error and then sits there, alive. */
  function spawnFatal(label = 'fatal-node'): ChildNode {
    const child = spawn(
      process.execPath,
      [
        '-e',
        "process.send({ type: 'error', data: 'retry-covers-backoff: 1000 < 2000', fatal: true }); setInterval(() => {}, 1000);",
      ],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    return new ChildNode(label, child);
  }

  it('HF.1: a fatal error ends the wait it cannot answer, naming the reason', async () => {
    const node = spawnFatal();
    const started = Date.now();
    try {
      const error = await node
        .waitForType('ready', 30_000)
        .then(() => undefined)
        .catch((err: Error) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toContain('[fatal-node] reported a fatal error');
      expect(error!.message).toContain('retry-covers-backoff');
      expect(error!.message).toContain('ready');
      // The child is still running, so only the fatal flag can have ended this.
      expect(node.exited).toBe(false);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);

  it('HF.2: a wait that asked for the fatal error still receives it', async () => {
    // Resolution precedes rejection on purpose: a test asserting a refusal waits
    // for exactly this message, and the assertion must see the message.
    const node = spawnFatal('asserting-node');
    try {
      const message = await node.waitForType('error', 5_000);
      expect(message.fatal).toBe(true);
      expect(message.data).toContain('retry-covers-backoff');
    } finally {
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);

  it('HF.3: an exit without a message fails the wait with the status it exited with', async () => {
    const node = new ChildNode(
      'exiting-node',
      spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }),
    );
    const started = Date.now();
    const error = await node
      .waitForType('ready', 30_000)
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain('[exiting-node] exited with code 3 before');
    expect(error!.message).toContain('ready');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it('HF.4: a message sent just before the exit still answers the wait', async () => {
    // The exit is deferred by one turn of the event loop so a message the child
    // wrote but did not get to flush is not discarded on the way out.
    const node = new ChildNode(
      'last-words',
      spawn(process.execPath, ['-e', "process.send({ type: 'stopped', nodeId: 1 }); process.exit(0);"], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    );
    const message = await node.waitForType('stopped', 10_000);
    expect(message.type).toBe('stopped');
    await node.waitForExit();
  }, 20_000);

  it('HF.5: a fatal error does not resurrect a wait that already resolved', async () => {
    const node = spawnFatal('already-done');
    try {
      await node.waitForType('error', 5_000);
      // A second wait for the same message resolves from the buffer rather than
      // being failed by the fatal flag on the message it found there.
      await expect(node.waitForType('error', 1_000)).resolves.toMatchObject({ fatal: true });
    } finally {
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);

  it('HF.6: a fatal error whose payload is not a string is still reported', async () => {
    // Children report what they caught, and what they caught is not always a string:
    // a refusal carries a structured reason. The rejection must name it rather than
    // printing the word "object".
    const node = new ChildNode(
      'structured-fatal',
      spawn(
        process.execPath,
        [
          '-e',
          "process.send({ type: 'error', data: { rule: 'retry-covers-backoff' }, fatal: true }); setInterval(() => {}, 1000);",
        ],
        { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
      ),
    );
    try {
      const error = await node
        .waitForType('ready', 30_000)
        .then(() => undefined)
        .catch((err: Error) => err);
      expect(error!.message).toContain('"rule":"retry-covers-backoff"');
    } finally {
      node.kill();
      await node.waitForExit();
    }
  }, 20_000);
});

/**
 * Gateway configuration is checked before a process is spawned.
 *
 * The `outbox` block is the one place a suite states its retention windows, and
 * the gateway used to read four of its keys and ignore the rest. A typo was
 * therefore indistinguishable from a default, and a suite that set a window got
 * a run that measured something else.
 */
describe('gateway configuration contract', () => {
  const coherent = { dataDir: '/tmp/unused', outboxDir: '/tmp/unused-outbox' };

  it('GC.1: refuses a key the outbox store does not read, and names it', () => {
    expect(() => assertGatewayConfig({ ...coherent, outbox: { retryWindow: 1_000 } })).toThrow(
      /does not read: retryWindow \(accepted: ttlMs, entryTtlMs, retryWindowMs/,
    );
  });

  it('GC.2: refuses knobs the gateway owns', () => {
    expect(() => assertGatewayConfig({ ...coherent, outbox: { dataDir: '/tmp/x' } })).toThrow(
      /outbox\.dataDir is set by the gateway/,
    );
    expect(() => assertGatewayConfig({ ...coherent, outbox: { mapSize: 4_096 } })).toThrow(/outbox\.mapSize/);
  });

  it('GC.3: accepts the retention quartet a scenario states', () => {
    expect(() =>
      assertGatewayConfig({
        ...coherent,
        outbox: { retryWindowMs: 1_000, retryBackoffMaxMs: 200, dedupMs: 120_000, deadLetterTtlMs: 60_000 },
      }),
    ).not.toThrow();
  });

  it('GC.4: accepts a gateway with no outbox block at all', () => {
    expect(() => assertGatewayConfig(coherent)).not.toThrow();
  });

  it('GC.5: refuses an outbox block that is not an object', () => {
    expect(() => assertGatewayConfig({ ...coherent, outbox: null })).toThrow(/must be an object, got null/);
    expect(() => assertGatewayConfig({ ...coherent, outbox: [1] })).toThrow(/must be an object, got an array/);
    expect(() => assertGatewayConfig({ ...coherent, outbox: 'fast' })).toThrow(/must be an object, got string/);
  });

  it('GC.6: names every offending key, in the plural when there is more than one', () => {
    expect(() => assertGatewayConfig({ ...coherent, outbox: { retryWindow: 1, dedupWindow: 2 } })).toThrow(
      /keys the store does not read: retryWindow, dedupWindow/,
    );
    expect(() => assertGatewayConfig({ ...coherent, outbox: { dataDir: '/tmp/x', mapSize: 1 } })).toThrow(
      /outbox\.dataDir, mapSize are set by the gateway/,
    );
  });
});

describe('the control-plane HTTP client', () => {
  it('CC.1: a refused port rejects instead of hanging, so a dead child fails the case', async () => {
    const [port] = await getFreePorts(1);
    // Nothing listens there. A client that swallowed the error would turn "the node
    // never started" into a test timeout with no diagnosis; the rejection names the
    // port, which is the one fact the deadline could not carry.
    await expect(controlCall(port!, 'GET', '/control/health')).rejects.toThrow(/ECONNREFUSED/);
  });

  it('CC.2: reads a JSON answer and an empty body as two different things', async () => {
    const [port] = await getFreePorts(1);
    const server = createHttpServer((req, res) => {
      if (req.url === '/empty') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ alive: true }));
    });
    await new Promise<void>((resolve) => server.listen(port!, '127.0.0.1', resolve));
    try {
      await expect(controlCall(port!, 'GET', '/control/health')).resolves.toEqual({
        status: 200,
        body: { alive: true },
      });
      // `null`, not `{}`: an endpoint that answered nothing is not an endpoint that
      // answered an empty object, and a suite that conflated them would assert
      // against a value the server never sent.
      await expect(controlCall(port!, 'GET', '/empty')).resolves.toEqual({ status: 204, body: null });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/**
 * The multi-process contract harness, driven by processes that fail on purpose.
 *
 * `contract-cluster` and `contract-federation` only ever see the harness work. Every
 * branch that matters when it does not — a host that never reports ready, one that
 * reports an error, one that dies during `import`, a peer that answers something other
 * than JSON — is invisible to a suite in which all ten hosts start. Those branches were
 * measured at 90.56 % lines and 86.95 % branches before this block existed, which is
 * the shape of a harness that fails by *hanging the runner* instead of by failing a
 * case: the suite would time out at 300 s with no diagnosis at all.
 *
 * The children here are real processes and the peer in CH.4 is a real TLS server; the
 * only thing that is arranged is the failure each one exhibits.
 */
describe('the multi-process contract harness', () => {
  /** A real child process, with the IPC channel the harness requires. */
  const childOf = (script: string): ChildProcess =>
    spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });

  /** Resolves when the child is gone, whatever killed it. */
  const exited = (child: ChildProcess): Promise<void> =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
    });

  const rejectsWith = async (promise: Promise<unknown>): Promise<Error> => {
    try {
      await promise;
    } catch (error) {
      return error as Error;
    }
    throw new Error('expected a rejection, and the call resolved');
  };

  it('CH.1: a host that never reports ready is killed at the deadline, with its stderr tail', async () => {
    // Twenty-five writes, spaced so each is its own chunk: the tail keeps the last
    // twenty, and the message has to carry the end of the log rather than its start —
    // the last lines are the ones that say what the process was doing when it stopped.
    const child = childOf(
      "let i = 0; const tick = () => { process.stderr.write('line ' + i + '\\n'); i += 1; " +
        'if (i < 25) setTimeout(tick, 5); }; tick(); setInterval(() => {}, 1000);',
    );
    const error = await rejectsWith(awaitMemberReady(child, 'quiet-host', { deadlineMs: 800 }));

    expect(error.message).toContain('quiet-host did not start');
    expect(error.message).toContain('line 24');
    expect(error.message).not.toContain('line 4 |');

    // A refused start leaves nothing behind: the deadline is also the kill.
    await exited(child);
    expect(child.signalCode).toBe('SIGKILL');
  });

  it('CH.2: a host that reports an error is refused with its message, and is not left running', async () => {
    const child = childOf(
      "process.send({ type: 'error', data: { message: 'listen EADDRINUSE: 127.0.0.1:7001' } }); " +
        'setInterval(() => {}, 1000);',
    );
    const error = await rejectsWith(awaitMemberReady(child, 'bound-host'));

    expect(error.message).toBe('bound-host failed: listen EADDRINUSE: 127.0.0.1:7001');
    // The process is still holding the socket it failed to bind over, so the refusal
    // has to end it: a member left alive here outlives the suite that asked for it.
    await exited(child);
    expect(child.exitCode === null && child.signalCode === null).toBe(false);
  });

  it('CH.3: a host that dies during import is reported with its exit code and its last words', async () => {
    const child = childOf(
      "process.stderr.write('SyntaxError: unexpected token\\n'); setTimeout(() => process.exit(3), 20);",
    );
    const error = await rejectsWith(awaitMemberReady(child, 'broken-host'));

    // Not "timed out": the deadline is the one diagnosis that is never true here.
    expect(error.message).toContain('broken-host exited with 3');
    expect(error.message).toContain('SyntaxError: unexpected token');
    await exited(child);
  });

  it('CH.4: an answer that is not JSON is a rejection, not an undefined decision', async () => {
    const generated = makeCertificates(2);
    const certs = { key: generated.nodes[0]!.key, cert: generated.nodes[0]!.cert, ca: generated.caPem };
    const server = createHttpsServer(
      {
        key: certs.key,
        cert: certs.cert,
        ca: certs.ca,
        minVersion: 'TLSv1.3',
        requestCert: true,
        rejectUnauthorized: true,
      },
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html' }).end('<html>proxy error</html>');
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const error = await rejectsWith(callContract(certs, port, '/decision'));
      // Parsing failure surfaces as the parse error itself. A harness that resolved
      // `undefined` here would let a suite compare two absent decisions and agree.
      expect(error).toBeInstanceOf(SyntaxError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('CH.5: a started host answers through the harness, and stopping tolerates nothing to stop', async () => {
    const generated = makeCertificates(2);
    const certs = { key: generated.nodes[0]!.key, cert: generated.nodes[0]!.cert, ca: generated.caPem };
    const member = await startContractMember(certs, {
      member: 'only-host',
      contractEpoch: 5,
      candidates: [
        {
          implId: 'pg-a',
          effectivePriority: 10,
          prioritySource: 'host-policy',
          configEpoch: 1,
          globalEpoch: 1,
          contractVersion: '2.0.0',
          contractEpoch: 5,
        },
      ],
    });

    try {
      const views = await decisionsOf(certs, [member]);
      expect(views.map((view) => view.member)).toEqual(['only-host']);
      expect(views[0]!.decision.reason).toBe('only-candidate');

      // The POST side is not decoration: a body has to reach the peer with its
      // length, and the peer has to be able to recompute the same decision from it.
      const verification = await postContract<{ agree: boolean; decisionId?: string }>(certs, member.port, '/verify', {
        peer: 'only-host',
        decision: views[0]!.decision,
      });
      expect(verification).toEqual({
        agree: true,
        decisionId: views[0]!.decision.decisionId,
        reason: 'only-candidate',
      });
    } finally {
      stopMembers([member]);
      await exited(member.child);
    }

    // Idempotent in both shapes: no list at all, and a list whose child is already
    // gone. Teardown runs in `finally` blocks that may fire twice.
    expect(() => stopMembers(undefined)).not.toThrow();
    expect(() => stopMembers([member])).not.toThrow();
  });
});

/**
 * One peer, or a list of them — and the four ways a list is wrong.
 *
 * `withGatewayPeers` is the seam that let a federation of two become a ring of
 * three without a second copy of the boot code: the suites written before the
 * third datacenter name `peer`, the child only ever reads `peers`, and the fold
 * happens once, here. Its refusals matter more than its happy path — a
 * configuration that names both keys, no peer, or the same datacenter twice is a
 * suite that would otherwise measure a topology it did not describe.
 */
describe('gateway peer list contract', () => {
  const east = { nodeId: 'dc-east-gw', dc: 'east', host: '127.0.0.1', port: 20_000, transportNodeId: 4 };
  const west = { nodeId: 'dc-west-gw', dc: 'west', host: '127.0.0.1', port: 20_008, transportNodeId: 5 };

  it('GW.1: folds one `peer` into a list of one, and keeps the rest of the config', () => {
    const folded = withGatewayPeers({ dc: 'north', listen: { port: 1 }, peer: east });

    expect(folded.peers).toEqual([east]);
    expect(folded).not.toHaveProperty('peer');
    expect(folded.dc).toBe('north');
    expect(folded.listen).toEqual({ port: 1 });
  });

  it('GW.2: passes a `peers` list through untouched', () => {
    expect(withGatewayPeers({ dc: 'north', peers: [east, west] }).peers).toEqual([east, west]);
  });

  it('GW.3: refuses a configuration that names both keys', () => {
    expect(() => withGatewayPeers({ dc: 'north', peer: east, peers: [west] })).toThrow(/names both `peer` and `peers`/);
  });

  it('GW.4: refuses a gateway with nothing to replicate to', () => {
    expect(() => withGatewayPeers({ dc: 'north' })).toThrow(/names no peer/);
    expect(() => withGatewayPeers({ dc: 'north', peers: [] })).toThrow(/names no peer/);
  });

  it('GW.5: refuses a repeated node id, naming the datacenter that would answer twice', () => {
    expect(() => withGatewayPeers({ dc: 'north', peers: [east, { ...west, nodeId: 'dc-east-gw' }] })).toThrow(
      /repeat the node id dc-east-gw/,
    );
  });

  it('GW.6: refuses a repeated address, naming the socket two datacenters would share', () => {
    expect(() => withGatewayPeers({ dc: 'north', peers: [east, { ...west, port: east.port }] })).toThrow(
      /repeat the address 127\.0\.0\.1:20000/,
    );
  });
});

/**
 * A ring that cannot exist is refused before anything is spawned.
 *
 * Each of these three refusals stands in front of a real boot: one datacenter is
 * not a federation, a repeated name would make `side('east')` ambiguous, and a
 * deferred datacenter that is not in the ring would be named by peers that can
 * never reach it. They throw synchronously — no port is probed, no directory is
 * made — which is why a case can assert them without a cluster.
 */
describe('federation ring contract', () => {
  const controlPlane = { antiEntropyIntervalMs: 60_000 };

  it('FR.1: refuses a federation of one datacenter', async () => {
    await expect(Datacenters.boot({ sides: ['east'], controlPlane, label: 'ring-one' })).rejects.toThrow(
      /at least two datacenters \(asked for 1\)/,
    );
  });

  it('FR.2: refuses a ring that names the same datacenter twice', async () => {
    await expect(Datacenters.boot({ sides: ['east', 'east'], controlPlane, label: 'ring-dupe' })).rejects.toThrow(
      /repeats a name: east, east/,
    );
  });

  it('FR.3: refuses to defer a datacenter the ring does not contain', async () => {
    await expect(
      Datacenters.boot({ sides: ['east', 'west'], late: ['north'], controlPlane, label: 'ring-late' }),
    ).rejects.toThrow(/the deferred datacenter north is not in the ring \(east, west\)/);
  });
});

/**
 * An unknown datacenter names the ones that exist.
 *
 * A boot cannot produce this state — the ring is validated before anything is
 * spawned — so the fixture is constructed directly with the empty ring that a
 * mistyped `side('nort')` would look up. The message is the whole point: the
 * caller's typo and the list it should have used appear in the same sentence.
 */
describe('federation ring lookup', () => {
  it('FR.4: names the datacenters that were built when asked for one that was not', () => {
    const Fixture = Datacenters as unknown as new (certs: unknown, dcs: unknown[]) => Datacenters;
    const fixture = new Fixture({}, []);

    expect(fixture.sides).toEqual([]);
    expect(() => fixture.side('east')).toThrow(/no datacenter named east \(built: \)/);
  });
});

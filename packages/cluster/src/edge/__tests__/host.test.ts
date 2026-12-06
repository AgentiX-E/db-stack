/**
 * The host, against real sockets.
 *
 * The host is the only place a command name becomes a call, so these cases are
 * about the mapping and the failure shapes: a name nobody handles, a handler
 * that throws a named error, a handler that throws something else, and a
 * command that is optional.
 */

import { afterEach, describe, expect, it } from 'vitest';
import net from 'node:net';

import { FramedClient } from '../client';
import { EdgeError } from '../errors';
import { FrameDecoder, encodeFrame } from '../framing';
import { FrameHost, type FrameCommandPort, type FrameCommandRequest } from '../host';
import { delay } from './wire-server';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
});

interface Recorded {
  readonly cmd: string;
  readonly request: FrameCommandRequest;
}

function makePort(overrides: Partial<FrameCommandPort> = {}): { port: FrameCommandPort; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const base: FrameCommandPort = {
    health: () => ({ alive: true, pid: process.pid }),
    role: () => ({ role: 'leader', term: 3 }),
    apply: (request) => {
      calls.push({ cmd: 'apply', request });
      return { index: 31, term: 3, position: 'dc-a|31' };
    },
    applyBatch: (request) => {
      calls.push({ cmd: 'applyBatch', request });
      return { index: 32, count: 2 };
    },
    query: (request) => {
      calls.push({ cmd: 'query', request });
      return { value: request['key'] ?? null };
    },
    verdict: () => ({ allowed: true, readIndex: 31 }),
    position: (request) => ({ formatted: `dc-a|${String(request['lsn'])}` }),
    snapshot: () => ({ bytes: 128 }),
  };
  return { port: { ...base, ...overrides }, calls };
}

async function hostOf(port: FrameCommandPort): Promise<FrameHost> {
  const host = new FrameHost(port, { listen: { host: '127.0.0.1', port: 0 } });
  await host.listen();
  cleanup.push(() => host.close());
  return host;
}

function clientOf(host: FrameHost): FramedClient {
  const client = new FramedClient({ port: host.port, requestTimeoutMs: 2_000 });
  cleanup.push(() => client.close());
  return client;
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return error instanceof EdgeError ? error.code : `NOT_EDGE_ERROR:${String(error)}`;
  }
  return 'NO_THROW';
}

describe('FrameHost', () => {
  it('routes health and role without passing the request', async () => {
    const { port } = makePort();
    const client = clientOf(await hostOf(port));
    await expect(client.request('health')).resolves.toEqual({ alive: true, pid: process.pid });
    await expect(client.request('role')).resolves.toEqual({ role: 'leader', term: 3 });
  });

  it('passes the decoded request to the command that takes one', async () => {
    const { port, calls } = makePort();
    const client = clientOf(await hostOf(port));
    await expect(client.request('apply', { key: 'k', value: 'v' })).resolves.toEqual({
      index: 31,
      term: 3,
      position: 'dc-a|31',
    });
    expect(calls[0]?.request).toMatchObject({ cmd: 'apply', key: 'k', value: 'v' });
    await expect(client.request('query', { op: 'get', key: 'k' })).resolves.toEqual({ value: 'k' });
    await expect(client.request('position', { lsn: 12 })).resolves.toEqual({ formatted: 'dc-a|12' });
  });

  it('serves every command in the contract', async () => {
    const { port } = makePort();
    const client = clientOf(await hostOf(port));
    await expect(client.request('applyBatch', { entries: [] })).resolves.toEqual({ index: 32, count: 2 });
    await expect(client.request('verdict', { mode: 'strong' })).resolves.toEqual({ allowed: true, readIndex: 31 });
    await expect(client.request('snapshot', {})).resolves.toEqual({ bytes: 128 });
  });

  it('refuses an unknown command by name', async () => {
    const client = clientOf(await hostOf(makePort().port));
    expect(await codeOf(client.request('compact'))).toBe('E_UNKNOWN_COMMAND');
  });

  it('refuses an optional command the host does not implement', async () => {
    const client = clientOf(await hostOf(makePort().port));
    expect(await codeOf(client.request('snapshotIntegrity', { groupId: 'dc-a' }))).toBe('E_UNKNOWN_COMMAND');
  });

  it('serves the optional command when it is implemented', async () => {
    const { port } = makePort({ snapshotIntegrity: () => ({ corruptRejected: true }) });
    const client = clientOf(await hostOf(port));
    await expect(client.request('snapshotIntegrity', { groupId: 'dc-a' })).resolves.toEqual({ corruptRejected: true });
  });

  it('binds an optional command to its port when the port is a class instance', async () => {
    // A class-based port reads its own fields through `this`; extracting the method
    // and calling it bare ran the body with `this === undefined`, so every class
    // implementation of this optional command failed with a TypeError that looked
    // like the caller's bug. The object-literal case above cannot see it, because
    // its methods close over the fixture instead of reading `this`.
    class ClassyPort {
      constructor(private readonly label: string) {}
      health(): unknown {
        return { ok: true };
      }
      role(): unknown {
        return { isLeader: true };
      }
      apply(): unknown {
        return { index: 1 };
      }
      applyBatch(): unknown {
        return { index: 1 };
      }
      query(): unknown {
        return null;
      }
      verdict(): unknown {
        return { allowed: true };
      }
      position(): unknown {
        return { value: '1' };
      }
      snapshot(): unknown {
        return { bytes: '' };
      }
      async snapshotIntegrity(): Promise<unknown> {
        return { label: this.label };
      }
    }

    const client = clientOf(await hostOf(new ClassyPort('dc-a')));
    await expect(client.request('snapshotIntegrity', {})).resolves.toEqual({ label: 'dc-a' });
  });

  it('relays a named error and its routing hints unchanged', async () => {
    // The hint points at the host itself, so the client has nowhere to redirect
    // to and the relayed frame is what the caller sees. The redirect path has its
    // own case in client.test.ts.
    let leaderPort = 0;
    const { port } = makePort({
      apply: () => {
        throw new EdgeError('E_NOT_LEADER', 'not the leader', { leaderPort, leaderId: 'a2' });
      },
    });
    const host = await hostOf(port);
    leaderPort = host.port;
    const client = clientOf(host);
    await expect(client.request('apply', { key: 'k' })).rejects.toMatchObject({
      code: 'E_NOT_LEADER',
      hints: { leaderPort: host.port, leaderId: 'a2' },
    });
  });

  it('relays a quorum refusal unchanged', async () => {
    const { port } = makePort({
      apply: () => {
        throw new EdgeError('E_QUORUM_UNAVAILABLE', 'heard from 1 of 3');
      },
    });
    const client = clientOf(await hostOf(port));
    await expect(client.request('apply', { key: 'k' })).rejects.toMatchObject({ code: 'E_QUORUM_UNAVAILABLE' });
  });

  it('wraps an unnamed handler failure as E_COMMAND_FAILED with its message', async () => {
    const { port } = makePort({
      query: () => {
        throw new Error('engine is closed');
      },
    });
    const client = clientOf(await hostOf(port));
    await expect(client.request('query', { op: 'get', key: 'k' })).rejects.toMatchObject({
      code: 'E_COMMAND_FAILED',
      message: 'engine is closed',
    });
  });

  it('keeps the connection usable after a failed command', async () => {
    let failNext = true;
    const { port } = makePort({
      query: (request) => {
        if (failNext) {
          failNext = false;
          throw new EdgeError('E_FOLLOWER_BEHIND', 'behind');
        }
        return { value: request['key'] };
      },
    });
    const client = clientOf(await hostOf(port));
    expect(await codeOf(client.request('query', { key: 'a' }))).toBe('E_FOLLOWER_BEHIND');
    await expect(client.request('query', { key: 'b' })).resolves.toEqual({ value: 'b' });
  });

  it('runs commands on one connection concurrently instead of serialising the pipeline', async () => {
    let entered = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { port } = makePort({
      apply: async () => {
        entered += 1;
        await gate;
        return { entered };
      },
    });
    const client = clientOf(await hostOf(port));
    const first = client.request('apply', { key: 'a' });
    const second = client.request('apply', { key: 'b' });
    // Both must be inside the handler before either is allowed to finish: that
    // is what makes the face's sixteen-slot window meaningful.
    while (entered < 2) await delay(2);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([{ entered: 2 }, { entered: 2 }]);
  });

  it('refuses a frame that is not an object, and a frame with no cmd', async () => {
    const host = await hostOf(makePort().port);
    const socket = net.createConnection({ host: '127.0.0.1', port: host.port });
    cleanup.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      socket.once('connect', () => resolve());
    });
    const decoder = new FrameDecoder();
    const replies: Array<Record<string, unknown>> = [];
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) replies.push(message as Record<string, unknown>);
    });
    socket.write(encodeFrame([1, 2, 3]));
    socket.write(encodeFrame({ id: 5 }));
    while (replies.length < 2) await delay(2);
    expect(replies.map((reply) => reply['error'])).toEqual(['E_PROTOCOL', 'E_PROTOCOL']);
    expect(replies[1]?.['id']).toBe(5);
  });

  it('answers a framing fault and hangs up, because the stream cannot resynchronise', async () => {
    const host = await hostOf(makePort().port);
    const socket = net.createConnection({ host: '127.0.0.1', port: host.port });
    cleanup.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      socket.once('connect', () => resolve());
    });
    const decoder = new FrameDecoder();
    const replies: Array<Record<string, unknown>> = [];
    let closed = false;
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) replies.push(message as Record<string, unknown>);
    });
    socket.on('close', () => {
      closed = true;
    });
    const body = Buffer.from('{oops', 'utf8');
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(body.length, 0);
    socket.write(Buffer.concat([header, body]));
    while (!closed) await delay(2);
    expect(replies[0]?.['error']).toBe('E_PROTOCOL');
  });

  it('counts requests and failures, and reports the bound port', async () => {
    const { port } = makePort();
    const host = await hostOf(port);
    const client = clientOf(host);
    await client.request('health');
    await codeOf(client.request('nope'));
    const stats = host.stats();
    expect(stats.requests).toBe(2);
    expect(stats.failures).toBe(1);
    expect(stats.port).toBe(host.port);
    expect(stats.connections).toBe(1);
  });

  it('binds the loopback address when no host is given', async () => {
    const host = new FrameHost(makePort().port, { listen: { port: 0 } });
    await host.listen();
    cleanup.push(() => host.close());
    const client = clientOf(host);
    await expect(client.request('health')).resolves.toEqual({ alive: true, pid: process.pid });
  });

  it('answers a frame that carries no id', async () => {
    const host = await hostOf(makePort().port);
    const socket = net.createConnection({ host: '127.0.0.1', port: host.port });
    cleanup.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      socket.once('connect', () => resolve());
    });
    const decoder = new FrameDecoder();
    const replies: Array<Record<string, unknown>> = [];
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) replies.push(message as Record<string, unknown>);
    });
    socket.write(encodeFrame({ cmd: 'health' }));
    while (replies.length === 0) await delay(2);
    expect(replies[0]).toMatchObject({ id: null, ok: true });
  });

  it('refuses a JSON primitive and counts it as a failure', async () => {
    const host = await hostOf(makePort().port);
    const socket = net.createConnection({ host: '127.0.0.1', port: host.port });
    cleanup.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => {
      socket.once('connect', () => resolve());
    });
    const decoder = new FrameDecoder();
    const replies: Array<Record<string, unknown>> = [];
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) replies.push(message as Record<string, unknown>);
    });
    socket.write(encodeFrame('just a string'));
    while (replies.length === 0) await delay(2);
    expect(replies[0]?.['error']).toBe('E_PROTOCOL');
    expect(host.stats().failures).toBe(1);
  });

  it('answers with a named refusal when a response exceeds the frame ceiling', async () => {
    const { port } = makePort({ query: () => ({ blob: 'x'.repeat(16 * 1024 * 1024 + 64) }) });
    const client = clientOf(await hostOf(port));
    await expect(client.request('query', { op: 'all' })).rejects.toMatchObject({ code: 'E_FRAME_TOO_LARGE' });
  });

  it('refuses a port that another host already holds', async () => {
    const first = await hostOf(makePort().port);
    const clash = new FrameHost(makePort().port, { listen: { host: '127.0.0.1', port: first.port } });
    await expect(clash.listen()).rejects.toMatchObject({ code: 'E_CONFIG_INCONSISTENT' });
  });

  it('refuses to listen twice, and releases the port on close', async () => {
    const host = new FrameHost(makePort().port, { listen: { host: '127.0.0.1', port: 0 } });
    await host.listen();
    const port = host.port;
    await expect(host.listen()).rejects.toBeInstanceOf(EdgeError);
    await host.close();

    const again = new FrameHost(makePort().port, { listen: { host: '127.0.0.1', port } });
    await again.listen();
    expect(again.port).toBe(port);
    await again.close();
  });
});

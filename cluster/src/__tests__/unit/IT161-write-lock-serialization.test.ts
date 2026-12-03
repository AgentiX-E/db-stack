/**
 * IT-161 — the peer write lock holds until the socket callback completes.
 *
 * Contract (docs/api-reference.md:865-867): "One TLS socket to one peer, with a
 * write lock (concurrent writers cannot interleave frames)". The implementation
 * returned the write Promise from inside try/finally, so `finally` released the
 * lock immediately after creating the Promise — before the socket callback fired.
 * Two concurrent writes therefore both reached the socket, interleaving frames.
 */

import { describe, it, expect } from 'vitest';
import { PeerConnection } from '../../consensus/transport/ConnectionPool';

function deferredSocket() {
  const listeners = new Map<string, Set<() => void>>();
  const socket: any = {
    authorized: true,
    encrypted: true,
    authorizationError: null,
    write: (_data: Buffer, cb?: (e?: Error | null) => void) => {
      pending.push({ data: _data, cb });
      return true;
    },
    end: () => {},
    destroy: () => {},
    setTimeout: () => {},
    setNoDelay: () => {},
    getPeerCertificate: () => ({ subject: { CN: 'raft-node-2' } }),
    on: (ev: string, fn: () => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
      return socket;
    },
    off: (ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn);
      return socket;
    },
    emit: (ev: string) => {
      for (const fn of listeners.get(ev) ?? []) fn();
    },
    removeAllListeners: () => listeners.clear(),
  };
  const pending: Array<{ data: Buffer; cb?: (e?: Error | null) => void }> = [];
  return { socket, pending };
}

describe('IT-161: PeerConnection write lock serializes concurrent writes', () => {
  it('the second write reaches the socket only after the first callback fires', async () => {
    const { socket, pending } = deferredSocket();
    const conn = new PeerConnection(2, socket);

    const first = conn.write(Buffer.from('A'));
    // A microtask turn: the first write must already be at the socket, the lock held.
    await Promise.resolve();
    const second = conn.write(Buffer.from('B'));
    await Promise.resolve();

    // Only A may have reached the socket while the first callback is pending.
    expect(pending.map((p) => p.data.toString())).toEqual(['A']);

    pending[0]!.cb!(null);
    await first;
    await Promise.resolve();

    // Now B is released and reaches the socket.
    expect(pending.map((p) => p.data.toString())).toEqual(['A', 'B']);
    pending[1]!.cb!(null);
    await second;

    conn.close();
  });
});

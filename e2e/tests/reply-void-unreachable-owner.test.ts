/**
 * E2E — a link that cannot reach the owner answers as a link, not as the library.
 *
 * `reply-void.mjs` is the only place in the acceptance suite where a transport failure
 * has to be *described* rather than propagated: it terminates the caller's mutual TLS,
 * dials the owner over mutual TLS as a client, and turns whatever went wrong on that
 * second hop into an HTTP answer the caller can read. Two conditions arrive at the same
 * three lines of code, and the contrast between them is the assertion:
 *
 *   AC-RV1  an owner that is listening has its answer forwarded verbatim, status and body
 *   AC-RV2  an owner that is not listening is answered with 502 and a body that names the
 *           condition, so the caller learns "this link is down" rather than nothing at all
 *   AC-RV3  the body does not repeat the thrown message: that message is an internal
 *           detail of whichever library refused, it makes the harness's payload depend on
 *           that library's wording, and relaying it to a caller is an information exposure
 *   AC-RV4  the message is not swallowed either: it reaches this process's stderr, which is
 *           where the suite's log — and a person reading a failed run — looks for it
 *
 * Why a process and real sockets: the branch under test only exists when a TLS client dials
 * a port nothing is bound to. A stub that rejected on demand would be measuring the stub,
 * and the property AC-RV3 states ("the body carries none of the message") can only be
 * observed on a real answer, after a real `ECONNREFUSED`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, request, type Server } from 'node:https';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TestClusterCerts } from '@agentix-e/db-cluster/testing';

import { ChildNode, getFreePort, makeCertificates, stopProcess } from '../harness/support';

const VOID = join(import.meta.dirname, '..', 'harness', 'reply-void.mjs');

let certs: TestClusterCerts;
const children: ChildProcess[] = [];
const servers: Server[] = [];

beforeAll(() => {
  certs = makeCertificates(2);
});

afterAll(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const child of children.splice(0)) await stopProcess(child);
});

/** The owner, as the link dials it: mutual TLS 1.3, and an answer that is identifiable. */
async function startOwner(): Promise<number> {
  const server = createServer(
    {
      key: certs.nodes[0]!.key,
      cert: certs.nodes[0]!.cert,
      ca: certs.caPem,
      minVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true,
    },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ owner: 'answered', path: req.url, body: Buffer.concat(chunks).toString('utf8') }));
      });
    },
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the owner did not bind a TCP port');
  return address.port;
}

/** The link, in its own process, pointed at whatever port the case decided is the owner. */
async function startLink(upstreamPort: number, listenPort = 0): Promise<{ node: ChildNode; port: number }> {
  const child = spawn(process.execPath, [VOID], {
    env: {
      ...process.env,
      REPLY_VOID_CONFIG: JSON.stringify({
        port: listenPort,
        upstream: { port: upstreamPort },
        cert: { key: certs.nodes[1]!.key, cert: certs.nodes[1]!.cert, ca: certs.caPem },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.push(child);
  const node = new ChildNode('reply-void', child);
  const ready = await node.waitForType('ready', 30_000);
  const port = (ready.data as { port?: number }).port;
  if (port === undefined) throw new Error('the link reported ready without a port');
  return { node, port };
}

/** One request through the link, as a member makes it: mutual TLS with a certificate. */
function ask(port: number, path: string, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        ca: certs.caPem,
        cert: certs.nodes[0]!.cert,
        key: certs.nodes[0]!.key,
        minVersion: 'TLSv1.3',
        servername: 'localhost',
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        );
        response.on('error', reject);
      },
    );
    call.on('error', reject);
    call.end(body);
  });
}

describe('reply-void — the failing hop is described, not propagated', () => {
  it('AC-RV1: a reachable owner has its answer forwarded with the status and the body it chose', async () => {
    const owner = await startOwner();
    const { port } = await startLink(owner);

    const answer = await ask(port, '/decision', JSON.stringify({ op: 'cas' }));

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      owner: 'answered',
      path: '/decision',
      body: JSON.stringify({ op: 'cas' }),
    });
  });

  it('AC-RV5: the path and a malformed decision body are classified, armed requests are dropped, and state answers', async () => {
    const owner = await startOwner();
    const { node, port } = await startLink(owner);

    const armed = (match: string | null) =>
      node.waitFor(
        (message) => message.type === 'armed' && (message.data as { match?: string | null }).match === match,
        10_000,
        `armed=${String(match)}`,
      );

    // A malformed body on `/decision` is still that kind, and the root path has its
    // own kind; arming each one drops exactly that request.
    node.send({ cmd: 'arm', match: 'decision' });
    await armed('decision');
    await expect(ask(port, '/decision', '{ not json')).rejects.toThrow();

    node.send({ cmd: 'arm', match: 'root' });
    await armed('root');
    await expect(ask(port, '/', '')).rejects.toThrow();

    const state = node.waitForType('state', 10_000);
    node.send({ cmd: 'state' });
    const snapshot = await state;
    expect(snapshot.data).toEqual({ armed: null, forwarded: 2, dropped: 2 });

    node.send({ cmd: 'pass' });
    await armed(null);
    const answer = await ask(port, '/', '');
    expect(answer.status).toBe(200);
  });

  it('AC-RV6: a second link that cannot bind reports the listen error and does not disturb the first', async () => {
    const owner = await startOwner();
    const { port } = await startLink(owner);

    const duplicate = spawn(process.execPath, [VOID], {
      env: {
        ...process.env,
        REPLY_VOID_CONFIG: JSON.stringify({
          port,
          upstream: { port: owner },
          cert: { key: certs.nodes[1]!.key, cert: certs.nodes[1]!.cert, ca: certs.caPem },
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(duplicate);
    const second = new ChildNode('reply-void-duplicate', duplicate);
    const reported = await second.waitForType('error', 15_000);
    expect((reported.data as { message: string }).message).toMatch(/EADDRINUSE/);

    const answer = await ask(port, '/', '');
    expect(answer.status).toBe(200);
  });

  it('AC-RV2/RV3/RV4: an unreachable owner is a named 502, and the message goes to stderr only', async () => {
    // A port that nothing is bound to: the second hop fails inside the TLS client, which
    // is exactly the condition the catch block exists for.
    const dead = await getFreePort();
    const { node, port } = await startLink(dead);

    const answer = await ask(port, '/decision', JSON.stringify({ op: 'cas' }));

    expect(answer.status).toBe(502);
    expect(JSON.parse(answer.text)).toEqual({ error: 'upstream unreachable' });
    // The caller learns the condition, not the library's sentence: no errno, no address,
    // no version, nothing that would let a payload depend on how `node:https` phrases it.
    expect(answer.text).not.toContain('ECONNREFUSED');
    expect(answer.text).not.toContain(String(dead));

    // And the diagnostic is not lost — it is where a person reads it.
    const diagnostic = node.stderrTail.join('\n');
    expect(diagnostic).toContain('[reply-void] upstream request failed:');
    expect(diagnostic).toContain('ECONNREFUSED');
  });
});

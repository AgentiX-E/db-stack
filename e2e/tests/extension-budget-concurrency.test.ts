/**
 * E2E — one budget, three members, and a decision that is ordered across a wire.
 *
 * Issue #4 measured this on three real processes with TLS 1.3 between them: each member
 * read `taken = 0` from its own cell, each computed `granted = 60`, each wrote `60`. The
 * register picked one of three equal values, every `conflicts` list was empty, and the
 * deployment had authorised **180** against a cap of 60. Convergence is not exclusion.
 *
 * The remedy is a port rather than a lock service: `IDecisionLog`, and `MirroredStore.decide`,
 * which reads through the log, computes here, and compares and sets there. These cases put
 * a real log in its own process, behind mutual TLS, and ask the deployment's own question —
 * how much did we authorise? — rather than the store's.
 *
 *   S25  three members, three concurrent grants of 60 at one instant: 60, never 180
 *   S26  twenty sequential grants of 4 with no `hydrate` in between: 60, because every one
 *        of them reads the log rather than the cell
 *   S27  a member that requires ordered decisions and has no log refuses to boot, with the
 *        code that names the missing capability
 *   S28  two sites over the same link authorise one budget: 60, and the second request is
 *        told it granted nothing
 *   S29  the member's own endpoints: `/state` answers what it holds and whether it can
 *        order, and a path it does not serve is a 404 rather than a guess
 *   S30  the three answers a caller can get instead of a grant — no `grant` exported
 *        (500), a store that cannot order (409 `E_NOT_ORDERED`), and a log that answers
 *        something that is not JSON (409, and the member is still there afterwards)
 *   S31  a member whose port is taken reports the bind failure over IPC instead of
 *        listening somewhere else
 *
 * S29–S31 exist because a deployment meets this member through HTTP, and every one of
 * those answers is a contract: a 500 that means "this extension has nothing to grant" and
 * a 409 that means "this member cannot order" are different pages at 03:00, and a member
 * that crashed on a garbled log would take the whole site with it.
 *
 * Each member owns its own directory, so a row cannot travel between them; the only thing
 * they share is the log. That is deliberate: it makes "the decision was ordered" the only
 * explanation for the answer, where a shared volume would also admit "they read the same
 * row".
 *
 * The identifiers start at `S25` and not at the `S18` the issue proposes: `contract-cluster`
 * already numbers its adjudicator cases `S15`–`S20`, and an identifier that names two cases
 * is not an identifier.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeCertificates, makeTempDir, removeTempDir } from '../harness/support';

const LOG = join(import.meta.dirname, '..', 'harness', 'decision-log-server.mjs');
const MEMBER = join(import.meta.dirname, '..', 'harness', 'extension-budget-member.mjs');

/**
 * The budget, as an extension author would write it.
 *
 * `decide` is the whole of it: no `get`, no `set`, no `hydrate`. The callback computes a
 * grant from the value the *log* holds, and the store retries the cycle when the comparison
 * is lost. An author who wrote the same logic against `get` and `set` would be writing the
 * 180 this file exists to prevent.
 */
const BUDGET_EXTENSION = `'use strict';

const CAP = 60;

exports.activate = (context) => ({
  grant: async (amount) => {
    if (context.store.decide === undefined) {
      // The shape S27 refuses at boot; reaching it means the policy let a store through
      // that cannot order, and the caller has to be told which capability is missing.
      throw Object.assign(new Error('this store cannot order a decision'), { code: 'E_NOT_ORDERED' });
    }
    const outcome = await context.store.decide('quota:taken', (held) => {
      const taken = held?.taken ?? 0;
      const give = Math.max(0, Math.min(amount, CAP - taken));
      return { taken: taken + give, give };
    });
    return {
      applied: outcome.applied,
      attempts: outcome.attempts,
      granted: outcome.applied ? (outcome.value?.give ?? 0) : 0,
      taken: outcome.value?.taken ?? null,
    };
  },
});
`;

interface Running {
  child: ChildProcess;
  port: number;
}

interface GrantAnswer {
  member: string;
  applied: boolean;
  attempts: number;
  granted: number;
  taken: number | null;
  code?: string;
}

let dir: string;
let certs: ReturnType<typeof makeCertificates>;
let extension: string;
let log: Running;
let members: Running[];
/** TLS servers this suite started inside its own process, closed in `afterAll`. */
const servers: https.Server[] = [];

/** Wait for a child's `ready` message, or fail with whatever it said instead. */
function started(child: ChildProcess, what: string): Promise<number> {
  const tail: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk.toString().trim());
    if (tail.length > 20) tail.shift();
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${what} did not start: ${tail.join(' | ')}`));
    }, 60_000);
    child.on('message', (message: unknown) => {
      const typed = message as { type?: string; data?: { port?: number; message?: string } };
      if (typed.type === 'ready' && typed.data?.port !== undefined) {
        clearTimeout(timer);
        resolve(typed.data.port);
        return;
      }
      if (typed.type === 'error') {
        clearTimeout(timer);
        reject(new Error(`${what} failed: ${typed.data?.message}`));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${what} exited with ${code}: ${tail.join(' | ')}`));
    });
  });
}

/** Start the log in its own process. */
async function startLog(): Promise<Running> {
  const child = spawn(process.execPath, [LOG], {
    env: {
      ...process.env,
      DECISION_LOG_CONFIG: JSON.stringify({
        port: 0,
        cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  return { child, port: await started(child, 'decision log') };
}

/** Everything one member needs to boot, as the parent states it. */
interface MemberOptions {
  decisionLog?: boolean;
  storePolicy?: string;
  memberOf?: { kind: string; name: string };
  logPort?: number;
  /** A fixed port, for the case that asks what a taken one produces. */
  port?: number;
  /** An extension of its own, for the case that asks what a missing `grant` produces. */
  extensionSource?: string;
}

/**
 * Start one member: its own directory, its own store, the shared log.
 *
 * Split into "launch" and "await the port" because one case needs the child a *failed*
 * boot leaves behind: a member whose port is taken never answers `ready`, and a helper
 * that only returned after the handshake would lose the process it must stop.
 */
function launchMember(name: string, options: MemberOptions = {}): { child: ChildProcess; ready: Promise<Running> } {
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  const child = spawn(process.execPath, [MEMBER], {
    env: {
      ...process.env,
      BUDGET_MEMBER_CONFIG: JSON.stringify({
        port: options.port ?? 0,
        member: name,
        directory: join(home, 'rows'),
        extension: options.extensionSource ?? extension,
        cert: { key: certs.nodes[1]!.key, cert: certs.nodes[1]!.cert, ca: certs.caPem },
        log: { port: options.logPort ?? log.port, ca: certs.caPem },
        ...(options.decisionLog === false ? { decisionLog: false } : {}),
        ...(options.storePolicy ? { storePolicy: options.storePolicy } : {}),
        ...(options.memberOf ? { memberOf: options.memberOf } : {}),
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  return { child, ready: started(child, name).then((port) => ({ child, port })) };
}

async function startMember(name: string, options: MemberOptions = {}): Promise<Running> {
  return launchMember(name, options).ready;
}

/** One mutual-TLS GET against a member, with the status the member chose. */
function callRaw<T = Record<string, unknown>>(port: number, path: string): Promise<{ status: number; body: T }> {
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
        servername: 'localhost',
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve({
              status: response.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as T,
            });
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
  });
}

/** One mutual-TLS GET against a member, parsed — a refusal included. */
async function call(port: number, path: string): Promise<GrantAnswer & { code?: string }> {
  return (await callRaw<GrantAnswer & { code?: string }>(port, path)).body;
}

/** A port something else is already listening on, for the case that asks about `EADDRINUSE`. */
async function occupiedPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    release: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * A log that answers HTTP with something that is not JSON.
 *
 * The member's transport parses every answer as JSON, and the branch that catches a
 * document it cannot read is the one an operator meets when a proxy, a captive portal or
 * a wrong port sits in front of the log. It is a real TLS 1.3 server with client
 * certificates required, because the point is what the member does *after* a successful
 * handshake, not what it does when the connection fails.
 */
async function startGarbledLog(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = https.createServer(
    {
      key: certs.nodes[0]!.key,
      cert: certs.nodes[0]!.cert,
      ca: certs.caPem,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
    },
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      // `text/html` from a proxy is the realistic shape; the `{` is there so the answer
      // looks like JSON to a casual reader and is not.
      response.end('<html><body>{ not a decision log }</body></html>');
    },
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  // Closed through the array `afterAll` walks, so the server cannot outlive the suite
  // even when a case fails between starting it and reaching its own `finally`.
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Stop a child the way the harness does: `stop` over IPC, then a deadline.
 *
 * The graceful stop is not tidiness. `SIGKILL` runs no exit hook, so a child killed that
 * way writes no V8 coverage dump — and the member S31 starts is the only process that
 * executes its bind-failure arm, which would read as an unreached function for a reason
 * that has nothing to do with the code.
 */
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.connected) child.send({ cmd: 'stop' });
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 10_000);
  });
}

const stop = (running: Running): Promise<void> => stopChild(running.child);

/** Arm the log's read gate, so the next `count` reads all answer from the same value. */
function armReadGate(count: number, port = log.port): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify({ count });
    const request = https.request(
      {
        host: '127.0.0.1',
        port,
        path: '/barrier',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
        ca: certs.caPem,
        cert: certs.nodes[1]!.cert,
        key: certs.nodes[1]!.key,
        minVersion: 'TLSv1.3',
        servername: 'localhost',
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('error', reject);
    request.end(text);
  });
}

/** The ledger, as the log holds it: the one number that is the deployment's, not a replica's. */
async function ledger(port = log.port): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      {
        host: '127.0.0.1',
        port,
        path: '/state',
        ca: certs.caPem,
        cert: certs.nodes[1]!.cert,
        key: certs.nodes[1]!.key,
        minVersion: 'TLSv1.3',
        servername: 'localhost',
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const state = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            rows: Record<string, { taken?: number }>;
          };
          resolve(state.rows['quota:taken']?.taken ?? 0);
        });
      },
    );
    request.on('error', reject);
  });
}

beforeAll(async () => {
  dir = makeTempDir('budget-concurrency');
  certs = makeCertificates(2);
  extension = join(dir, 'ext', 'index.cjs');
  mkdirSync(join(dir, 'ext'), { recursive: true });
  writeFileSync(extension, BUDGET_EXTENSION);

  log = await startLog();
  members = await Promise.all([startMember('member-1'), startMember('member-2'), startMember('member-3')]);
}, 120_000);

afterAll(async () => {
  for (const member of members ?? []) await stop(member);
  if (log !== undefined) await stop(log);
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  removeTempDir(dir);
});

describe('S25 — three members, one instant, one budget', () => {
  it('authorises the cap once and not three times, and the log is where that is true', async () => {
    // Arm the log's read gate for the three members: their reads all wait for each other and
    // answer from the same empty ledger, so the contention below is arranged rather than
    // hoped for — a scheduler that serialised the three requests would otherwise pass with
    // three first-attempt grants and no retry to show for it.
    await armReadGate(members.length);
    const answers = await Promise.all(members.map((member) => call(member.port, '/grant?amount=60')));

    // Every member read the log before any of them had written to it. One comparison ordered
    // a grant of 60; the others lost, re-read the winner and computed a grant of 0 — which
    // is the decision standing.
    const issued = answers.reduce((total, answer) => total + answer.granted, 0);
    expect(issued).toBe(60);
    expect(await ledger()).toBe(60);
    // Never 180 with a green ledger: the number the deployment issued is the number the
    // log holds, and at least one caller can say it was contended rather than lucky.
    expect(answers.some((answer) => answer.attempts > 1)).toBe(true);
    expect(answers.every((answer) => answer.code === undefined)).toBe(true);
  });
});

describe('S26 — twenty sequential grants, no hydrate, still one budget', () => {
  it('reads the log on every decision, so the cell never decides anything', async () => {
    // A ledger of its own: S25 spends the cap, and a case that inherited it would be
    // asserting arithmetic rather than the thing that matters — that each decision reads
    // the log instead of the process's cell.
    const ladderLog = await startLog();
    const member = await startMember('ladder', { logPort: ladderLog.port });
    try {
      const answers: GrantAnswer[] = [];
      for (let index = 0; index < 20; index += 1) {
        answers.push(await call(member.port, '/grant?amount=4'));
      }

      const issued = answers.reduce((total, answer) => total + answer.granted, 0);
      // 20 × 4 is 80, and the cap is 60: the last five requests are granted 0 rather than
      // the 80 a read-modify-write against `get` would have authorised.
      expect(issued).toBe(60);
      expect(await ledger(ladderLog.port)).toBe(60);
      expect(answers.every((answer) => answer.applied)).toBe(true);
    } finally {
      await stop(member);
      await stop(ladderLog);
    }
  });
});

describe('S27 — a member that requires ordered decisions refuses a store that cannot take one', () => {
  it('refuses the boot with the code that names the missing capability', async () => {
    const attempt = startMember('member-unordered', {
      decisionLog: false,
      storePolicy: 'require-decisions',
      memberOf: { kind: 'cluster', name: 'orders' },
    });

    await expect(attempt).rejects.toThrow(/E_SHARED_STORE_NOT_ORDERED/);
    await expect(attempt).rejects.toThrow(/IDecisionLog/);
  });
});

describe('S28 — two sites over one link authorise one budget', () => {
  it('tells the second site it granted nothing, rather than giving it a second 60', async () => {
    // A log of its own, so the claim is about the two sites and not about what S25 and S26
    // already spent: a shared ledger would make "60" an arithmetic coincidence.
    const siteLog = await startLog();
    const dcA = await startMember('dc-a', {
      memberOf: { kind: 'federation', name: 'orders' },
      logPort: siteLog.port,
    });
    const dcB = await startMember('dc-b', {
      memberOf: { kind: 'federation', name: 'orders' },
      logPort: siteLog.port,
    });
    try {
      const first = await call(dcA.port, '/grant?amount=60');
      const second = await call(dcB.port, '/grant?amount=60');

      // The sites share a link and nothing else — no directory, no cell, no row. What they
      // share is the log, and it is what makes "60 once" true across two datacenters.
      expect(first.granted).toBe(60);
      expect(second.granted).toBe(0);
      expect(second.applied).toBe(true);
      expect(await ledger(siteLog.port)).toBe(60);
    } finally {
      await stop(dcA);
      await stop(dcB);
      await stop(siteLog);
    }
  });
});

describe('S29 — what a member says about itself', () => {
  it('answers /state with its scope and capability, and refuses a path it does not serve', async () => {
    const ownLog = await startLog();
    const member = await startMember('endpoints', { logPort: ownLog.port });
    try {
      // A grant first, so `/state` has a row to report: a member that answered with an
      // empty key list would be indistinguishable from one that never wrote.
      expect((await call(member.port, '/grant?amount=60')).granted).toBe(60);

      const state = await callRaw(member.port, '/state');
      expect(state.status).toBe(200);
      expect(state.body.member).toBe('endpoints');
      // `ordered` is the capability S27 refuses a deployment without: this member can
      // take a decision through its log, and says so from its own store rather than
      // from a flag the configuration set.
      expect(state.body.ordered).toBe(true);
      // The member holds no row of its own for this decision, and that is the shape of
      // the whole suite: the budget lives in the log, so three members cannot each hold
      // their own 60. `keys` is empty here for the same reason `ledger` is 60 below.
      expect(state.body.keys).toEqual([]);
      expect(await ledger(ownLog.port)).toBe(60);
      expect(typeof state.body.scope).toBe('string');
      expect(String(state.body.scope).length).toBeGreaterThan(0);

      // A path this member does not serve is a 404 — not the grant handler's default
      // answer, which would let a typo spend a budget.
      const missing = await callRaw(member.port, '/grantt?amount=60');
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({ error: 'not found' });
    } finally {
      await stop(member);
      await stop(ownLog);
    }
  }, 60_000);
});

describe('S30 — the answers a caller gets instead of a grant', () => {
  it('reports a 500 when the extension has nothing to grant', async () => {
    // An extension that activates but exports no `grant`: the deployment is misconfigured,
    // and 500 is the honest answer — a 200 with `granted: 0` would read as a spent budget.
    const bareDir = join(dir, 'ext-bare');
    mkdirSync(bareDir, { recursive: true });
    const bare = join(bareDir, 'index.cjs');
    writeFileSync(bare, "'use strict';\nexports.activate = () => ({});\n");

    const bareLog = await startLog();
    const member = await startMember('bare', { extensionSource: bare, logPort: bareLog.port });
    try {
      const answer = await callRaw(member.port, '/grant?amount=60');
      expect(answer.status).toBe(500);
      expect(answer.body.error).toBe('the extension returned no grant');
    } finally {
      await stop(member);
      await stop(bareLog);
    }
  }, 60_000);

  it('answers 409 with the code that names the missing capability, and stays up', async () => {
    // No log and no policy: the member boots, its store cannot order, and the refusal has
    // to arrive per request rather than at boot — that is what S27's policy buys instead.
    const member = await startMember('unordered', { decisionLog: false });
    try {
      const refused = await callRaw(member.port, '/grant?amount=60');
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('E_NOT_ORDERED');
      expect(String(refused.body.message)).toMatch(/order/i);

      // A refusal is an answer, not a crash: the next request is served.
      expect((await callRaw(member.port, '/state')).status).toBe(200);
      expect((await callRaw(member.port, '/state')).body.ordered).toBe(false);
    } finally {
      await stop(member);
    }
  }, 60_000);

  it('turns a log that is not JSON into a 409, not a dead member', async () => {
    // A proxy, a captive portal, or simply the wrong port in front of the log. The
    // transport parses every answer as JSON, and the document it cannot read must become
    // the caller's error rather than an unhandled rejection that takes the site down.
    const garbled = await startGarbledLog();
    const member = await startMember('garbled', { logPort: garbled.port });
    try {
      const refused = await callRaw(member.port, '/grant?amount=60');
      expect(refused.status).toBe(409);
      expect(String(refused.body.message)).toMatch(/json|unexpected/i);

      const state = await callRaw(member.port, '/state');
      expect(state.status).toBe(200);
      expect(state.body.member).toBe('garbled');
    } finally {
      await stop(member);
      await garbled.close();
    }
  }, 60_000);
});

describe('S31 — a member that cannot bind says so', () => {
  it('reports the bind failure over IPC instead of listening somewhere else', async () => {
    // A port taken by something else is the first thing a deployment meets when a previous
    // member has not finished leaving. A process that logged the failure and kept running
    // would be a member the control plane believes in and nobody can reach.
    const taken = await occupiedPort();
    const attempt = launchMember('blocked', { port: taken.port });
    try {
      await expect(attempt.ready).rejects.toThrow(/EADDRINUSE|address already in use/i);
    } finally {
      await stopChild(attempt.child);
      await taken.release();
    }
  }, 60_000);
});

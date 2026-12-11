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

/** Start one member: its own directory, its own store, the shared log. */
async function startMember(
  name: string,
  options: {
    decisionLog?: boolean;
    storePolicy?: string;
    memberOf?: { kind: string; name: string };
    logPort?: number;
  } = {},
): Promise<Running> {
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  const child = spawn(process.execPath, [MEMBER], {
    env: {
      ...process.env,
      BUDGET_MEMBER_CONFIG: JSON.stringify({
        port: 0,
        member: name,
        directory: join(home, 'rows'),
        extension,
        cert: { key: certs.nodes[1]!.key, cert: certs.nodes[1]!.cert, ca: certs.caPem },
        log: { port: options.logPort ?? log.port, ca: certs.caPem },
        ...(options.decisionLog === false ? { decisionLog: false } : {}),
        ...(options.storePolicy ? { storePolicy: options.storePolicy } : {}),
        ...(options.memberOf ? { memberOf: options.memberOf } : {}),
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  return { child, port: await started(child, name) };
}

/** One mutual-TLS GET against a member, parsed — a refusal included. */
function call(port: number, path: string): Promise<GrantAnswer & { code?: string }> {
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
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
  });
}

const stop = async (running: Running): Promise<void> => {
  if (running.child.connected) running.child.send({ cmd: 'stop' });
  await new Promise<void>((resolve) => {
    running.child.once('exit', () => resolve());
    setTimeout(() => {
      running.child.kill('SIGKILL');
      resolve();
    }, 10_000);
  });
};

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
  removeTempDir(dir);
});

describe('S25 — three members, one instant, one budget', () => {
  it('authorises the cap once and not three times, and the log is where that is true', async () => {
    const answers = await Promise.all(members.map((member) => call(member.port, '/grant?amount=60')));

    // Every member was asked at the same instant, so every one of them read the log before
    // any of them had written to it. One comparison ordered a grant of 60; the others lost,
    // re-read the winner and computed a grant of 0 — which is the decision standing.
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

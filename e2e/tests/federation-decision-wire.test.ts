/**
 * E2E — what the decision programs do with a request that is not one of theirs.
 *
 * `federation-decision-budget.test.ts` measures the decision itself: three members, one
 * owner, sixty. `federation-decision-migration.test.ts` measures the move. This file
 * measures the other half of the same interface — the refusals — because every one of
 * them is a claim an operator leans on at the moment the deployment is wrong rather than
 * the traffic:
 *
 *   AC-C75  a site refuses each request that is not one of its shapes, by name and with
 *           a status, and none of them touches the log it orders
 *   AC-C76  a site with no journal decides and forgets: the journal is the only reason a
 *           restart keeps a budget, so its absence has to be visible rather than implied
 *   AC-C77  moving a key that holds nothing mints nothing at the new owner, and the old
 *           owner stays paused until the ring moves
 *   AC-C78  a member states what it holds, and says so when the extension it hosts cannot
 *           grant at all — instead of answering a decision nobody made
 *   AC-C79  a link that answers with something that is not a decision, and a link that
 *           never answers, are both refusals; neither is read as a value
 *   AC-C80  a move that names a site this member has no link to is refused, and the old
 *           owner is serving the key again
 *   AC-C81  a port another process holds is reported over IPC, not awaited forever
 *   AC-C82  the log server behind the store suites refuses the same way, and does not
 *           serve a key it never ordered
 *
 * The fixture is one site and one member per case, because each answer below is a
 * statement about a single process's boundary. A case that needed a real ring would be
 * measuring routing, which the budget and migration suites already do at full price.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getFreePort, makeCertificates, makeTempDir, removeTempDir, stopProcess } from '../harness/support';

const SITE = join(import.meta.dirname, '..', 'harness', 'federation-decision-site.mjs');
const MEMBER = join(import.meta.dirname, '..', 'harness', 'federation-decision-member.mjs');
const LOG = join(import.meta.dirname, '..', 'harness', 'decision-log-server.mjs');

/**
 * The budget, as an extension author writes it: computed from the ordered value.
 *
 * Ten rather than sixty, so that a case can spend the whole budget and then ask again:
 * "nothing left" is what proves the value survived whatever happened in between.
 */
const BUDGET_EXTENSION = `'use strict';

const CAP = 10;

exports.activate = (context) => ({
  grant: async (amount) => {
    const outcome = await context.store.decide('orders:budget', (held) => {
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

/** An extension that activates but cannot grant — a member is not obliged to host a budget. */
const BARE_EXTENSION = `'use strict';

exports.activate = () => ({ ping: () => 'pong' });
`;

const KEY = 'orders:budget';

interface Running {
  child: ChildProcess;
  port: number;
}

interface Reply {
  member?: string;
  key?: string;
  from?: string;
  to?: string;
  site?: string | null;
  sites?: string[];
  keys?: string[];
  code?: string;
  stage?: string | null;
  message?: string;
  error?: string;
  scope?: string;
  ordered?: boolean;
  applied?: boolean;
  attempts?: number;
  granted?: number;
  taken?: number | null;
  value?: unknown;
  found?: boolean;
  rows?: Record<string, unknown>;
  comparisons?: number;
  paused?: string[];
  snapshot?: { present: boolean; value?: unknown };
}

let dir: string;
let certs: ReturnType<typeof makeCertificates>;
const running: Running[] = [];
const listeners: https.Server[] = [];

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

/** Wait for a child's `error` message — the arm a process takes when its boot cannot finish. */
function failed(child: ChildProcess, what: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${what} neither came ready nor reported a failure`));
    }, 30_000);
    child.on('message', (message: unknown) => {
      const typed = message as { type?: string; data?: { port?: number; message?: string } };
      if (typed.type === 'error') {
        clearTimeout(timer);
        resolve(typed.data?.message ?? '');
        return;
      }
      if (typed.type === 'ready') {
        clearTimeout(timer);
        // A port two processes can bind is not a port, and a suite that accepted this
        // would be measuring a machine rather than the program's boot path.
        reject(new Error(`${what} came ready on ${typed.data?.port} although its port was taken`));
      }
    });
  });
}

/** Start one site's log, in its own process, with (or without) its own journal. */
async function startSite(site: string, options: { journal?: string; port?: number }): Promise<Running> {
  const child = spawn(process.execPath, [SITE], {
    env: {
      ...process.env,
      DECISION_SITE_CONFIG: JSON.stringify({
        site,
        port: options.port ?? 0,
        journal: options.journal,
        cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const entry = { child, port: await started(child, `site ${site}`) };
  running.push(entry);
  return entry;
}

/** Start one member: its own rows, a ring built from the sites it is told about. */
async function startMember(
  name: string,
  sites: Array<{ id: string; port: number }>,
  options: { extension?: string; port?: number } = {},
): Promise<Running> {
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  const child = spawn(process.execPath, [MEMBER], {
    env: {
      ...process.env,
      DECISION_MEMBER_CONFIG: JSON.stringify({
        port: options.port ?? 0,
        member: name,
        directory: join(home, 'rows'),
        extension: options.extension ?? join(dir, 'budget-extension.cjs'),
        sites,
        cert: { key: certs.nodes[1]!.key, cert: certs.nodes[1]!.cert, ca: certs.caPem },
        memberOf: { kind: 'federation', name: 'orders' },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const entry = { child, port: await started(child, name) };
  running.push(entry);
  return entry;
}

/** One mutual-TLS request against a site or a member, parsed — a refusal included. */
function ask(port: number, method: string, path: string, body?: string): Promise<{ status: number; reply: Reply }> {
  return new Promise((resolve, reject) => {
    const text = body ?? '';
    const request = https.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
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
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: response.statusCode ?? 0, reply: (raw === '' ? {} : JSON.parse(raw)) as Reply });
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
    request.end(text);
  });
}

/** Start the log server the store suites use, in its own process, on the port it is given. */
async function startLog(options: { port?: number } = {}): Promise<Running> {
  const child = spawn(process.execPath, [LOG], {
    env: {
      ...process.env,
      DECISION_LOG_CONFIG: JSON.stringify({
        port: options.port ?? 0,
        cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const entry = { child, port: await started(child, 'decision log') };
  running.push(entry);
  return entry;
}

/**
 * A link that is a real TLS server and not a decision site.
 *
 * The two shapes a deployment actually produces are "something else is listening on the
 * port" and "something is listening and will not answer". Both must reach the caller as a
 * refusal naming the site; a caller that read either as a value would authorise a budget
 * nobody decided.
 */
function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<number> {
  const server = https.createServer(
    {
      key: certs.nodes[0]!.key,
      cert: certs.nodes[0]!.cert,
      ca: certs.caPem,
      minVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true,
    },
    handler,
  );
  listeners.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
}

/** A key this ring places at `site`, found by asking the member rather than by hashing here. */
async function keyOwnedBy(memberPort: number, site: string): Promise<string> {
  for (let index = 0; index < 128; index += 1) {
    const key = `probe:${index}`;
    const routed = await ask(memberPort, 'GET', `/route?key=${encodeURIComponent(key)}`);
    if (routed.reply.site === site) return key;
  }
  throw new Error(`no key among probe:0..127 is placed at ${site}`);
}

beforeAll(() => {
  dir = makeTempDir('decision-wire');
  certs = makeCertificates(2);
  writeFileSync(join(dir, 'budget-extension.cjs'), BUDGET_EXTENSION);
  writeFileSync(join(dir, 'bare-extension.cjs'), BARE_EXTENSION);
});

afterAll(async () => {
  // Graceful, because a killed child writes no coverage dump: these are the three
  // programs `harness/coverage.ts` judges, and the teardown is part of measuring them.
  for (const server of listeners.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await Promise.all(running.splice(0).map((entry) => stopProcess(entry.child)));
  if (dir !== undefined) removeTempDir(dir);
});

describe('AC-C75 — a site refuses what is not one of its shapes', () => {
  it('answers each wrong request with a status and a reason, and orders nothing', async () => {
    const site = await startSite('dc-a', { journal: join(dir, 'c75.journal') });

    const unknownDecision = await ask(site.port, 'POST', '/decision', JSON.stringify({ op: 'reserve', key: KEY }));
    expect(unknownDecision.status).toBe(400);
    expect(unknownDecision.reply.error).toContain("unknown decision op 'reserve'");

    const unknownTransfer = await ask(site.port, 'POST', '/transfer', JSON.stringify({ op: 'hand-over', key: KEY }));
    expect(unknownTransfer.status).toBe(400);
    expect(unknownTransfer.reply.error).toContain("unknown transfer op 'hand-over'");

    // `present` is what distinguishes "the old owner held nothing" from "the old owner held
    // null", and an adopt without it is a move that cannot be completed honestly.
    const adoptWithoutPresent = await ask(site.port, 'POST', '/transfer', JSON.stringify({ op: 'adopt', key: KEY }));
    expect(adoptWithoutPresent.status).toBe(400);
    expect(adoptWithoutPresent.reply.code).toBe('E_DECISION_WIRE');
    expect(adoptWithoutPresent.reply.message).toContain("boolean 'present'");

    const nowhere = await ask(site.port, 'GET', '/nothing-here');
    expect(nowhere.status).toBe(404);
    expect(nowhere.reply.error).toBe('not found');

    const malformed = await ask(site.port, 'POST', '/decision', '{"op":');
    expect(malformed.status).toBe(400);
    expect(typeof malformed.reply.error).toBe('string');
    expect(malformed.reply.error).not.toBe('');

    // None of the five reached the comparison: a site that logged them would be a site
    // whose journal records requests it refused to order.
    const state = await ask(site.port, 'GET', '/state');
    expect(state.reply.rows).toEqual({});
    expect(state.reply.comparisons).toBe(0);
  });
});

describe('AC-C76 — a site with no journal decides, and remembers nothing', () => {
  it('serves the first decision and forgets it across a restart, because nothing was written', async () => {
    const first = await startSite('dc-a', {});

    const decided = await ask(
      first.port,
      'POST',
      '/decision',
      JSON.stringify({ op: 'cas', key: KEY, expectPresent: false, next: { taken: 10, give: 10 } }),
    );
    expect(decided.reply.applied).toBe(true);
    expect((await ask(first.port, 'GET', '/state')).reply.rows).toEqual({ [KEY]: { taken: 10, give: 10 } });

    await stopProcess(first.child);
    const again = await startSite('dc-a', {});

    // Not "the same budget recovered": nothing was journaled, so the site comes back
    // empty — which is the difference between a deployment that survives a restart and
    // one that silently re-authorises.
    expect((await ask(again.port, 'GET', '/state')).reply.rows).toEqual({});

    const second = await ask(
      again.port,
      'POST',
      '/decision',
      JSON.stringify({ op: 'cas', key: KEY, expectPresent: false, next: { taken: 10, give: 10 } }),
    );
    expect(second.reply.applied).toBe(true);
    expect(second.reply.value).toEqual({ taken: 10, give: 10 });
  });
});

describe('AC-C77 — a key that holds nothing moves as nothing', () => {
  it('adopts an absent value at the new site, and leaves the old one paused', async () => {
    const a = await startSite('dc-a', { journal: join(dir, 'c77-a.journal') });
    const b = await startSite('dc-b', { journal: join(dir, 'c77-b.journal') });
    const member = await startMember('m-two', [
      { id: 'dc-a', port: a.port },
      { id: 'dc-b', port: b.port },
    ]);

    const key = await keyOwnedBy(member.port, 'dc-a');
    const moved = await ask(member.port, 'GET', `/migrate?key=${encodeURIComponent(key)}&to=dc-b`);
    expect(moved.status).toBe(200);
    expect(moved.reply.from).toBe('dc-a');
    expect(moved.reply.snapshot).toEqual({ present: false });

    // The new owner starts from "nothing", and a move that left it holding a placeholder
    // would make the next decision on the key a comparison against a value nobody chose.
    const adopted = await ask(b.port, 'GET', '/state');
    expect(adopted.reply.rows).toEqual({});
    expect(adopted.reply.paused).toEqual([]);

    // Step 3 of the move — republishing the ring — belongs to the caller, so until it
    // happens the old owner is still the one every member asks, and it must refuse.
    const old = await ask(a.port, 'GET', '/state');
    expect(old.reply.paused).toEqual([key]);
  });
});

describe('AC-C78 — a member says what it holds, including when it cannot decide', () => {
  it('reports its scope and sites, and names a hosted extension that grants nothing', async () => {
    const site = await startSite('dc-a', { journal: join(dir, 'c78.journal') });
    const member = await startMember('m-bare', [{ id: 'dc-a', port: site.port }], {
      extension: join(dir, 'bare-extension.cjs'),
    });

    const state = await ask(member.port, 'GET', '/state');
    expect(state.reply.member).toBe('m-bare');
    expect(state.reply.ordered).toBe(true);
    expect(state.reply.sites).toEqual(['dc-a']);
    expect(state.reply.keys).toEqual([]);
    expect(typeof state.reply.scope).toBe('string');

    // A 500 with a reason, rather than an empty 200: a caller that received
    // `{ granted: 0 }` would treat "this member cannot grant" as "the budget is spent".
    const grant = await ask(member.port, 'GET', '/grant?amount=5');
    expect(grant.status).toBe(500);
    expect(grant.reply.error).toBe('the extension returned no grant');

    const nowhere = await ask(member.port, 'GET', '/nothing-here');
    expect(nowhere.status).toBe(404);
    expect(nowhere.reply.error).toBe('not found');
  });
});

describe('AC-C79 — a link that is not a decision site is a refusal, never a value', () => {
  it('refuses a 200 that is not a decision, and one that never arrives, naming the site', async () => {
    const garbage = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('not a decision at all');
    });
    const reader = await startMember('m-garbage', [{ id: 'dc-x', port: garbage }]);
    const unparsed = await ask(reader.port, 'GET', `/budget?key=${encodeURIComponent(KEY)}`);
    expect(unparsed.status).toBe(409);
    // A body that is not a decision is `E_NOT_ORDERED` naming the site, not a value and not
    // a wire fault handed upwards: the caller's answer is the same as for a site that is
    // down — the decision was not ordered, and here is where to retry.
    expect(unparsed.reply.code).toBe('E_NOT_ORDERED');
    expect(unparsed.reply.site).toBe('dc-x');
    expect(String(unparsed.reply.message)).toMatch(/JSON/i);

    // A socket that completes its handshake and then says nothing is the shape of a site
    // that is up and wedged. The member's own five-second budget is what turns it into an
    // answer the caller can act on, instead of a request handler waiting forever.
    const silent = await listen(() => {});
    const waiter = await startMember('m-silent', [{ id: 'dc-y', port: silent }]);
    const began = Date.now();
    const timedOut = await ask(waiter.port, 'GET', `/budget?key=${encodeURIComponent(KEY)}`);
    const waited = Date.now() - began;
    expect(timedOut.status).toBe(409);
    expect(timedOut.reply.code).toBe('E_NOT_ORDERED');
    expect(timedOut.reply.site).toBe('dc-y');
    expect(String(timedOut.reply.message)).toContain('did not answer within 5s');
    expect(waited).toBeGreaterThanOrEqual(5_000);
  });
});

describe('AC-C80 — a move to a site this member cannot reach is refused', () => {
  it('rolls the key back to the owner it had, which still serves the same budget', async () => {
    const site = await startSite('dc-a', { journal: join(dir, 'c80.journal') });
    const member = await startMember('m-ghost', [{ id: 'dc-a', port: site.port }]);

    const first = await ask(member.port, 'GET', '/grant?amount=4');
    expect(first.reply.granted).toBe(4);

    // `ghost` is a site this member has no link to — a ring published from a list the
    // deployment does not have a socket for. The quiesce half succeeds, so this is the arm
    // where the rollback is the difference between a refused move and an unserved key.
    const moved = await ask(member.port, 'GET', `/migrate?key=${encodeURIComponent(KEY)}&to=ghost`);
    expect(moved.status).toBe(409);
    expect(moved.reply.code).toBe('E_DECISION_MIGRATION');
    expect(moved.reply.stage).toBe('adopt');
    expect(String(moved.reply.message)).toContain("site 'dc-a' is serving it again");

    const after = await ask(site.port, 'GET', '/state');
    expect(after.reply.paused).toEqual([]);
    expect(after.reply.rows).toEqual({ [KEY]: { taken: 4, give: 4 } });

    const next = await ask(member.port, 'GET', '/grant?amount=4');
    expect(next.reply.granted).toBe(4);
    expect(next.reply.taken).toBe(8);
  });
});

describe('AC-C81 — a port another process holds is a reported boot', () => {
  it('reports the site and the member rather than waiting for a listener it cannot have', async () => {
    const port = await getFreePort();
    const holder = await startSite('dc-a', { journal: join(dir, 'c81.journal'), port });

    const siteClash = spawn(process.execPath, [SITE], {
      env: {
        ...process.env,
        DECISION_SITE_CONFIG: JSON.stringify({
          site: 'dc-a',
          port,
          journal: join(dir, 'c81-clash.journal'),
          cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const siteSaid = await failed(siteClash, 'the second site');
    await stopProcess(siteClash);
    expect(siteSaid).toContain('EADDRINUSE');

    const memberHome = join(dir, 'm-clash');
    mkdirSync(memberHome, { recursive: true });
    const memberConfig = {
      port,
      member: 'm-clash',
      directory: join(memberHome, 'rows'),
      extension: join(dir, 'budget-extension.cjs'),
      sites: [{ id: 'dc-a', port: holder.port }],
      cert: { key: certs.nodes[1]!.key, cert: certs.nodes[1]!.cert, ca: certs.caPem },
      memberOf: { kind: 'federation', name: 'orders' },
    };
    const memberClash = spawn(process.execPath, [MEMBER], {
      env: { ...process.env, DECISION_MEMBER_CONFIG: JSON.stringify(memberConfig) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const memberSaid = await failed(memberClash, 'the second member');
    await stopProcess(memberClash);
    expect(memberSaid).toContain('EADDRINUSE');
  });
});

describe('AC-C82 — the log server refuses the same way', () => {
  it('answers the two calls it has, refuses the rest by name, and reports a port it cannot have', async () => {
    const log = await startLog();

    const absent = await ask(log.port, 'POST', '/read', JSON.stringify({ key: KEY }));
    expect(absent.status).toBe(200);
    expect(absent.reply.value).toBeNull();

    const decided = await ask(log.port, 'POST', '/cas', JSON.stringify({ key: KEY, expect: null, next: { taken: 3 } }));
    expect(decided.reply.applied).toBe(true);
    expect(decided.reply.value).toEqual({ taken: 3 });

    const stale = await ask(log.port, 'POST', '/cas', JSON.stringify({ key: KEY, expect: null, next: { taken: 9 } }));
    expect(stale.reply.applied).toBe(false);
    expect(stale.reply.value).toEqual({ taken: 3 });

    const nowhere = await ask(log.port, 'GET', '/nothing-here');
    expect(nowhere.status).toBe(404);
    expect(nowhere.reply.error).toBe('not found');

    const malformed = await ask(log.port, 'POST', '/read', '{');
    expect(malformed.status).toBe(400);
    expect(typeof malformed.reply.error).toBe('string');

    // The log holds what it ordered and nothing else — the claim every store suite leans
    // on when it reads a value back after a caller's reply was lost.
    const state = await ask(log.port, 'GET', '/state');
    expect(state.reply.rows).toEqual({ [KEY]: { taken: 3 } });
    expect(state.reply.comparisons).toBe(2);

    const port = await getFreePort();
    const holder = await startLog({ port });
    const clash = spawn(process.execPath, [LOG], {
      env: {
        ...process.env,
        DECISION_LOG_CONFIG: JSON.stringify({
          port,
          cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const said = await failed(clash, 'the second log');
    await stopProcess(clash);
    expect(said).toContain('EADDRINUSE');
    expect(holder.port).toBe(port);
  });
});

describe('AC-C83 — a site that cannot start, and a journal it must honour', () => {
  it('refuses to boot without its configuration, naming the variable', async () => {
    const outcome = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [SITE], {
        env: { ...process.env, DECISION_SITE_CONFIG: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('exit', (code) => resolve({ code, stderr }));
    });

    // Two, not one: the site has no work to do and no way to do it, and a caller
    // that retried it would retry a configuration that is not there.
    expect(outcome.code).toBe(2);
    expect(outcome.stderr).toContain('DECISION_SITE_CONFIG missing');
  });

  it('replays quiesce, resume and adopt-from-absent before it answers', async () => {
    const journal = join(dir, 'c83.journal');
    // The file is the site's own history, written before it starts: the case is what
    // the site makes of it on the way up, not what the site would write itself.
    writeFileSync(
      journal,
      `${[
        JSON.stringify({ op: 'quiesce', key: 'orders:gone' }),
        JSON.stringify({ op: 'adopt', key: 'orders:gone', present: false }),
        JSON.stringify({ op: 'quiesce', key: 'orders:back' }),
        JSON.stringify({ op: 'resume', key: 'orders:back' }),
        JSON.stringify({ op: 'quiesce', key: 'orders:kept' }),
        JSON.stringify({ op: 'adopt', key: 'orders:kept', present: true, next: 8 }),
      ].join('\n')}\n`,
    );

    const site = await startSite('dc-a', { journal });
    const state = await ask(site.port, 'GET', '/state');

    // 'orders:gone' was adopted as absent: no row, and the pause the quiesce
    // before it added is gone too.
    // 'orders:back' was paused and resumed: a resume must outlive the pause.
    // 'orders:kept' was adopted with a value: the value is the site's, and the
    // pause that came before the adopt must not survive it either.
    expect(state.reply.rows).toEqual({ 'orders:kept': 8 });
    expect(state.reply.paused).toEqual([]);
  });
  it('moves a key through quiesce, refusal and adopt, and refuses a stale comparison', async () => {
    const site = await startSite('dc-a', { journal: join(dir, 'c84.journal') });

    await ask(site.port, 'POST', '/transfer', JSON.stringify({ op: 'quiesce', key: 'orders:kept' }));

    // A site that owns a key it has been told to give up answers with the reason
    // rather than 404: a retry against this site cannot discover that it moved.
    const refused = await ask(site.port, 'POST', '/decision', JSON.stringify({ op: 'read', key: 'orders:kept' }));
    expect(refused.status).toBe(409);
    expect(refused.reply.code).toBe('E_NOT_ORDERED');

    await ask(
      site.port,
      'POST',
      '/transfer',
      JSON.stringify({ op: 'adopt', key: 'orders:kept', present: true, value: 8 }),
    );
    const read = await ask(site.port, 'POST', '/decision', JSON.stringify({ op: 'read', key: 'orders:kept' }));
    expect(read.reply).toEqual({ found: true, value: 8 });

    // A comparison that disagrees with what the site holds is refused, and the
    // refusal carries the value it does hold — the caller needs it to decide again.
    const stale = await ask(
      site.port,
      'POST',
      '/decision',
      JSON.stringify({ op: 'cas', key: 'orders:kept', expectPresent: true, expect: 4, next: 5 }),
    );
    expect(stale.reply).toMatchObject({ applied: false, valuePresent: true, value: 8 });
  });
});

/**
 * E2E — three sites, one owner, and the move that keeps the budget where it was.
 *
 * The routing suite (`federation-decision-budget.test.ts`) measures *where* a decision is
 * taken. This one measures the two things that are only visible once a deployment changes:
 *
 *   S39  three sites, one key: exactly one of them is asked, the other two never see a row,
 *        and placement still differs per key — a ring that always answered "the first site"
 *        would pass a two-site case and fail this one
 *   S40  the site that owns the key is retired from the ring: the value moves (quiesce, then
 *        adopt), the old ring refuses while it is still published, and the new ring grants
 *        **0** because 60 was already authorised — not another 60
 *   S41  the move's second step fails: the key is put back where it was, and the member that
 *        was serving it keeps serving the same budget instead of being left with a key nobody
 *        owns
 *
 * Every case is real processes and real TLS 1.3 with client certificates: three site
 * processes with their own logs and their own journals, member processes with their own row
 * directories, and a move driven through the published `migrateDecision` from inside a member
 * process. The windows this suite cares about — "ring published, value not moved" and "value
 * moved, ring not published" — are only reachable when the two sides are different processes.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeCertificates, makeTempDir, removeTempDir, stopProcess } from '../harness/support';

const SITE = join(import.meta.dirname, '..', 'harness', 'federation-decision-site.mjs');
const MEMBER = join(import.meta.dirname, '..', 'harness', 'federation-decision-member.mjs');

/** The budget, as an extension author writes it: computed from the ordered value. */
const BUDGET_EXTENSION = `'use strict';

const CAP = 60;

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
  code?: string;
  stage?: string | null;
  message?: string;
  applied?: boolean;
  attempts?: number;
  granted?: number;
  taken?: number | null;
  snapshot?: { present: boolean; value?: { taken: number; give: number } };
  rows?: Record<string, { taken: number; give: number }>;
  comparisons?: number;
  paused?: string[];
  sites?: string[];
  keys?: string[];
  error?: string;
}

let dir: string;
let certs: ReturnType<typeof makeCertificates>;
let extension: string;
const running: Running[] = [];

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

/** Start one site's log, in its own process, with its own journal. */
async function startSite(site: string, options: { journal: string; port?: number }): Promise<Running> {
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
async function startMember(name: string, sites: Array<{ id: string; port: number }>): Promise<Running> {
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  const child = spawn(process.execPath, [MEMBER], {
    env: {
      ...process.env,
      DECISION_MEMBER_CONFIG: JSON.stringify({
        port: 0,
        member: name,
        directory: join(home, 'rows'),
        extension,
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

/** One mutual-TLS GET against a member or a site, parsed — a refusal included. */
function get(port: number, path: string): Promise<Reply> {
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
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Reply);
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
  });
}

/** Kill a process and wait for it to be gone, so the port is free and the log is not answering. */
async function kill(entry: Running): Promise<void> {
  if (entry.child.exitCode !== null || entry.child.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => entry.child.once('exit', () => resolve()));
  entry.child.kill('SIGKILL');
  await gone;
}

/** A key this ring places at `site`, found by asking the member rather than by hashing here. */
async function keyOwnedBy(memberPort: number, site: string): Promise<string> {
  for (let index = 0; index < 128; index += 1) {
    const key = `probe:${index}`;
    const routed = await get(memberPort, `/route?key=${encodeURIComponent(key)}`);
    if (routed.site === site) return key;
  }
  throw new Error(`no key among probe:0..127 is placed at ${site}`);
}

afterAll(async () => {
  // Graceful, not SIGKILL: a killed child writes no V8 coverage dump, so the four
  // programs these suites load were the ones `harness/coverage.ts` could not name.
  // `stopProcess` sends the same handshake the rest of the harness uses and keeps the
  // kill as the answer to a child that ignores it.
  await Promise.all(running.splice(0).map((entry) => stopProcess(entry.child)));
  if (dir !== undefined) removeTempDir(dir);
});

beforeAll(() => {
  dir = makeTempDir('federation-migration');
  certs = makeCertificates(2);
  extension = join(dir, 'budget-extension.cjs');
  writeFileSync(extension, BUDGET_EXTENSION);
});

describe('S39 — three sites, and still exactly one owner per key', () => {
  it('asks one site, leaves the other two without a row, and places different keys apart', async () => {
    const dcA = await startSite('dc-a', { journal: join(dir, 's39-a.journal') });
    const dcB = await startSite('dc-b', { journal: join(dir, 's39-b.journal') });
    const dcC = await startSite('dc-c', { journal: join(dir, 's39-c.journal') });
    const sites = [
      { id: 'dc-a', port: dcA.port },
      { id: 'dc-b', port: dcB.port },
      { id: 'dc-c', port: dcC.port },
    ];
    const ports = new Map([
      ['dc-a', dcA.port],
      ['dc-b', dcB.port],
      ['dc-c', dcC.port],
    ]);
    const memberA = await startMember('s39-member-a', sites);
    const memberB = await startMember('s39-member-b', sites);

    const routedA = await get(memberA.port, `/route?key=${encodeURIComponent(KEY)}`);
    const routedB = await get(memberB.port, `/route?key=${encodeURIComponent(KEY)}`);
    const owner = routedA.site as string;
    expect(['dc-a', 'dc-b', 'dc-c']).toContain(owner);
    // Three members of a ring that disagreed about a key would have three orders for one
    // budget. The ring is a pure function of the site set, which is what makes them agree.
    expect(routedB.site).toBe(owner);

    const others = ['dc-a', 'dc-b', 'dc-c'].filter((site) => site !== owner);
    // Placement is per key. If every key landed on the same site the rest of this case would
    // still pass while measuring nothing, so both other sites are proved to own something.
    for (const other of others) {
      const key = await keyOwnedBy(memberA.port, other);
      expect((await get(memberB.port, `/route?key=${encodeURIComponent(key)}`)).site).toBe(other);
    }

    const [first, second] = await Promise.all([
      get(memberA.port, '/grant?amount=60'),
      get(memberB.port, '/grant?amount=60'),
    ]);
    const grants = [first, second];
    expect(grants.filter((answer) => answer.granted === 60)).toHaveLength(1);
    expect(grants.filter((answer) => answer.granted === 0)).toHaveLength(1);
    for (const answer of grants) expect(answer.taken).toBe(60);

    const ledger = await get(ports.get(owner)!, '/state');
    expect(ledger.rows?.[KEY]?.taken).toBe(60);
    // Both members asked the owner, so it answered both comparisons.
    expect(ledger.comparisons).toBeGreaterThanOrEqual(2);

    for (const other of others) {
      const state = await get(ports.get(other)!, '/state');
      // A row at a site that does not own the key is a decision taken somewhere other than
      // where it was routed — the 120 this whole layer exists to prevent.
      expect(state.rows?.[KEY]).toBeUndefined();
      expect(state.comparisons).toBe(0);
    }
  });
});

describe('S40 — the owner leaves the ring, and the budget goes with it', () => {
  it('moves the value, refuses on the old ring, and grants 0 on the new one', async () => {
    const dcA = await startSite('dc-a', { journal: join(dir, 's40-a.journal') });
    const dcB = await startSite('dc-b', { journal: join(dir, 's40-b.journal') });
    const sites = [
      { id: 'dc-a', port: dcA.port },
      { id: 'dc-b', port: dcB.port },
    ];
    const ports = new Map([
      ['dc-a', dcA.port],
      ['dc-b', dcB.port],
    ]);
    const memberAB = await startMember('s40-member-ab', sites);

    const owner = (await get(memberAB.port, `/route?key=${encodeURIComponent(KEY)}`)).site as string;
    const to = owner === 'dc-a' ? 'dc-b' : 'dc-a';
    expect((await get(memberAB.port, '/grant?amount=60')).granted).toBe(60);
    // The site that will take the key holds nothing yet.
    expect((await get(ports.get(to)!, '/state')).rows?.[KEY]).toBeUndefined();

    const moved = await get(memberAB.port, `/migrate?key=${encodeURIComponent(KEY)}&to=${to}`);
    expect(moved.from).toBe(owner);
    expect(moved.to).toBe(to);
    expect(moved.snapshot?.present).toBe(true);
    expect(moved.snapshot?.value?.taken).toBe(60);

    const target = await get(ports.get(to)!, '/state');
    expect(target.rows?.[KEY]?.taken).toBe(60);
    // Adopting is not a comparison: the value arrived, no decision was taken, and the budget
    // did not move by one unit. A site that counted the adopt would have granted a second 60.
    expect(target.comparisons).toBe(0);
    expect(target.paused).toEqual([]);

    // The ring has not changed yet, so members still ask the old owner — which now refuses.
    // This is the window every migration has, and the point is that it is *unavailable*
    // rather than *double*: a member that decided locally here would authorise 120.
    const during = await get(memberAB.port, '/grant?amount=60');
    expect(during.code).toBe('E_NOT_ORDERED');
    expect(during.site).toBe(owner);
    expect(during.message).toContain('is moving');
    expect(during.granted).toBeUndefined();

    // The new ring: the site that holds the value is the only one asked.
    const memberB = await startMember('s40-member-b', [{ id: to, port: ports.get(to)! }]);
    const after = await get(memberB.port, '/grant?amount=60');
    expect(after.applied).toBe(true);
    expect(after.granted).toBe(0);
    expect(after.taken).toBe(60);

    // The move is still exactly one 60, measured where the budget lives.
    const settled = await get(ports.get(to)!, '/state');
    expect(settled.rows?.[KEY]?.taken).toBe(60);
    expect((await get(ports.get(owner)!, '/state')).rows?.[KEY]?.taken).toBe(60);
  });
});

describe('S41 — the move fails, and the key goes back where it was', () => {
  it('reports the outage it did not cause, and keeps serving the same budget', async () => {
    const dcA = await startSite('dc-a', { journal: join(dir, 's41-a.journal') });
    const dcB = await startSite('dc-b', { journal: join(dir, 's41-b.journal') });
    const sites = [
      { id: 'dc-a', port: dcA.port },
      { id: 'dc-b', port: dcB.port },
    ];
    const memberAB = await startMember('s41-member-ab', sites);

    const owner = (await get(memberAB.port, `/route?key=${encodeURIComponent(KEY)}`)).site as string;
    const to = owner === 'dc-a' ? 'dc-b' : 'dc-a';
    expect((await get(memberAB.port, '/grant?amount=60')).granted).toBe(60);

    // The old owner quiesces, then the new owner cannot be reached. Without the rollback the
    // key would be quiesced at a site nobody routes to any more and absent from the one they
    // do — an outage produced by a refused move.
    await kill(to === 'dc-a' ? dcA : dcB);

    const failed = await get(memberAB.port, `/migrate?key=${encodeURIComponent(KEY)}&to=${to}`);
    expect(failed.code).toBe('E_DECISION_MIGRATION');
    expect(failed.stage).toBe('adopt');
    expect(failed.message).toContain('serving it again');

    const after = await get(memberAB.port, '/grant?amount=60');
    expect(after.applied).toBe(true);
    expect(after.granted).toBe(0);
    expect(after.taken).toBe(60);

    const ownerState = await get(owner === 'dc-a' ? dcA.port : dcB.port, '/state');
    expect(ownerState.rows?.[KEY]?.taken).toBe(60);
    // Resumed, not merely forgotten: the site answers for the key again.
    expect(ownerState.paused).toEqual([]);
  });
});

describe('S42 — a quiesced site stays quiesced across a restart', () => {
  it('refuses the key it gave away, even after the process that paused it is gone', async () => {
    const journalA = join(dir, 's42-a.journal');
    const dcA = await startSite('dc-a', { journal: journalA });
    const dcB = await startSite('dc-b', { journal: join(dir, 's42-b.journal') });
    const sites = [
      { id: 'dc-a', port: dcA.port },
      { id: 'dc-b', port: dcB.port },
    ];
    const memberAB = await startMember('s42-member-ab', sites);

    const owner = (await get(memberAB.port, `/route?key=${encodeURIComponent(KEY)}`)).site as string;
    const to = owner === 'dc-a' ? 'dc-b' : 'dc-a';
    const ownerEntry = owner === 'dc-a' ? dcA : dcB;
    const ownerJournal = owner === 'dc-a' ? journalA : join(dir, 's42-b.journal');

    expect((await get(memberAB.port, '/grant?amount=60')).granted).toBe(60);
    const moved = await get(memberAB.port, `/migrate?key=${encodeURIComponent(KEY)}&to=${to}`);
    expect(moved.snapshot?.value?.taken).toBe(60);

    // A pause held only in memory would end with the process. The journal is what makes the
    // handover survive the restart every deployment eventually has during a move.
    await kill(ownerEntry);
    const revived = await startSite(owner, { port: ownerEntry.port, journal: ownerJournal });
    expect(revived.port).toBe(ownerEntry.port);
    expect((await get(revived.port, '/state')).paused).toEqual([KEY]);

    // Members still on the old ring ask the site that gave the key away, and it refuses: the
    // window stays unavailable rather than becoming a second 60.
    const during = await get(memberAB.port, '/grant?amount=60');
    expect(during.code).toBe('E_NOT_ORDERED');
    expect(during.message).toContain('is moving');
    expect(during.granted).toBeUndefined();

    // And the value is where the move put it, untouched by the restart.
    expect((await get(owner === 'dc-a' ? dcB.port : dcA.port, '/state')).rows?.[KEY]?.taken).toBe(60);
  });
});

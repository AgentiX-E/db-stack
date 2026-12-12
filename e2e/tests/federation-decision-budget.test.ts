/**
 * E2E — two datacenters, one budget, and the site that owns it.
 *
 * The cluster half of issue #4 proved that a decision is an entry when every member shares a
 * Raft group. A federation cannot share one group across an ocean, so the question changes:
 * *where* is the decision taken? The answer this suite measures is "where the key is owned,
 * and nowhere else" — `RoutedDecisionLog` sends every read and every comparison to the site
 * the ring names, over mutual TLS, and refuses with `E_NOT_ORDERED` naming the site when that
 * place cannot be reached. A member that decided locally during a partition would authorise
 * the second 60, and this suite is the measurement that says it does not.
 *
 * Everything is real: two site processes with their own logs, two member processes with their
 * own directories and their own stores, all of them TLS 1.3 with client certificates. The one
 * thing that travels between datacenters is the question.
 *
 *   S36  two members, one key, both asking at once: 60, and the site that does not own the
 *        key never sees the budget — while a second key is owned by the *other* site, which
 *        is what makes "routed" a property rather than a label
 *   S37/S48 the owning site is killed: both members refuse with `E_NOT_ORDERED` naming it in a
 *        **field** on the error the store hands back (not on its `cause`), and
 *        neither grants anything from its own copy of the row
 *   S38  the owner comes back with its journal: the budget is still 60, and the next request
 *        is told it granted nothing — a restart is not a fresh budget
 *
 * The log's ordering authority is not re-proved here. `cluster-decision-log.test.ts` measures
 * it against three real Raft members; this file measures the routing above it, and states the
 * boundary rather than implying a cluster that is not running.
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

interface GrantAnswer {
  member: string;
  applied?: boolean;
  attempts?: number;
  granted?: number;
  taken?: number | null;
  code?: string;
  site?: string | null;
  leaderId?: number | null;
  message?: string;
  error?: string;
}

interface SiteState {
  site: string;
  rows: Record<string, { taken: number; give: number }>;
  comparisons: number;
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
async function startSite(site: string, options: { port?: number; journal: string }): Promise<Running> {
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

/** Start one member: its own rows, the shared ring, the owner's log. */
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

/** One mutual-TLS GET against a member, parsed — a refusal included. */
function call(port: number, path: string): Promise<GrantAnswer> {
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
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as GrantAnswer);
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
  });
}

/** What one site's log holds, read from the site itself. */
function siteState(port: number): Promise<SiteState> {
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
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as SiteState);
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

afterAll(async () => {
  // Graceful, not SIGKILL: a killed child writes no V8 coverage dump, so the four
  // programs these suites load were the ones `harness/coverage.ts` could not name.
  // `stopProcess` sends the same handshake the rest of the harness uses and keeps the
  // kill as the answer to a child that ignores it.
  await Promise.all(running.splice(0).map((entry) => stopProcess(entry.child)));
  if (dir !== undefined) removeTempDir(dir);
});

beforeAll(() => {
  dir = makeTempDir('federation-decision');
  certs = makeCertificates(2);
  extension = join(dir, 'budget-extension.cjs');
  writeFileSync(extension, BUDGET_EXTENSION);
});

/**
 * A key this ring places at `site`, found by asking the member rather than by re-implementing
 * the hash. The member's answer is the deployed placement, which is what the case is about.
 */
async function keyOwnedBy(memberPort: number, site: string): Promise<string> {
  for (let index = 0; index < 64; index += 1) {
    const key = `probe:${index}`;
    const routed = await call(memberPort, `/route?key=${encodeURIComponent(key)}`);
    if ((routed as unknown as { site?: string }).site === site) return key;
  }
  throw new Error(`no key among probe:0..63 is placed at ${site}`);
}

describe('S36 — two members ask the owner, and only the owner decides', () => {
  it('authorises 60 once, and places a second key at the other site', async () => {
    const dcA = await startSite('dc-a', { journal: join(dir, 'dc-a.journal') });
    const dcB = await startSite('dc-b', { journal: join(dir, 'dc-b.journal') });
    const sites = [
      { id: 'dc-a', port: dcA.port },
      { id: 'dc-b', port: dcB.port },
    ];
    const memberA = await startMember('member-a', sites);
    const memberB = await startMember('member-b', sites);

    const routedA = await call(memberA.port, `/route?key=${encodeURIComponent(KEY)}`);
    const routedB = await call(memberB.port, `/route?key=${encodeURIComponent(KEY)}`);
    const owner = (routedA as unknown as { site: string }).site;
    // The two members built the same ring from the same list. If they disagreed, one budget
    // would have two owners and the rest of this case would be measuring luck.
    expect((routedB as unknown as { site: string }).site).toBe(owner);
    const other = owner === 'dc-a' ? 'dc-b' : 'dc-a';

    // Placement is per key, not "always the first site": a key the other site owns proves the
    // ring is doing something, which a constant owner would also pass this case without.
    await expect(keyOwnedBy(memberA.port, other)).resolves.toMatch(/^probe:/);

    const [first, second] = await Promise.all([
      call(memberA.port, '/grant?amount=60'),
      call(memberB.port, '/grant?amount=60'),
    ]);

    const grants = [first, second];
    expect(grants.filter((answer) => answer.granted === 60)).toHaveLength(1);
    expect(grants.filter((answer) => answer.granted === 0)).toHaveLength(1);
    // Whoever lost was told what happened: applied with a zero grant, not a refusal.
    for (const answer of grants) {
      expect(answer.applied).toBe(true);
      expect(answer.taken).toBe(60);
    }

    const owned = owner === 'dc-a' ? dcA.port : dcB.port;
    const untouched = other === 'dc-a' ? dcA.port : dcB.port;
    const ledger = await siteState(owned);
    // What matters is what was *authorised*: the row's `give` is whichever proposal won the
    // last comparison, and 60 is the number the deployment spent.
    expect(ledger.rows[KEY]?.taken).toBe(60);
    // The site that does not own the key was never asked about it. A row here would mean the
    // decision was taken somewhere other than where it was routed.
    expect((await siteState(untouched)).rows[KEY]).toBeUndefined();
  });
});

describe('S37 — the owner is unreachable, and no member decides for it', () => {
  it('refuses with E_NOT_ORDERED naming the site, and grants nothing anywhere', async () => {
    const dcA = await startSite('dc-a', { journal: join(dir, 's37-a.journal') });
    const dcB = await startSite('dc-b', { journal: join(dir, 's37-b.journal') });
    const sites = [
      { id: 'dc-a', port: dcA.port },
      { id: 'dc-b', port: dcB.port },
    ];
    const memberA = await startMember('s37-member-a', sites);
    const memberB = await startMember('s37-member-b', sites);

    const routed = await call(memberA.port, `/route?key=${encodeURIComponent(KEY)}`);
    const owner = (routed as unknown as { site: string }).site;
    const other = owner === 'dc-a' ? 'dc-b' : 'dc-a';

    expect((await call(memberA.port, '/grant?amount=60')).granted).toBe(60);
    await kill(owner === 'dc-a' ? dcA : dcB);

    for (const member of [memberA, memberB]) {
      const refused = await call(member.port, '/grant?amount=60');
      // A member that granted from its own copy would answer 60 here, and the deployment
      // would have authorised 120 during an incident. That is the case this asserts against.
      expect(refused.code).toBe('E_NOT_ORDERED');
      // S48 — read from the error a caller catches. The store used to wrap the router's
      // refusal and keep the site one level down on `cause`, which is a cast at best.
      expect(refused.site).toBe(owner);
      // A routed log names a site and no member: the field exists and is null, which is a
      // different answer from "the store dropped it".
      expect(refused.leaderId).toBeNull();
      expect(refused.granted).toBeUndefined();
    }

    // Nothing was decided at the surviving site, and its log says so.
    const survivor = await siteState(other === 'dc-a' ? dcA.port : dcB.port);
    expect(survivor.rows[KEY]).toBeUndefined();
    expect(survivor.comparisons).toBe(0);
  });
});

describe('S38 — the owner returns, and the budget is where it left it', () => {
  it('refuses the next grant rather than issuing a second 60 after a restart', async () => {
    const journalA = join(dir, 's38-a.journal');
    const dcA = await startSite('dc-a', { journal: journalA });
    const dcB = await startSite('dc-b', { journal: join(dir, 's38-b.journal') });
    const sites = [
      { id: 'dc-a', port: dcA.port },
      { id: 'dc-b', port: dcB.port },
    ];
    const memberA = await startMember('s38-member-a', sites);
    const memberB = await startMember('s38-member-b', sites);

    const routed = await call(memberA.port, `/route?key=${encodeURIComponent(KEY)}`);
    const owner = (routed as unknown as { site: string }).site;
    const ownerPort = owner === 'dc-a' ? dcA.port : dcB.port;
    const ownerJournal = owner === 'dc-a' ? journalA : join(dir, 's38-b.journal');

    expect((await call(memberA.port, '/grant?amount=60')).granted).toBe(60);

    await kill(owner === 'dc-a' ? dcA : dcB);
    expect((await call(memberA.port, '/grant?amount=60')).code).toBe('E_NOT_ORDERED');

    // The same port and the same journal: a site coming back is the process that was there,
    // and a budget that forgot itself across a restart would be a second 60 per deploy.
    const revived = await startSite(owner, { port: ownerPort, journal: ownerJournal });
    expect(revived.port).toBe(ownerPort);
    expect((await siteState(ownerPort)).rows[KEY]?.taken).toBe(60);

    for (const member of [memberA, memberB]) {
      const after = await call(member.port, '/grant?amount=60');
      expect(after.applied).toBe(true);
      expect(after.granted).toBe(0);
      expect(after.taken).toBe(60);
    }
    expect((await siteState(ownerPort)).rows[KEY]?.taken).toBe(60);
  });
});

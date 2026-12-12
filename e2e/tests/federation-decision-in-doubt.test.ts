/**
 * E2E — the reply that never came, and the truth that outlives it.
 *
 * A federation has three ways to fail a decision, and the first two are cheap to describe:
 * the owner answers, or the owner is not reachable at all. The third is the one an incident
 * produces, and it is the one a retry turns into a second grant: the request arrives, the
 * owner applies the decision and journals it, and the answer is lost on the way back. The
 * caller holds neither the value nor the knowledge of whether the decision happened.
 *
 * The link that produces it is `reply-void.mjs`: a mutual-TLS forwarder that delivers the
 * question, waits for the owner's reply, and then destroys the caller's socket instead of
 * writing it. The site is untouched — it applied what it was asked to apply, exactly as it
 * would have in production — because the site is not the thing being measured. What is
 * measured is what the *member* does with an answer it did not receive.
 *
 *   S52  one grant, reply voided after the owner applied it: the member refuses with
 *        `E_NOT_ORDERED` naming the site, and the owner's budget is down by exactly one
 *        grant — not two, because a decision that failed in transit is not retried in place
 *   S53  the link heals, and the truth is readable: the ordered value comes back as the
 *        grant the member never saw, and the next grant is computed against it, so the
 *        in-doubt window closes with a read rather than with a second write
 *
 * Everything is real: two site processes with their own journals, a member process with its
 * own rows, and three certificate-carrying links — member→link, link→owner, suite→everyone.
 * TLS 1.3 throughout, client certificates required on both hops.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RingDecisionSites } from '@agentix-e/db-federation';

import { makeCertificates, makeTempDir, removeTempDir, stopProcess } from '../harness/support';

const SITE = join(import.meta.dirname, '..', 'harness', 'federation-decision-site.mjs');
const MEMBER = join(import.meta.dirname, '..', 'harness', 'federation-decision-member.mjs');
const VOID = join(import.meta.dirname, '..', 'harness', 'reply-void.mjs');

/**
 * The budget, as an extension author writes it: the grant is computed from the ordered value,
 * so a retry that read a stale value would authorise the cap twice.
 */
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
/** The two datacenters, declared in one order so both sides compute one ring. */
const SITES = ['dc-east', 'dc-west'] as const;

interface Running {
  child: ChildProcess;
  port: number;
}

interface Answer {
  member?: string;
  applied?: boolean;
  attempts?: number;
  granted?: number;
  taken?: number | null;
  value?: { taken: number; give: number } | null;
  code?: string;
  site?: string | null;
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
async function startSite(site: string, journal: string): Promise<Running> {
  const child = spawn(process.execPath, [SITE], {
    env: {
      ...process.env,
      DECISION_SITE_CONFIG: JSON.stringify({
        site,
        port: 0,
        journal,
        cert: { key: certs.nodes[0]!.key, cert: certs.nodes[0]!.cert, ca: certs.caPem },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const entry = { child, port: await started(child, `site ${site}`) };
  running.push(entry);
  return entry;
}

/** Start the link that can deliver a question and withhold its answer. */
async function startVoid(upstreamPort: number): Promise<Running> {
  const child = spawn(process.execPath, [VOID], {
    env: {
      ...process.env,
      REPLY_VOID_CONFIG: JSON.stringify({
        port: 0,
        upstream: { port: upstreamPort },
        cert: { key: certs.nodes[1]!.key, cert: certs.nodes[1]!.cert, ca: certs.caPem },
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const entry = { child, port: await started(child, 'reply-void') };
  running.push(entry);
  return entry;
}

/** Ask the link to withhold one answer of a given kind, and wait for it to say so. */
function arm(entry: Running, match: 'cas' | 'read' | 'any' | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the link did not acknowledge the order')), 10_000);
    entry.child.once('message', () => {
      clearTimeout(timer);
      resolve();
    });
    entry.child.send(match === null ? { cmd: 'pass' } : { cmd: 'arm', match });
  });
}

/** One member: its own rows, the shared ring, and the endpoints it was given. */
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

/** One mutual-TLS GET against a member, a site or a link, parsed — a refusal included. */
function call(port: number, path: string): Promise<Answer> {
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
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Answer);
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
  });
}

/** What one site's log holds, read from the site itself and not through the link under test. */
function siteState(port: number): Promise<SiteState> {
  return call(port, '/state') as unknown as Promise<SiteState>;
}

interface Cluster {
  /** The site the ring assigns `KEY` to — the one whose answer the link withholds. */
  owner: string;
  ownerPort: number;
  otherPort: number;
  link: Running;
  member: Running;
}

/**
 * Two sites, one link in front of the key's owner, one member — and the owner chosen by the
 * deployed ring rather than by re-implementing its hash here.
 *
 * The link is only in front of the owner: routing and reachability are separate facts, and a
 * case where both sites went through one broken link would be measuring the link.
 */
async function boot(suffix: string): Promise<Cluster> {
  const east = await startSite('dc-east', join(dir, `east-${suffix}.log`));
  const west = await startSite('dc-west', join(dir, `west-${suffix}.log`));
  const owner = new RingDecisionSites({ sites: [...SITES] }).siteOf(KEY);
  const ownerPort = owner === 'dc-east' ? east.port : west.port;
  const otherPort = owner === 'dc-east' ? west.port : east.port;
  const link = await startVoid(ownerPort);
  const member = await startMember(`m-${suffix}`, [
    { id: 'dc-east', port: owner === 'dc-east' ? link.port : east.port },
    { id: 'dc-west', port: owner === 'dc-west' ? link.port : west.port },
  ]);
  return { owner, ownerPort, otherPort, link, member };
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
  dir = makeTempDir('federation-in-doubt');
  certs = makeCertificates(2);
  extension = join(dir, 'budget-extension.cjs');
  writeFileSync(extension, BUDGET_EXTENSION);
});

describe('S52 — the owner applied it, and the answer never arrived', () => {
  it('refuses naming the site, and the budget is down by exactly one grant', async () => {
    const cluster = await boot('s52');

    // Only the comparison is voided. The ordered read that precedes it arrives, or the case
    // would be measuring "the link is down" — which S37 already measured.
    await arm(cluster.link, 'cas');
    const refused = await call(cluster.member.port, '/grant?amount=30');

    expect(refused.code).toBe('E_NOT_ORDERED');
    expect(refused.site).toBe(cluster.owner);

    // The decision exists. This is the fact the caller cannot see, and the reason a retry
    // here would grant a second 30 against a budget that already spent the first.
    const held = await siteState(cluster.ownerPort);
    expect(held.rows[KEY]).toEqual({ taken: 30, give: 30 });
    // One comparison for one request. A `decide` that retried a transport failure as if it
    // were a lost comparison would have compared twice and taken 60.
    expect(held.comparisons).toBe(1);

    // And the site that does not own the key holds nothing at all: a member that decided
    // locally during an in-doubt window would leave a row here.
    const other = await siteState(cluster.otherPort);
    expect(other.rows[KEY]).toBeUndefined();
  });
});

describe('S53 — the link heals, and the truth is what the owner decided', () => {
  it('reads back the grant the member never saw, and computes the next one against it', async () => {
    const cluster = await boot('s53');

    await arm(cluster.link, 'cas');
    const lost = await call(cluster.member.port, '/grant?amount=30');
    expect(lost.code).toBe('E_NOT_ORDERED');

    // Heal the link without restarting anything: the owner never went away, so a restart
    // would prove the journal rather than the recovery path.
    await arm(cluster.link, null);

    // The probe a caller uses after a lost reply: the ordered value, through the routed log.
    // Reading the member's own cell would report the caller's hope as the budget.
    const probe = await call(cluster.member.port, `/budget?key=${encodeURIComponent(KEY)}`);
    expect(probe.value).toEqual({ taken: 30, give: 30 });

    // The next grant is computed against what the owner holds, so the cap is respected
    // across the in-doubt window: 30 + 30 fills it, and the third request grants nothing.
    const second = await call(cluster.member.port, '/grant?amount=30');
    expect(second).toMatchObject({ applied: true, granted: 30, taken: 60 });
    const third = await call(cluster.member.port, '/grant?amount=30');
    expect(third).toMatchObject({ applied: true, granted: 0, taken: 60 });

    const held = await siteState(cluster.ownerPort);
    expect(held.rows[KEY]).toEqual({ taken: 60, give: 0 });
    // Three comparisons for three requests: the dropped one landed, and neither of the two
    // that followed was a retry of it.
    expect(held.comparisons).toBe(3);
  });
});

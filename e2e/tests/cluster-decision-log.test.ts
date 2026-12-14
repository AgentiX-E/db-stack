/**
 * E2E — one budget, three OS processes, and no shared memory to hide behind.
 *
 * The cluster's decision log is the product answer to issue #4's 180: a decision is an
 * entry, the register that evaluates it lives on every replica, and a member that does not
 * order refuses instead of answering from its own copy. Every claim in that sentence is a
 * claim about processes that share nothing but a TLS link, so this suite is the only place
 * where the sentence is measured rather than argued:
 *
 *   S31  three grants of 60 against one budget of 60, sent at the same instant, produce
 *        exactly one grant — and every proposer is told which of them it was, because a
 *        refusal is a return value and not an exception;
 *   S32  every replica orders the same value, though only one of them was asked;
 *   S33  a follower refuses to answer and names the leader, which is the whole of what a
 *        caller needs in order to retry somewhere useful;
 *   S48  the refusal a **store** hands back carries `leaderId` in a field, not only in a
 *        sentence: issue #5 measured the field on `cause`, one level down, where a retry loop
 *        cannot read it;
 *   S49  the same store arm on a leader grants the decision and returns the ordered outcome,
 *        and the grant is still not a row in the engine;
 *   S36  the bare decision log on a follower refuses the same command it serves on the
 *        leader, with the product's own code rather than an unhandled rejection;
 *   S34  a restarted member rebuilds the register from the log — the decision is in the
 *        log, not in the process that computed it;
 *   S35  the decision never reached the engine: a budget is not a row.
 *
 * The nodes import the *published* package and talk over real sockets, so a case that
 * passes here passes against what a deployment installs.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';

import {
  type ChildNode,
  type ClusterNodeSpec,
  getFreePorts,
  makeCertificates,
  makeTempDir,
  removeTempDir,
  spawnRaftNode,
  waitUntil,
} from '../harness/support';

const NODE_COUNT = 3;
const KEY = 'quota:e2e-cluster';
const BUDGET = 60;
const dirs: string[] = [];
const nodes: ChildNode[] = [];
let certs: ReturnType<typeof makeCertificates>;
let specs: ClusterNodeSpec[] = [];
let baseDir = '';

interface DecisionAnswer {
  applied?: boolean;
  value?: { held: number } | null;
  read?: { held: number } | null;
  attempts?: number;
  request?: string;
}

async function statusOf(node: ChildNode): Promise<{ id: number; isLeader: boolean; term: number; keys: string[] }> {
  return node.status<{ id: number; isLeader: boolean; term: number; keys: string[] }>();
}

async function findLeader(active: ChildNode[], timeoutMs = 30_000): Promise<ChildNode> {
  return waitUntil(
    async () => {
      for (const node of active) {
        if (node.exited) continue;
        if ((await statusOf(node)).isLeader) return node;
      }
      return undefined;
    },
    timeoutMs,
    'a leader to be elected',
    250,
  );
}

/**
 * A request id that is unique across the whole run.
 *
 * `waitFor` answers with the first matching message, past or future, so a poll that reused
 * an id would keep reading its own first answer and never observe the change it is waiting
 * for — a loop that times out while the cluster is doing exactly the right thing.
 */
let sequence = 0;
function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

/** Send one command and wait for the answer that carries its own request id. */
async function ask<T>(node: ChildNode, message: Record<string, unknown>, type: string, request: string): Promise<T> {
  node.send({ ...message, request });
  const answer = await node.waitFor(
    (m) => (m.type === type || m.type === 'decision:refused') && (m.data as DecisionAnswer)?.request === request,
    30_000,
    `${type} for ${request} from ${node.label}`,
  );
  return answer.data as T;
}

beforeAll(async () => {
  certs = makeCertificates(NODE_COUNT);
  const ports = await getFreePorts(NODE_COUNT);
  baseDir = makeTempDir('cluster-decision-log');
  dirs.push(baseDir);

  specs = Array.from({ length: NODE_COUNT }, (_, i) => ({
    id: i + 1,
    host: '127.0.0.1',
    port: ports[i]!,
    dataDir: join(baseDir, `node-${i + 1}`),
    cert: certs.nodes[i]!,
    peers: [],
    electionTick: 10,
    heartbeatTick: 3,
  }));
  for (const spec of specs) {
    spec.peers = specs
      .filter((peer) => peer.id !== spec.id)
      .map((peer) => ({ id: peer.id, host: peer.host, port: peer.port }));
  }

  for (const spec of specs) nodes.push(spawnRaftNode(spec));
  await Promise.all(nodes.map((node) => node.waitForType('ready', 60_000)));
}, 120_000);

afterAll(async () => {
  await Promise.all(nodes.map((node) => node.terminate()));
  for (const dir of dirs) removeTempDir(dir);
});

describe('decisions on a real cluster of processes', () => {
  it('S31: three simultaneous grants of 60 against a budget of 60 produce one grant', async () => {
    const leader = await findLeader(nodes);
    const requests = [nextId('grant'), nextId('grant'), nextId('grant')];
    // Sent before any answer is awaited: the three proposals really do overlap, which is
    // the only arrangement under which a client-side comparison loses.
    for (const request of requests) {
      leader.send({ cmd: 'decide', key: KEY, mode: 'increment', amount: BUDGET, request });
    }
    const answers = await Promise.all(
      requests.map((request) =>
        leader.waitFor(
          (m) =>
            (m.type === 'decision' || m.type === 'decision:refused') && (m.data as DecisionAnswer)?.request === request,
          30_000,
          `the answer to ${request}`,
        ),
      ),
    );
    const decisions = answers.map((answer) => answer.data as DecisionAnswer);

    expect(decisions.filter((decision) => decision.applied === true)).toHaveLength(1);
    for (const decision of decisions) {
      expect(decision.value).toEqual({ held: BUDGET });
      // Every one of them read the key as absent, which is why a register that only
      // converged rows would have ended at 60 while three members believed they had it.
      expect(decision.read).toBeNull();
    }
  }, 90_000);

  it('S32: every replica orders the same value, though only the leader was asked', async () => {
    const states = await waitUntil(
      async () => {
        const answer = await Promise.all(
          nodes.map((node) =>
            ask<{ value: { held: number } | null }>(
              node,
              { cmd: 'decision:state', key: KEY },
              'decision:state',
              nextId('state'),
            ).catch(() => null),
          ),
        );
        return answer.every((state) => state?.value?.held === BUDGET) ? answer : undefined;
      },
      30_000,
      'every replica to order the decision',
      250,
    );
    expect(states.map((state) => state!.value)).toEqual([{ held: BUDGET }, { held: BUDGET }, { held: BUDGET }]);
  }, 60_000);

  it('S33: a follower refuses to answer and names the leader', async () => {
    const leader = await findLeader(nodes);
    const follower = nodes.find((node) => node !== leader)!;
    const answer = await ask<{ code: string | null; message: string }>(
      follower,
      { cmd: 'decision:read', key: KEY },
      'decision',
      nextId('follower-read'),
    );
    expect(answer.code).toBe('E_NOT_ORDERED');
    const leaderId = (await statusOf(leader)).id;
    expect(answer.message).toContain(`the leader is ${leaderId}`);
  }, 30_000);

  it('S48: a store refusal carries the leader in a field', async () => {
    const leader = await findLeader(nodes);
    const follower = nodes.find((node) => node !== leader)!;
    const leaderId = (await statusOf(leader)).id;
    const request = nextId('store-grant');

    follower.send({ cmd: 'decision:grant', key: KEY, amount: 1, request });
    const answer = await follower.waitFor(
      (m) =>
        (m.type === 'decision:grant:refused' || m.type === 'decision:grant') &&
        (m.data as { request?: string })?.request === request,
      30_000,
      `the store's answer to ${request}`,
    );
    const refusal = answer.data as { code: string | null; leaderId: number | null; site: string | null };

    // The store, not the log: this is the error a deployment's code catches, and the leader
    // has to be readable from it. `site` is present and null — a cluster names a member, and
    // "no site" is a different answer from "the field is missing".
    expect(refusal.code).toBe('E_NOT_ORDERED');
    expect(refusal.leaderId).toBe(leaderId);
    expect(refusal.site).toBeNull();
  }, 60_000);

  it('S34: a restarted member rebuilds the register from the log', async () => {
    const leader = await findLeader(nodes);
    const victim = nodes.find((node) => node !== leader)!;
    const victimId = Number(victim.label.match(/^node-(\d+)@/)![1]);
    const spec = specs.find((candidate) => candidate.id === victimId)!;

    await victim.terminate();
    const replacement = spawnRaftNode(spec);
    nodes.push(replacement);
    await replacement.waitForType('ready', 60_000);

    // The decision was computed in another process, before this one had applied it and
    // again after it forgot everything: a register rebuilt from the log is what makes
    // the value the deployment's rather than a process's.
    const state = await waitUntil(
      async () => {
        const answer = await ask<{ value: { held: number } | null }>(
          replacement,
          { cmd: 'decision:state', key: KEY },
          'decision:state',
          nextId('restarted-state'),
        ).catch(() => null);
        return answer?.value?.held === BUDGET ? answer : undefined;
      },
      60_000,
      'the restarted member to rebuild the register',
      500,
    );
    expect(state.value).toEqual({ held: BUDGET });
  }, 120_000);

  it('S35: the decision never reached the engine, which is what makes it a decision', async () => {
    const leader = await findLeader(nodes.filter((node) => !node.exited));
    expect((await statusOf(leader)).keys).not.toContain(KEY);
  }, 30_000);

  it('S36: a follower asked to order a decision refuses with the code, not a copied value', async () => {
    const leader = await findLeader(nodes.filter((node) => !node.exited));
    const follower = nodes.find((node) => !node.exited && node !== leader)!;
    const request = nextId('follower-decide');

    // The same command that succeeds on a leader must reach the refusal arm on a
    // member that cannot order: answering from its own register without the entry
    // is the 180 the ordered read exists to remove.
    const refusal = await ask<{ code: string | null; message: string }>(
      follower,
      { cmd: 'decide', key: KEY, mode: 'increment', amount: 1 },
      'decision',
      request,
    );

    expect(refusal.code).toBe('E_NOT_ORDERED');
    const leaderId = (await statusOf(leader)).id;
    expect(refusal.message).toContain(`the leader is ${leaderId}`);
  }, 30_000);

  it('S49: a leader grants through a mirrored store and returns the ordered outcome', async () => {
    const leader = await findLeader(nodes.filter((node) => !node.exited));
    const key = 'quota:e2e-store-grant';
    const request = nextId('store-grant-ok');

    leader.send({ cmd: 'decision:grant', key, amount: 30, request });
    const answer = await leader.waitFor(
      (m) =>
        (m.type === 'decision:grant' || m.type === 'decision:grant:refused') &&
        (m.data as { request?: string })?.request === request,
      30_000,
      `the leader's store answer to ${request}`,
    );

    expect(answer.type).toBe('decision:grant');
    const outcome = answer.data as { applied: boolean; value: { held: number }; attempts: number };
    expect(outcome.applied).toBe(true);
    expect(outcome.value).toEqual({ held: 30 });
    expect(outcome.attempts).toBe(1);
    expect((await statusOf(leader)).keys).not.toContain(key);
  }, 60_000);
});

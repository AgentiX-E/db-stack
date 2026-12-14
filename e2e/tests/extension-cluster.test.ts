/**
 * E2E — a three-member cluster, and the number that means two different things.
 *
 * S14 is the case issue #2 asked for, and it is deliberately two measurements of the same
 * extension:
 *
 *   **with a backend**    three members, one shared location. The first member to ask for
 *                         the budget grants it; the other two read the row it wrote and
 *                         do not grant a second one. The deployment's budget is 60 once.
 *   **without a backend** three members, three process-scoped stores. Every member finds
 *                         the row absent, every member grants its own 60, and the
 *                         deployment has 180 — while every boot line is green, except for
 *                         the warning this iteration added.
 *
 * The second case asserts a defect. It is the reason the warning exists: the numbers are
 * what such a deployment really has, and the only thing the framework can do from inside
 * one process is say so at boot. A test that asserted "60" for both shapes would be a
 * test that never sees the difference the port's `scope` was added to expose.
 *
 * The shared location is a directory every member opens — the model of the replicated
 * store, which the issue's boundaries put in the harness rather than in the product. The
 * members are real processes over mutual TLS, and each boots through `startExtensionHost`
 * with a real `memberOf` declaration, because the declaration is what makes the scope a
 * question the boot path has to answer.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import https from 'node:https';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { HOST_CONTRACT, buildStoreFixtures } from '../harness/extension-fixtures.mjs';
import { getFreePorts, makeCertificates, makeTempDir, removeTempDir } from '../harness/support';

const MEMBER = join(import.meta.dirname, '..', 'harness', 'extension-member.mjs');

interface Environment {
  readonly dir: string;
  readonly app: string;
  readonly certs: ReturnType<typeof makeCertificates>;
}

interface Member {
  child: ChildProcess;
  port: number;
  scope: string;
  warnings: string[];
}

interface Grant {
  member: string;
  granted: boolean;
  held: unknown;
  scope: string;
  warnings: string[];
}

interface MemberState {
  member: string;
  scope: string;
  warnings: string[];
  held: unknown;
  keys: string[];
  rows: Record<string, unknown>;
  failures: number;
}

interface ForgetResult {
  member: string;
  removed: boolean;
  held: unknown;
  keys: string[];
  failures: number;
}

interface PruneResult {
  member: string;
  pruned: number;
  keys: string[];
}

/**
 * One environment per describe.
 *
 * Each block gets its own directory and its own certificates rather than sharing one
 * prepared at module scope: the first block's `afterAll` removes its tree, and a shared
 * one would either be removed under the second block or leak into it.
 */
async function prepare(label: string): Promise<Environment> {
  const dir = makeTempDir(label);
  const certs = makeCertificates(2);
  const { app } = buildStoreFixtures(join(dir, 'fixtures'));
  return { dir, app, certs };
}

/** The configuration every member process receives. */
function memberConfig(
  env: Environment,
  member: string,
  wall: number,
  directory?: string,
  storePolicy?: 'warn' | 'require-shared',
  port = 0,
) {
  return {
    port,
    member,
    wall,
    directory,
    app: env.app,
    extension: 'ext-budget',
    cluster: 'orders',
    // The boot path is told what the host serves, so the extension is judged from the
    // manifest the installer wrote before `activate` grants anything.
    contract: HOST_CONTRACT,
    storePolicy,
    cert: { key: env.certs.nodes[0]!.key, cert: env.certs.nodes[0]!.cert, ca: env.certs.caPem },
  };
}

/** Spawn one member process from a configuration. */
function spawnMember(config: Record<string, unknown>): ChildProcess {
  return spawn(process.execPath, [MEMBER], {
    env: { ...process.env, EXTENSION_MEMBER_CONFIG: JSON.stringify(config) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

/** Spawn one cluster member, wait for its `ready` line, and return it. */
function startMember(
  env: Environment,
  member: string,
  wall: number,
  directory?: string,
  storePolicy?: 'warn' | 'require-shared',
): Promise<Member> {
  const child = spawnMember(memberConfig(env, member, wall, directory, storePolicy));

  const tail: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk.toString().trim());
    if (tail.length > 20) tail.shift();
  });

  return new Promise<Member>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${member} did not start: ${tail.join(' | ')}`));
    }, 30_000);
    child.on('message', (message: unknown) => {
      const typed = message as {
        type?: string;
        data?: { port: number; scope: string; warnings: string[]; message?: string };
      };
      if (typed.type === 'ready' && typed.data) {
        clearTimeout(timer);
        resolve({ child, port: typed.data.port, scope: typed.data.scope, warnings: typed.data.warnings });
        return;
      }
      if (typed.type === 'error') {
        clearTimeout(timer);
        reject(new Error(`${member} failed: ${typed.data?.message}`));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${member} exited with ${code}: ${tail.join(' | ')}`));
    });
  });
}

/**
 * Spawn a member that is expected to refuse its boot, and report what the refusal said.
 *
 * A member that starts instead is a failure of the case, not a discrepancy to tolerate:
 * the port it would have listened on is the thing the refusal exists to prevent, so this
 * rejects rather than returning a started member.
 */
function startRefused(
  env: Environment,
  member: string,
  directory?: string,
): Promise<{ code: string; message: string }> {
  const child = spawnMember(memberConfig(env, member, 1_000, directory, 'require-shared'));

  const tail: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk.toString().trim());
    if (tail.length > 20) tail.shift();
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${member} neither started nor refused: ${tail.join(' | ')}`));
    }, 30_000);
    child.on('message', (message: unknown) => {
      const typed = message as { type?: string; data?: { code?: string; message?: string } };
      if (typed.type === 'ready') {
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(new Error(`${member} started, which is the state the refusal exists to prevent`));
        return;
      }
      if (typed.type === 'error') {
        clearTimeout(timer);
        resolve({ code: typed.data?.code ?? 'E_UNEXPECTED', message: typed.data?.message ?? '' });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${member} exited with ${code} before reporting: ${tail.join(' | ')}`));
    });
  });
}

/** One mutual-TLS GET against a member, parsed as JSON. */
function call<T>(env: Environment, port: number, path: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      {
        host: '127.0.0.1',
        port,
        path,
        ca: env.certs.caPem,
        cert: env.certs.nodes[1]!.cert,
        key: env.certs.nodes[1]!.key,
        minVersion: 'TLSv1.3',
        servername: 'localhost',
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    request.on('error', reject);
  });
}

/** The grants, asked for one member at a time so "started later" is a fact, not a race. */
async function grantInTurn(env: Environment, members: Member[], amount = 60): Promise<Grant[]> {
  const grants: Grant[] = [];
  for (const member of members) {
    grants.push(await call<Grant>(env, member.port, `/grant?amount=${amount}`));
  }
  return grants;
}

function stopAll(members: Member[] | undefined): void {
  for (const member of members ?? []) {
    if (member.child.exitCode === null) member.child.send?.({ cmd: 'stop' });
  }
}

describe('Three members, one replicated store', () => {
  let env: Environment;
  let members: Member[];

  beforeAll(async () => {
    env = await prepare('ext-cluster');
    const volume = join(env.dir, 'volume');
    mkdirSync(volume, { recursive: true });
    // Sequential on purpose: each member hydrates at boot, and member two has a grant to
    // find only because member one's write was flushed before it started.
    members = [
      await startMember(env, 'node-1', 1_000, volume),
      await startMember(env, 'node-2', 2_000, volume),
      await startMember(env, 'node-3', 3_000, volume),
    ];
  }, 180_000);

  afterAll(() => {
    stopAll(members);
    if (env) removeTempDir(env.dir);
  });

  it('S14 — a member whose store can leave the process is told so, and is not warned', () => {
    for (const member of members) {
      expect(member.scope).toBe('shared');
      expect(member.warnings).toEqual([]);
    }
  });

  it('S14b — the budget is granted once, and every member reads the same 60', async () => {
    const grants = await grantInTurn(env, members);

    expect(grants.filter((grant) => grant.granted).map((grant) => grant.member)).toEqual(['node-1']);
    expect(grants.map((grant) => grant.held)).toEqual([60, 60, 60]);

    const states = await Promise.all(members.map((member) => call<MemberState>(env, member.port, '/state')));
    for (const state of states) {
      expect(state.rows).toEqual({ budget: 60 });
      expect(state.keys).toEqual(['budget']);
      expect(state.failures).toBe(0);
    }
    // One grant of 60 across three members. Adding up what each member holds would say
    // nothing here — they hold the same row, so the sum would be 180 either way. The
    // count of grants is the number that can only be small if the store is shared.
    const granted = grants.filter((grant) => grant.granted).length;
    expect(granted * 60).toBe(60);
  });

  it('S14e — forgetting a row writes a tombstone, pruning collects it, and an unknown route is 404', async () => {
    const member = members[0]!;
    const forgotten = await call<ForgetResult>(env, member.port, '/forget?key=budget');
    expect(forgotten.removed).toBe(true);
    expect(forgotten.held).toBeNull();
    expect(forgotten.keys).toEqual([]);
    expect(forgotten.failures).toBe(0);

    // The tombstone is a row on the shared location; a prune past its stamp removes it
    // through the pull backend's `remove`, which is the deletion path of the link.
    const pruned = await call<PruneResult>(env, member.port, '/prune?wall=1000000');
    expect(pruned.pruned).toBe(1);
    expect(pruned.keys).toEqual([]);

    const missing = await call<{ error: string }>(env, member.port, '/no-such-route');
    expect(missing).toEqual({ error: 'not found' });
  });
});

describe('Three members, no replicated store', () => {
  let env: Environment;
  let members: Member[];

  beforeAll(async () => {
    env = await prepare('ext-cluster-process');
    members = [
      await startMember(env, 'node-1', 1_000),
      await startMember(env, 'node-2', 2_000),
      await startMember(env, 'node-3', 3_000),
    ];
  }, 180_000);

  afterAll(() => {
    stopAll(members);
    if (env) removeTempDir(env.dir);
  });

  it('S14c — every member is warned at boot, naming the member, the cluster and the capability', () => {
    for (const [index, member] of members.entries()) {
      expect(member.scope).toBe('process');
      expect(member.warnings).toHaveLength(1);
      // The literal is what an operator greps for; it is the stable half of the message.
      expect(member.warnings[0]).toContain('W_SHARED_STORE_PROCESS_LOCAL');
      expect(member.warnings[0]).toContain(`node-${index + 1}`);
      expect(member.warnings[0]).toContain('cluster');
      expect(member.warnings[0]).toContain('orders');
      expect(member.warnings[0]).toContain('60 per member');
    }
  });

  it('S14d — three process-scoped stores grant three budgets, which is the defect the warning names', async () => {
    const grants = await grantInTurn(env, members);

    expect(grants.map((grant) => grant.granted)).toEqual([true, true, true]);
    expect(grants.map((grant) => grant.held)).toEqual([60, 60, 60]);
    // Three separate grants: the deployment authorised 180 against a budget of 60, and
    // every member's own boot diagnosis was green while it did.
    expect(grants.filter((grant) => grant.granted).length * 60).toBe(180);

    const states = await Promise.all(members.map((member) => call<MemberState>(env, member.port, '/state')));
    for (const state of states) {
      expect(state.rows).toEqual({ budget: 60 });
      expect(state.failures).toBe(0);
    }
  });
});

describe('A member that will not run on a process-scoped store', () => {
  let env: Environment;

  beforeAll(async () => {
    env = await prepare('ext-cluster-policy');
  }, 180_000);

  afterAll(() => {
    if (env) removeTempDir(env.dir);
  });

  it('S16a — every member without a shared store is refused, and the code is the policy’s', async () => {
    // Three real processes, each booting through `startExtensionHost` with the same
    // `memberOf` declaration S14 uses — the only difference is the policy. A member that
    // started here would be a member that authorises its own 60, which is the defect the
    // warning describes and this policy refuses.
    const refusals = await Promise.all(['node-1', 'node-2', 'node-3'].map((member) => startRefused(env, member)));

    for (const [index, refusal] of refusals.entries()) {
      expect(refusal.code).toBe('E_SHARED_STORE_PROCESS_LOCAL');
      expect(refusal.message).toContain(`node-${index + 1} is a member of cluster 'orders'`);
      expect(refusal.message).toContain('process-scoped');
    }
  }, 120_000);

  it('S16b — the same policy with a store that can be shared starts, and grants 60 once', async () => {
    // The positive control: the policy refuses a capability, not the deployment. Two
    // members, one directory, one grant — the shape S14 measures without the policy.
    const volume = join(env.dir, 'volume');
    mkdirSync(volume, { recursive: true });
    const members = [
      await startMember(env, 'node-1', 1_000, volume, 'require-shared'),
      await startMember(env, 'node-2', 2_000, volume, 'require-shared'),
    ];

    try {
      expect(members.map((member) => member.scope)).toEqual(['shared', 'shared']);
      expect(members.flatMap((member) => member.warnings)).toEqual([]);

      const grants = await grantInTurn(env, members);
      expect(grants.map((grant) => grant.granted)).toEqual([true, false]);
      expect(grants.map((grant) => grant.held)).toEqual([60, 60]);
    } finally {
      stopAll(members);
    }
  }, 120_000);
});

describe('A member whose port is already taken', () => {
  let env: Environment;

  beforeAll(async () => {
    env = await prepare('ext-member-bind');
  }, 120_000);

  afterAll(() => {
    if (env) removeTempDir(env.dir);
  });

  it('S25 — a taken port reports EADDRINUSE and exits 1', async () => {
    const [port] = await getFreePorts(1);
    const holder = net.createServer(() => {});
    await new Promise<void>((resolve) => holder.listen(port!, '127.0.0.1', () => resolve()));
    try {
      const child = spawnMember(memberConfig(env, 'node-collision', 1_000, undefined, undefined, port!));
      const messages: Array<{ type?: string; data?: { message?: string } }> = [];
      child.on('message', (message) => messages.push(message as (typeof messages)[number]));
      const code = await new Promise<number | null>((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));

      expect(code).toBe(1);
      const failure = messages.find((message) => message.type === 'error');
      expect(failure?.data?.message).toMatch(/EADDRINUSE/);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  }, 60_000);
});

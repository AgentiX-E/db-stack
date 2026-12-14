/**
 * Spawning and calling a contract host, for the two suites that need more than one.
 *
 * The cluster suite asks three hosts the same question and compares the answers; the
 * federation suite asks two, across what stands in for a datacenter boundary. Both
 * need the same three things — a real child process, a mutual-TLS call, and a stop
 * that cannot leave a process behind — so they live here rather than twice in the
 * suites, where the second copy would drift from the first the way the federation
 * boot sequence did before it was extracted.
 *
 * Nothing here is a test double. `startContractMember` starts `node` on
 * `contract-member.mjs`; `callContract` opens a TLS 1.3 socket that presents a client
 * certificate the server verifies against its CA. The only thing the harness models is
 * the *shared location* — and in these suites there is none, because the point is that
 * two processes with no shared memory still have to agree.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import https from 'node:https';
import { join } from 'node:path';

import type { Decision } from '@agentix-e/db-node/contract';

const MEMBER = join(import.meta.dirname, 'contract-member.mjs');

/** The certificate material a host presents and accepts. */
export interface ContractCertificates {
  readonly key: string;
  readonly cert: string;
  readonly ca: string;
}

export interface ContractMemberSpec {
  /** The name this host reports and the tests address it by. */
  readonly member: string;
  /**
   * How the host reaches its decision.
   *
   * `adjudicator` calls the pure function directly, which is what the first twenty
   * cases measure. `registry` builds a real `ProviderRegistry`, registers the same
   * candidate set under one token and asks it — which is the path a product takes, and
   * the only one that can prove the wiring survived the trip through the registry.
   */
  readonly mode?: 'adjudicator' | 'registry';
  /** The contract version the host serves, in registry mode. */
  readonly contractVersion?: string;
  /** The priority ceiling the host admits, in registry mode. */
  readonly priorityCeiling?: number;
  /** The epoch this host was configured with — never read from a clock. */
  readonly contractEpoch: number;
  /** The candidate set this host discovered, as it would have discovered it. */
  readonly candidates: readonly unknown[];
  readonly catalog?: string;
  readonly contractId?: string;
  readonly allowTieBreakById?: boolean;
  /** The port to bind; zero asks the OS for a free one. */
  readonly port?: number;
}

export interface ContractMember {
  readonly child: ChildProcess;
  readonly port: number;
  readonly member: string;
}

export interface DecisionView {
  readonly member: string;
  readonly epoch: number;
  readonly decision: Decision;
}

export interface Verification {
  readonly agree: boolean;
  readonly code?: string;
  readonly decisionId?: string;
  readonly reason?: string;
  readonly localId?: string;
  readonly remoteId?: string;
  readonly localEpoch?: number;
  readonly remoteEpoch?: number;
  readonly localSelected?: string | null;
  readonly remoteSelected?: string | null;
}

/**
 * Start one host and wait for it to say it is listening.
 *
 * The deadline is thirty seconds and the failure carries the child's stderr tail: a
 * harness that dies during `import` (a missing build, a typo in the config) otherwise
 * reports "timed out", which is the one diagnosis that is never true.
 */
export function spawnContractMember(certs: ContractCertificates, spec: ContractMemberSpec): ChildProcess {
  const config = {
    port: spec.port ?? 0,
    member: spec.member,
    catalog: spec.catalog ?? 'pg',
    mode: spec.mode ?? 'adjudicator',
    contractVersion: spec.contractVersion ?? '2.0.0',
    priorityCeiling: spec.priorityCeiling ?? 1_000_000,
    contractId: spec.contractId ?? 'db-node.host',
    contractEpoch: spec.contractEpoch,
    candidates: spec.candidates,
    allowTieBreakById: spec.allowTieBreakById === true,
    cert: certs,
  };
  return spawn(process.execPath, [MEMBER], {
    env: { ...process.env, CONTRACT_MEMBER_CONFIG: JSON.stringify(config) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

export async function startContractMember(
  certs: ContractCertificates,
  spec: ContractMemberSpec,
): Promise<ContractMember> {
  const child = spawnContractMember(certs, spec);
  return awaitMemberReady(child, spec.member);
}

export interface AwaitReadyOptions {
  /**
   * How long a host may take to say it is listening.
   *
   * Thirty seconds by default. The option exists because the deadline is a *policy*
   * about a deployment, not a constant about the machine: a suite that measures what
   * happens when a host never starts would otherwise have to wait the production
   * deadline to see it.
   */
  readonly deadlineMs?: number;
}

/**
 * Wait for one child to report the port it is listening on.
 *
 * Every way of failing is a distinct diagnosis, and each one ends the wait rather than
 * spending the deadline: a host that reported an error names the error, a host that
 * exited names its code and the last twenty lines it wrote, and a host that is merely
 * slow names the tail at the deadline — with the child killed, because a start that
 * was refused must not leave a process behind holding a socket the next case wants.
 */
export function awaitMemberReady(
  child: ChildProcess,
  member: string,
  options: AwaitReadyOptions = {},
): Promise<ContractMember> {
  const tail: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk.toString().trim());
    if (tail.length > 20) tail.shift();
  });

  return new Promise<ContractMember>((resolve, reject) => {
    const fail = (message: string): void => {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      reject(new Error(message));
    };
    const timer = setTimeout(() => fail(`${member} did not start: ${tail.join(' | ')}`), options.deadlineMs ?? 30_000);
    child.on('message', (message: unknown) => {
      const typed = message as { type?: string; data?: { port: number; message?: string } };
      if (typed.type === 'ready' && typed.data) {
        clearTimeout(timer);
        resolve({ child, port: typed.data.port, member });
        return;
      }
      if (typed.type === 'error') fail(`${member} failed: ${typed.data?.message}`);
    });
    child.on('exit', (code) => fail(`${member} exited with ${code}: ${tail.join(' | ')}`));
  });
}

/** One mutual-TLS GET, parsed as JSON. */
export function callContract<T>(certs: ContractCertificates, port: number, path: string): Promise<T> {
  return request(certs, port, 'GET', path, undefined) as Promise<T>;
}

/** One mutual-TLS POST with a JSON body, parsed as JSON. */
export function postContract<T>(certs: ContractCertificates, port: number, path: string, body: unknown): Promise<T> {
  return request(certs, port, 'POST', path, body) as Promise<T>;
}

function request(
  certs: ContractCertificates,
  port: number,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        ca: certs.ca,
        cert: certs.cert,
        key: certs.key,
        minVersion: 'TLSv1.3',
        servername: 'localhost',
        headers:
          payload === undefined ? undefined : { 'content-type': 'application/json', 'content-length': payload.length },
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
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Ask every member for its decision, one at a time so the order of the calls is a fact. */
export async function decisionsOf(
  certs: ContractCertificates,
  members: readonly ContractMember[],
): Promise<DecisionView[]> {
  const views: DecisionView[] = [];
  for (const member of members) views.push(await callContract<DecisionView>(certs, member.port, '/decision'));
  return views;
}

/** Stop every member that is still running, without waiting for a graceful exit. */
export function stopMembers(members: readonly ContractMember[] | undefined): void {
  for (const member of members ?? []) {
    if (member.child.exitCode === null) member.child.send?.({ cmd: 'stop' });
  }
}

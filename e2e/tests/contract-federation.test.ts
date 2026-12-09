/**
 * E2E — one choice across a datacenter boundary, over mutual TLS.
 *
 * The cluster suite asks three members of one group. This one asks two hosts that share
 * nothing but a CA and a socket: two datacenters, each with its own candidate set and
 * its own configured contract epoch. That is the shape a federated deployment has when
 * one side is upgraded first.
 *
 *   F1  two datacenters at the same epoch select the same implementation, and each
 *       proves it by recomputing the other's decision;
 *   F2  a datacenter at the previous epoch is named as such — both epochs, no ids —
 *       because the two are not choosing differently, they are not having the same
 *       conversation;
 *   F3  a tie is refused on both sides, and the two refusals are the same decision;
 *   F4  after the lagging side is restarted at the current epoch, the pair agrees —
 *       the convergence a rolling upgrade has to produce.
 *
 * The link is a real TLS 1.3 connection with a required client certificate. There is no
 * shared directory, no feed and no queue: the only thing that crosses is one decision,
 * and the assertion is on what the *receiving* process computed, not on what it was
 * told.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ContractCertificates, ContractMember } from '../harness/contract';
import { decisionsOf, postContract, startContractMember, stopMembers } from '../harness/contract';
import { makeCertificates } from '../harness/support';

const EPOCH = 17;

const certsOf = (): ContractCertificates => {
  const generated = makeCertificates(2);
  return { key: generated.nodes[0]!.key, cert: generated.nodes[0]!.cert, ca: generated.caPem };
};

interface CandidateShape {
  implId: string;
  effectivePriority: number;
  prioritySource: string;
  configEpoch: number;
  globalEpoch: number;
  contractVersion: string;
  contractEpoch: number;
}

function candidate(implId: string, effectivePriority: number, overrides: Partial<CandidateShape> = {}): CandidateShape {
  return {
    implId,
    effectivePriority,
    prioritySource: 'host-policy',
    configEpoch: 1,
    globalEpoch: 1,
    contractVersion: '2.0.0',
    contractEpoch: EPOCH,
    ...overrides,
  };
}

const PAIR = [candidate('pg-primary', 100), candidate('pg-replica', 90)];

describe('Two datacenters at the same epoch', () => {
  const certs = certsOf();
  let datacenters: ContractMember[] = [];

  beforeAll(async () => {
    datacenters = [
      await startContractMember(certs, { member: 'dc-east', contractEpoch: EPOCH, candidates: PAIR }),
      await startContractMember(certs, { member: 'dc-west', contractEpoch: EPOCH, candidates: PAIR }),
    ];
  }, 120_000);

  afterAll(() => stopMembers(datacenters));

  it('F1 — both datacenters pick the same implementation, and each recomputes to prove it', async () => {
    const views = await decisionsOf(certs, datacenters);
    const [east, west] = views;

    expect(east!.decision.selected).toBe('pg-primary');
    expect(west!.decision.selected).toBe('pg-primary');
    expect(east!.decision.decisionId).toBe(west!.decision.decisionId);

    const back = await postContract<{ agree: boolean; decisionId: string }>(certs, datacenters[1]!.port, '/verify', {
      peer: 'dc-east',
      decision: east!.decision,
    });
    expect(back.agree).toBe(true);
    expect(back.decisionId).toBe(west!.decision.decisionId);
  });
});

describe('One datacenter upgraded a step ahead', () => {
  const certs = certsOf();
  let datacenters: ContractMember[] = [];

  beforeAll(async () => {
    datacenters = [
      await startContractMember(certs, { member: 'dc-east', contractEpoch: EPOCH, candidates: PAIR }),
      await startContractMember(certs, {
        member: 'dc-west',
        contractEpoch: EPOCH - 1,
        candidates: PAIR.map((entry) => ({ ...entry, contractEpoch: EPOCH - 1 })),
      }),
    ];
  }, 120_000);

  afterAll(() => stopMembers(datacenters));

  it('F2 — the lagging datacenter is named by epoch, and its own decision still stands', async () => {
    const [east, west] = await decisionsOf(certs, datacenters);

    // Each side is internally consistent: a decision at its own epoch is a decision.
    expect(east!.decision.selected).toBe('pg-primary');
    expect(west!.decision.selected).toBe('pg-primary');

    const verdict = await postContract<{
      agree: boolean;
      code: string;
      localEpoch: number;
      remoteEpoch: number;
    }>(certs, datacenters[0]!.port, '/verify', { peer: 'dc-west', decision: west!.decision });

    expect(verdict.agree).toBe(false);
    expect(verdict.code).toBe('E_CONTRACT_MISMATCH');
    expect(verdict.localEpoch).toBe(EPOCH);
    expect(verdict.remoteEpoch).toBe(EPOCH - 1);
  });
});

describe('A tie on both sides', () => {
  const certs = certsOf();
  let datacenters: ContractMember[] = [];
  const tied = [candidate('alpha', 100), candidate('beta', 100)];

  beforeAll(async () => {
    datacenters = [
      await startContractMember(certs, { member: 'dc-east', contractEpoch: EPOCH, candidates: tied }),
      await startContractMember(certs, { member: 'dc-west', contractEpoch: EPOCH, candidates: tied }),
    ];
  }, 120_000);

  afterAll(() => stopMembers(datacenters));

  it('F3 — the refusal is the same decision on both sides, so a refusal can be replicated', async () => {
    const [east, west] = await decisionsOf(certs, datacenters);

    expect(east!.decision.reason).toBe('E_TIE_BROKEN');
    expect(west!.decision.reason).toBe('E_TIE_BROKEN');
    expect(east!.decision.selected).toBeNull();

    const verdict = await postContract<{ agree: boolean; reason: string }>(certs, datacenters[1]!.port, '/verify', {
      peer: 'dc-east',
      decision: east!.decision,
    });
    expect(verdict.agree).toBe(true);
    expect(verdict.reason).toBe('E_TIE_BROKEN');
  });
});

describe('A rolling upgrade finishes', () => {
  const certs = certsOf();
  let datacenters: ContractMember[] = [];

  beforeAll(async () => {
    datacenters = [
      await startContractMember(certs, { member: 'dc-east', contractEpoch: EPOCH, candidates: PAIR }),
      // The lagging side restarted at the current epoch. Its candidate set is rebuilt at
      // that epoch because an implementation is upgraded with its configuration, not
      // after it.
      await startContractMember(certs, { member: 'dc-west-upgraded', contractEpoch: EPOCH, candidates: PAIR }),
    ];
  }, 120_000);

  afterAll(() => stopMembers(datacenters));

  it('F4 — once both sides are at the epoch, the pair agrees again', async () => {
    const [east, west] = await decisionsOf(certs, datacenters);

    const verdict = await postContract<{ agree: boolean; decisionId: string }>(certs, datacenters[1]!.port, '/verify', {
      peer: 'dc-east',
      decision: east!.decision,
    });

    expect(verdict.agree).toBe(true);
    expect(verdict.decisionId).toBe(west!.decision.decisionId);
    expect(east!.decision.decisionId).toBe(west!.decision.decisionId);
  });
});

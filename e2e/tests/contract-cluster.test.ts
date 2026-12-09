/**
 * E2E — one decision, three processes, mutual TLS.
 *
 * The defect this suite measures is invisible from inside one process. A registry that
 * orders by priority and returns the first entry answers a tie with registration order,
 * so two hosts that registered the same implementations in a different order serve
 * different ones, and each of them reports success. Nothing in either log says the
 * deployment is split.
 *
 * So the cases are not about the adjudicator's arithmetic — `IT-249` measures that in
 * milliseconds. They are about what three independent processes, sharing no memory and
 * talking only over TLS 1.3 with client certificates, do with the same question:
 *
 *   S15  the same candidates produce the same decision id in all three;
 *   S16  each host can prove it by recomputing, not by reading back what it sent;
 *   S16b a body that is not JSON is refused with a code chosen here, not with the
 *        parser's sentence echoed back;
 *   S17  a tie is refused by all three, with the same id, because a refusal is a
 *        decision too;
 *   S18  a host configured to break ties by id disagrees with the hosts that refuse —
 *        and the disagreement is *named*, with both selections, rather than resolved
 *        by whichever answer arrived last;
 *   S19  one candidate at another contract epoch refuses the whole set;
 *   S20  two hosts at different epochs name that first, because they are not
 *        disagreeing about a choice, they are not having the same conversation.
 *
 * S18 and S20 assert a defect on purpose, in the same sense as `S14d`: two hosts really
 * do disagree, and the claim is only that the framework says so. A suite that asserted
 * agreement everywhere would be a suite that never sees the case the module exists for.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ContractCertificates, ContractMember } from '../harness/contract';
import { callContract, decisionsOf, postContract, startContractMember, stopMembers } from '../harness/contract';
import { makeCertificates } from '../harness/support';

const EPOCH = 17;

interface CandidateShape {
  implId: string;
  effectivePriority: number;
  prioritySource: string;
  configEpoch: number;
  globalEpoch: number;
  contractVersion: string;
  contractEpoch: number;
}

/**
 * One candidate, with every field that is not the subject of a case held equal.
 *
 * The defaults matter: two candidates that differ only in `implId` are a tie, which is
 * the case the old registry resolved silently, so a suite that meant "priority decides"
 * has to change the priority explicitly.
 */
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

const certsOf = (): ContractCertificates => {
  const generated = makeCertificates(2);
  return { key: generated.nodes[0]!.key, cert: generated.nodes[0]!.cert, ca: generated.caPem };
};

describe('Three hosts, one decision', () => {
  const certs = certsOf();
  let members: ContractMember[] = [];

  beforeAll(async () => {
    // Sequential on purpose: three processes starting at once would make the order of
    // the first decisions a race, and an assertion about identical ids should not depend
    // on who won one.
    members = [
      await startContractMember(certs, {
        member: 'node-1',
        contractEpoch: EPOCH,
        candidates: [candidate('pg-primary', 100), candidate('pg-replica', 90)],
      }),
      await startContractMember(certs, {
        member: 'node-2',
        contractEpoch: EPOCH,
        candidates: [candidate('pg-primary', 100), candidate('pg-replica', 90)],
      }),
      await startContractMember(certs, {
        member: 'node-3',
        contractEpoch: EPOCH,
        candidates: [candidate('pg-primary', 100), candidate('pg-replica', 90)],
      }),
    ];
  }, 120_000);

  afterAll(() => stopMembers(members));

  it('S15 — three processes reach one implementation and one decision id', async () => {
    const views = await decisionsOf(certs, members);

    for (const view of views) {
      expect(view.decision.selected).toBe('pg-primary');
      expect(view.decision.reason).toBe('effectivePriority');
      expect(view.decision.degraded).toBe(false);
    }
    const ids = new Set(views.map((view) => view.decision.decisionId));
    expect(ids.size).toBe(1);
  });

  it('S16b — a body that is not JSON is refused with a code, not with a stack trace', async () => {
    // The refusal is the response's whole content: a code and a sentence chosen here.
    // Echoing `error.message` would put the parser's words — and, on a real deployment,
    // the shape of the code that produced them — on the wire; CodeQL flagged exactly
    // that reflection in this harness (`js/stack-trace-exposure`).
    const refused = await postContract<{ agree: boolean; code: string; detail: string }>(
      certs,
      members[0]!.port,
      '/verify',
      undefined,
    );

    expect(refused).toEqual({
      agree: false,
      code: 'E_MALFORMED_BODY',
      detail: 'the body is not JSON',
    });
  });

  it('S16 — each host agrees by recomputing, and the agreement is on the record', async () => {
    const views = await decisionsOf(certs, members);
    const [first, second] = views;

    const verified = await postContract<{ agree: boolean; decisionId: string }>(certs, members[1]!.port, '/verify', {
      peer: 'node-1',
      decision: first!.decision,
    });
    expect(verified.agree).toBe(true);
    expect(verified.decisionId).toBe(second!.decision.decisionId);

    // The evidence, not the boolean: the second host recorded what it compared.
    const state = await callContract<{ seen: { peer: string; remoteId: string; outcome: string }[] }>(
      certs,
      members[1]!.port,
      '/state',
    );
    expect(state.seen.at(-1)).toMatchObject({
      peer: 'node-1',
      remoteId: first!.decision.decisionId,
      outcome: 'agree',
    });
  });
});

describe('A tie, in three processes and one that breaks it by name', () => {
  const certs = certsOf();
  let members: ContractMember[] = [];

  beforeAll(async () => {
    const tied = [candidate('alpha', 100), candidate('beta', 100)];
    members = [
      await startContractMember(certs, { member: 'tie-1', contractEpoch: EPOCH, candidates: tied }),
      await startContractMember(certs, { member: 'tie-2', contractEpoch: EPOCH, candidates: tied }),
      await startContractMember(certs, { member: 'tie-3', contractEpoch: EPOCH, candidates: tied }),
      // The fourth host is the counter-example: same candidates, same epoch, and the one
      // configuration difference that turns a refusal into a selection.
      await startContractMember(certs, {
        member: 'tie-by-id',
        contractEpoch: EPOCH,
        candidates: tied,
        allowTieBreakById: true,
      }),
    ];
  }, 120_000);

  afterAll(() => stopMembers(members));

  it('S17 — a tie is refused by every host, and the refusals share one id', async () => {
    const views = await decisionsOf(certs, members.slice(0, 3));

    for (const view of views) {
      expect(view.decision.selected).toBeNull();
      expect(view.decision.reason).toBe('E_TIE_BROKEN');
    }
    expect(new Set(views.map((view) => view.decision.decisionId)).size).toBe(1);
  });

  it('S18 — a host that breaks the tie by id diverges, and the divergence names both choices', async () => {
    const [refusing, , , breaking] = await decisionsOf(certs, members);

    expect(breaking!.decision.selected).toBe('alpha');
    expect(breaking!.decision.reason).toBe('implId');

    const verdict = await postContract<{
      agree: boolean;
      code: string;
      localSelected: string | null;
      remoteSelected: string | null;
      localId: string;
      remoteId: string;
    }>(certs, members[0]!.port, '/verify', { peer: 'tie-by-id', decision: breaking!.decision });

    // The defect is real — two hosts, two answers — and both answers are in the report.
    expect(verdict.agree).toBe(false);
    expect(verdict.code).toBe('E_DECISION_DIVERGED');
    expect(verdict.localSelected).toBeNull();
    expect(verdict.remoteSelected).toBe('alpha');
    expect(verdict.localId).toBe(refusing!.decision.decisionId);
    expect(verdict.remoteId).toBe(breaking!.decision.decisionId);
  });
});

describe('An epoch that moved under one host', () => {
  const certs = certsOf();
  let members: ContractMember[] = [];

  beforeAll(async () => {
    members = [
      await startContractMember(certs, {
        member: 'stale-1',
        contractEpoch: EPOCH,
        // Configured at the current epoch, holding a candidate from the previous one:
        // the shape a host has when its configuration moved and an implementation did
        // not.
        candidates: [candidate('pg-primary', 100, { contractEpoch: EPOCH - 1 })],
      }),
      await startContractMember(certs, {
        member: 'stale-2',
        contractEpoch: EPOCH,
        candidates: [candidate('pg-primary', 100, { contractEpoch: EPOCH - 1 })],
      }),
      await startContractMember(certs, {
        member: 'behind',
        contractEpoch: EPOCH - 1,
        candidates: [candidate('pg-primary', 100, { contractEpoch: EPOCH - 1 })],
      }),
    ];
  }, 120_000);

  afterAll(() => stopMembers(members));

  it('S19 — a candidate at another epoch refuses the set rather than ranking a mixed one', async () => {
    const views = await decisionsOf(certs, members.slice(0, 2));

    for (const view of views) {
      expect(view.decision.selected).toBeNull();
      expect(view.decision.reason).toBe('E_CONTRACT_MISMATCH');
      // The candidate is kept in the decision: a refusal without the evidence is a
      // message an operator cannot act on.
      expect(view.decision.candidates).toHaveLength(1);
    }
    expect(new Set(views.map((view) => view.decision.decisionId)).size).toBe(1);
  });

  it('S20 — two hosts at different epochs are told which epochs, not which ids', async () => {
    const [, , behind] = await decisionsOf(certs, members);

    const verdict = await postContract<{
      agree: boolean;
      code: string;
      localEpoch: number;
      remoteEpoch: number;
    }>(certs, members[0]!.port, '/verify', { peer: 'behind', decision: behind!.decision });

    expect(verdict.agree).toBe(false);
    expect(verdict.code).toBe('E_CONTRACT_MISMATCH');
    expect(verdict.localEpoch).toBe(EPOCH);
    expect(verdict.remoteEpoch).toBe(EPOCH - 1);
  });
});

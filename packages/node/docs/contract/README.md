# `@agentix-e/db-node/contract`

One owner for the question _which implementation serves this name_.

A registry that sorts by priority and returns the first entry answers a tie with
registration order. Registration order is a property of a process, not of a
deployment: two hosts that registered the same two implementations in a different
order serve different implementations, and neither of them can tell. That is the same
shape as three members each holding a process-scoped budget of 60 — every component
correct, the aggregate wrong, and nothing on the boot line that says so.

This module is the only code in the repository allowed to compare contract identity.
It answers a tie by refusing it, and it answers "I cannot tell" by saying so.

```ts
import { adjudicate, decisionIdFor, effectivePriority } from '@agentix-e/db-node/contract';
import type { ContractId } from '@agentix-e/db-node/contract';

const contractId = 'db-node.host@2.0.0' as ContractId;

const priority = effectivePriority({ declared: 999, ceiling: 100 });
// { value: 100, source: 'declared-clamped' } — the host's ceiling, not the claim

const decision = adjudicate({
  catalog: 'pg',
  contractId,
  contractEpoch: 7,
  candidates: [
    {
      implId: 'pg-primary',
      effectivePriority: 100,
      prioritySource: 'host-policy',
      configEpoch: 1,
      globalEpoch: 1,
      contractVersion: '2.0.0',
      contractEpoch: 7,
    },
    {
      implId: 'pg-replica',
      effectivePriority: 100,
      prioritySource: 'host-policy',
      configEpoch: 1,
      globalEpoch: 1,
      contractVersion: '2.0.0',
      contractEpoch: 7,
    },
  ],
});

decision.selected; // null
decision.reason; // 'E_TIE_BROKEN' — two equal candidates are a configuration to fix
```

## `effectivePriority(input)`

`effectivePriority({ declared, ceiling, preferred? })` returns `{ value, source }`
where `source` is one of:

| source               | when                                                        |
| -------------------- | ----------------------------------------------------------- |
| `'host-policy'`      | no configuration, and the declaration is within the ceiling |
| `'declared-clamped'` | the declaration was above the ceiling and was reduced to it |
| `'config'`           | configuration named a priority, clamped by the same ceiling |

A priority is a claim by the party being ranked, so it is clamped rather than
trusted, and the clamp is _reported_: an operator who sees `declared-clamped` knows
that two documents disagree, which is not something a silent clamp would tell them.

## `adjudicate(input)`

`adjudicate({ catalog, contractId, contractEpoch, candidates, allowTieBreakById? })`
returns a `Decision`: the candidates in a stable order, the winner (or `null`), the
key that decided it, and a deterministic id.

The keys are ordered and total:

1. **contract epoch** — a candidate at another epoch is not a worse implementation,
   it is one the host cannot reason about. One such candidate refuses the set with
   `E_CONTRACT_MISMATCH` rather than ranking a mixed set.
2. `effectivePriority`, descending.
3. `configEpoch`, descending.
4. `globalEpoch`, descending.
5. `implId`, ascending — **only** when the caller passed `allowTieBreakById: true`.
   An id is a name, and a name is not a reason; a deployment that wants the old
   first-one-wins behaviour has to say so in one place a reader can find.

If nothing separates the top two, the answer is `E_TIE_BROKEN` with `selected: null`.
If there is exactly one candidate the reason is `only-candidate`, because a candidate
that never outranked anything did not win on priority. With no candidates at all the
reason is `E_NO_IMPLEMENTATION` — a different fact from a tie, and one an operator
acts on differently.

`decision.degraded` is true when the winner was admitted below the priority it
declared, which is the state a monitoring system should be able to alert on without
reading a log line.

## `decisionIdFor(fingerprint)`

The id is `sha256` over a canonical encoding of the decision, truncated to sixteen
hex characters.

The payload is built field by field from the fingerprint, never spread from it. That
is what makes replay a property of the signature rather than a promise about the
implementation: a caller passing `at: new Date()` has no field for it to land in.
Candidates are sorted by id before hashing, so two hosts that discovered the same
implementations in a different order compute the same id — which is the whole point,
because the id is what a cross-process comparison is made of.

## `canonicalJson(value)`

JSON with sorted keys at every level and `undefined` omitted. A non-finite number is
refused rather than stringified to `null`: `NaN` in a ranking means a number was
computed wrongly, and a hash that quietly encoded it would make the wrong answer
reproducible.

## `FAIL_CLOSED`

The policy the host applies when the evidence is missing, frozen:

| field                  | value                   |
| ---------------------- | ----------------------- |
| `onMissingManifest`    | `'REJECTED'`            |
| `onUnknownDeclaration` | `'REJECTED'`            |
| `onContractMismatch`   | `'E_CONTRACT_MISMATCH'` |
| `onTie`                | `'E_TIE_BROKEN'`        |
| `onTckUnverified`      | `'QUARANTINED'`         |
| `onMissingWatermark`   | `'REJECTED'`            |

Every value is a literal type, so changing one is a breaking change rather than a
configuration choice, and the object is frozen so it cannot be relaxed at runtime —
which is exactly the moment somebody would want to relax it.

## Why the comparison lives here and nowhere else

`scripts/check-gates.mjs` rule 13 refuses a `contractVersion` or `contractEpoch`
comparison in any other file. The reason is not stylistic: a second comparison is a
second tie-break, and the failure mode is two engines that resolve the same ambiguity
differently and both report success. Rule 12 is the other half — a package that ships
code declares the contract it implements in its manifest, with a semver version, a
closed compatibility level, an owner that must be the declaring package, and a scope
(`process` or `shared`).

Read them together with the store's `scope` and the boot warnings: the repository's
rule is that a claim which holds in one process cannot be printed as though it held in
a cluster, and a claim that cannot be checked cannot be printed as compatibility.

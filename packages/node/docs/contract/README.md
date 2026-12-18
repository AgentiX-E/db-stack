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
import { adjudicate, compatibilityOf, decisionIdFor, effectivePriority } from '@agentix-e/db-node/contract';
import type { ContractId } from '@agentix-e/db-node/contract';

// An id is a name. The version is a field, and it is the field compatibility is
// decided on — `db-node.host@2.0.0` would be a second copy of it, which is why
// rule 12 refuses an id containing `@`.
const contractId = 'db-node.host' as ContractId;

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

## `compatibilityOf(offered, declared)`

Whether an extension's declaration is one the host has agreed to serve. Returns
`{ compatible, reason, detail }`, where `detail` is the sentence an operator reads.

`declared` is a `ContractOffer` (`contractId`, `contractVersion`,
`compatibilityLevel`) or `null` for a manifest that declares nothing. `null` is
refused — `FAIL_CLOSED.onMissingManifest` is `REJECTED` — because an extension whose
contract nobody can read is not an extension that is compatible with everything.

The **host's** level decides how far it bends, because the host is the party that has
to keep working:

| level      | accepted declaration                                  | reason                |
| ---------- | ----------------------------------------------------- | --------------------- |
| `exact`    | the same version                                      | `same-version`        |
| `backward` | at or below the offer (the host is newer)             | `backward-compatible` |
| `forward`  | at or above the offer (the extension is newer)        | `forward-compatible`  |
| `none`     | any version of the same id — an identity-only surface | `identity-only`       |

A different `contractId` is `E_CONTRACT_MISMATCH` whatever the level: two names are
two contracts. A version that is not semver is the same refusal rather than an
ordering — `1.x` has no answer to "is this newer", and a host that guessed would be
inventing one. The sentence names **which side** failed, because a host whose own
manifest was edited after the gate ran is a different incident from an extension that
shipped `1.x`. Build metadata is ignored and a prerelease sorts below its release, so
`2.0.0-rc.1` is accepted by a host offering `2.0.0` under `backward`.

`@agentix-e/db-node/extension` applies this before an extension is evaluated, and
refuses with `E_EXTENSION_CONTRACT_MISMATCH`; see that page for the load order.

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
code declares the contract it implements in its manifest under the neutral `stack` block
(reading `stack.contract` first and the legacy `novadb` alias only as a fallback), with a semver version, a
closed compatibility level, an owner that must be the declaring package, a scope
(`process` or `shared`), and an id that is a **name**: an id carrying `@version` is a
second copy of `contractVersion`, and every `backward`/`forward` pair would then read
as two different contracts.

Read them together with the store's `scope` and the boot warnings: the repository's
rule is that a claim which holds in one process cannot be printed as though it held in
a cluster, and a claim that cannot be checked cannot be printed as compatibility.

## `contractIdentity(decl)` and `offerIdentity(offer)`

Two strings, one comparison each, and both live here because rule 13 refuses a second
owner of "are these the same contract".

`contractIdentity` covers the four fields a declaration is decided on — id, version,
compatibility level, scope. The owner and the capability list are _description_: two
packages agreeing on those four are serving one agreement even if they list different
capabilities, and a catalog that treated them as a conflict would report a disagreement
the deployment does not have.

`offerIdentity` covers three, because an offer has no scope: scope is what a declaration
promises a _registry_, and comparing two hosts' offers is a question about the agreement,
not about what they intend to share.

## `compareImplIds(left, right)`

The total order over implementation ids: `-1`, `0`, or `1`.

Published because rule 13 makes this module the single owner of every comparison a
decision stands on, and because a consumer that prints a page of implementations has to
order them the way the decision did. It is also the one comparison the `sort` that
consumes it cannot check for you: V8 never asks whether a later element is greater, so a
comparator that answered `0` for `left > right` would sort every arrangement these
suites contain and still be wrong for a caller that compares two ids directly. That is
why the three answers are asserted in `IT-249` rather than only measured through
`adjudicate` — the mutation gate reported the positive branch as untested until they
were.

## `duplicateImplIds(candidates)`

The ids that appear more than once, in first-seen order.

A decision selects an id, so a set with two rows under one id has no answer anybody can
name afterwards. This matters only when the id was _needed_: `adjudicate` refuses with
`E_DUPLICATE_IMPL_ID` when the tied group at the top shares an id, and selects normally
when a numeric key already separated the winner. The distinction is deliberate — most
registrations are never named, and refusing a ranked pair because both defaulted to the
token's name would punish the common case.

## `foreignContractEpochs(candidates, hostEpoch)`

The epochs in a candidate set that the host does not serve, in first-seen order.

This exists so a refusal message can name only the numbers an operator has to act on.
Repeating the host's own epoch among them reads as though the host were part of the
problem, and the next action — remove or upgrade the foreign candidate — is about the
other numbers only. It lives here because it is a comparison of `contractEpoch`, and
rule 13 refuses a second owner of that comparison.

## `ContractCatalog`

What the deployment declared, what it registered, and which extensions it accepted or
refused — the state behind `/control/contracts` and `/control/extensions`.

```ts
import { ContractCatalog } from '@agentix-e/db-node/contract';

const catalog = new ContractCatalog();
catalog.declare(declaration, { packageName: '@agentix-e/db-node', manifestPath: '/app/node_modules/...' });
catalog.implement('db-node.host', {
  token: 'health.probe',
  implId: 'health.engine-a',
  contractVersion: '2.0.0',
  engineType: 'engine-a',
  effectivePriority: 5,
  prioritySource: 'host-policy',
  selected: true,
});
```

Three behaviours are worth knowing before reading the code:

- **No clock.** Entries carry an ordinal the catalog assigns, not a timestamp. Two hosts
  describing one deployment must produce the same bytes, and a clock is the one field
  that always differs.
- **A conflict is a row, not an exception.** A second declaration of one id at another
  version returns `'conflict'` and records an `E_CONTRACT_DECLARATION_CONFLICT` warning
  naming both; the first declaration keeps its place. Throwing would hide the second, and
  the second is the finding.
- **An implementation without a declaration is visible.** `describe()` answers an entry
  with null declaration fields rather than `null`, because a registration claiming a
  contract nobody declared is the most useful row the table can print.

## `DecisionTrace`

The last N decisions, bounded, with what it dropped.

`recent(limit)` answers newest first — the direction an operator reads a log. `since(cursor,
limit)` answers oldest first, because paging backwards through a log reverses the narrative
and loses the ordering the trace exists to preserve. `get(decisionId)` resolves the sixteen
hex characters a support ticket quotes back into the decision that produced them.

`dropped` is the number of decisions that fell out of the buffer, so a reader can tell "that
decision is older than this buffer" from "no such decision" — two answers an operator acts
on differently. `DEFAULT_TRACE_CAPACITY` is 128; `MAX_TRACE_PAGE` is 500, so one request
cannot ask a node to render everything it remembers.

# Ordered decisions

**A row is not a decision.** A last-writer-wins register answers "which of these two writes is the value".
A budget asks "may this write happen at all", and the two questions have different answers. Three members
that each read `0`, each compute `60` and each write `60` have written **one** row: the register converges,
nothing reports a conflict, and the deployment has authorised **180**.

This package ships the missing half: an `IDecisionLog` whose ordering authority is the Raft log the cluster
already replicates.

```ts
import { RaftDecisionLog, raftGroupPort, withDecisions, EngineBackedReplica } from '@agentix-e/db-cluster';

// 1. Put the register in front of the engine's replica.
const { replica, register } = withDecisions(new EngineBackedReplica({ shardId: 1, engine }));

// 2. Build the group over it, as usual.
const group = new RaftGroup({/* … */}, replica /*, … */);

// 3. Hand the extension host a log that orders decisions.
const log = new RaftDecisionLog({ port: raftGroupPort(group), register });
```

The extension layer then takes `storePolicy: 'require-decisions'` and calls `decide`. Nothing about the
engine changes: the decision is an entry, and the entry never reaches the engine.

---

## The two halves

| Half        | Class                                  | Responsibility                                                                             |
| ----------- | -------------------------------------- | ------------------------------------------------------------------------------------------ |
| Apply side  | `DecisionRegister` / `DecisionReplica` | Compute the answer for every committed decision entry, on every replica, deterministically |
| Client side | `RaftDecisionLog`                      | Turn a decision into an entry; read the answer back once this member has applied it        |

`withDecisions(replica)` returns both, which is deliberate: a register wired into a log that no replica feeds
would accept decisions and never answer them, and there is no reason to make that arrangement expressible.

## What travels in the log

A decision is one log entry carrying an envelope:

```json
{ "__dbDecision": 1, "id": "<uuid>", "op": "cas", "key": "quota:api", "expectPresent": false, "next": { "held": 60 } }
```

- `op` is `cas` or `read`.
- `expectPresent` is explicit because JSON cannot tell an absent expectation from an expectation of `null`,
  and a first decision compared against `null` is a different decision.
- `id` is the proposer's, so an answer can be attributed to the call that asked for it rather than to a key.

`encodeDecision` / `decodeDecision` / `decisionPayload` are exported for hosts that build or inspect entries
themselves. `canonical` and `sameValue` are the equality the comparison uses: object key order is not part of
a value, and a comparison that treated it as part of one would refuse a write that matches.

## Reads cost a write, and why

`read` is an entry as well. Answering from the local applied value would be cheaper and wrong: a follower's
copy is behind by entries it has not applied, which is the same defect with better latency. `RaftAdapter`
exposes no ReadIndex round trip today, so a barrier entry is the correct answer that is available. A
deployment that needs a free read path needs that round trip wired first; this is stated here rather than
left to a latency graph.

## A member that cannot order says so

`RaftDecisionLog` throws `DecisionNotOrderedByMemberError` (code `NOT_ORDERED`, i.e. `E_NOT_ORDERED`) from a member
that is not the leader, naming the leader it knows of. It never invents a local order: a local order is the
defect this module exists to prevent, spelled with more confidence. Route decisions to the leader, or retry
there.

A losing comparison is **not** an error. `compareAndSet` returns `{ applied: false, value }`, where `value` is
what the log ordered — the caller looks at it and decides again.

## Snapshots

The register is a function of the log, and Raft is allowed to truncate the log. A register that did not travel
with the engine's snapshot would come back empty after a restore, and the next first decision on a key would
compare against absence and grant a budget that had already been spent.

`DecisionReplica.snapshot()` therefore frames the register in front of the engine's bytes (`frameDecisions`),
and `restore()` reads it back (`unframeDecisions`). A snapshot written before this layer existed restores as
engine state only, so adopting the feature does not cost a deployment its data.

## Hosts that drive the adapter directly

A host that owns one shard and no group hands in four functions instead:

```ts
import {
  DecisionRegister,
  RaftDecisionLog,
  raftAdapterPort,
  frameDecisions,
  unframeDecisions,
} from '@agentix-e/db-cluster';

const register = new DecisionRegister();
const log = new RaftDecisionLog({ port: raftAdapterPort(adapter), register });

await adapter.init(async (data, index, term) => {
  // The apply handler is handed the proposed JSON; `absorbProposed` unwraps it and
  // answers whether the entry was a decision (and therefore not the engine's).
  if (register.absorbProposed(data, index ?? 0)) return;
  await engine.apply(data);
}, transport);
```

Snapshot handlers must carry the register the same way (`frameDecisions(register.encode(), engineBytes)`), and
the applied-index check the adapter performs at startup must report the higher of the engine's position and
`register.state().appliedIndex` — a decision consumes an index the engine never sees, and a node that reports
only the engine's would refuse itself at boot.

## Types

| Export                                                                                                        | What it is                                                                                          |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `DecisionRegister`                                                                                            | The replicated register: `absorb`, `absorbProposed`, `expect`, `value`, `state`, `encode`, `decode` |
| `DecisionReplica`                                                                                             | `IShardReplica` decorator: consumes decisions, frames snapshots, reports the combined watermark     |
| `RaftDecisionLog`                                                                                             | `IDecisionLog` over a `DecisionReplicationPort`                                                     |
| `DecisionReplicationPort`                                                                                     | `proposeAt`, `waitForApplied`, `isLeader`, `leaderId`                                               |
| `DecisionProposal`                                                                                            | One decision as the consensus layer receives it                                                     |
| `DecisionNotOrderedByMemberError` / `NOT_ORDERED`                                                                     | The refusal, and its code                                                                           |
| `DecisionTimeoutError`                                                                                        | The entry committed and this member never applied it                                                |
| `DEFAULT_DECISION_TIMEOUT_MS`                                                                                 | Five seconds: the apply deadline, not a consensus timeout                                           |
| `DecisionCommand`, `DecisionOperation`, `DecisionDecodeFailure`                                               | The envelope, its operations and its refusals                                                       |
| `DECISION_MARKER`, `DECISION_VERSION`, `DECISION_ENTRY_TYPE`                                                  | The wire constants                                                                                  |
| `DecisionEntryView`, `DecisionRegisterState`, `PendingDecision`, `DecisionSnapshot`, `RaftDecisionLogOptions` | Supporting types                                                                                    |
| `encodeDecision` / `decodeDecision` / `decisionPayload` / `canonical` / `sameValue`                           | The format, and the equality it is decided with                                                     |
| `frameDecisions` / `unframeDecisions`                                                                         | The snapshot frame                                                                                  |
| `withDecisions` / `raftGroupPort` / `raftAdapterPort`                                                         | Wiring                                                                                              |

# Query routing and schema federation

Two concerns that look like one: *where does this query go* and *do all the shards
agree on what the schema is*. They are separate classes because a query can be
routed perfectly across shards whose schemas disagree, and that is exactly the case
that must be visible rather than hidden.

```ts
import { FederatedQueryRouter } from "@agentix-e/db-federation/query";
import { SchemaFederator } from "@agentix-e/db-federation/schema";
```

## `FederatedQueryRouter`

```ts
const router = new FederatedQueryRouter();
router.registerNode({
  id: "eu-1",
  host: "eu-1.internal",
  port: 5432,
  role: "primary",
  health: "healthy",
  shardIds: ["shard-a"],
  weight: 1,
  capabilities: ["read", "write"],
  region: "eu",
});
router.setRoutingPolicy({ strategy: "cost_based", skipUnhealthy: true, maxRetries: 2 });

const plan = router.planQuery({
  id: "q-1",
  sql: "SELECT * FROM orders WHERE id = $1",
  intent: "read",
  consistency: "read_your_writes",
  targetShards: ["shard-a"],
  params: { id: 42 },
  timeoutMs: 2_000,
});

const result = await router.executePlan(plan, executor);
```

| Member | Contract |
|---|---|
| `registerNode(node)` / `deregisterNode(id)` | The node inventory: `id`, `host`, `port`, `role`, `health`, `shardIds`, `weight`, `capabilities`, `region`, optional `load` |
| `updateNodeLoad(id, load)` / `updateNodeHealth(id, health)` | What the strategies decide from |
| `setRoutingPolicy(policy)` | Partial. The current policy is merged with what you pass |
| `planQuery(query)` | Assignments without executing. `strategy` and `estimatedCost` are recorded on the plan, which is what makes a routing decision explainable after the fact |
| `executeQuery(query, executor)` | Plans and runs |
| `executePlan(plan, executor)` | Runs a plan you already have — the path a retry takes, so a retry does not re-plan onto the same failing node |
| `mergeResults(results)` | Combine per-node results into one `FederatedResult` |
| `getFailoverHistory()` | Every node that was skipped or failed over, with the reason |
| `computeNodeScore(node, threshold?)` | The score a strategy ranks by. Exposed so a routing decision can be reproduced without executing anything |

### Strategies

`round_robin`, `least_connections`, `weighted`, `geo_affinity`, `cost_based`,
`leader_only`.

`consistency` decides how much the plan may spread: `strong` restricts writes to a
leader, `read_your_writes` requires the assignment that can see the caller's last
write, `eventual` may go anywhere healthy. `skipUnhealthy` and `geoAffinity` in the
`RoutingPolicy` narrow the candidate set before the strategy ranks it.

`bounded_stale` is the fourth level and the only one that is a *bound* rather than a
rule. It takes `maxStaleMs`, and a replica serves it only when the closed timestamp
that node reports is at or after `now - maxStaleMs`; the verdict states that instant as
`requiredTs`, so a refusal can say what the read had to beat. The signal itself comes
from the host through `setFollowerReadGate()` — the router knows no consensus internals
— while the arithmetic is the router's, and it is the arithmetic `FollowerReadBarrier`
performs in the cluster package, which is what the cross-check between the two holds
still. The level is in time on purpose: a session `minLsn` is a position in a log, and
a log position cannot be compared with a clock (IT-288). A query that asks for the level
without a duration is refused by name rather than served from whatever replica happens
to be closest.

A refusal states one `reason` and a `detail` naming every blocked node. When the nodes
disagree — one behind its bound, one that has never reported — the reason is the one **most**
blocked nodes gave, ties broken by the reason's own name. It used to be the first blocked
node's, in registration order, so the same query over the same facts read
`E_NO_CLOSED_TS` on one run and `E_STALE_BOUND_EXCEEDED` on the next, depending on which
member the election had made leader. A vote needs no severity table to keep in step with the
reason union, and `detail` still carries every node's comparison (IT-298).

### Where the closed timestamp comes from

The gate is a synchronous callback and the fact arrives from a socket, so the package
ships the seam that holds the two apart: `ClosedTimestampLedger`. A host fills it with
`observe()` — or with one round of `refresh()` over its own transport — and registers
`ledger.gate` with the router:

```ts
const ledger = new ClosedTimestampLedger();
router.setFollowerReadGate(ledger.gate);

// The parse is the package's; the socket is the host's.
const reader = controlTimestampReader(
  {
    status: async (member) => {
      const response = await fetch(`https://${member}:9600/control/status`);
      return response.json();
    },
  },
  { groupId: '7' },
);

// One round, on a cadence the deployment already keeps for its health checks.
await ledger.refresh(['east', 'west'], reader);
```

`ClosedTimestampReader` is the port: `(nodeId) => Promise<ClosedTimestampFact | null>`.
`null` means *the node answered and can prove nothing* — a follower that has never heard
from its leader — and is reported as `missing`, never as a failure. A rejection is reported
as `failed`, node by node, with the error's own `code` when it carried one, so one
unreachable member cannot discard the facts the others delivered. A fact whose instant was
ahead of the clock it arrived on is reported as `clamped`, with the instant stated and the
instant used: the node is `observed` as well, because the two entries answer different
questions — whether the member is usable, and whether its clock was right.

`observe()` answers with an `ObserveResult`: `stored`, `not-newer` (carrying the instant
the ledger holds), or `malformed` (carrying the field and the reason). A round reports the
third as `rejected`, apart from `observed` and from `failed`: the node answered and the
answer was not a fact, and counting it as an observation would report a healthy cadence
over a ledger that cannot serve one read.

`observe()` keeps the largest `closedTs` each node has ever reported and never expires it.
That is sound rather than convenient: a closed timestamp is monotonic, because the claim
is about what is already applied and applying only moves forward, so a fact observed at
`T` is still true at `T' > T`. What an old fact cannot do is *prove a tighter bound*: the
required instant is computed from the query's clock, so as wall time advances the same fact
proves less and the read refuses. The failure mode is a refusal, never a stale answer
presented as a fresh one. A malformed fact (`NaN`, a negative margin, a non-integer index)
is refused quietly, because one broken reporter must not cost the good ones.

That sentence rests on one comparison, and it was false without it: `closedTs` is stated on
the *member's* clock and `observedAt` is this process's clock at arrival, so an instant from
the future — a VM resumed from a suspend, an NTP step forward, a leader's own `now` with a
margin of 0 on a clock that runs fast — is ahead of `now - maxStaleMs` for the whole skew and
for `maxStaleMs` after it. `observe()` therefore caps `closedTs` at `observedAt`: the newest
instant a fact can defend on our clock is the moment it got here. The cap is not a rejection —
a member whose clock runs ahead still states something true, and refusing it would need a
tolerance no reader can choose — and the round reports it as `clamped`, with both instants,
so a wrong clock is visible instead of being mistaken for a member that is merely behind. It
also ends the residue: a capped instant is never ahead of the clock it was held at, so it
ages out like any other proof and the node's next honest report moves past it. Issue #11
measured the failure this closes: a `bounded_stale` read served from a member that had been
dead for 1.6 s, because its clock was three seconds ahead.

What the ledger does not do: it does not poll, schedule or own a timer. Cadence and
transport are the host's, and `refresh()` is one round of that decision.

### The reader the middleware ships

`controlTimestampReader(port, options?)` is a `ClosedTimestampReader` over any member that
publishes the control contract — `groups[].closedTimestamp` on `GET /control/status`. The
port is one question, `status(member): Promise<unknown>`, because addresses, TLS,
authentication and retry are deployment facts; everything after the bytes is decided once,
here, instead of once per host:

```ts
const reader = controlTimestampReader(
  { status: (member) => fetch(`https://${member}:9600/control/status`).then((r) => r.json()) },
  { groupId: '7' }, // the group that answers for this member
);
```

| Answer | When |
|---|---|
| a `ClosedTimestampFact` | the page carries a row for the group, and the row carries a proof |
| `null` | the member answered about itself and has no row for the group, or the row has no `closedTimestamp` |
| a thrown `ControlTimestampRefusal` | the document is not a status page (`E_CONTROL_PAGE_UNRECOGNIZED`), or the page carries several groups and no `groupId` was configured (`E_GROUP_AMBIGUOUS`) |

The third row is the decision worth stating. A page that is not a status document is a
*refusal*, not `null`: read as "nothing to prove", a wrong URL or a proxy's error page
becomes a member that looks merely behind, and the read is refused for staleness for ever
with nothing in the report pointing at the actual fault. Ambiguity is refused for the same
reason in the other direction — picking `groups[0]` would report one shard's freshness as
another's, which is wrong only for the queries nobody watches.

`observedAt` is stamped from this process's clock when the document arrives, never from the
page's own `observedAt`: the age a router can act on is its own age for the evidence, and
the member's instant is already inside `closedTs` minus `marginMs`. The numbers are passed
through unchecked — `ClosedTimestampLedger` owns the shape of a fact and reports the field
that is not one — so there is one definition of a fact rather than two. `MemberStatusPort`,
`ControlTimestampReaderOptions`, `ControlTimestampRefusalCode` and the
`ControlTimestampRefusal` class are the exported surface; `now` exists so a test can age a
fact without waiting.

### The cadence, as a handle

`ClosedTimestampPoller` is that loop, with the handle. It reads one round at `start()`
and then one per interval:

```ts
const poller = ClosedTimestampPoller.start({
  ledger,
  nodes: () => membership.replicas(), // asked every round: members move
  reader: readClosedTimestamp, // the host's transport, in the host's terms
  intervalMs: 2_000,
  onRound: (report) => metrics.count('stale_witness.observed', report.observed.length),
});

await poller.stop(); // clears the timer, then waits for the round in flight
```

The first round runs at start rather than one interval later, because a level that is
refused for the first interval after every restart is a level a restart can take away. A
tick that finds a round still in flight is counted as `skipped` instead of stacking a read,
so a cadence faster than the deployment can answer shows up as a number rather than as a
queue: `rounds`, `skipped` and `roundFailures` are the three counters an operator needs. A
reader that rejects costs one node in that round's report; a `nodes()` that throws costs one
round; an `onRound` that throws — or returns a promise that rejects — does not stop the
timer, because a monitoring outage must not become a correctness outage, and the callback is
invited to do I/O, so `async` is the shape it is written in. The interval is `unref`'d — a
library that holds an interval must not keep a host alive — and `stop()` is idempotent and
resolves only after the round in flight, because closing sockets on a synchronous stop would
turn a shutdown into a reported transport failure.

A stopped cadence does not retract what it learned: the facts stay, and a fact is a
promise about the past, so the reads it still proves keep being served and the ones it no
longer proves are refused by their age.

Cadence and transport remain the host's: the poller knows a node id, a reader and a
membership function, and nothing about what stands behind them. `refresh()` is still there
for a host that already runs a cadence of its own.

### Execute through a callback

`NodeExecutor` is the seam; this package never opens a connection. The router
decides, the executor runs, and a deployment that already has a pool passes a
function that uses it.

## `SchemaFederator`

```ts
const federator = new SchemaFederator();
federator.registerShard(await federator.captureSnapshot("shard-a"));

// The federator is engine-agnostic: it plans repairs but never runs DDL. Supply
// the one callback that applies a plan against your own database engine / cluster.
federator.setRepairExecutor(async (repair, drift) => {
  await myEngine.apply(repair, drift); // your engine-specific implementation
});

const drifts = await federator.detectAllDrifts();
for (const drift of drifts) {
  const repair = federator.planRepair(drift);
  await federator.executeRepair(repair);
}
```

`SchemaRepairExecutor` is the callback type: `(repair: DriftRepair, drift: SchemaDrift) => Promise<void>`.

| Member | Contract |
|---|---|
| `captureSnapshot(shardId)` / `registerShard(snapshot)` / `getSnapshot(id)` | The schema inventory, with a checksum per snapshot |
| `compareShards(a, b)` | Drift between two shards, from the recorded snapshots |
| `compareAgainstReference(shardId)` | Drift against the configured reference — the mode a nightly check uses |
| `detectAllDrifts()` | Every shard against the reference |
| `getDrift(id)` / `getActiveDrifts()` / `getDriftsForShard(id)` / `getDriftHistory()` | Read views. `getActiveDrifts` excludes resolved entries |
| `planRepair(drift)` | The repair a drift calls for, without performing it |
| `setRepairExecutor(executor)` | Install the engine-agnostic `SchemaRepairExecutor` that performs engine-backed repairs. Required for migration/resync actions; without one those repairs fail explicitly instead of reporting an unperformed success |
| `executeRepair(repair)` | Perform it and return the outcome. Actions needing real engine work fail with an error when no executor is installed; bookkeeping-only actions (`mark_resolved`, `force_version`) succeed without one |
| `autoRepair()` | Plan and execute for every repairable drift. Returns the ones it attempted |
| `resolveManually(driftId, resolution)` | Mark a drift resolved with a reason, when the repair is a decision rather than an action |
| `startCoordinatedMigration(plan, mode?, verify?)` | Roll a migration across shards as one operation |

### Drift types

`version_mismatch`, `missing_migration`, `extra_migration`, `checksum_divergence`,
`order_divergence`, `migration_state_mismatch`, each with a severity of `info`,
`warning` or `critical`.

The distinction that matters: `version_mismatch` is *two shards at different
versions*; `checksum_divergence` is *two shards at the same version with different
content*. The second one is the dangerous one, because every version-based check
says the shards agree.

### Repair actions

`apply`, `rollback`, `reorder`, `resync`, `mark_resolved`, `force_version`.

`mark_resolved` exists because not every drift is a defect — a shard intentionally
ahead of the fleet is a drift with a reason. Recording the reason is the difference
between an exception list and an unread report.

### Coordinated migration

`startCoordinatedMigration(plan, mode, verify)` rolls a `MigrationPlan` out in one
of four `CoordinationMode`s — `all`, `canary`, `batched`, `manual` — capturing a
pre-apply snapshot, verifying after each step, and rolling back automatically when
verification fails. `CoordinationState` reports where it is; `verify: false` is for
the case where the migration is not verifiable and a human is watching.

## Reference strategies

`primary`, `majority`, `latest`, `canonical`: which shard the others are compared
against. `majority` is the default a fleet wants — comparing everything to a
hand-picked shard makes that shard's drift the definition of correct.

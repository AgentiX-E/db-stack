# @agentix-e/db-node/control

**A privileged control surface: fifty-three declared endpoints, one derived OpenAPI document, and an HTTP listener with mutual TLS — with no dependency beyond Node itself.**

The control plane is how an operator drives a running node: drain a face, inspect a
group, take a checkpoint, read the metric exposition, ask what the build depends on.
It is deliberately separate from the data face — different listener, different
codec, no shared quota — and it holds no engine handle: every effect arrives
through a handler the host injects.

---

## Features

- **A contract, not a server sketch** — `CONTROL_ROUTES` declares all 53 endpoints
  with method, path, idempotency, scope and response fields. Routing, documentation
  and the OpenAPI document are generated from it, so they cannot drift.
- **Fail-closed by construction** — a missing authorization port, a missing handler,
  a request that is not JSON: each is a named problem document, never a silent 200.
- **Fifty handlers, one per port** — `buildControlHandlers` turns the host's
  callbacks into endpoint implementations. An endpoint whose callback is absent
  refuses by naming it (`faces.drain`), so a half-wired node cannot look complete.
- **mTLS, verified against a CA** — a client without a certificate does not complete
  the handshake; the subject common name reaches the authorizer.
- **Problem documents** — every refusal is RFC 9457 `application/problem+json` with a
  stable `code` a client can branch on.
- **Prometheus exposition** — `/control/metrics` renders the metrics registry in
  `text/plain; version=0.0.4`.
- **Zero new dependencies** — `node:http`, `node:https` and `node:tls`.

---

## Installation

```bash
npm install @agentix-e/db-node
```

---

## Quick start

```typescript
import { ControlServer } from '@agentix-e/db-node/control';

const server = new ControlServer({
  port: 9_441,
  // Who holds which scope. Absent means nobody holds any, and every endpoint
  // refuses with E_CAPABILITY_GAP rather than assuming trust.
  authorize: (peer) => (peer.authenticated ? ['read'] : []),
  handlers: {
    'C-02': () => ({ body: { faces: [], groups: [] } }),
  },
});

const port = await server.start();
console.log(`control plane listening on ${port}`);
await server.stop();
```

`port: 0` binds an ephemeral port; `start()` returns the one actually bound.

A host that has the capabilities supplies them instead of handlers:

```typescript
import { ControlServer, auditStorePort, configWatcherPort } from '@agentix-e/db-node/control';

const server = new ControlServer({
  port: 9_441,
  authorize: () => ['read', 'admin'],
  capabilities: {
    config: configWatcherPort(watcher),
    audit: auditStorePort(auditStore),
    cluster: {
      groups: () => manager.listGroups(),
      leader: (groupId) => manager.leaderOf(groupId),
      // every other member left out: those endpoints refuse by name
    },
  },
});
```

---

## The contract

### `CONTROL_ROUTES`

The whole surface as data. Each row carries a stable identifier (`C-01` … `C-53`),
a method, a path, whether replaying it can produce a second effect, the scope it
requires, a one-line summary and the fields its response guarantees.

| #    | Method | Path                                                 | Idempotent | Scope | Response                                                                                                                                                           |
| ---- | ------ | ---------------------------------------------------- | :--------: | :---: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C-01 | GET    | `/control/health`                                    |    yes     | read  | alive, pid, role, uptimeMs, modules                                                                                                                                |
| C-02 | GET    | `/control/status`                                    |    yes     | read  | faces[], groups[], federation, queue, positions, groups[].closedTimestamp                                                                                          |
| C-03 | GET    | `/control/config`                                    |    yes     | read  | config tree                                                                                                                                                        |
| C-04 | PUT    | `/control/config`                                    |    yes     | admin | applied, rejected[], restartRequired[]                                                                                                                             |
| C-05 | GET    | `/control/config/schema`                             |    yes     | read  | JSON Schema document                                                                                                                                               |
| C-06 | GET    | `/control/faces`                                     |    yes     | read  | faceId, codec, port, pid, stateKeys, currentPort, redirects                                                                                                        |
| C-07 | GET    | `/control/faces/{faceId}`                            |    yes     | read  | maxObservedInFlight, queueDepth, upstreamErrors                                                                                                                    |
| C-08 | POST   | `/control/faces/{faceId}/drain`                      |    yes     | admin | drained, inFlight, queueDepth                                                                                                                                      |
| C-09 | POST   | `/control/faces/{faceId}/restart`                    |   **no**   | admin | oldPid, newPid, port                                                                                                                                               |
| C-10 | POST   | `/control/faces/{faceId}/reload`                     |    yes     | admin | applied                                                                                                                                                            |
| C-11 | GET    | `/control/cluster/groups`                            |    yes     | read  | groupId, replicas, leaderId, term, commitIndex                                                                                                                     |
| C-12 | GET    | `/control/cluster/groups/{groupId}`                  |    yes     | read  | group detail, replica progress[] (null where unobservable), applyFailure (null when nothing was refused)                                                           |
| C-13 | GET    | `/control/cluster/groups/{groupId}/leader`           |    yes     | read  | leaderId, leaderPort, term, partitioned (null when unobservable)                                                                                                   |
| C-14 | GET    | `/control/cluster/replicas`                          |    yes     | read  | groupId, nodeId, pid, role, term, appliedIndex, restore                                                                                                            |
| C-15 | POST   | `/control/cluster/checkpoint`                        |    yes     | admin | taken, appliedIndex, term, bytes, boundaryGroupId                                                                                                                  |
| C-16 | GET    | `/control/cluster/positions`                         |    yes     | read  | groupId -> lsn map                                                                                                                                                 |
| C-17 | POST   | `/control/cluster/partitions`                        |    yes     | admin | partitionId, applied, detail                                                                                                                                       |
| C-18 | DELETE | `/control/cluster/partitions/{partitionId}`          |    yes     | admin | removed                                                                                                                                                            |
| C-19 | POST   | `/control/cluster/verify/linearizability`            |    yes     | admin | linearizable (null when undecided), fuzzyValid, negativeCase, detail                                                                                               |
| C-20 | POST   | `/control/cluster/verify/snapshot`                   |    yes     | admin | version, corruptRejected, detail                                                                                                                                   |
| C-21 | POST   | `/control/cluster/verify/burst`                      |   **no**   | admin | failed, maxObservedInFlight, distinctIndices                                                                                                                       |
| C-22 | POST   | `/control/cluster/verify/persistence`                |   **no**   | admin | perCommitCompleted, checkpointCompleted, elapsedMs                                                                                                                 |
| C-23 | GET    | `/control/federation/status`                         |    yes     | read  | node, dc, lsn, selfRoot, counters, peers[], outbox                                                                                                                 |
| C-24 | GET    | `/control/federation/positions`                      |    yes     | read  | peerId, root, entries, heardAt, backlog, oldestBacklogAgeMs                                                                                                        |
| C-25 | POST   | `/control/federation/sweep`                          |   **no**   | admin | swept, peersAsked, answered, bucketsPushed, entriesPushed, elapsedMs                                                                                               |
| C-26 | POST   | `/control/federation/verify/convergence`             |    yes     | admin | leftRoot, rightRoot, comparedKeys, divergedBuckets, divergedKeys, agreed                                                                                           |
| C-27 | GET    | `/control/errors`                                    |    yes     | read  | code, meaning, retryable                                                                                                                                           |
| C-28 | GET    | `/control/metrics`                                   |    yes     | read  | text/plain; version=0.0.4                                                                                                                                          |
| C-29 | GET    | `/control/audit/events`                              |    yes     | audit | events[], nextCursor                                                                                                                                               |
| C-30 | GET    | `/control/policies/views`                            |    yes     | read  | viewId, columns, policy                                                                                                                                            |
| C-31 | PUT    | `/control/policies/views/{viewId}`                   |    yes     | admin | applied                                                                                                                                                            |
| C-32 | GET    | `/control/quotas`                                    |    yes     | read  | scope -> limits                                                                                                                                                    |
| C-33 | PUT    | `/control/quotas/{scope}`                            |    yes     | admin | applied                                                                                                                                                            |
| C-34 | POST   | `/control/verify/experiments`                        |   **no**   | admin | runId                                                                                                                                                              |
| C-35 | GET    | `/control/verify/experiments/{runId}`                |    yes     | read  | status, assertions, passed, failed, allGreen, metrics                                                                                                              |
| C-36 | GET    | `/control/dependencies`                              |    yes     | read  | name, kind, required, purpose                                                                                                                                      |
| C-37 | GET    | `/control/contracts`                                 |    yes     | read  | contractId, contractVersion, compatibilityLevel, scope, ownedBy, declaredBy, implementations                                                                       |
| C-38 | GET    | `/control/extensions`                                |    yes     | read  | extensionId, version, contractId, contractVersion, verdict, reason                                                                                                 |
| C-39 | GET    | `/control/implementations`                           |    yes     | read  | token, implId, contractVersion, engineType, effectivePriority, prioritySource                                                                                      |
| C-40 | GET    | `/control/decisions`                                 |    yes     | read  | decisions[], nextCursor, dropped                                                                                                                                   |
| C-41 | GET    | `/control/usage`                                     |    yes     | read  | token, lookups, missing, refusals, lastReason, lastDecisionId                                                                                                      |
| C-42 | GET    | `/control/warnings`                                  |    yes     | read  | code, subject, detail                                                                                                                                              |
| C-43 | GET    | `/control/tenants`                                   |    yes     | read  | tenantId, status, attributes, metrics, resourceCount                                                                                                               |
| C-44 | GET    | `/control/tenants/{tenantId}`                        |    yes     | read  | tenantId, status, attributes, metrics, resources[] (resourceId, type, status, attributes, metrics)                                                                 |
| C-45 | GET    | `/control/tenants/{tenantId}/resources`              |    yes     | read  | resourceId, type, status, attributes, metrics                                                                                                                      |
| C-46 | GET    | `/control/tenants/{tenantId}/resources/{resourceId}` |    yes     | read  | resourceId, type, status, attributes, metrics                                                                                                                      |
| C-47 | POST   | `/control/extensions/{slotId}/upgrade`               |    yes     | admin | slotId, fromVersion, toVersion, loaded, retired, phase, pendingVersion, reason                                                                                     |
| C-48 | POST   | `/control/extensions/{slotId}/rollback`              |    yes     | admin | slotId, rolledBack, fromVersion, toVersion, reason                                                                                                                 |
| C-49 | POST   | `/control/upgrades`                                  |   **no**   | admin | planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events |
| C-50 | GET    | `/control/upgrades/{planId}`                         |    yes     | read  | planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events |
| C-51 | POST   | `/control/upgrades/{planId}/pause`                   |    yes     | admin | planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events |
| C-52 | POST   | `/control/upgrades/{planId}/resume`                  |    yes     | admin | planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events |
| C-53 | POST   | `/control/upgrades/{planId}/rollback`                |    yes     | admin | planId, phase, totalNodes, upgradedNodes, failedNodes, rolledBackNodes, totalBatches, completedBatches, startedAt, completedAt, durationMs, error, batches, events |

**Totals:** 53 endpoints — 47 idempotent, 6 not (`C-09`, `C-21`, `C-22`, `C-25`,
`C-34`, `C-49`); 30 `read`, 22 `admin`, 1 `audit`. Every mutating method requires `admin`,
so the scope column cannot be decoration.

> Idempotency is a promise about _effects_, not about HTTP verbs. `POST` is
> idempotent where replaying it cannot produce a second effect (drain, checkpoint,
> partition injection). The four that are not are marked so a caller keys them itself.

### `countControlRoutes`

Tallies the table by `method`, `scope` or `idempotent` — the numbers quoted above
are this function's output, which is why they cannot drift.

### `pathParametersOf`

Returns the `{placeholders}` of one route in order of appearance.

### `buildControlOpenApi`

Generates an OpenAPI 3.1 document from `CONTROL_ROUTES`: one operation per endpoint,
`operationId` equal to the identifier, `x-idempotent` and `x-scope` carrying the
table's promises, a required path parameter for every placeholder, and a shared
`Problem` schema referenced from the 400/401/403/404/409/501 responses.

```typescript
import { buildControlOpenApi } from '@agentix-e/db-node/control';

const document = buildControlOpenApi({ title: 'Node control', version: '2.0.0' });
console.log(Object.keys(document).includes('paths')); // true
```

### `renderControlApiMarkdown`

Renders the table above. The page you are reading is checked against the function's
output, so an endpoint added to the table cannot be missing here.

---

## The listener

### `ControlServer`

```typescript
import { ControlServer } from '@agentix-e/db-node/control';

const server = new ControlServer({
  port: 0,
  tls: { key: '<pem>', cert: '<pem>', ca: '<pem>' },
  authorize: (peer, route) => (peer.subject === 'operator' ? ['read', 'admin'] : []),
  metrics: () => ({ capturedAt: Date.now(), points: [] }),
  identity: { role: 'witness' },
});
```

- `start()` binds, resolves to the port, and refuses a second call.
- `stop()` closes the listener; calling it twice is a no-op.
- `port` and `listening` report the lifecycle without side effects.

Routing walks `CONTROL_ROUTES`. An unknown path is `404 E_UNKNOWN_ENDPOINT`; a known
path with the wrong method is `405 E_METHOD_NOT_ALLOWED` with an `Allow` header. A
route with no handler, or a listener with no `authorize` port, answers
`501 E_CAPABILITY_GAP` — never an empty 200.

Built-in handlers cover three endpoints without any host code: `C-01` health,
`C-28` metrics (when a `metrics` source is supplied) and `C-36` dependencies.`

`C-01`'s `modules` is the number of module names the host declared in
`identity.modules` — the modules it actually loaded. It is not the number of
endpoints installed: a node with one face and one group serves the same
fifty-three routes as an empty one, so a count of handlers answers a question
nobody asked.

`capabilities` installs `buildControlHandlers(ports)` — one handler for each of the
other fifty endpoints. A handler's explicit entry in `handlers` replaces the
generated one, which is how a deployment overrides a single endpoint without
re-implementing the rest.

### `ControlHandler` / `ControlRequestContext`

A handler receives the resolved route, its decoded path parameters, the parsed JSON
body (or `undefined`) and the peer identity, and returns `{ status?, body?,
contentType? }`. Throwing produces `500 E_HANDLER_FAILED` with the thrown message
in `detail`, so a failure is visible to the operator instead of dropping the socket.

The one exception is `PortRejectionError`: a port raises it to blame the caller's own
input, and the listener answers `400 E_PROTOCOL` instead. `PortConflictError` is its
sibling for a well-formed request that conflicts with state the node already holds —
a second rolling-upgrade plan while one is still running, or a second extension
upgrade for a slot still in flight — and the listener answers `409 E_CONFLICT`. See below.

---

## Problem documents

### `problem`

```typescript
import { problem } from '@agentix-e/db-node/control';

const refusal = problem('E_SCOPE_DENIED', 403, 'C-04 requires the "admin" scope', '/control/config');
console.log(refusal.code); // 'E_SCOPE_DENIED'
```

Codes: `E_UNKNOWN_ENDPOINT`, `E_METHOD_NOT_ALLOWED`, `E_SCOPE_DENIED`, `E_NOT_FOUND`,
`E_CAPABILITY_GAP`, `E_NOT_READY`, `E_PROTOCOL`, `E_CONFLICT`, `E_REQUEST_TOO_LARGE`,
`E_HANDLER_FAILED`.

`E_NOT_FOUND` (404) is distinct from an empty answer on purpose: a describe call for
a face, group, partition or experiment run that the node does not know is a 404
naming the identifier, never a 200 with `{}`.

### `isControlProblem`

A type guard for handlers and clients that forward a document unchanged.

---

## Metrics and dependencies

### `renderPrometheus`

```typescript
import { renderPrometheus } from '@agentix-e/db-node/control';

const text = renderPrometheus({
  capturedAt: Date.now(),
  points: [{ name: 'writes_total', type: 'counter', value: 7, labels: [{ key: 'group', value: 'g1' }], timestamp: 1 }],
});
console.log(text); // # TYPE writes_total counter\nwrites_total{group="g1"} 7
```

Families are sorted by name and samples by label set, so two scrapes of an unchanged
node are byte-identical. A histogram reports its aggregate as `_sum` with a comment
saying so, rather than inventing buckets it never measured.

### `manifestDependencies` / `describeManifest` / `DEPENDENCY_NOTES`

`/control/dependencies` lists what this build declares — not what it happens to
import. `describeManifest` is the pure reader; `manifestDependencies` applies it to
this package's own manifest; `DEPENDENCY_NOTES` is where each dependency's purpose is
written down. A declared dependency with no note is reported with `purpose: null`
instead of being omitted, which is how an unused dependency becomes visible.

---

## Protocol and routing layers

### `ControlOpProcessor`

Drives one opaque command through eleven named lifecycle states and four gates
(`token`, `barrier`, `conservation`, `coverage`), then a single commit point.
Idempotency is keyed by `opId` with a stable fingerprint of the command, so a
duplicate delivery collapses to one commit and one materialization.

### `CONTROL_STATES`

The eleven states in forward order; `rejected` is terminal.

### `ControlPlaneRouter`

Resolves a named endpoint, rejects impure payloads lexically, commits one log entry
through an injected port, then asks the host to execute the side effect. Reusing an
`opId` for a different endpoint is a named conflict that produces no new effects.

---

## Security notes

- With `tls`, the listener sets `requestCert: true` and `rejectUnauthorized: true`:
  a client without a certificate, or with one signed by another CA, fails the
  handshake and never reaches routing.
- `authorize` receives the verified peer and the resolved route, and returns the
  scopes held. Scope checks happen _before_ the body is read, so an unauthorized
  caller cannot consume the body budget. An `authorize` implementation that throws
  is answered as `500 E_HANDLER_FAILED` on that request — it runs under the same
  guard as the handler, because the listener is invoked with `void` and a rejection
  raised outside the guard would hang the caller and terminate the process under
  Node's default unhandled-rejection policy.
- Request bodies are limited to 1 MiB by default (`maxBodyBytes`); a larger body is
  refused with `413 E_REQUEST_TOO_LARGE` rather than truncated.

---

## Wiring a host

### `ControlHostPorts`

Fourteen ports, every member optional, every member a callback:

| Port          | Endpoints                | Callbacks                                                                                                                                                                    |
| ------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`      | C-02                     | `read`                                                                                                                                                                       |
| `config`      | C-03 C-04 C-05           | `read` `apply` `schema`                                                                                                                                                      |
| `faces`       | C-06 C-07 C-08 C-09 C-10 | `list` `describe` `drain` `restart` `reload`                                                                                                                                 |
| `cluster`     | C-11 … C-22              | `groups` `group` `leader` `replicas` `checkpoint` `positions` `injectPartition` `removePartition` `verifyLinearizability` `verifySnapshot` `verifyBurst` `verifyPersistence` |
| `federation`  | C-23 C-24 C-25 C-26      | `status` `positions` `sweep` `verifyConvergence`                                                                                                                             |
| `errors`      | C-27                     | `catalogue`                                                                                                                                                                  |
| `audit`       | C-29                     | `events`                                                                                                                                                                     |
| `policies`    | C-30 C-31                | `list` `put`                                                                                                                                                                 |
| `quotas`      | C-32 C-33                | `list` `put`                                                                                                                                                                 |
| `experiments` | C-34 C-35                | `start` `get`                                                                                                                                                                |
| `contracts`   | C-37 … C-42              | `contracts` `extensions` `implementations` `decisions` `usage` `warnings`                                                                                                    |
| `tenants`     | C-43 … C-46              | `list` `tenant` `resources` `resource`                                                                                                                                       |
| `extensions`  | C-47 C-48                | `upgrade` `rollback`                                                                                                                                                         |
| `upgrades`    | C-49 … C-53              | `start` `status` `pause` `resume` `rollback`                                                                                                                                 |

A port returns the _wire_ shape the endpoint promises — not a status code, not a
problem document — so a host can be exercised without a socket. Absence is checked
per member: `{ faces: { list } }` answers C-06 and refuses C-07 … C-10 with
`E_CAPABILITY_GAP` naming `faces.describe`, `faces.drain`, and so on.

`drain`, `restart` and `reload` answer `null` for a face this node does not own, and
the endpoint turns that into `404`. It is not `{ drained: false }`: that is a face
that ran out of its grace period with work still in progress, where waiting or
escalating is the right move, while an unknown name will never drain. The read
half already drew that line — C-07 answers `404` for an unknown face — and the
write half now agrees with it.

Adapters ship with the middleware:

- `clusterControlPort` in `@agentix-e/db-cluster/assemblers` answers all twelve
  cluster endpoints from a live `RaftGroupManager`, with `null` wherever a follower
  cannot prove a value. C-19 runs the linearizability checker on the caller's
  history, C-20 corrupts a snapshot envelope to prove the decoder refuses it,
  C-17/C-18 cut and restore a peer's link through the transport's `PeerFilter`, and
  C-21/C-22 drive a burst and a durability measurement through the host's write
  seam. Two seams decide what the port offers, and absence is the answer for both:
  no `partitions` means the transport has no sockets to cut (an in-process shared
  one), and no `writes` means the host cannot name the log position of an
  acknowledged write — in either case the control plane reports
  `E_CAPABILITY_GAP` rather than an endpoint that reports zeroes as findings.
  C-12 carries `applyFailure` beside the two positions it already reported. Raft stops
  a node whose engine throws on an entry, and the stop is correct — but
  `appliedIndex < commitIndex` looks identical whether the node is behind or has
  stopped, and only `applyFailure` says which. It is `null` when the group has
  accepted everything it was handed; a non-null record names the index, the term and
  the engine's own words.
- `federationControlPort` in `@agentix-e/db-federation/assemblers` answers C-23 …
  C-26 from a live federation manager: per-peer roots and outbox debt for status,
  a real anti-entropy round for `sweep`, and a key-level audit over the wire for
  convergence. Its contract was rewritten in the same iteration that bound it —
  the previous `positions: groupId -> lsn` and `leaders` fields described a shared
  log a federation does not have, and nothing in the middleware could produce
  them.
- `extensionUpgradesPort({ registry, orchestrator })` in this package answers C-47 and
  C-48 from `ExtensionRegistry` and `ExtensionUpgradeOrchestrator`. A slot this node
  has neither a live lease for nor a configured version for is `null` (404), so a
  typo cannot create a slot; a same-slot upgrade already in flight is translated to
  `PortConflictError` and answered as `409 E_CONFLICT`; a load that throws stays an
  exception and is answered as `500 E_HANDLER_FAILED` after the orchestrator has
  restored the previous version.
- `rollingUpgradesPort(controller)` in this package answers C-49 … C-53 from a
  `RollingUpgradeController`. A second `start` while one plan runs is translated to
  `PortConflictError` and answered as `409 E_CONFLICT`; an unknown plan id is `null`
  (404).

#### Driving upgrades over the control surface

C-47 takes `{ version, retireTimeoutMs? }` and answers with the outcome the orchestrator
produced: `phase: 'completed'` when the old version retired, `phase: 'retiring'` with
`pendingVersion` and `reason: 'E_EXTENSION_RETIRE_TIMEOUT'` when old references did not
drain in time. Replaying it for an already-active version answers
`reason: 'already-active'` with `loaded: false` — the endpoint is idempotent. A second
C-47 for the same slot while one is still in flight is `409 E_CONFLICT`; a failed load
rolls back to the previous active version and is reported as `500`.
C-48 swaps the active lease back to the retiring version and answers
`rolledBack: false, reason: 'no-retiring-version'` when there is nothing to swap.
Unknown slots are 404.

C-49 accepts the plan document (the same `RollingUpgradePlan` shape `execute` takes) and
starts it in the background. The response and C-50 … C-53 all return the live
`RollingUpgradeStatus`: phase, node and batch counts, timestamps, the batches and the
event trail. C-50 is the read endpoint; C-51, C-52 and C-53 pause, resume and roll back
by plan id. A plan that fails validation is still readable through C-50 with
`phase: 'failed'` and the validation error, rather than disappearing.

```typescript
import { ControlServer, extensionUpgradesPort, rollingUpgradesPort } from '@agentix-e/db-node/control';
import { ExtensionRegistry, ExtensionUpgradeOrchestrator } from '@agentix-e/db-node/extension';
import { RollingUpgradeController, RollingUpgradeOrchestrator } from '@agentix-e/db-node/rollingupgrade';

declare function loadModule(slotId: string, version: string): Promise<void>;

const registry = new ExtensionRegistry({ version: () => undefined }, { inUse: () => false });
const extensionUpgrades = new ExtensionUpgradeOrchestrator({ registry, load: loadModule });
const controller = new RollingUpgradeController(
  new RollingUpgradeOrchestrator({ probe: { reportedVersion: async () => '2.0.0' } }),
);

const server = new ControlServer({
  port: 9_441,
  authorize: () => ['read', 'admin'],
  capabilities: {
    extensions: extensionUpgradesPort({ registry, orchestrator: extensionUpgrades }),
    upgrades: rollingUpgradesPort(controller),
  },
});
void server;
```

#### When the answer is null, and why that is not zero

Three members are nullable, and the rule is the same in all three: `null` is the
absent answer, never a zero that reads like a real value.

| Field                                                            | `null` when                                  | Why not `0`/`false`                                                                         |
| ---------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `GroupDetail.replicas[].matchIndex`, `nextIndex`, `appliedIndex` | this node cannot see that replica's position | index 0 is a real position — the empty log                                                  |
| `LeaderInfo.partitioned`                                         | this node is not the leader                  | only a leader holds the acknowledgment ledger; a follower's empty ledger is not a partition |
| `CheckpointReport.bytes`                                         | the host supplied no measurement             | a guessed size is worse than none                                                           |
| `LinearizabilityReport.linearizable`                             | the search reached its state cap             | a cap is not a verdict; `false` would accuse the cluster of a bug the drill never observed  |
| `FederationPeerPosition.root`, `entries`, `heardAt`              | that peer has never claimed a digest         | an empty dataset has a root of its own, and `0` is a real entry count                       |

#### Why an unapplied partition is a `200`, not an error

C-17 answers `applied: false` with a sentence in `detail` for every way a request
can be refused: a group this node does not serve, a transport with no filter, a
target that is not a member, a target that is this node, an empty target list.
None of those is a server fault, and none is a partition either — returning a
`partitionId` for one of them would hand the caller an id to delete that never cut
anything. `detail` is where the refusal is stated, in the caller's own names.
| `FederationPeerPosition.oldestBacklogAgeMs`, `FederationOutbox` as a whole | nothing is owed / this host runs no outbox | a queue of zero is a measurement; "no queue" is not |
| `FederationPeerView.agrees` | either side has not spoken yet | two claims from different instants are not agreement — C-26 is the authority |
| `FederationSweepReport.selfRoot` | no digest has been built yet | a sweep that has not run cannot report a root |

`LeaderInfo.partitioned` is the one worth reading twice: a leader answers `false`
while it holds a quorum and `true` once its watchdog closes, and a follower
answers `null`. A follower that answered `false` would be asserting a quorum it
has no evidence about, and the failure that matters — sending a client to a node
that cannot commit — is exactly what a wrong `false` causes.

#### Wired, but not running: `E_NOT_READY`

`null` from a port member and an absent member are two different refusals. The
first is a deployment that has not finished starting (`503 E_NOT_READY`); the
second is a configuration that never supplied the callback (`501
E_CAPABILITY_GAP`, naming the member). The federation endpoints are where the
distinction first mattered: a `FederationManager` object exists before `start()`
does, so a host can wire the port and still have no protocol behind it. Answering
`200` there would tell an operator the federation has no peers and owes nothing —
the one answer that stops them looking.

### Multi-tenant observability

The four tenant endpoints make every tenant and every resource a tenant holds
observable in the management plane — its lifecycle `status`, every attribute the
host reports and every numeric metric, forwarded without filtering or renaming.

```typescript
import {
  selectTenantResources,
  tenantSummaryOf,
  type TenancyPort,
  type TenantDetail,
} from '@agentix-e/db-node/control';

const detail: TenantDetail = {
  tenantId: 'acme',
  status: 'active',
  attributes: { tier: 'gold', region: 'eu' },
  metrics: { queries: 12 },
  resources: [
    {
      resourceId: 'table.orders',
      type: 'novadb.table',
      status: 'ready',
      attributes: { pii: true },
      metrics: { rows: 10, bytes: 100 },
    },
  ],
};

const port: TenancyPort = {
  list: () => [tenantSummaryOf(detail)],
  tenant: (id) => (id === 'acme' ? detail : null),
  resources: (id) => (id === 'acme' ? detail.resources : null),
  resource: (id, resourceId) =>
    id === 'acme' ? (detail.resources.find((row) => row.resourceId === resourceId) ?? null) : null,
};

selectTenantResources(detail.resources, { status: 'ready' });
// → [table.orders]
```

- `C-43` lists tenant summaries (`tenantId`, `status`, `attributes`, `metrics`,
  `resourceCount`); an empty array is a node with no tenants.
- `C-44` describes one tenant in full, including its `resources[]`; a `null`
  from the port is `404 E_NOT_FOUND` naming the tenant.
- `C-45` lists one tenant's resources and accepts `?type=` and `?status=`
  narrowing. Filtering happens in the surface, so every host answers the same
  query the same way; an empty filter value is `400 E_PROTOCOL`, and a `null`
  from the port (unknown tenant) is `404`.
- `C-46` describes one resource; a `null` is `404` naming both identifiers.
- Every member is optional and checked on its own endpoint: a missing callback
  is `501 E_CAPABILITY_GAP` naming it (`tenants.resource`), never an empty 200.
- `selectTenantResources` is the pure narrowing `C-45` uses, and
  `tenantSummaryOf` projects a `TenantDetail` onto the `C-43` row so a host's
  count and detail cannot disagree.

### `buildControlHandlers` / `CONTROL_CAPABILITIES`

`buildControlHandlers(ports)` returns the handler map keyed by route id.
`CONTROL_CAPABILITIES` is the same relationship as data — `{ 'C-08': 'faces.drain' }` —
and the surface's own tests assert that an empty host refuses every entry by that
exact name. The table in this section is generated from it, so an endpoint whose port
is renamed cannot leave the documentation saying `faces.drain`.

```typescript
import { buildControlHandlers, CONTROL_CAPABILITIES } from '@agentix-e/db-node/control';

const handlers = buildControlHandlers({ faces: { list: () => [] } });
console.log(CONTROL_CAPABILITIES['C-08']); // 'faces.drain'
```

### `contractsPort`

Adapts the three objects a node already has — the catalog, the registry and the trace —
to the contract plane. Nothing is copied: the catalog is read through its own accessors,
the registry through `implementations()` and `usage()`, and the trace through
`recent`/`since`.

```typescript
import { contractsPort } from '@agentix-e/db-node/control';

const port = contractsPort({ catalog, registry, trace });
const handlers = buildControlHandlers({ contracts: port });
```

Two answers are derived rather than stored, and both are deliberate:

- **A refused token becomes a warning** (`C-42`), carrying the reason of its last decision
  and a pointer to `/control/decisions`. A refusal that only appears in a support ticket
  is a refusal nobody ran.
- **`decisions` defaults to twenty rows, newest first**, with `nextCursor` set to the
  ordinal of the last row. `?since=` reads forward from a cursor instead, oldest first,
  because a follower that pages backwards loses the order the trace exists to preserve.

`dropped` is carried through from the trace: "that decision is older than this buffer"
and "no such decision" are different answers, and an operator acts on them differently.

### `auditStorePort`

Adapts an `IAuditStore` to the audit port. A cursor is the offset of the next entry
as a decimal string; the page size defaults to 100 and is capped at 1 000. Without a
tenant filter the store pages natively; with one, the adapter filters the scan,
because the store has no tenant column — a store that indexes tenants should supply
its own port. A cursor that is not an offset raises `PortRejectionError` — the cursor
is opaque to callers, so only this adapter knows the shape it issued — and the
listener answers `400 E_PROTOCOL` naming the value, rather than silently paging from
zero or reporting a server failure.

### `PortRejectionError`

The exception a port uses when the request it was handed is one it cannot answer:
an audit cursor it never issued, a token it cannot decode, a name that is not in its
own vocabulary. The listener maps it to `400 E_PROTOCOL` and puts the message in
`detail`.

```typescript
import { PortRejectionError } from '@agentix-e/db-node/control';

const port = {
  events: async (query: { cursor?: string }) => {
    if (query.cursor !== undefined && !/^[0-9]+$/.test(query.cursor)) {
      throw new PortRejectionError(`the cursor "${query.cursor}" is not an offset this node issued`);
    }
    // …
    return { events: [], nextCursor: null };
  },
};
```

Why a class and not a `status` field: the mapping keys on `instanceof`, so an engine
client's error that happens to carry `status: 400` stays a `500` here — its status is
about its upstream, not about this request. Why it matters: a caller's typo answered
with a 5xx makes the client retry, fires every availability alert built on 5xx, and
destroys the one distinction an error rate exists to make — a bad client versus a
sick node.

### `configWatcherPort`

Adapts an `IConfigWatcherV2`: `snapshot()` answers C-03, `reload(patch, dryRun)`
answers C-04 with the same atomicity the endpoint promises — nothing is applied when
any key fails — and `options.schema` answers C-05 when the deployment supplies the
document. `options.restartRequired` names the changed keys that need a restart; the
default is `[]`, because a watcher does not know which of its keys are structural.

### `errorCataloguePort` / `CONTROL_ERROR_DOCUMENTS`

`CONTROL_ERROR_DOCUMENTS` is the ten codes this listener can emit.
`errorCataloguePort(additional)` appends a host's engine codes and refuses a
duplicate code instead of resolving it silently: a dictionary with two meanings for
one code is not a dictionary.

### Validation, before any port sees the request

Path parameters, bodies and query strings are validated in the surface, so an adapter
can assume the shape it declared:

- a body that must be an object, and is not, is `400 E_PROTOCOL`;
- a required field that is missing or the wrong type is `400 E_PROTOCOL`, naming it;
- a `string[]` field must be non-empty and contain no empty strings — a partition
  with no targets and a view with no columns name nothing;
- counts must be positive integers, limits non-negative integers;
- a query escape that does not decode is `400 E_PROTOCOL` at the listener.

`ControlRequestContext.query` carries the decoded query string, which is how C-29
receives `?cursor=`, `?tenant=` and `?limit=` while every other endpoint ignores it.

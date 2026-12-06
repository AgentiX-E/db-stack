# @agentix-e/db-node/control

**A privileged control surface: thirty-six declared endpoints, one derived OpenAPI document, and an HTTP listener with mutual TLS — with no dependency beyond Node itself.**

The control plane is how an operator drives a running node: drain a face, inspect a
group, take a checkpoint, read the metric exposition, ask what the build depends on.
It is deliberately separate from the data face — different listener, different
codec, no shared quota — and it holds no engine handle: every effect arrives
through a handler the host injects.

---

## Features

- **A contract, not a server sketch** — `CONTROL_ROUTES` declares all 36 endpoints
  with method, path, idempotency, scope and response fields. Routing, documentation
  and the OpenAPI document are generated from it, so they cannot drift.
- **Fail-closed by construction** — a missing authorization port, a missing handler,
  a request that is not JSON: each is a named problem document, never a silent 200.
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

---

## The contract

### `CONTROL_ROUTES`

The whole surface as data. Each row carries a stable identifier (`C-01` … `C-36`),
a method, a path, whether replaying it can produce a second effect, the scope it
requires, a one-line summary and the fields its response guarantees.

| # | Method | Path | Idempotent | Scope | Response |
|---|---|---|:--:|:--:|---|
| C-01 | GET | `/control/health` | yes | read | alive, pid, role, uptimeMs, modules |
| C-02 | GET | `/control/status` | yes | read | faces[], groups[], federation, queue, positions |
| C-03 | GET | `/control/config` | yes | read | config tree |
| C-04 | PUT | `/control/config` | yes | admin | applied, rejected[], restartRequired[] |
| C-05 | GET | `/control/config/schema` | yes | read | JSON Schema document |
| C-06 | GET | `/control/faces` | yes | read | faceId, codec, port, pid, stateKeys, currentPort, redirects |
| C-07 | GET | `/control/faces/{faceId}` | yes | read | maxObservedInFlight, queueDepth, upstreamErrors |
| C-08 | POST | `/control/faces/{faceId}/drain` | yes | admin | drained, inFlight, queueDepth |
| C-09 | POST | `/control/faces/{faceId}/restart` | **no** | admin | oldPid, newPid, port |
| C-10 | POST | `/control/faces/{faceId}/reload` | yes | admin | applied |
| C-11 | GET | `/control/cluster/groups` | yes | read | groupId, replicas, leaderId, term, commitIndex |
| C-12 | GET | `/control/cluster/groups/{groupId}` | yes | read | group detail, replica progress[] |
| C-13 | GET | `/control/cluster/groups/{groupId}/leader` | yes | read | leaderId, leaderPort, term, partitioned |
| C-14 | GET | `/control/cluster/replicas` | yes | read | nodeId, pid, role, term, appliedIndex, restore |
| C-15 | POST | `/control/cluster/checkpoint` | yes | admin | bytes, version, appliedIndex |
| C-16 | GET | `/control/cluster/positions` | yes | read | groupId -> lsn map |
| C-17 | POST | `/control/cluster/partitions` | yes | admin | partitionId, applied |
| C-18 | DELETE | `/control/cluster/partitions/{partitionId}` | yes | admin | removed |
| C-19 | POST | `/control/cluster/verify/linearizability` | yes | admin | linearizable, fuzzyValid, negativeCase |
| C-20 | POST | `/control/cluster/verify/snapshot` | yes | admin | version, corruptRejected, detail |
| C-21 | POST | `/control/cluster/verify/burst` | **no** | admin | failed, maxObservedInFlight, distinctIndices |
| C-22 | POST | `/control/cluster/verify/persistence` | **no** | admin | perCommitCompleted, checkpointCompleted, elapsedMs |
| C-23 | GET | `/control/federation/status` | yes | read | positions, seen, forwarded, pollRounds, leaders |
| C-24 | GET | `/control/federation/positions` | yes | read | groupId -> lsn map |
| C-25 | POST | `/control/federation/checkpoint` | yes | admin | positions, seen |
| C-26 | POST | `/control/federation/verify/convergence` | yes | admin | keyCount, divergedKeys |
| C-27 | GET | `/control/errors` | yes | read | code, meaning, retryable |
| C-28 | GET | `/control/metrics` | yes | read | text/plain; version=0.0.4 |
| C-29 | GET | `/control/audit/events` | yes | audit | events[], nextCursor |
| C-30 | GET | `/control/policies/views` | yes | read | viewId, columns, policy |
| C-31 | PUT | `/control/policies/views/{viewId}` | yes | admin | applied |
| C-32 | GET | `/control/quotas` | yes | read | scope -> limits |
| C-33 | PUT | `/control/quotas/{scope}` | yes | admin | applied |
| C-34 | POST | `/control/verify/experiments` | **no** | admin | runId |
| C-35 | GET | `/control/verify/experiments/{runId}` | yes | read | assertions, passed, failed, allGreen, metrics |
| C-36 | GET | `/control/dependencies` | yes | read | name, kind, required, purpose |

**Totals:** 36 endpoints — 32 idempotent, 4 not (`C-09`, `C-21`, `C-22`, `C-34`);
19 `read`, 16 `admin`, 1 `audit`. Every mutating method requires `admin`, so the
scope column cannot be decoration.

> Idempotency is a promise about *effects*, not about HTTP verbs. `POST` is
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
`C-28` metrics (when a `metrics` source is supplied) and `C-36` dependencies.

### `ControlHandler` / `ControlRequestContext`

A handler receives the resolved route, its decoded path parameters, the parsed JSON
body (or `undefined`) and the peer identity, and returns `{ status?, body?,
contentType? }`. Throwing produces `500 E_HANDLER_FAILED` with the thrown message
in `detail`, so a failure is visible to the operator instead of dropping the socket.

---

## Problem documents

### `problem`

```typescript
import { problem } from '@agentix-e/db-node/control';

const refusal = problem('E_SCOPE_DENIED', 403, 'C-04 requires the "admin" scope', '/control/config');
console.log(refusal.code); // 'E_SCOPE_DENIED'
```

Codes: `E_UNKNOWN_ENDPOINT`, `E_METHOD_NOT_ALLOWED`, `E_SCOPE_DENIED`,
`E_CAPABILITY_GAP`, `E_PROTOCOL`, `E_REQUEST_TOO_LARGE`, `E_HANDLER_FAILED`.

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
  scopes held. Scope checks happen *before* the body is read, so an unauthorized
  caller cannot consume the body budget.
- Request bodies are limited to 1 MiB by default (`maxBodyBytes`); a larger body is
  refused with `413 E_REQUEST_TOO_LARGE` rather than truncated.

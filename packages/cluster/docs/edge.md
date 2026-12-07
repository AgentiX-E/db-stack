# Access layer (`@agentix-e/db-cluster/edge`)

The access layer is the process that stands between your clients and the state
owner. It speaks the frame protocol on both sides, holds one bounded queue, and
owns no application state. Everything it can do is defined by three classes and
a handful of codes, listed below.

The reason it is a separate process — rather than a module you import into your
server — is failure isolation. A protocol bug, an OOM, a bad deploy or a
`SIGKILL` in a face cannot reach the state owner, and a rolling restart of one
face is invisible to the other. The cost is a hop over a socket; the benefit is
that the component most likely to change (the one facing the public) is the one
with the smallest blast radius.

## Wire

A frame is a 4-byte big-endian body length followed by that many bytes of UTF-8
JSON. The length is the only delimiter, so a body may contain newlines, and a
reader never guesses where a frame ends. The ceiling is `MAX_FRAME_BYTES`
(16 MiB): a peer that announces more is refused before its body is buffered.

A request is `{ id, cmd, ...payload }`. A response is either
`{ id, ok: true, data }` or `{ id, ok: false, error, detail, ...hints }`. The
`id` is chosen by the requester and is what multiplexes many requests onto one
connection.

Commands are dispatched by name, and the set is open on the host side: the edge
ships the mapping for `health`, `role`, `apply`, `applyBatch`, `query`,
`verdict`, `position`, `snapshot` and `snapshotIntegrity`, and refuses anything
else with `E_UNKNOWN_COMMAND`.

## Codes

| Code                                                                                                        | Meaning                                                         | What to do                                              |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------- |
| `E_UPSTREAM_UNAVAILABLE`                                                                                    | The state owner was unreachable, or the connection dropped.     | Retry; the face reconnects on its own.                  |
| `E_NOT_LEADER`                                                                                              | The upstream is not the leader; `leaderPort` names one that is. | Retry against `leaderPort`.                             |
| `E_QUORUM_UNAVAILABLE`                                                                                      | No majority answered, so the write was not committed.           | Wait for an election.                                   |
| `E_PIPELINE_FULL`                                                                                           | The in-flight window and the queue are both full.               | Back off; the refusal is the queue doing its job.       |
| `E_FACE_DRAINING`                                                                                           | The face stopped admitting new work.                            | Send elsewhere; this face is restarting.                |
| `E_FACE_FAULT`                                                                                              | The face itself faulted while serving.                          | Inspect `detail`; the request was still answered.       |
| `E_TIMEOUT`                                                                                                 | No response inside the deadline.                                | Retry, or raise `requestTimeoutMs`.                     |
| `E_FRAME_TOO_LARGE` / `E_PROTOCOL`                                                                          | The bytes were not a frame this version understands.            | Fix the client; the connection is closed.               |
| `E_UNKNOWN_COMMAND`                                                                                         | The host has no handler for the command.                        | Check the spelling and the host's port object.          |
| `E_CONFIG_INCONSISTENT`                                                                                     | Two settings that must agree do not.                            | See below.                                              |
| `E_COMMAND_FAILED`                                                                                          | A handler threw something that was not a named refusal.         | Inspect `detail`; the message is preserved.             |
| `E_FOLLOWER_BEHIND`, `E_QUORUM_UNCONFIRMED`, `E_STALE_BOUND_EXCEEDED`, `E_NO_CLOSED_TS`, `E_CAPABILITY_GAP` | Read-safety refusals, mirrored from `FollowerReadBarrier`.      | Act on the read-safety semantics, not on the transport. |

Every code travels as a value, never as prose. That is what lets a caller retry
the right request against the right node without parsing a message.

## `FrameFace`

An independent process that fronts a state owner.

```ts
import { FrameFace } from '@agentix-e/db-cluster/edge';

const face = new FrameFace({
  listen: { host: '0.0.0.0', port: 46011 },
  upstream: { host: '127.0.0.1', port: 45011 },
  queue: { maxQueueDepth: 4096, overflowPolicy: 'reject' },
});
await face.listen();

// graceful restart: stop admitting, let in-flight work finish
const { drained } = await face.drain(5000);
if (drained) await face.close();
```

`maxInFlight` defaults to the commit pipeline's ceiling and is **validated
against it**: `resolveEdgeConfig` refuses a face whose window disagrees with the
pipeline, because a window that is larger hides the pipeline's saturation and a
window that is smaller starves it. Override both together, or neither.

`face.stats()` reports `served`, `rejected`, `upstreamErrors`, `redirects`,
`maxObservedInFlight`, `inFlight`, `queueDepth`, `draining`, `upstreamPort` and
`cachedStateEntries` (structurally zero — the face caches nothing).

`close()` is terminal. It closes the upstream client the face owns, so a later
`listen()` refuses with `E_CONFIG_INCONSISTENT` rather than accepting work it
cannot forward; restart by constructing a new face on the same port.

### `reload()` — a new upstream behind the same listener

```ts
face.reload({ upstream: { host: '127.0.0.1', port: 45012 } });
// => { applied: true }
```

The listener is what clients hold and the upstream is what changes underneath it —
a rolling upgrade, a failover, a state owner replaced on another port. Rebuilding
the face would hand clients a new port to discover; a reload keeps the port and
swaps what is behind it.

A request already in flight is **not** interrupted. The upstream it started on is
retired rather than closed: it stays open and keeps answering the requests it
already accepted, until the face has nothing left in flight. That is the difference
between a reload an operator can do during traffic and one they can only do at a
quiet moment.

`reload()` refuses with `{ applied: false }` while the face is draining or closed,
and does not half-apply: a malformed admission window is refused before anything
changes. An empty `reload()` asks the only question a supervisor needs answered
before it stops a process — "would you take a reload right now?" — and a listening
face answers yes.

`queue` moves together with `cluster.submitPipelineMax`, exactly as it does at
construction: the window and the commit pipeline are the same number by
construction, so a reload that moved one and not the other is refused.

## `FramedClient`

The client half: one connection, many in-flight requests, one reconnect attempt
shared by every caller, and a deadline that covers connect _and_ response.

```ts
import { FramedClient } from '@agentix-e/db-cluster/edge';

const client = new FramedClient({ port: 46011, requestTimeoutMs: 10_000 });
const answer = await client.request<{ index: number }>('apply', { key: 'k', value: 'v' });
```

An `E_NOT_LEADER` response carrying `leaderPort` is followed **once**; a second
refusal after following the hint is returned to the caller, because a topology
that disagrees with itself is a configuration fault, not a routing problem.

`client.stats()` reports `connected`, `targetPort`, `redirects`,
`reconnectAttempts` and `inFlight`.

## `FrameHost`

The state owner's side. It owns a socket and a decoder; everything a command
means is supplied through a port object, so the host can front a Raft group, a
single-node engine or a replay harness without knowing which.

```ts
import { FrameHost, type FrameCommandPort } from '@agentix-e/db-cluster/edge';

const port: FrameCommandPort = {
  health: () => ({ alive: true, pid: process.pid }),
  role: () => ({ role: 'leader', term: 3 }),
  apply: (request) => replica.apply(request['key'], request['value']),
  applyBatch: (request) => replica.applyBatch(request['entries']),
  query: (request) => replica.query(request['key']),
  verdict: (request) => barrier.decide(request),
  position: (request) => formatPosition(request['groupId'], request['lsn']),
  snapshot: () => replica.snapshot(),
};

const host = new FrameHost(port, { listen: { host: '127.0.0.1', port: 45011 } });
await host.listen();
```

Commands on one connection run concurrently — the protocol multiplexes by `id`,
and serialising per connection would cap the pipeline at one and make the face's
admission window decorative. Ordering of writes is decided by consensus, not by
arrival on a socket.

## `RaftGroupCommandPort`

The port above is written by hand in that example. `RaftGroupCommandPort` is the
same port, implemented once, for a real `RaftGroup` — so "a face in front of a
group" is a supported configuration rather than a paragraph of prose.

```ts
import { FollowerReadBarrier, RaftGroup } from '@agentix-e/db-cluster';
import { FrameHost, RaftGroupCommandPort, type FrameReplicaCodec } from '@agentix-e/db-cluster/edge';

// The engine's own encoding. The port never learns what a command means —
// `command` names the operation this replica dispatches on, and it is the
// replica's word, not the port's.
const codec: FrameReplicaCodec = {
  write: (request) => ({ command: 'kv', msgId: crypto.randomUUID(), type: 'exec', data: encode(request) }),
  batch: (request) =>
    (request['entries'] as Array<Record<string, unknown>>).map((entry) => ({
      command: 'kv',
      msgId: crypto.randomUUID(),
      type: 'exec',
      data: encode(entry),
    })),
  read: (request) => engine.query(decode(request)).then(JSON.parse),
};

const group = new RaftGroup(0, raftConfig, replica, outbox);
await group.init(undefined, {
  node: { id: 1, host: '127.0.0.1', port: 9101 },
  peers: [],
  tls: { cert, key, ca },
  connectTimeoutMs: 5_000,
  initialRetryMs: 100,
  maxRetryMs: 5_000,
});

const frameHost = new FrameHost(
  new RaftGroupCommandPort({
    group,
    replica,
    codec,
    barrier: new FollowerReadBarrier(signals),
    leaderPort: (nodeId) => topology[Number(nodeId)]?.edgePort,
  }),
  { listen: { host: '127.0.0.1', port: 45011 } },
);
await frameHost.listen();
```

Four properties are worth stating because each one is a decision, not an
implementation detail:

| Decision                                                           | Because                                                                                                                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The codec is injected                                              | A write is SQL, a `put` or a protobuf; the port must not choose. An engine reaches this seam with its own bytes and no change here.                                                               |
| `proposeAndWaitAt` is used, not `propose`                          | The reply to a write is its position, and the next frame on the same connection may read the value back. Returning at commit time made that read a race the caller could not see.                 |
| A failed commit is translated by _accounting_, not by message text | The quorum answer comes from the adapter's own watchdog, so "retry elsewhere" and "open the log" are distinguishable without parsing an error string.                                             |
| `snapshotIntegrity` validates and does not install                 | `restore` is the raft path, where a failure is deliberately sticky. A probe that installed a corrupted byte wedged a healthy node — observed the first time the command was driven over a socket. |

`RaftGroup.init(sharedTransport?, tcpConfig?)` takes the second parameter for
the same reason: a group that owns its TLS listener is a complete node, and
before this it could only be run inside a `RaftGroupManager`.

## `resolveEdgeConfig`

`DEFAULT_QUEUE_SETTINGS` is the window a face uses when nobody says otherwise:
16 in flight, 4096 queued, and `reject` on overflow. `resolveEdgeConfig` takes
an `EdgeConfigInput`, fills in those defaults, validates them, and returns the
resolved `EdgeQueueSettings`.

```ts
import { resolveEdgeConfig, DEFAULT_QUEUE_SETTINGS } from '@agentix-e/db-cluster/edge';

const settings = resolveEdgeConfig({ queue: { maxQueueDepth: 8192 } });
// throws EdgeError('E_CONFIG_INCONSISTENT') when maxInFlight and the pipeline disagree

const pipelineCeiling = DEFAULT_QUEUE_SETTINGS.maxInFlight; // 16
```

## `encodeFrame` and `FrameDecoder`

The codec, exposed because a client in another language deserves a reference
implementation and a test can drive the decoder byte by byte.

```ts
import { encodeFrame, FrameDecoder } from '@agentix-e/db-cluster/edge';

const decoder = new FrameDecoder();
for (const message of decoder.push(socketChunk)) handle(message);
socket.write(encodeFrame({ id: 1, cmd: 'health' }));
```

## `EdgeError` and `isEdgeError`

`EdgeError` carries `code` and `hints` (`leaderPort`, `leaderId`) as fields, so
a caller branches on data rather than on text. `isEdgeError` is the narrowing
helper for a `catch` block, which receives `unknown`.

```ts
import { EdgeError, isEdgeError } from '@agentix-e/db-cluster/edge';

try {
  await client.request('apply', { key: 'k' });
} catch (error) {
  if (isEdgeError(error) && error.code === 'E_NOT_LEADER') {
    // error.hints.leaderPort is a number, not a substring
  }
  throw error;
}
```

## `MAX_FRAME_BYTES`

The frame ceiling, 16 MiB. Bodies above it are refused rather than truncated: a
truncated frame parses as valid JSON with the tail missing, which is worse than
an error.

## Measured

`bench/edge-backpressure.ts` drives the same 500-request burst into the same
command port through two front ends that differ only in admission control:

| Front end                           | Applied | Refused | Peak concurrency at the state owner |
| ----------------------------------- | ------- | ------- | ----------------------------------- |
| Naive proxy (no queue)              | 500     | 0       | **500**                             |
| `FrameFace` (window 16, queue 4096) | 500     | 0       | **16**                              |

Both deliver every request. The difference is what the state owner experiences
while they arrive: 500 concurrent handlers with nothing bounding them, versus a
queue that is 16 deep by construction. The worker holds each apply for 4 ms, so
the bounded run takes longer in wall-clock (149 ms against 25 ms) — which is the
trade the queue makes, stated plainly: latency is spent where it can be
measured and refused, not inside the component that owns the log.

## Deploying a face

1. Build once; run the face as its own unit with its own CPU and memory limits.
2. Give each face its own port. Two faces on one port need `reusePort` and share
   a kernel accept queue, which is a different (and usually worse) topology.
3. Point it at the leader's frame port, or at any node if leader hints are
   enabled — the client follows `E_NOT_LEADER` for you.
4. Health-check `stats()`: `upstreamErrors` climbing without `served` climbing
   means the state owner is unreachable, not that the face is unhealthy.
5. Restart by draining: `drain(graceMs)` → `close()`. The other faces keep
   serving throughout.

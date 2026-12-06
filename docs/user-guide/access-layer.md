# Access layer guide

The access layer is an **optional** process that sits in front of a cluster and
speaks the frame protocol. You need it when clients are numerous, bursty, or
speak a protocol you do not want inside the consensus process.

It is not a proxy in the usual sense: it holds no data, caches no responses and
owns no position. It holds one bounded queue and forwards commands. Everything
it knows about your cluster is a port number.

## 1. When to deploy one

| Situation                                                 | Without a face                                              | With a face                                                          |
| --------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------- |
| A 1 000-request burst against a 16-slot commit pipeline   | Callers queue inside the consensus process and see timeouts | 16 run, the rest wait in a queue with a known depth, then all commit |
| One protocol implementation has a memory leak             | It takes the consensus process with it                      | It takes one face; the rest of the cluster never notices             |
| You want to deploy a new wire protocol                    | Core change                                                 | New face process; core untouched                                     |
| You want to restart the client-facing tier during the day | Full cluster restart                                        | Drain one face, restart it, the other keeps serving                  |

If none of those applies — one client, low rate, no separate release cadence —
run without a face and talk to the cluster directly. The face is a deployment
choice, not a prerequisite.

## 2. Sizing the queue

The face's admission window must equal the commit pipeline ceiling. It is 16 by
default and the constructor refuses any other value unless you change both:

```ts
import { FrameFace } from "@agentix-e/db-cluster/edge";

const face = new FrameFace({
  listen: { host: "0.0.0.0", port: 46011 },
  upstream: { host: "127.0.0.1", port: 45011 },
  queue: { maxQueueDepth: 4096, overflowPolicy: "reject" },
});
await face.listen();
```

Two numbers matter:

- **`maxInFlight`** — how many requests are forwarded at once. Fixed at the
  pipeline ceiling; a larger window hides saturation, a smaller one starves the
  pipeline.
- **`maxQueueDepth`** — how many wait. Size it from your burst shape: a depth of
  4096 absorbs a 500-request burst with room to spare; a depth of 0 turns the
  face into a pure rate limiter that refuses immediately with `E_PIPELINE_FULL`.

`overflowPolicy` decides what happens when the queue is full. `reject` (default)
refuses the new request; `shed-oldest` drops the oldest queued request and
admits the new one, which suits workloads where the newest write matters most.

## 3. Restarting without downtime

Drain first, then close:

```ts
const { drained, inFlight } = await face.drain(5_000);
if (!drained) {
  // in-flight work did not finish; decide whether to wait or force
}
await face.close();
```

While draining, the face answers new requests with `E_FACE_DRAINING` and keeps
serving the ones already admitted. The listener closes only after the last one
finishes, so the port is free the moment `close()` resolves.

`close()` is terminal: it closes the upstream client the face owns, so the
instance cannot be listened on again — `listen()` refuses with
`E_CONFIG_INCONSISTENT` instead of accepting connections it could not forward.
A restart is a new process or a new `FrameFace` on the same port.

Run two faces behind your load balancer and restart them one at a time: the
other face serves the whole drain window.

## 4. Reading the counters

`face.stats()` is the health signal:

| Counter               | Rising means                             | Act when                                              |
| --------------------- | ---------------------------------------- | ----------------------------------------------------- |
| `served`              | Work is flowing                          | —                                                     |
| `rejected`            | The burst exceeded window + queue        | Raise `maxQueueDepth`, or add a face                  |
| `upstreamErrors`      | The cluster is unreachable or refusing   | Check the cluster, not the face                       |
| `redirects`           | The face followed a leader hint          | Expected after elections; constant means a stale port |
| `maxObservedInFlight` | How close the window runs to its ceiling | At the ceiling constantly: add capacity               |
| `queueDepth`          | Backlog right now                        | Sustained depth means the cluster is the bottleneck   |

A face with climbing `upstreamErrors` and zero `served` is healthy and useless:
it is answering `E_UPSTREAM_UNAVAILABLE` correctly because the cluster is not
there. Restarting it will not help.

## 5. Writing a client

Any client that speaks the wire works. The shipped one is `FramedClient`:

```ts
import { FramedClient } from "@agentix-e/db-cluster/edge";

const client = new FramedClient({ port: 46011, requestTimeoutMs: 10_000 });
const result = await client.request<{ index: number }>("apply", {
  key: "order:1",
  value: "paid",
});
```

Three behaviours are built in, and you should rely on them rather than
reimplementing them:

1. **Multiplexing** — many requests share one connection, correlated by `id`. Do
   not open a connection per request; that costs a handshake each time and
   multiplies the face's file descriptors.
2. **Serialized reconnect** — concurrent callers that notice a dead socket share
   one reconnect attempt. Racing reconnects is how sockets get orphaned.
3. **One-hop leader redirect** — `E_NOT_LEADER` carries `leaderPort`; the client
   follows it once. A second refusal is returned to you, because a topology that
   disagrees with itself is a configuration problem, not something to retry.

## 6. Writing a new protocol face

The face's whole job is decode → forward → encode. Adding a protocol means
adding an encoder/decoder pair and a process entry point; the cluster is
untouched.

```ts
import {
  FramedClient,
  encodeFrame,
  FrameDecoder,
} from "@agentix-e/db-cluster/edge";

const upstream = new FramedClient({ port: 45011 });
const decoder = new FrameDecoder();

socket.on("data", async (chunk) => {
  for (const frame of decoder.push(chunk)) {
    const message = frame as { cmd: string; [key: string]: unknown };
    const answer = await upstream.request(message.cmd, message);
    socket.write(encodeFrame(answer));
  }
});
```

Two rules keep the deployment honest:

- **No application state.** Do not cache query results, positions or snapshots.
  A face that caches becomes a second source of truth and can serve a value the
  cluster has already replaced.
- **No cluster imports.** A face depends on `node:*` and the frame codec only.
  The gate in `src/edge/__tests__/isolation.test.ts` enforces this for the
  shipped face; apply the same rule to yours, and a consensus bug can never
  become a protocol-tier outage.

## 7. Wiring a face to a real Raft group

`FrameHost` takes a port; `RaftGroupCommandPort` is the port for a `RaftGroup`.
Using it is the difference between "the layer exists" and "the layer is in
front of the database":

```ts
import { FollowerReadBarrier } from "@agentix-e/db-cluster";
import {
  FrameHost,
  RaftGroupCommandPort,
  type FrameReplicaCodec,
} from "@agentix-e/db-cluster/edge";

const host = new FrameHost(
  new RaftGroupCommandPort({
    group,
    replica,
    codec,
    barrier: new FollowerReadBarrier(signals),
    leaderPort: (nodeId) => topology[Number(nodeId)]?.edgePort,
  }),
  { listen: { host: "127.0.0.1", port: 45011 } },
);
await host.listen();
```

Three things are yours to supply, and each one is a decision the port refuses
to make for you:

| You supply                | Because                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `codec`                   | A write is a `put`, a SQL statement or an opcode. The port forwards bytes and never interprets them.                      |
| `barrier` (+ its signals) | Whether a read is safe is a property of *your* consensus signals. With no barrier the verdict is `E_CAPABILITY_GAP`.      |
| `leaderPort`              | A refusal can name the leader's id; only you know which port that id listens on. Without it, the hint stops at the id.     |

Two behaviours are worth knowing before you rely on them:

- **A write answers with its log position, after this node applied it.** The
  next frame on the same connection can read the value back. That is what makes
  a read-your-writes client possible without a session token.
- **A failed commit is reported by cause, not by text.** If the node cannot hear
  a majority the answer is `E_QUORUM_UNAVAILABLE`; anything else is
  `E_COMMAND_FAILED` with the original message. The decision comes from the
  adapter's quorum accounting, not from parsing an error string.

Deploy the group and the host in one process and the face in another. The
separation is what keeps a protocol bug out of the consensus process, and the
isolation gate in `src/edge/__tests__/isolation.test.ts` holds the line for the
face's own import closure.

## 8. Failure behaviour, in one table

| Event                        | Client sees                     | Face                    | Cluster                   |
| ---------------------------- | ------------------------------- | ----------------------- | ------------------------- |
| Face `SIGKILL`               | connection reset                | gone                    | unaffected                |
| Face restart (drained)       | nothing, if another face is up  | new pid, same port      | unaffected                |
| Cluster node down            | `E_UPSTREAM_UNAVAILABLE`        | alive, reconnecting     | leader election if needed |
| Leader killed                | one `E_NOT_LEADER` then success | alive, redirected       | new leader                |
| Burst above window + queue   | `E_PIPELINE_FULL`               | alive, counting rejects | latency flat              |
| Client sends malformed bytes | `E_PROTOCOL`, then close        | alive                   | unaffected                |

The important column is the last one: no row in this table costs the cluster a
consensus round it would not otherwise have had.

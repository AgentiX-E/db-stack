# db-federation — Cross-Cluster Data Federation Layer

**An embeddable, production-grade npm package for multi-datacenter database replication,
CDC, conflict resolution, and anti-entropy reconciliation.**

Package: `@agentix-e/db-federation`  
Version: 3.1.0  
License: MIT

---

## Quick Start

```bash
npm install @agentix-e/db-federation
```

```typescript
import { createCDCPipeline, FileChangeLogReader, WalTailCDCEngine } from '@agentix-e/db-federation';

// A producer must name a real change source. The composition root refuses a
// simulated engine here, so a configuration that forgot its WAL reader fails
// with the component's name instead of silently replicating nothing.
const reader = await FileChangeLogReader.open({ dir: '/data/change-log' });
const engine = new WalTailCDCEngine({ reader, nodeId: 'dc-east-1' });

const pipeline = createCDCPipeline({
  nodeId: 'dc-east-1',
  cdcConfig: { nodeId: 'dc-east-1' }, // HLC is created from the node id
  engine,
  outboxConfig: {
    dataDir: '/data/cdc-outbox',
    mapSize: 1024 * 1024 * 1024, // LMDB map size, in bytes
  },
  remoteNodeId: 'dc-west-1',
});

await pipeline.start();

// Which tables are replicated is decided after construction, so one pipeline can
// follow a schema that changes at runtime.
pipeline.watchTable('orders');
pipeline.watchTable('users');

// All changes to 'orders' and 'users' are now replicated
// to dc-west-1 with exactly-once semantics
```

A receive-only node produces no changes — it only deduplicates inbound ones —
so it may pass `allowSimulated: true` and omit the engine:

```typescript
const receiver = createCDCPipeline({
  nodeId: 'dc-west-1',
  cdcConfig: { nodeId: 'dc-west-1' },
  outboxConfig: { dataDir: '/data/cdc-inbox' },
  allowSimulated: true, // receive-only: no local change source is needed
});
```

---

## Why db-federation?

Modern applications span multiple datacenters. A single Raft cluster, no matter how
well-tuned, has a fundamental physical limitation: the speed of light. db-federation
solves three problems that a single consensus group cannot:

| Problem                            | Impact                                                                           | db-federation Solution                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Write latency across regions**   | Raft commit requires majority; cross-Atlantic RTT is ~80ms, cross-Pacific ~180ms | Async outbox replication — local Raft commit in <5ms, async fan-out to other DCs            |
| **Durable cross-DC writes**        | Network partitions, packet loss, DC outage — writes can be lost                  | Outbox-before-send pattern: persisted to LMDB before transmission, at-least-once with dedup |
| **Concurrent writes to same data** | Two leaders in different DCs can accept writes to the same key                   | Configurable conflict resolution: LWW, CRDT merge, or custom resolvers                      |
| **Catch-up after partition**       | Split network heals, data has diverged                                           | Merkle-tree anti-entropy reconciliation with deterministic conflict resolution              |

### What db-federation is NOT

- **Not a global consensus protocol.** Each DC runs its own Raft cluster (via `@agentix-e/db-cluster`).
  db-federation coordinates async replication _between_ clusters.
- **Not a replication of existing Raft logs.** db-federation operates at the application/outbox level,
  not the Raft log level. This allows storage-engine-agnostic federation.
- **Not a distributed SQL engine.** You don't query "through" db-federation — it's the glue that
  keeps data synchronized across isolated consensus domains.

---

## Architecture

```
┌───────────────────────────────────────────────────────────┐
│                    Your Application                       │
│        (any engine or client, via callbacks)              │
├───────────────────────────────────────────────────────────┤
│                  Federation Manager                       │
│      Top-level orchestrator — lifecycle, wiring           │
├─────────────────┬─────────────────┬───────────────────────┤
│ Multi-Leader    │  CDC & Events    │  Anti-Entropy         │
│ Replication     │                  │  (Reconciliation)     │
│                 │                  │                       │
│ ┌─────────────┐ │ ┌─────────────┐  │ ┌─────────────────┐  │
│ │ OutboxStore │ │ │ CDCEngine   │  │ │ MerkleTree Sync │  │
│ │ (LMDB)      │ │ │ CDCManager  │  │ │ Range Partition │  │
│ │ DedupRing   │ │ │ Webhooks    │  │ │ Gap Repair      │  │
│ └─────────────┘ │ └─────────────┘  │ └─────────────────┘  │
├─────────────────┼─────────────────┼───────────────────────┤
│            Conflict Resolution (LWW / CRDT / Custom)      │
├─────────────────┼─────────────────┼───────────────────────┤
│           Transport Layer (TCP/mTLS / InProcess)          │
│           HLC — Hybrid Logical Clock (causal ordering)    │
├─────────────────┴─────────────────┴───────────────────────┤
│              Durability — LMDB Outbox + Checkpoints       │
└───────────────────────────────────────────────────────────┘
```

---

## Core Modules

| Module                       | Path               | Description                                                                                                                                     |
| ---------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **ExactlyOnceCDCPipeline**   | `src/replication/` | Primary CDC pipeline with exactly-once guarantees                                                                                               |
| **createCDCPipeline**        | `src/composition/` | Composition root — refuses a simulated source unless `allowSimulated` is set                                                                    |
| **CDCEngine**                | `src/replication/` | Change data capture engine — table watching, polling                                                                                            |
| **CDCManager**               | `src/core/`        | One change-capture engine per remote DC, with lag backpressure                                                                                  |
| **CDCPublicationRegistry**   | `src/replication/` | Publication and subscription catalogue (records destinations, delivers nothing)                                                                 |
| **CDCSubscriptionPump**      | `src/replication/` | Resolves each subscription's DSN to an `ICDCSink` and delivers engine changes to it, in order, once each                                        |
| **CDCFailureInjector**       | `src/testing/`     | Published from `@agentix-e/db-federation/testing`: wraps any sink and injects the faults you name, so you can check the delivery rules yourself |
| **runFederationConformance** | `src/testing/`     | Published from `@agentix-e/db-federation/testing`: framework-neutral conformance suite for the capture, outbox and transport adapter seams      |
| **CDCSinkResolver**          | `src/replication/` | Retry, batch splitting and health around any `ICDCSink`                                                                                         |
| **OutboxStore**              | `src/replication/` | LMDB-backed outbox with batch read/write                                                                                                        |
| **DedupRing**                | `src/replication/` | In-memory deduplication ring with configurable TTL                                                                                              |
| **MultiLeaderReplication**   | `src/replication/` | Multi-leader setup with conflict resolution                                                                                                     |
| **ConflictResolver**         | `src/replication/` | Per-table strategy policy, LWW as the documented default, CRDT merge and custom resolvers                                                         |
| **AntiEntropy**              | `src/replication/` | Merkle-tree based reconciliation and gap repair                                                                                                 |
| **InMemoryCDCSink**          | `src/replication/` | Reference `ICDCSink` that keeps what it is given, for tests and development                                                                     |
| **RoutedDecisionLog**        | `src/decisions/`   | Routes each decision to the site that owns the key; refuses with `E_NOT_ORDERED` instead of deciding locally                                    |
| **migrateDecision**          | `src/decisions/`   | Hands a key from one site to another: quiesce, adopt, and only then change the ring                                                             |

---

## Delivery Guarantees

| Stage                | Guarantee                      | Mechanism                                                                                  |
| -------------------- | ------------------------------ | ------------------------------------------------------------------------------------------ |
| CDC capture          | At-least-once                  | CDCEngine polls source, OutboxStore persists before marking                                |
| Transport            | At-least-once                  | Outbox-before-send pattern, retry with backoff                                             |
| Delivery (cross-DC)  | Exactly-once                   | DedupRing filters duplicates by messageId                                                  |
| Delivery (to a sink) | One `emit` per change, ordered | One FIFO queue per subscription; a refusal is retried then recorded, never dropped quietly |
| Crash recovery       | No data loss                   | Checkpoint restores last confirmed LSN, OutboxStore replays unacked                        |
| End-to-end           | Exactly-once                   | CDCEngine → OutboxStore → Transport → DedupRing → Consumer                                 |

---

## Testing

```bash
npm test    # 2 334 tests, 178 test files
```

- **178 test files, 2 334 tests** — unit, integration, batch, performance, chaos — 99.59 %
  statements, 99.59 % lines, 100 % functions, 98.86 % branches, with a per-file floor of 95 %
- **CDC exactly-once chaos tests** — crash & restart resilience
- **Cross-repo end-to-end** — db-node + db-cluster + db-federation integration
- **Stage isolation chaos** — fault injection & latency validation
- **Control plane** — anti-entropy over a real transport (a peer's root is fetched, not
  assumed), heartbeats as frames that can be lost, duplicated or late, and a snapshot
  bootstrap that resumes at the chunk it stopped on and reports a handoff it cannot complete
- **Coverage gate** — ≥95 % on lines, statements, functions and branches, per package _and_
  per file; a package average is not a measurement of its parts

---

## Design Decisions

See:

- [ADR: Outbox-before-send pattern](https://github.com/AgentiX-E/db-stack-docs/blob/main/adr/federation-001-outbox-before-send.md)
- [ADR: Exactly-once via DedupRing](https://github.com/AgentiX-E/db-stack-docs/blob/main/adr/federation-002-exactly-once-dedup.md)
- [Architecture](https://github.com/AgentiX-E/db-stack-docs/blob/main/design/FEDERATION-DESIGN.md)

---

## Contributing

See [CONTRIBUTING.md](../../CONTRIBUTING.md).

## License

MIT

# Cluster package documentation

- [API reference](api-reference.md) — public types and entry points, with signatures.
- [Replicated audit trail](audit-carrier.md) — the node-side audit chain sealed and ordered over Raft, with LSN, epoch, idempotency, causal parents and anchors.
- [Replicated artifacts](artifacts.md) — content-addressed manifests and bytes committed as one log entry, idempotent `put`, snapshots that carry the registry past log truncation.
- [Ordered decisions](decisions.md) — a budget is a decision, not a row: the register, the log,
  the refusal, and the snapshot that keeps both.
- [Access layer](edge.md) — the protocol face, its client and its host: frame wire, named
  refusal codes, bounded queue, drain-then-restart.
- [User guide](../../../docs/user-guide/cluster.md) — task-oriented guide: consensus, sharding,
  snapshots, HA/fencing, sessions, watches, PITR.
- [Engine adapters](../../../docs/user-guide/engine-adapters.md) — implementing `IShardReplica`
  and `IWalStorage` for your own database engine.
- [High-level architecture](../../../docs/architecture.md) — where this package sits.

Internal design notes, ADRs and the engineering roadmap live in the companion repository
[`AgentiX-E/db-stack-docs`](https://github.com/AgentiX-E/db-stack-docs).

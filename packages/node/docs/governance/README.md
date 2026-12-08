# Governance

Two things an operator declares about a node that is already running: **which views exist and
what may be read through them**, and **how much work each scope may do at once**. Both are read
by the data path on every request, both survive a restart, and both are answered by the control
plane — which is a _view_ of them, never a second copy.

```ts
import { JsonFileStore, QuotaTree, ViewPolicyRegistry } from '@agentix-e/db-node/governance';

const policies = new ViewPolicyRegistry({ store: new JsonFileStore('/var/lib/db/policies.json') });
const quotas = new QuotaTree({ store: new JsonFileStore('/var/lib/db/quotas.json') });
await policies.load();
await quotas.load();

await policies.put({ viewId: 'orders', columns: ['id', 'total'], policy: { rowFilter: 'tenant = current' } });
await quotas.set('tenant-a', { concurrency: 8, rows: 1_000, bytes: 10_000 });

const decision = quotas.admit('tenant-a/reporting', { rows: 200, bytes: 4_096 });
if (decision.admitted) {
  try {
    await runQuery();
  } finally {
    decision.release();
  }
}
```

## Why these are not part of the control plane

The control plane exposes `C-30` … `C-33` over HTTP. It does not own the state behind them, for
two reasons that both show up in production:

1. **The data path must read the same object.** A quota that the control plane stored in one map
   and the query path read from another is a quota that disagrees with itself the first time a
   `PUT` fails halfway. Here there is one tree, and the endpoint is a callback over it.
2. **A deployment without a control plane still needs the enforcement.** Plenty of nodes run
   embedded, with no listener at all. They construct these two objects and ask them directly.

Both are therefore **callback interfaces with a shipped implementation**, not HTTP shapes. The
control-plane adapters (`viewPoliciesPort`, `quotaScopesPort` in `@agentix-e/db-node/control`)
translate between the two and nothing more.

## What survives a restart

Declarations are written as **one set, in one step**. `JsonFileStore` writes a temporary file,
flushes it, and renames it over the target; `rename` is atomic within a directory, so a reader —
or a process that was killed and restarted — sees the whole previous set or the whole new one.
Saving row by row would allow a state that never existed, which is the failure the cluster
package spent iteration 212 repairing in its snapshot storage.

A file that is missing means _nothing was ever declared_; a file that is not a JSON array is a
**refusal to start**, not an empty set. A node that started with no policies because its policy
file had been truncated would serve reads the operator believed were filtered, and the failure
would be silent in the direction of leaking data.

## Refusals: caller or node

`GovernanceError` means the _declaration_ is not one this node can honour — a view with no
columns, a scope with an empty segment, a quota of −1, a policy document that would not survive
a JSON round-trip. The control-plane adapter turns exactly that class into `400 E_PROTOCOL`.
Everything else (a full disk, a denied path, a bug) keeps travelling as an ordinary error and
becomes a `500`, because that is a condition somebody should be paged for.

| Type                   | What it is                                                        |
| ---------------------- | ----------------------------------------------------------------- |
| `ViewPolicy`           | `{ viewId, columns, policy }` — one registered view.              |
| `PolicyDocument`       | The opaque, JSON-serialisable document attached to a view.        |
| `QuotaLimits`          | `{ concurrency, rows, bytes }` for one scope.                     |
| `QuotaCost`            | `{ rows, bytes }` of one unit of work.                            |
| `QuotaRefusal`         | `E_QUOTA_CONCURRENCY`, `E_QUOTA_ROWS` or `E_QUOTA_BYTES`.         |
| `QuotaDecision`        | `{ admitted: true, release }` or `{ admitted: false, reason }`.   |
| `GovernanceStore<T>`   | `load()` / `save(rows)` — the durability seam.                    |
| `GovernanceOptions<T>` | `{ store? }` — pass a store to survive a restart, omit it to not. |

## API pages

- [`api/view-policies.md`](./api/view-policies.md) — `ViewPolicyRegistry`, `JsonFileStore`, and
  what a policy document may contain.
- [`api/quota-tree.md`](./api/quota-tree.md) — `QuotaTree`, inheritance, admission and release.

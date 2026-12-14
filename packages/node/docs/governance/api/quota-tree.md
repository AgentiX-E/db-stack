# Quota tree

Scopes are `/`-separated paths. A scope inherits from its **nearest declared ancestor**, so a
child is declared once and never restates its parent's numbers; `C-32` lists what is declared
and `C-33` replaces one scope. The data path asks the same tree before it runs a query.

```ts
import { QuotaTree } from '@agentix-e/db-node/governance';

const tree = new QuotaTree();
await tree.set('tenant-a', { concurrency: 8, rows: 1_000, bytes: 10_000 });
await tree.set('tenant-a/reporting', { concurrency: 4, rows: 500, bytes: 5_000 });

tree.resolve('tenant-a/reporting/daily'); // the reporting limits, resolved at read time
const decision = tree.admit('tenant-a/reporting', { rows: 200, bytes: 4_096 });
if (decision.admitted) {
  try {
    await runQuery();
  } finally {
    decision.release();
  }
} else {
  decision.reason; // "E_QUOTA_CONCURRENCY" | "E_QUOTA_ROWS" | "E_QUOTA_BYTES" | guard reason
}
```

## `QuotaTree`

An optional `admissionGuard` port answers whether a root scope may run work at
all. It is consulted once per `admit()` with the root segment of the scope (the
first segment before `/`), before any limits are read — so a suspended or
archived tenant is refused even when it declared no limits. Absent, admission is
unchanged. A refusal carries the guard's `reason` unchanged, or `E_QUOTA_GUARD`
when it gave none.

```ts
const tree = new QuotaTree({
  admissionGuard: (root) =>
    suspended.has(root) ? { admitted: false, reason: 'E_TENANT_SUSPENDED' } : { admitted: true },
});
tree.admit('tenant-a/reporting', { rows: 1, bytes: 1 }); // { admitted: false, reason: 'E_TENANT_SUSPENDED' }
```

The guard sees a root segment, so a tenant id used as a quota root must be
segment-safe under the scope grammar (`/^[A-Za-z0-9][A-Za-z0-9._:-]*$/`).

| Member               | Contract                                                                         |
| -------------------- | -------------------------------------------------------------------------------- |
| `load()`             | Reads the store and replaces what is in memory.                                  |
| `set(scope, limits)` | Declares or replaces one scope. Resolves `{ applied: true }` once it is durable. |
| `list()`             | Declared scopes only, ordered by name; inherited scopes are not listed.          |
| `resolve(scope)`     | The limits that bind `scope`, or `null` if nothing above it is declared.         |
| `inFlight(scope)`    | How much of the limit that binds `scope` is currently in use.                    |
| `admit(scope, cost)` | `{ admitted: true, release }` or `{ admitted: false, reason }`.                  |

## Two kinds of limit

| Limit         | Bounds                     | Whose problem it is when exceeded             |
| ------------- | -------------------------- | --------------------------------------------- |
| `rows`        | one unit of work           | the request — ask for fewer rows              |
| `bytes`       | one unit of work           | the request — project fewer columns           |
| `concurrency` | the whole subtree, at once | the caller — wait; this one clears on its own |

A unit admitted through `tenant-a/reporting` occupies a slot in `tenant-a/reporting` **and** in
`tenant-a`. That is what makes a parent limit a real ceiling: without it, a parent limited to two
units of work would let ten children run two each.

`rows` and `bytes` come from the **nearest** declaration; `concurrency` is checked against
**every** declaration on the chain. Both are resolved at read time, so lowering a parent binds
its whole subtree on the next admission, with no restart and no copy to update.

## Admission is validate-then-apply

Every refusal returns before any counter is touched, so a caller that retries a refused unit
does not leak the capacity it never received. `release` is idempotent: calling it twice is a
no-op, not a second refund — a double refund would hand one slot to two units of work and
quietly admit one more than the operator allowed.

`release` must be called exactly once when the work finishes:

```ts
const decision = tree.admit('tenant-a', { rows: 1, bytes: 1 });
if (!decision.admitted) throw new Error(decision.reason);
try {
  await runQuery();
} finally {
  decision.release();
}
```

## Lowering a limit does not abort work in flight

Aborting queries because an operator edited a number turns a configuration change into an outage
much larger than the one the change was trying to prevent. The new limit binds the next
admission, and the subtree drains into it by finishing what it started.

## `inFlight` answers about the binding declaration

`inFlight("tenant-a/reporting/daily")` reports the count for `tenant-a/reporting`, because that
is the ceiling a request on the leaf would meet. A scope with no declaration anywhere above it
reports zero — nothing is being counted for it at all.

## What a scope must be

| Rule                              | Example refused              |
| --------------------------------- | ---------------------------- |
| non-empty, at most 256 characters | `""`                         |
| every segment a path-segment name | `a b`, `a/ b`                |
| no empty segment                  | `/tenant`, `tenant/`, `a//b` |

Paths are refused rather than normalised. Normalising would make two spellings of one scope, and
`PUT /control/quotas//a/b` would become a second declaration of `a/b` that a later `GET` shows
only once.

Limits are **non-negative safe integers**. `-1` is not "unlimited" and `1.5` is not "one and a
half units of concurrency"; both would be accepted by arithmetic and then behave in ways nobody
intended.

## Durability

Pass a `GovernanceStore` to keep declarations across restarts:

```ts
import { JsonFileStore, QuotaTree } from '@agentix-e/db-node/governance';

const tree = new QuotaTree({ store: new JsonFileStore('/var/lib/db/quotas.json') });
await tree.load();
```

The store holds `{ scope, limits }` rows and is written as one set, for the same reason the view
registry is: a declaration set that is written row by row can be caught between two rows.
`GovernanceError` marks a refusal that blames the caller; see the [module page](../README.md).

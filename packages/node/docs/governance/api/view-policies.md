# View policies

The views a node publishes, with the policy document attached to each. `C-30` lists them and
`C-31` replaces one; a data face asks the same object which columns a view projects and which
document governs it.

```ts
import { JsonFileStore, ViewPolicyRegistry } from '@agentix-e/db-node/governance';

const registry = new ViewPolicyRegistry({ store: new JsonFileStore('/var/lib/db/policies.json') });
await registry.load();

await registry.put({
  viewId: 'orders',
  columns: ['id', 'total'],
  policy: { rowFilter: 'tenant = current', mask: { 'customer.email': 'hash' } },
});

registry.list(); // [ { viewId: "orders", columns: ["id", "total"], policy: { … } } ]
registry.get('orders'); // the view, or null
```

## `ViewPolicyRegistry`

| Member        | Contract                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------- |
| `load()`      | Reads the store and **replaces** what is in memory. A second call answers like a fresh process. |
| `put(view)`   | Registers or replaces one view. Resolves `{ applied: true }` once the declaration is durable.   |
| `list()`      | Every registered view, ordered by `viewId` using code-unit order.                               |
| `get(viewId)` | One view, or `null`.                                                                            |

Four decisions in that table are worth stating plainly:

- **`list` is ordered, and not by `localeCompare`.** Two nodes in one cluster must list the same
  views in the same order; `localeCompare` answers differently under a different `LC_ALL`, so a
  configuration diff between two healthy nodes would show changes that never happened.
- **Nothing is shared by reference.** `put` stores a deep copy and `list`/`get` return deep
  copies. A host that annotates a view in place would otherwise change what every later reader
  sees while the disk still held the old bytes — a node disagreeing with its own store.
- **`put` updates memory, then the disk, then rolls back.** A failed write restores the previous
  view and rethrows, so the node never enforces a declaration its own restart will not
  reproduce. The rollback is followed by one more write of the restored set, because a queued
  write serialises the map as it is when it runs and may therefore already carry the
  declaration that failed.
- **Writes are serialised.** Two overlapping `put` calls would otherwise each save the whole set,
  and whichever finished last would decide what the node believes after a restart.

## What a view must be

| Rule                               | Refusal                                                              |
| ---------------------------------- | -------------------------------------------------------------------- |
| `viewId` is a path-segment name    | letters, digits, `.`, `_`, `:`, `-`, starting with a letter or digit |
| `viewId` ≤ 128 characters          | longer ids are a payload, not a name                                 |
| `columns` is non-empty             | a view of nothing cannot be read through                             |
| no column is repeated              | `id, id` is ambiguous to every reader of the projection              |
| every column is a non-empty string | `""` and `7` are not column names                                    |
| `policy` is a JSON object          | see below                                                            |

An identifier a URL cannot carry is refused at the door because the alternative is worse than a
rejection: the view would be _stored but unreachable_, and no later request could ever name it
to replace it.

### Which documents are accepted

`put` walks the document and refuses anything that would not come back unchanged from
`JSON.stringify` → file → `JSON.parse`:

| Value in the policy | Why it is refused                                                         |
| ------------------- | ------------------------------------------------------------------------- |
| `new Date()`        | comes back as a string — a type the operator did not declare              |
| a function          | `JSON.stringify` drops the key silently                                   |
| `undefined`         | the key disappears; the operator reads back a shorter policy              |
| `1n`                | throws inside `JSON.stringify`, _after_ memory was already updated        |
| `NaN`, `Infinity`   | serialise as `null`, which reads as "no value" rather than "not a number" |
| a class instance    | only plain objects round-trip                                             |
| a cycle             | not a document; refused at 32 levels of nesting                           |

The depth bound is a refusal rather than a guard against a stack overflow: thirty-two levels of
nesting in a row filter is already a structure nobody reads, and `JSON.stringify`'s own
recursion limit differs between runtimes.

## `JsonFileStore`

The shipped `GovernanceStore`: one file, replaced in one step.

```ts
import { JsonFileStore } from '@agentix-e/db-node/governance';

const store = new JsonFileStore<string[]>('/var/lib/db/policies.json');
```

| Situation                         | Answer                                                        |
| --------------------------------- | ------------------------------------------------------------- |
| the file does not exist           | `load()` resolves `null` — a fresh node, not an empty set     |
| the file is not JSON              | `load()` **throws**, naming the path                          |
| the file is JSON but not an array | `load()` **throws** — one object is not a set of declarations |
| a write fails halfway             | the previous set is still the one on disk; no `.tmp` remains  |
| the target cannot be replaced     | the write throws, and no `.tmp` remains                       |

The temporary file is flushed with `fsync` before the rename. That is about power loss rather
than concurrency: without it the rename can reach the disk before the bytes it names, and the
file that comes back is empty. With it, a power cut loses the newest declaration and keeps the
previous one — the difference between a policy that is _old_ and a policy that is _absent_.

## Implementing your own store

`GovernanceStore<T>` is two methods:

```ts
import type { GovernanceStore } from '@agentix-e/db-node/governance';

const store: GovernanceStore<{ viewId: string }> = {
  load: async () => null,
  save: async (rows) => {
    /* one durable write of the whole set */
  },
};
```

Implement it as **one** durable write. A store that appends rows one at a time can be caught
between two of them, and the artifact is a policy set that never existed.

`GovernanceError` marks a refusal that blames the caller; see the
[module page](../README.md) for how the control plane translates it.

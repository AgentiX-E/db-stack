# @agentix-e/db-node/extension

**What an extension is handed, and the one import it may not make.**

An extension is a module the host loads. It is not a second copy of the framework: the host constructs the
provider registry, the extension registry and the process store, and hands them over as one
`ExtensionContext`. Everything in this module exists to keep that true — because an extension that imports
`@agentix-e/db-node` to build its own registry gets one that shares nothing with the host's, and nothing
anywhere reports the difference.


## Exports at a glance

| Export | Kind | Purpose |
| --- | --- | --- |
| `ExtensionContext` | type | The host's registries plus the process store |
| `createExtensionContext` | function | Builds the context; the host passes the instances it owns |
| `loadExtension` | function | Scans, refuses, then activates |
| `scanModuleSpecifiers` | function | The reader behind `E_EXTENSION_IMPORTS_CORE` |
| `ExtensionLoadError` | class | `code` plus the entry it is about |
| `CORE_PACKAGE` | constant | `@agentix-e/db-node`, in one place |
| `SharedStore` | class | Rows shared by every copy in the process |
| `sharedStore` | function | The process-wide store |
| `SHARED_STORE_KEY` | constant | The `Symbol.for` key both copies compute |
| `ExtensionRegistry` | class | Two live versions per slot: one active, one retiring |

---

## The context

```typescript
import { createExtensionContext } from '@agentix-e/db-node/extension';

const context = createExtensionContext({ host: { name: 'my-engine-host', version: '1.4.0' } });
// context.providers  — the one ProviderRegistry
// context.extensions — the one ExtensionRegistry
// context.store      — the process-wide SharedStore
```

Omitting a registry is supported so a test can stand a host up in a few lines. A production host passes the
instances it already owns: the point of the context is that there is exactly one of each.

---

## Loading an extension

```typescript
import { loadExtension, ExtensionLoadError } from '@agentix-e/db-node/extension';

try {
  const { module, activation } = await loadExtension('/app/extensions/billing/index.js', context);
} catch (error) {
  if (error instanceof ExtensionLoadError) {
    // error.code is one of:
    //   E_EXTENSION_UNREADABLE        the entry could not be read
    //   E_EXTENSION_IMPORTS_CORE      it imports @agentix-e/db-node (or a subpath)
    //   E_EXTENSION_NO_ACTIVATE       it exports no activate(context)
    //   E_EXTENSION_ACTIVATE_FAILED   activate threw; error.cause is the throw
  }
}
```

`scanModuleSpecifiers(source)` is the reader that decides the second code. It walks the text, skips
comments and template literals, and reads a string only when the token before it is `from`, `import`, or the
`(` of `require(` / `import(`. That is the difference between a guard and a grep: a comment that mentions
the core package is not an import, and a dependency named `@agentix-e/db-node-compat` is a different
package.

The scan runs **before** the module is evaluated, so a refused extension never reaches its first side
effect.

---

## The store two copies agree on

```typescript
import { sharedStore, SharedStore, SHARED_STORE_KEY } from '@agentix-e/db-node/extension';

const store = sharedStore();
store.set('billing:cursor', 42).markWriter('1.4.0');
store.get<number>('billing:cursor'); // 42
store.writers;                      // ['1.4.0']
```

Module-scope state is per-copy: `require` resolves to an absolute path and the module cache is keyed by that
path, so two copies are two module scopes. `SHARED_STORE_KEY` is created with `Symbol.for`, which registers
its key in a process-global registry — both copies compute the same symbol and therefore reach the same cell
on `globalThis`.

Three consequences worth stating:

- The store is **per process**, not per cluster. A store that survives a process boundary is the host's job.
- `markWriter(version)` is for handovers: two live versions are normal, and the interesting question is which
  versions actually reached a row.
- `ExtensionRegistry` is the other half of the same surface: it keeps at most two live versions of a slot,
  one `active` and one `retiring`, and reports both.

---

## What an extension should do instead

| Instead of | Do |
| --- | --- |
| `new ProviderRegistry()` from an import of the core package | `context.providers.registerUnique(...)` |
| A module-scope `Map` for shared rows | `context.store.set(...)` |
| `instanceof` on a framework error | `isProviderError(error)` from `@agentix-e/db-node/core` |
| Constructing a logger with its own root | Take the host's logger through the context |

A duplicate registration is not silent any more: `registerUnique` throws `E_PROVIDER_DUPLICATE` naming the
token, the holder and the newcomer, and `getSummary()` marks every row that `get()` cannot reach as
`shadowed`.

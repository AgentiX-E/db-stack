# @agentix-e/db-extension

**The published contract an extension author codes against — types only, no runtime code, no dependencies.**

A host loads extensions. An extension **may not import the host's implementation package**: a second import
is a second module scope, a second registry and a second store, and the loader refuses the module before it is
evaluated. That refusal is only reasonable if the things an extension legitimately needs are available
somewhere else. This package is that somewhere else.

## Install

```bash
npm install --save-dev @agentix-e/db-extension
```

It is a `devDependency` because nothing in it exists at runtime. A host that ships an extension bundles the
extension's own code, not this package.

## Write an extension

```typescript
import type {
  ExtensionHostIdentity,
  ExtensionModule,
  ExtensionStorePort,
} from "@agentix-e/db-extension";

interface HostContext {
  readonly host: ExtensionHostIdentity;
  readonly store: ExtensionStorePort;
}

export const extension: ExtensionModule<HostContext> = {
  activate(context) {
    context.store.set("billing:cursor", 0);
    return { slot: "billing.cursor" };
  },
};
```

`activate` is called once, with the host's context, before the host serves its first request. What it returns
is recorded and handed back to the host, which is how an extension exposes the slot it took without a second
registry.

An optional `deactivate(context, activation)` export releases what `activate` opened. The host calls it once
after the last live reference to that version drains, passing the exact context and activation it handed
out; a rejection is reported as a release failure and does not roll the handover back. A version that owns
only process-lifetime resources omits it. The module namespace itself stays in Node's ESM cache for the life
of the process — JavaScript has no module unload — so release means closing resources, not removing code.

The context is generic because it carries the host's own registries, and their types are implementation
detail. A host publishes the context type it hands out; an author writes `ExtensionModule<ThatContext>` and
gets the host's real types without the host's real package.

## What is in here, and what is not

| Export                  | Kind | What it says                                                                              |
| ----------------------- | ---- | ----------------------------------------------------------------------------------------- |
| `ExtensionHostIdentity` | type | `name` and `version` of the process doing the loading                                     |
| `ExtensionStorePort`    | type | The key/value surface an extension may rely on                                            |
| `ExtensionModule`       | type | `activate(context)`, optional `deactivate(context, activation)`, generic over the context |

Not here, on purpose:

- **No runtime code.** Every export is a type. There is nothing to instantiate and nothing to evaluate, so an
  extension cannot take a dependency on a behaviour by accident.
- **No workspace dependencies.** The contract cannot drift from a package it imports, because it imports
  none. The host's types extend these, so the host is the side that has to keep up — the correct direction.
- **No engine vocabulary.** Nothing here mentions an interface token, a registry implementation, a transport
  or a storage layout. The context carries those; their types live with the host.

## The store is synchronous, and that is a decision

An extension reads and writes while a function of its own is running. Making every access `await` would turn
a cache lookup into a scheduling decision and put a remote store's latency into a code path the extension
author never wrote.

Synchronous does not mean per-process. A host that needs rows to agree across nodes backs this port with a
transport — `MirroredStore` in `@agentix-e/db-node` is that implementation — and the extension's code does not
change. `scope` says which one it got: `'process'` means the rows live in this process only, so a counter kept
in it is one counter per member of a cluster, and `'shared'` means the other members read what this one
writes.

## What the tarball contains

Nine files: `package.json`, `LICENSE`, `README.md`, `CHANGELOG.md`, the two files `tsc` emits
(`dist/index.d.ts`, `dist/index.js`), the three source maps, and `docs/README.md` — this page.

Two of those are not decoration. `README.md` is the package page on the registry and the first file a consumer
opens in `node_modules`, and `LICENSE` has to sit in the package's own directory because a tarball holds that
directory and nothing above it — a licence at the repository root is a licence the registry never sees. Both
were missing from the first tarball this package produced, and `npm pack --dry-run --json` is what showed it.

`scripts/check-package.mjs` holds the rule for every published package here: the `license` field matches the
repository, `LICENSE` and `README.md` are in the package directory, `engines.node` states the floor,
`publishConfig.access` is `public`, no `file:` or `link:` range appears in a dependency field, `types` is the
first condition of `exports["."]`, and `files` names `dist`. The gate's strongest test is that it returns
nothing for this repository.

## Versioning

The surface is three interfaces. A breaking change to any of them is a major version, because an extension
compiled against the old shape is loaded by a host that hands it the new one, and the mismatch would be found
at `activate` time rather than at install time. Additive fields are minor; an extension never constructs a
value of these types, so a new optional member cannot break it.

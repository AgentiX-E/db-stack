# @agentix-e/db-extension

The contract an extension author codes against. **Types only** — no runtime code, no
dependencies, no engine vocabulary.

An extension is a module a host loads at boot: the host hands it a context, the
extension reads and writes through it, and the host records what `activate` returns.
This package is the shape of that exchange and nothing else, because the alternative —
importing the host's implementation package — is refused.

## Why an extension may not import the host

Importing `@agentix-e/db-node` from an extension would load a second copy of the
package: a second module scope, a second provider registry, a second store. Two
registries register the same provider twice; two stores hold two different rows under
the same key. The failure is silent, it appears in production, and it is expensive to
find from the symptom.

The loader therefore refuses the module before evaluating it, and raises
`E_EXTENSION_IMPORTS_CORE`. That refusal is only reasonable if the things an extension
legitimately needs are available somewhere else. This package is that somewhere else.

## What it publishes

| Export                          | Kind      | What it is                                                                             |
| ------------------------------- | --------- | -------------------------------------------------------------------------------------- |
| `ExtensionHostIdentity`         | interface | Who is loading (`host.name`, `host.version`)                                           |
| `ExtensionStorePort`            | interface | The key/value surface an extension may rely on                                         |
| `ExtensionLifecyclePhase`       | type      | `load`, `start`, `stop`, `unload`                                                      |
| `ExtensionResourceKind`         | type      | `pool`, `handle`, `timer`, `subscription`, `other`                                     |
| `ExtensionResource`             | interface | A resource the host tracks and releases: `name`, `kind`, `release`                     |
| `ExtensionResourceView`         | interface | A tracked resource with its phase and registration time                                |
| `ExtensionResourceFailure`      | interface | A release that failed: `name`, `message`                                               |
| `ExtensionResourceRelease`      | interface | `released` and `failures` from a scope release                                         |
| `ExtensionResourceRegistryPort` | interface | `register`, `release`, `releaseAll`, `list`, `size` for one phase scope                |
| `ExtensionLifecycleScope`       | interface | `slotId`, `version`, `phase`, `resources` passed to each lifecycle hook               |
| `ExtensionModule<TContext>`     | interface | `activate`, optional `deactivate`, and the optional lifecycle hooks                    |

The types are the whole contract, so a host implements rather than a contract that drifts:
the host's own context type extends these, which makes the host the side that has to keep
up.

## Lifecycle hooks and resource tracking

Beyond `activate` and `deactivate`, a module may export the coarse lifecycle hooks
`beforeLoad` / `load` / `afterLoad`, `beforeStart` / `afterStart`,
`beforeStop` / `afterStop` and `beforeUnload` / `unload` / `afterUnload`. Each hook
receives the host's context and an `ExtensionLifecycleScope`. Hooks around a phase run
in the order shown; `load` and `unload` share a standby scope, `start` and `stop` share a
serving scope. A hook tracks pools, handles, timers and subscriptions by calling
`scope.resources.register({ name, kind, release })`; the host's tracker releases them in
reverse registration order when the scope ends, and reports each failure instead of
losing it. Registering a duplicate name or using a closed scope is refused. A host that
calls only `activate` and `deactivate` stays correct because every new hook is
optional.

## Writing an extension

```ts
import type {
  ExtensionModule,
  ExtensionStorePort,
} from "@agentix-e/db-extension";

interface BillingContext {
  readonly host: { readonly name: string; readonly version: string };
  readonly store: ExtensionStorePort;
}

export const billing: ExtensionModule<BillingContext> = {
  activate(context) {
    context.store.set("billing:cursor", 0).markWriter(context.host.version);
    return { slot: "billing", version: context.host.version };
  },
};
```

The module exports `activate`; the host calls it once, before its first request. What
it returns is the extension's own business — the host records it and hands it back,
which is how an extension exposes the slot it took without a second registry.

A module may also export `deactivate(context, activation)`. The host calls it once
after the last live reference to that version drains, with the same context and the
same activation value `activate` returned, so an extension can close pools, timers or
watchers it opened. It is optional: a version whose resources live for the process has
nothing to release. The host treats a `deactivate` rejection as a reported release
failure; the lease has already moved on and the failure never resurrects the old version.

`ExtensionModule<TContext>` is generic because the context carries the host's
registries, and their types are implementation detail. A host publishes the context
type it hands over; an author names it here.

## The store, in three sentences

`ExtensionStorePort` is synchronous: an extension reads and writes while a function of
its own is running, and an `await` on every access would turn a cache lookup into a
scheduling decision. Synchronous does not mean _per process_ — a host that needs rows
to agree across nodes backs this port with a transport, and the extension's code does
not change. `scope` is how the extension tells the two apart: `'process'` is one cell
per process, so a budget of 60 kept in it is 60 per member of a cluster, and
`'shared'` is a store whose rows the other members read. `writers` exists for
handovers: two live versions of an extension are normal, and the interesting question
is which versions actually reached a row.

## Installing

```sh
npm install --save-dev @agentix-e/db-extension
```

A development dependency is enough: nothing here exists at runtime, so a bundler
erases it and a production install carries no bytes for it.

## Documentation

- `docs/README.md` in the tarball — the same contract, with the decisions behind each
  shape.
- [`@agentix-e/db-node/docs/extension`](https://github.com/AgentiX-E/db-stack/tree/master/packages/node/docs/extension)
  — the host side: loading, the two-version lease, and the layout diagnosis that runs
  before an extension is evaluated.

## Licence

MIT — see `LICENSE`.

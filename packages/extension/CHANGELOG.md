# Changelog

All notable changes to `@agentix-e/db-extension` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
semantic versioning: this is a contract, so a type that changes shape is a major
release even when nothing runs.

## [3.3.0] — 2026-12-25

### Added

- **Optional release hook (IT-395).** `ExtensionModule<TContext>` gains an optional
  `deactivate(context, activation)` method. A host that loaded the module calls it once
  after the last live reference to that version drains, with the same context and the
  activation value `activate` returned, so an extension can close pools, timers or
  watchers it opened. A version whose resources are process-lifetime omits it; a
  rejection is a reported release failure and does not revive the retired lease.
- **Lifecycle hooks and resource scopes (IT-396).** `ExtensionModule<TContext>` gains the
  optional hooks `beforeLoad`/`load`/`afterLoad`, `beforeStart`/`afterStart`,
  `beforeStop`/`afterStop` and `beforeUnload`/`unload`/`afterUnload`. Each hook receives an
  `ExtensionLifecycleScope` (`slotId`, `version`, `phase`, `resources`) whose
  `ExtensionResourceRegistryPort` lets the extension register `ExtensionResource` entries
  (pools, handles, timers, subscriptions) for deterministic release when the scope ends.
  New types: `ExtensionLifecyclePhase`, `ExtensionResourceKind`, `ExtensionResource`,
  `ExtensionResourceView`, `ExtensionResourceFailure`, `ExtensionResourceRelease` and
  `ExtensionResourceRegistryPort`. Every new hook is optional, so a host that calls only
  `activate` and `deactivate` stays correct.

## [3.2.0] — 2026-12-24

### Changed

- **Synchronized version line release.** No API or behavioural change in this package; it
  ships at 3.2.0 with `db-node`, `db-cluster` and `db-federation` so the stack keeps one
  version line.

## [3.1.2] — 2026-12-24

### Changed

- **Synchronized version line release.** No API or behavioural change in this package; it
  ships at 3.1.2 with `db-node`, `db-cluster` and `db-federation` so the stack keeps one
  version line.

## [3.1.1] — 2026-12-24

### Changed

- **Synchronized version line release.** No API or behavioural change in this package; it
  ships at 3.1.1 with `db-extension`, `db-node`, `db-cluster` and `db-federation` so the
  stack keeps one version line.

## [3.1.0] — 2026-12-24

### Changed

- **Synchronized version line release.** No API removal or behavioural change in this
  package; it ships at 3.1.0 with `db-extension`, `db-node`, `db-cluster` and
  `db-federation` so the stack keeps one version line.

## [3.0.0] — 2026-12-20

### Changed

- **The manifest says the package is type-only.** `novadb.typeOnly: true` is the declaration rule 12 reads
  to know that this package ships no behaviour: a type package that declared a contract would be describing
  something it cannot implement, and a gate that demanded one would be forcing it to.
- **`ExtensionStorePort.scope` is required: `'process'` or `'shared'`.** A store backed by the process is 60
  rows per process, so a budget of 60 kept in one is 60 per member of a cluster — and an extension had no way
  to see which kind it had been handed. An implementation of this port gains one property; an extension that
  only reads the port gains a question it can finally ask. Type change, so a major release at publish time.

## 2.0.0

First published release. The package was private, type-only and re-exported twenty
types from `@agentix-e/db-specs`; it is now a contract of three interfaces with no
dependencies at all.

### Added

- `ExtensionHostIdentity` — who is loading, and who is being loaded.
- `ExtensionStorePort` — the key/value surface an extension may rely on: `size`,
  `writers`, `get`, `set`, `has`, `delete`, `keys`, `markWriter`, `clear`. Synchronous
  by design, and host-backed when rows have to agree across processes.
- `ExtensionModule<TContext>` — what a module exports, generic over the host's context
  because the context carries the host's own registries.

### Removed

- The `ExtensionRegistry<T>` sketch. It described `register(name, payload)`, a shape no
  host in this repository has, and it shared a name with the host's real two-version
  registry — one `active`, one `retiring`. Publishing a name known to be wrong is the
  defect this package exists to prevent, so it was retired before the first release
  rather than deprecated after it.
- The re-export of `@agentix-e/db-specs`. A contract that imports can drift from what
  it imports; one that imports nothing cannot.

### Why the shapes are what they are

- **No runtime code.** The package installs nothing and evaluates nothing, so an
  extension cannot take a dependency on a behaviour by accident.
- **No workspace dependencies.** See above: the direction of the dependency is the
  point. The host's types extend these, so the host is the side that has to keep up.
- **No engine vocabulary.** Nothing here mentions an interface token, a registry
  implementation or a transport. Those travel in the context, and their types live with
  the host that built them.

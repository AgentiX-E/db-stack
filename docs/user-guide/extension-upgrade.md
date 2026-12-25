# Extension upgrade guide

This guide is for the host maintainer who ships extension packages and wants to replace a live
version without restarting the host process. It walks through the two-version lease, the
one-call upgrade orchestrator and the HTTP control endpoints, and states the operational
requirements and limits plainly.

## What is involved

| Piece | Package | Role |
| --- | --- | --- |
| `ExtensionModule` / `ExtensionStorePort` | `@agentix-e/db-extension` | The contract an extension is written against (types only) |
| `ExtensionRegistry` | `@agentix-e/db-node/extension` | Two live versions per slot: one `active`, one `retiring` |
| `loadExtension` | `@agentix-e/db-node/extension` | Scans, refuses and activates a new module |
| `ExtensionUpgradeOrchestrator` | `@agentix-e/db-node/extension` | `register → load → wait for drain → retire`, and undo on failure |
| `extensionUpgradesPort` | `@agentix-e/db-node/control` | Adapts the orchestrator to `C-47` / `C-48` |

The registry owns no filesystem and no transport. The host supplies the configured version
(`IExtensionConfigSource`), the live-reference check (`IReferenceGuard`) and the loader
callback. Everything below builds on those three host-owned functions.

## In-process upgrade in one call

```typescript
import {
  ExtensionRegistry,
  ExtensionUpgradeError,
  ExtensionUpgradeOrchestrator,
  loadExtension,
} from '@agentix-e/db-node/extension';
import type { ExtensionContext } from '@agentix-e/db-node/extension';

declare const context: ExtensionContext;
declare const configured: (slotId: string) => string | undefined;
declare const referenced: (slotId: string, version: string) => boolean;

const registry = new ExtensionRegistry({ version: configured }, { inUse: referenced });
registry.register('billing', '1.0.0');

const orchestrator = new ExtensionUpgradeOrchestrator({
  registry,
  load: async (slotId, version) => {
    await loadExtension(`/srv/extensions/${slotId}/${version}/index.js`, context);
  },
  retireTimeoutMs: 10_000,
  retirePollMs: 100,
});

try {
  const outcome = await orchestrator.upgrade({ slotId: 'billing', version: '2.0.0' });
  // `completed`: the new version is active and the old lease was retired.
  // `retiring`: the new version is active and the old one still has references.
  if (outcome.phase === 'retiring') {
    orchestrator.retire('billing'); // finalize once the guard reports not in use
  }
} catch (error) {
  if (error instanceof ExtensionUpgradeError) {
    // E_EXTENSION_LOAD_FAILED: the loader threw and the previous active lease
    // was restored. The slot keeps serving the old version.
  }
}
```

What the call does, in order:

1. `registry.register(slotId, version)` promotes the target version to `active` and moves the
   previous one to `retiring` (or creates the first lease for the slot).
2. `load(slotId, version)` loads and activates the new module. If it throws, the orchestrator
   calls `registry.rollback(slotId)` and throws `ExtensionUpgradeError` with
   `code: 'E_EXTENSION_LOAD_FAILED'`.
3. The orchestrator polls `registry.retire(slotId)` until the retiring version's references
   drain or `retireTimeoutMs` expires. On timeout the call returns
   `{ phase: 'retiring', pendingVersion, reason: 'E_EXTENSION_RETIRE_TIMEOUT' }` and you call
   `orchestrator.retire(slotId)` later.

The call is safe to replay: upgrading to the version that is already active returns
`loaded: false, reason: 'already-active'` without touching the lease.

## HTTP control endpoints

Mount the control server with an `extensions` port and the adapter that wraps the registry and
orchestrator:

```typescript
import { extensionUpgradesPort, rollingUpgradesPort } from '@agentix-e/db-node/control';

declare const registry: import('@agentix-e/db-node/extension').ExtensionRegistry;
declare const orchestrator: import('@agentix-e/db-node/extension').ExtensionUpgradeOrchestrator;

const extensions = extensionUpgradesPort({ registry, orchestrator });
void extensions;
```

| Endpoint | Capability | Body | Answers |
| --- | --- | --- | --- |
| `POST /control/extensions/{slotId}/upgrade` (`C-47`) | `extensions.upgrade` | `{ "version": "2.0.0", "retireTimeoutMs": 10000 }` | `ExtensionUpgradeOutcome`; `404` for an unknown slot, `409 E_CONFLICT` when the slot cannot move now |
| `POST /control/extensions/{slotId}/rollback` (`C-48`) | `extensions.rollback` | none | `ExtensionRollbackOutcome` with the restored `toVersion` |

A failed load is an exception, reported as `500` with the problem document; the slot still
exists and the previous version remains active. An unknown slot is `404` rather than a newly
created lease, so a typo cannot create state.

## Downtime and operational requirements

- **No request downtime in-process** when the host routes every call through
  `registry.resolve(slotId)` and releases references to the old module when a request finishes.
  `retire` moves the old version to `revoked` only after the guard sees no live references.
- **Host process restart is a process-level interruption.** The registry does not survive a
  restart and does not reload modules on its own. Drain the node's faces first
  (`POST /control/faces/{faceId}/drain`, `C-08`) or route traffic to another node before
  restarting the host.
- **One writer per shared key is still the host's job.** Both versions can be live during a
  handover; `MirroredStore` stamps show which version wrote each row.
- **Rollback swaps leases; it does not unload code.** After `orchestrator.rollback(slotId)`
  the previous version is `active` again and the withdrawn version is `retiring` so its
  in-flight references can finish. Call `orchestrator.retire(slotId)` once they drain.

## Limits

- The registry stores lease state only. It does **not** watch files, unload modules, close a
  previous version's resources, or coordinate across host processes; the host calls every step
  and owns those resources.
- There is no package download, signature check or distribution endpoint. `load` is the
  host's own loader (typically `loadExtension`); the host verifies and places the package.
- `GET /control/extensions` (`C-38`) stays read-only and lists loaded/refused modules.
  Reloading a data face (`C-10`) is unrelated to replacing an extension package; use `C-47`
  and `C-48` for extension leases.

## Related references

- [`@agentix-e/db-node/extension`](../../packages/node/docs/extension/README.md) — the full
  module reference, context, guard and store.
- [`@agentix-e/db-extension`](../../packages/extension/README.md) — the extension-author side.
- [Operations guide](operations.md) §3.6 and the [control surface reference](../../packages/node/docs/control/README.md)
  for `C-47`–`C-53`, the problem codes and the host ports.

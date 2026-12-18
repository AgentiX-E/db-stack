# ProviderRegistry — API Reference

## Constructor

```typescript
new ProviderRegistry();
```

Creates an empty provider registry with lifecycle phase `'created'`.

---

## Registration

### `register<T>(iface: InterfaceToken<T>, instance: T, options?: ProviderRegistrationOptions): void`

Register a provider instance under an interface token.

**Parameters:**

- `iface` — Typed interface token (created via `token<T>(namespace)`)
- `instance` — Concrete implementation of T
- `options` — Optional `{ engineType?: EngineType; priority?: number; name?: string }`

**Behavior:**

- If a higher-priority registration already exists for the same token, the new registration is stored but `get()` still returns the highest-priority instance
- Priority defaults to `0`
- Provider is not started automatically

### `registerAll<T>(registrations: Array<{ iface: InterfaceToken<T>; instance: T; options?: ProviderRegistrationOptions }>): void`

Register multiple providers in one call.

### `unregister<T>(iface: InterfaceToken<T>): void`

Remove all registrations for a given interface token.

### `clear(): void`

Remove all registrations from the registry. Active providers are not stopped.

---

## Lookup

### `has<T>(iface: InterfaceToken<T>): boolean`

Check if at least one provider is registered for the interface token.

### `get<T>(iface: InterfaceToken<T>): T`

Get the highest-priority registered instance.

**Throws:** `ProviderNotFoundError` if no registration exists for the token.

### `getAll<T>(iface: InterfaceToken<T>): T[]`

Get all registered instances for a token, sorted by priority descending.

---

## Lifecycle

### `async start(): Promise<void>`

Start all registered providers that implement `IProviderLifecycle`. Providers are started in priority order (highest first).

**Throws:** `ProviderStartError` with a `failures` array if any provider fails to start.

### `async stop(): Promise<void>`

Stop all registered providers that implement `IProviderLifecycle`. Providers are stopped in reverse priority order (lowest first).

**Throws:** `ProviderStopError` with a `failures` array if any provider fails to stop.

### `phase: LifecyclePhase` (property)

Get the current lifecycle phase: `'created' | 'starting' | 'started' | 'stopping' | 'stopped' | 'failed'`.

### `getSummary(): string`

Get a human-readable summary of all registered providers and current lifecycle phase.

---

## Error Classes

### `ProviderNotFoundError`

Thrown when `get()` is called for a token that has no registered providers.

```typescript
class ProviderNotFoundError extends Error {
  iface: InterfaceToken<unknown>;
}
```

### `ProviderStartError`

Thrown when one or more providers fail to start.

```typescript
class ProviderStartError extends Error {
  failures: Array<{ name: string; error: Error }>;
}
```

### `ProviderStopError`

Thrown when one or more providers fail to stop.

```typescript
class ProviderStopError extends Error {
  failures: Array<{ name: string; error: Error }>;
}
```

---

## InterfaceToken

### `token<T>(namespace: string): InterfaceToken<T>`

Create a typed interface token.

**Parameters:**

- `namespace` — Human-readable identifier string (e.g., `'db-ops.health.probe'`)

**Returns:** An `InterfaceToken<T>` instance with a `namespace` property.

```typescript
interface InterfaceToken<T> {
  namespace: string;
  toString(): string;
}
```

---

## IProviderLifecycle

Optional lifecycle interface that providers can implement.

```typescript
interface IProviderLifecycle {
  /** Initialize and start the provider. Idempotent. */
  start(): Promise<void>;

  /** Gracefully shut down the provider. Idempotent. */
  stop(): Promise<void>;

  /** Return health info, or null if healthy. */
  getHealth(): { ok: boolean; message?: string } | null;
}
```

---

## Duplicate registrations

### `registry.registerUnique(iface, instance, options?)`

Register, refusing to shadow a registration that is already there. `register` is a lookup table's answer:
it records both entries and `get()` returns the highest priority. That is right for a table and wrong for a
caller that believes it is the only one — a second copy of a package registering under the same token
produces two entries, one of them unreachable, and nothing reports it.

```typescript
try {
  registry.registerUnique(IHealthProbe, probe, { name: 'health.engine-b' });
} catch (error) {
  // E_PROVIDER_DUPLICATE: "health.engine-b" cannot be registered for token
  // "health.probe" — "health.engine-a" already holds it; two providers under one
  // token means one of them is unreachable while still holding whatever it opened
}
```

`ProviderDuplicateError` is the class; `error.code` is `E_PROVIDER_DUPLICATE`.

### `registry.getSummary()`

Every registration, with `shadowed: true` on the rows `get()` cannot return. Two identical rows was the
report before; one row per registration with the unreachable ones marked is the report now.

```typescript
[
  { token: 'health.probe', name: 'health.engine-b', engineType: 'engine-b', shadowed: false },
  { token: 'health.probe', name: 'health.engine-a', engineType: 'engine-a', shadowed: true },
];
```

---

## Error identity across copies

`instanceof` is a check against a class object, and a class object belongs to one copy of the module. In a
deployment with two copies of this package, an error thrown by one copy is not an instance of the other
copy's class — so `err instanceof ProviderNotFoundError` is right until the day it matters.

Every error in this module derives from `ProviderError`, and every one carries `PROVIDER_ERROR_BRAND`, a
symbol created with `Symbol.for`. Both copies compute the same symbol, so both find the same brand.

```typescript
import { isProviderError } from '@agentix-e/db-node/core';

if (isProviderError(error)) {
  // true for ProviderError, ProviderNotFoundError, ProviderDuplicateError,
  // ProviderStartError and ProviderStopError — in any copy of the package
}
```

The brand is non-enumerable, so a JSON dump of an error does not grow a symbol key. `instanceof` remains
correct inside a single module; `isProviderError` is the check that survives a split layout.

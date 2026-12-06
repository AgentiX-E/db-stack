# Identity Decision Primitives (opt-in)

This page documents the optional, host-injected identity and authorization
decision primitives exported from `@agentix-e/db-node/auth`. They are pure
decision functions and data structures: no I/O, no runtime dependency, and no
wiring into the data plane. A host that does not need identity never calls
them; a host that does supplies its own consensus log, token verifier and
principal projection through the documented ports.

These primitives realize contracts C-70, C-71, C-72, C-73, C-74, C-76, C-77
and C-81. They intentionally stop short of external infrastructure: signature
verification (OIDC/JWKS), real PostgreSQL RLS enforcement and cross-tool
differential suites require a host environment and are not part of this
engine-agnostic package.

## Bootstrap configuration (C-70)

`validateBootstrapConfig` enforces the eight-key allowlist and rejects any
subject roster. `BOOTSTRAP_CONFIG_KEYS` is the exact set of permitted keys.
`readPath` walks a dotted claim path; `claimMatches` compares an array with
`includes` and a scalar with strict equality; `principalIdOf` derives the
stable `iss|sub` key.

```typescript
import {
  validateBootstrapConfig,
  readPath,
  claimMatches,
  principalIdOf,
  BOOTSTRAP_CONFIG_KEYS,
} from '@agentix-e/db-node/auth';

const config = {
  issuer: 'https://idp.example.test/realms/db-stack',
  audience: 'db-stack-control',
  claimPath: 'groups',
  claimValue: 'super_admin',
  subjectBinding: 'iss+sub',
  bootstrapOpId: 'bootstrap:principal:root',
  contextAudience: 'db-stack-data',
  contextTtlSeconds: 300,
};
validateBootstrapConfig(config); // throws E_CONFIG_FORBIDDEN_KEY for a roster
const groups = readPath({ realm: { groups: ['super_admin'] } }, 'realm.groups');
claimMatches(groups, 'super_admin'); // true
principalIdOf({ iss: 'https://idp', sub: 'u1' }); // 'https://idp|u1'
```

## Single bootstrap root (C-71)

`BootstrapRoot` appends exactly one `BOOTSTRAP_PRINCIPAL` command with a fixed
opId on the first matching assertion. Replays return `DUPLICATE` with zero log
growth, and a tampered config cannot mint a second root once a root exists.
`isSuperAdmin` reads only the log-materialized projection.

```typescript
import { BootstrapRoot } from '@agentix-e/db-node/auth';

const root = new BootstrapRoot(config);
root.resolveAndBootstrap({ iss: 'https://idp', sub: 'root', groups: ['super_admin'] });
root.isSuperAdmin('https://idp|root'); // true
```

## Access context (C-72)

`AccessContextVerdict` decides expiry and revocation for a short-lived access
context. `MAX_CONTEXT_TTL_SECONDS` is the 300-second cap. A revoked context is
named `E_CONTEXT_REVOKED`; an expired one is `E_CONTEXT_EXPIRED`.

```typescript
import { AccessContextVerdict, MAX_CONTEXT_TTL_SECONDS } from '@agentix-e/db-node/auth';

MAX_CONTEXT_TTL_SECONDS; // 300
const verdict = AccessContextVerdict({
  principalId: 'u1', tenant: 't1', digest: 'sha256:abc',
  issuedAtMs: 1_000, ttlSeconds: 300, revoked: false, nowMs: 2_000,
});
```

## Decision engine and capabilities (C-73 / C-81)

`DecisionEngine` compiles opaque policies, evaluates requests with
default-deny + deny-overrides, and fails closed on Indeterminate at the PEP.
A decision plan is frozen and carries no SQL, driver or connection. Missing
capabilities raise `E_CAPABILITY_GAP`. `HOST_CAPABILITIES` lists the eight
declared bits.

```typescript
import { DecisionEngine, HOST_CAPABILITIES } from '@agentix-e/db-node/auth';

const engine = new DecisionEngine();
const compiled = engine.compilePolicySet({
  id: 'p1',
  rules: [{ effect: 'permit', subjectMatch: { id: 'u1' }, actionMatch: 'read' }],
});
HOST_CAPABILITIES.includes('mask'); // true
```

`AuthZEngine` is the compact role/action/resource decision engine used by the
host authorization adapter; it also fails closed by default.

## Catalog and operation sets (C-74 / C-76)

`registerResource` runs the six named registration validations.
`judgeOperationSet` returns a named verdict (`OK`, `E_MISSING_UNITS`,
`E_DUPLICATE_UNITS`, `E_UNKNOWN_UNIT`, `E_RANGE_HOLE`) rather than a boolean.
`assignOperationSets` applies a batch all-or-nothing: one failing item
materializes zero entries.

```typescript
import { registerResource, judgeOperationSet, assignOperationSets } from '@agentix-e/db-node/auth';

registerResource({ resourceId: 'relation.orders', operations: ['read'], source: 'host', integrity: 'sha256:abc' });
judgeOperationSet(['read', 'write'], ['delete'], { contiguous: false }); // E_UNKNOWN_UNIT
```

## Superadmin gate (C-77)

`SuperAdminGate` permits a protected operation only for a principal present in
the log-materialized projection; otherwise it returns
`E_SUPERADMIN_REQUIRED`.

```typescript
import { SuperAdminGate } from '@agentix-e/db-node/auth';

const gate = new SuperAdminGate(root);
gate.requireSuperAdmin('https://idp|root', 'DEFINE_ROLE'); // allowed
```

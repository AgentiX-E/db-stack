# Identity Decision Primitives (opt-in)

This page documents the optional, host-injected identity and authorization
decision primitives exported from `@agentix-e/db-node/auth`. They are pure
decision functions and data structures: no I/O, no runtime dependency, and no
wiring into the data plane. A host that does not need identity never calls
them; a host that does supplies its own consensus log, token verifier and
principal projection through the documented ports.

These primitives realize contracts C-70, C-71, C-72, C-73, C-74, C-76, C-77
and C-81. They stop short of external infrastructure: real PostgreSQL RLS
enforcement and cross-tool differential suites require a host environment and
remain outside this engine-agnostic package. Token verification now ships as a
separate opt-in surface over a host-supplied JWKS port, documented in
[SSO / OIDC Verification](sso.md); authorization-code/PKCE flows and session
cookies stay with the host IdP.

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

`AccessContextVerdict` decides expiry, revocation and class epoch for a
short-lived access context. `MAX_CONTEXT_TTL_SECONDS` is the 300-second cap. A
revoked context is named `E_CONTEXT_REVOKED`, a stale class epoch is named
`E_CONTEXT_EPOCH_MISMATCH`, and an expired one is named `E_CONTEXT_EXPIRED`.

`mintAccessContext` is the mint site. It refuses a TTL above 300 seconds with
`E_CONTEXT_TTL_EXCEEDED` (and a negative or fractional TTL with
`E_CONTEXT_TTL_INVALID`) instead of clamping silently, so the issuer learns it
cannot mint that context. `AccessContextVerdict` keeps the clamp for contexts
minted outside the helper, so its verdict for existing inputs is unchanged.

Contexts may carry `epoch` (the epoch of the tenant or principal class at mint
time). A verifier that supplies `currentEpoch` denies a mismatch, which
invalidates a whole class of contexts at once — suspending a tenant, archiving
it, or moving a principal out of it — without enumerating and revoking each one.
Absent on either side, no comparison is made.

```typescript
import { AccessContextVerdict, MAX_CONTEXT_TTL_SECONDS, mintAccessContext } from '@agentix-e/db-node/auth';

MAX_CONTEXT_TTL_SECONDS; // 300
const context = mintAccessContext({
  principalId: 'u1',
  tenant: 't1',
  digest: 'sha256:abc',
  issuedAtMs: 1_000,
  ttlSeconds: 300,
  epoch: 7,
});
const verdict = AccessContextVerdict({
  ...context,
  revoked: false,
  nowMs: 2_000,
  currentEpoch: 7,
});
// A tenant suspended since mint: { decision: 'deny', reason: 'E_CONTEXT_EPOCH_MISMATCH' }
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

### Subject-attribute conditions

A rule may carry an optional `subjectCondition` over the request subject and
context. It is evaluated with the closed condition language shared with the
tenancy bindings: the thirteen operators (`eq`, `ne`, `in`, `nin`, `exists`,
`prefix`, `lt`, `lte`, `gt`, `gte`, `all`, `any`, `not`), a 64-node budget and
depth 8. References are `subject.<claim>`, `subject.groups`, `subject.roles`,
`subject.tenant` and `context.<key>`. Claim types are preserved from
`principalToSubject`: strings, numbers, booleans, arrays and objects. Evaluation
is total — a missing attribute or a wrong type is false for `eq`/`in`/`nin` and
the numeric and prefix comparisons — and structural for arrays: `eq`/`ne`
compare arrays element by element in order, while `in`/`nin` test scalar
membership and, for an array-valued claim, share at least one element with the
list. `subject.roles` reads the top-level roles list and falls back to the
`roles` claim.

`compilePolicySet` validates every condition once and throws
`DecisionConditionError` with a named code: `E_CONDITION_OPERATOR_UNKNOWN`,
`E_CONDITION_REFERENCE_UNKNOWN`, `E_CONDITION_SHAPE_INVALID`,
`E_CONDITION_BUDGET` or `E_CONDITION_DEPTH`. `validateSubjectCondition` exposes
the same validation on its own. Deny-overrides and default-deny are unchanged,
a rule without a `subjectCondition` behaves exactly as before, and the
deterministic `requestDigest` covers the subject, resource, action, context and
each rule's condition result. Evaluation is O(rules × condition nodes) with no
I/O, clock or randomness.

```typescript
import { DecisionConditionError, DecisionEngine, validateSubjectCondition } from '@agentix-e/db-node/auth';

const engine = new DecisionEngine();
const compiled = engine.compilePolicySet({
  id: 'finance-read',
  rules: [
    {
      effect: 'permit',
      subjectMatch: { type: 'principal' },
      actionMatch: 'ledger.entry:read',
      subjectCondition: {
        all: [
          { eq: ['subject.department', 'finance'] },
          { gte: ['subject.clearance', 3] },
          { in: ['subject.groups', ['auditors']] },
        ],
      },
    },
  ],
});
const decision = engine.evaluate(
  {
    subject: {
      type: 'principal',
      id: 'https://idp|alice',
      groups: ['auditors'],
      roles: ['reader'],
      tenant: 'tenant-1',
      attributes: { department: 'finance', clearance: 4, mfa: true },
    },
    resource: { type: 'ledger.entry', id: 'e-1', attributes: {} },
    action: 'ledger.entry:read',
    context: { purpose: 'audit' },
  },
  compiled,
);
decision.decision; // 'permit'
validateSubjectCondition({ eq: ['subject.department', 'finance'] });
try {
  validateSubjectCondition({ eq: ['resource.type', 'record'] });
} catch (error) {
  if (error instanceof DecisionConditionError) error.code; // 'E_CONDITION_REFERENCE_UNKNOWN'
}
```

## Catalog and operation sets (C-74 / C-76)

`registerResource` runs the six named registration validations.
`judgeOperationSet` returns a named verdict (`OK`, `E_MISSING_UNITS`,
`E_DUPLICATE_UNITS`, `E_UNKNOWN_UNIT`, `E_RANGE_HOLE`) rather than a boolean.
`assignOperationSets` applies a batch all-or-nothing: one failing item
materializes zero entries.

An `AssignmentItem` may carry `grantorOperations` — what the grantor holds.
When supplied, every operation in `operationSet` must be one of them; otherwise
the batch is refused as `E_ESCALATION_REFUSED` with `units` naming the operations
the grantor lacks, and materializes zero entries. Being registered is not the
same as being grantable. Absent, the result and semantics are unchanged.

Two tenancy bounds are expressed on the same item, both driven by the host's
vocabulary and both additive:

- `forRole: true` marks a role definition. When `nonDelegable` supplies the
  host's closed subset of operations that may not be delegated, naming one of
  them refuses the batch as `E_TENANT_ADMIN_ONLY` with `units` naming the
  offending operations. On a binding (`forRole` absent or false) the
  classification has no effect.
- `reservedRole: true` marks a binding of a role reserved to the platform.
  Binding it without `platform: true` refuses the batch as
  `E_TENANT_ADMIN_ONLY` with no `units` (no operation is at fault).

Registration is checked first, then escalation, then the non-delegable role
definition, then the reserved-role binding; a refusal materializes zero entries.
With the new fields absent the result is bit-identical to the previous shape.

```typescript
import { registerResource, judgeOperationSet, assignOperationSets } from '@agentix-e/db-node/auth';

registerResource({ resourceId: 'relation.orders', operations: ['read'], source: 'host', integrity: 'sha256:abc' });
judgeOperationSet(['read', 'write'], ['delete'], { contiguous: false }); // E_UNKNOWN_UNIT

assignOperationSets([
  {
    roleId: 'tenant-editor',
    resourceId: 'relation.orders',
    operationSet: ['read'],
    registered: ['read', 'grant'],
    forRole: true,
    nonDelegable: ['grant'],
    grantorOperations: ['read', 'grant'],
  },
]); // OK

assignOperationSets([
  {
    roleId: 'tenant-editor',
    resourceId: 'relation.orders',
    operationSet: ['read', 'grant'],
    registered: ['read', 'grant'],
    forRole: true,
    nonDelegable: ['grant'],
    grantorOperations: ['read', 'grant'],
  },
]); // { code: 'E_TENANT_ADMIN_ONLY', materialized: 0, units: ['grant'] }

assignOperationSets([
  {
    roleId: 'tenant-admin',
    resourceId: 'relation.orders',
    operationSet: ['read'],
    registered: ['read'],
    reservedRole: true,
    grantorOperations: ['read'],
  },
]); // { code: 'E_TENANT_ADMIN_ONLY', materialized: 0 }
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

## Host-supplied tenancy vocabulary, conditions and binding masks (C-85)

The tenancy primitive owns no host name. `TenancyVocabulary` and `Catalog` are the
only tenancy entry points, and every validation and access call requires an
explicit `TenancyVocabulary` as its first argument. A host declares its resource
types with `defineTenancyVocabulary({ resourceTypes })`, which validates, freezes
and derives the namespaced operation table, then passes the returned vocabulary to
`validateResourceAttributesWith`, `validateRoleOperationsWith`,
`validateConditionWith`, `validateBindingWith` and `checkTenancyAccessWith`. The
condition language (thirteen operators, 64-node budget, depth 8), binding masks,
deny precedence, tenant-state check, derived operation naming and error codes are
the primitive's; only the closed rows are host data. A malformed vocabulary
definition (empty or duplicate verbs, invalid attribute domain, hostile type name)
is refused at definition time as `E_VOCABULARY_INVALID`.

No resource vocabulary ships with the package: there is no default vocabulary, no
built-in host table and no compatibility wrapper that omits the vocabulary argument.

```typescript
import {
  checkTenancyAccessWith,
  defineTenancyVocabulary,
  validateConditionWith,
  validateResourceAttributesWith,
  validateRoleOperationsWith,
} from '@agentix-e/db-node/auth';

const acme = defineTenancyVocabulary({
  resourceTypes: {
    'acme.ledger.entry': {
      operations: ['read', 'post'],
      attributes: { account: 'string', currency: ['USD', 'EUR'], sealed: 'boolean' },
    },
  },
});
acme.operations; // ['acme.ledger.entry:read', 'acme.ledger.entry:post']
validateRoleOperationsWith(acme, ['acme.ledger.entry:read']);
validateResourceAttributesWith(acme, 'acme.ledger.entry', { account: 'a-1', currency: 'USD' });
validateConditionWith(acme, { eq: ['context.purpose', 'audit'] }, 'acme.ledger.entry');
```

`defineTenancyVocabulary` freezes the vocabulary and each row; every row's
`operations` and `attributes` are frozen too. Every row shares `SHARED_ATTRIBUTES`
(`classification` and `region`). The vocabulary's `operations` list is derived from
the type table as namespaced operation ids (`acme.ledger.entry:read`) with no
duplicates; role definitions are validated against it with
`validateRoleOperationsWith`, which refuses an unknown verb at definition time as
`E_OPERATION_UNKNOWN`. `validateResourceAttributesWith` checks a record against its
type schema, refusing an unknown type as `E_RESOURCE_TYPE_UNKNOWN`, an unknown
attribute as `E_ATTRIBUTE_UNKNOWN` and an out-of-domain enum as
`E_ATTRIBUTE_ENUM`; `ROLE_ATTRIBUTES` declares the role attribute domains
(`clearance`, `region`, `duty`).

Selectors and binding masks use the same closed condition language:
`CONDITION_OPERATORS` lists the thirteen operators (`eq`, `ne`, `in`, `nin`,
`exists`, `prefix`, `lt`, `lte`, `gt`, `gte`, `all`, `any`, `not`), references
must be namespaced `role.*`, `resource.*` or `context.*`, and a condition is
bounded to 64 nodes and nesting depth 8. `validateConditionWith` refuses an unknown
operator, shape or reference as `E_CONDITION_INVALID` and an unknown resource or
role attribute as `E_ATTRIBUTE_UNKNOWN`; `evaluateCondition` is closed and total
— a missing attribute or wrong operand type evaluates false. All refusals are
`TenancyVocabularyError` instances carrying `code` and `detail`.

A binding is `{selector, effect}` with an optional `mask: [{property, unless}]`.
`validateBindingWith` validates the selector type and all conditions at definition
time. `checkTenancyAccessWith` reads tenant state at check time (a suspended tenant
is `E_TENANT_SUSPENDED`), lets a matching deny win over an allow
(`E_EXPLICIT_DENY`), names an unmet selector condition as `E_CONDITION_UNMET`,
and reports masked properties under `checks.masked` — evaluated with the same
closed condition language, fail-closed when a reference is missing, never
silently dropped.

```typescript
import {
  CONDITION_OPERATORS,
  ROLE_ATTRIBUTES,
  SHARED_ATTRIBUTES,
  TenancyVocabularyError,
  checkTenancyAccessWith,
  defineTenancyVocabulary,
  evaluateCondition,
  validateBindingWith,
  validateConditionWith,
  validateResourceAttributesWith,
  validateRoleOperationsWith,
  type TenancyBinding,
} from '@agentix-e/db-node/auth';

const acme = defineTenancyVocabulary({
  resourceTypes: {
    'acme.ledger.entry': {
      operations: ['read', 'post'],
      attributes: { account: 'string', currency: ['USD', 'EUR'], sealed: 'boolean' },
    },
  },
});

SHARED_ATTRIBUTES.classification;
ROLE_ATTRIBUTES.duty;
acme.operations.includes('acme.ledger.entry:read'); // true
CONDITION_OPERATORS.includes('eq'); // true

validateResourceAttributesWith(acme, 'acme.ledger.entry', {
  account: 'a-1',
  currency: 'USD',
  classification: 'internal',
  region: 'cn',
});
validateRoleOperationsWith(acme, ['acme.ledger.entry:read']);
validateConditionWith(acme, { eq: ['context.purpose', 'audit'] }, 'acme.ledger.entry');
evaluateCondition({ eq: ['context.purpose', 'audit'] }, { context: { purpose: 'audit' } }); // true

const binding: TenancyBinding = {
  selector: {
    type: 'acme.ledger.entry',
    resource: { in: ['resource.classification', ['public', 'internal']] },
  },
  effect: 'allow',
  mask: [{ property: 'accountNumber', unless: { eq: ['context.purpose', 'audit'] } }],
};
validateBindingWith(acme, binding);

const result = checkTenancyAccessWith(acme, {
  tenant: { status: 'active' },
  operation: 'acme.ledger.entry:read',
  role: { operations: ['acme.ledger.entry:read'], attributes: { duty: 'analyst' } },
  resource: {
    type: 'acme.ledger.entry',
    id: 'e-1',
    attributes: { classification: 'internal', account: 'a-1', currency: 'USD' },
  },
  bindings: [binding],
  context: { purpose: 'analytics' },
});
result.checks.masked; // ['accountNumber']

try {
  validateRoleOperationsWith(acme, ['acme.ledger.entry:explode']);
} catch (error) {
  if (error instanceof TenancyVocabularyError) error.code; // 'E_OPERATION_UNKNOWN'
}
```

Expected rejection codes for a host vocabulary are `E_VOCABULARY_INVALID` at
definition time, `E_RESOURCE_TYPE_UNKNOWN`, `E_OPERATION_UNKNOWN`,
`E_ATTRIBUTE_UNKNOWN` and `E_ATTRIBUTE_ENUM` for vocabulary rows, attributes and
operations, `E_CONDITION_INVALID` for malformed conditions, and
`E_TENANT_SUSPENDED`, `E_NOT_GRANTED`, `E_CONDITION_UNMET` and `E_EXPLICIT_DENY`
from access checks.

The repository enforces this boundary structurally with
`scripts/check-host-coupling.mjs` (rules R1–R7: host-free primitive sources, no
default vocabulary parameter on exported validators, neutral-only imports,
unreachable removed compatibility modules, manifest and neutrality closure, plus
script wiring in `pnpm verify`, `preflight` and CI). The gate fails on any
injected host literal and runs in the pre-push gate. The boundary was introduced in IT-372
([AgentiX-E/db-stack#24](https://github.com/AgentiX-E/db-stack/issues/24)).

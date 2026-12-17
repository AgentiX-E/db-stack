# Replicated audit trail

`ClusterAuditTrail` (in `src/audit/`) carries the node-side audit chain over Raft. An
append is an ordinary log entry: every replica assigns the same global position (LSN),
seals the same link in the writer's chain and answers retries from the same idempotency
table. The entry's own bytes and its 13-element pre-image are untouched — position, epoch,
idempotency key and causal parent travel in the envelope around the entry — so a trail
exported from a cluster verifies byte for byte with `verifyTrail` from
`@agentix-e/db-node/audit`.

## Wire form

| Field                                             | Meaning                                                        |
| ------------------------------------------------- | -------------------------------------------------------------- |
| `AUDIT_MARKER = '__dbAudit'`, `AUDIT_VERSION = 1` | Envelope marker and layout version                             |
| `AUDIT_ENTRY_TYPE = 'cluster-audit'`              | Entry type proposed to the log                                 |
| `id`                                              | Request id the proposing member waits on                       |
| `op: 'append'`                                    | The one operation                                              |
| `writer`                                          | Chain name (`platform`, `tenant/<id>`, ...)                    |
| `idempotencyKey`                                  | Retry identity; same key + same draft = same event             |
| `causalParentHash`                                | Chain hash of an earlier committed entry, or `null`            |
| `epoch`                                           | Leadership epoch; below the register watermark is stale        |
| `entry`                                           | Entry fields without a chain link; the register seals at apply |

`decodeAudit` answers `marker` (not ours), `version` (unknown layout) or `shape`
(unreadable). A marker-bearing unreadable entry is consumed and counted as discarded; it
never reaches the engine.

## Register and replica

- `AuditRegister.absorb` / `absorbProposed` consume audit entries; `expect` registers a
  waiter with an `unref`'d timeout; `envelope`, `range`, `entries`, `head`, `heads`,
  `verify` and `state` read the applied state.
- Apply assigns `lsn = entries + 1`, `seq = writer head + 1`, `prev = writer head hash`
  (or `GENESIS_DIGEST`), seals with `sealEntry`, and records the idempotency fingerprint.
- `AuditReplica` is an `IShardReplica` decorator: it consumes audit entries before the
  engine, reports the higher watermark, and frames the register in front of the inner
  snapshot under magic `DBAU` (`frameAudits` / `unframeAudits`). An unframed snapshot
  passes through.
- `ClusterAuditTrail` implements `IAuditCarrier`: leader-only `append`, barrier-aware
  reads (`entry`, `range`, `entries`, `head`, `heads`, `verify`, `project`), and named
  refusals.

## Failure semantics

| Event                                       | Answer                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| duplicate key, identical draft              | original envelope, `duplicate: true`, no second entry                         |
| duplicate key, different draft              | `E_AUDIT_KEY_CONFLICT` (`AuditKeyConflictError`), state unchanged             |
| command epoch below the watermark           | `E_AUDIT_EPOCH_STALE` (`AuditEpochStaleError`), state unchanged               |
| causal parent not an earlier committed hash | `E_AUDIT_CAUSAL_MISSING` (`AuditCausalParentError`)                           |
| `append` on a follower                      | `E_AUDIT_NOT_ORDERED` (`AuditNotOrderedByMemberError`), `leaderId` in a field |
| no answer within the apply deadline         | `E_AUDIT_TIMEOUT` (`AuditTimeoutError`), waiter removed                       |
| audit entry on apply                        | consumed by the register, never reaches the engine                            |

## Verification

`verifyAuditEnvelopes(envelopes, options)` (and `register.verify()` over the stored trail)
recomputes every chain link with `verifyTrail`, checks LSN continuity, idempotency-key
uniqueness, epoch monotonicity and causal-parent existence, and compares external anchor
records against committed positions and writer heads.

| Report field                         | Meaning                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `globalOrder`                        | LSNs are `1..n` with no hole or duplicate                                |
| `epochOk`                            | Envelope epochs never decrease along the log                             |
| `causalGaps`                         | Non-null parents naming no earlier committed hash                        |
| `duplicateKeys`                      | Keys repeated across envelopes                                           |
| `trail`                              | The node-side `AuditTrailVerification` (chains, anchor floor accounting) |
| `chains`                             | Writer heads in writer order                                             |
| `anchorFloor`                        | The supplied anchor floor, sorted by writer                              |
| `external.anchored`                  | True when every writer head is covered and no record failed              |
| `external.mismatched` / `unanchored` | Records with a wrong digest / naming no committed position               |

`requireAnchors: true` makes an uncovered head fail `ok`; without it a missing anchor
record is still reported as `anchored: false`.

## Read-model projection

`projectAudit(envelopes, { vocabulary, upTo })` is a pure fold over committed envelopes
through an LSN. It reads no clock, no random value and no I/O. The caller supplies a
vocabulary — the labels the projection counts — and every label outside that
declaration folds into `other`, so the key space is bounded by the declaration and
never by the data:

| Vocabulary field | Meaning                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | Stable vocabulary identifier, recorded in the projection body                                                                         |
| `operations`     | Operation labels counted by name; default `[]` (every operation folds into `other`)                                                   |
| `results`        | Result labels counted by name; default `success`, `failure`, `denied`                                                                |
| `numericFields`  | `{ name, path }` selectors over `details`; each becomes a field with sorted `{ value, count }` rows (finite numbers only)             |

`rejectCodes` keeps the fixed carrier set (`E_AUDIT_KEY_CONFLICT`, `E_AUDIT_EPOCH_STALE`,
`E_AUDIT_CAUSAL_MISSING`, `E_AUDIT_NOT_ORDERED`, `E_AUDIT_TIMEOUT`, `other`). The default
vocabulary is `DEFAULT_PROJECTION_VOCABULARY` (`id: 'default'`, no operations, no numeric
fields); the product owns no domain operation labels. A numeric `path` is a dot path into
`details`; the leading segment `details` is optional, so `details.generation` and
`generation` select the same field. Nested objects are walked; missing, non-numeric and
non-finite values are ignored.

The output carries `version` (`AUDIT_PROJECTION_VERSION` = 2), `vocabulary` (`id` plus a
domain-separated digest of the normalized definition under `AUDIT_VOCABULARY_DOMAIN`),
`lsn`, `entries`, `operations`, `results`, `rejectCodes`, `numeric`, `heads` (each
writer's chain head, writer-sorted) and `digest`. The digest is SHA-256 over
`AUDIT_PROJECTION_DOMAIN + "\n" + canonicalJson(body)` (domain
`db-cluster/audit/projection/v2`), so two nodes at the same LSN with the same history and
the same vocabulary produce byte-identical projections, while different history **or a
different vocabulary** produces a different digest. `normalizeProjectionVocabulary`
validates and normalizes a declaration and `projectVocabularyIdentity` derives its
identity without projecting a trail.

Layout migration: version 1 had a hardcoded six-label operation set and a
`details.generation` histogram (`generations` / `ungenerated`). Version 2 replaces both
with the vocabulary port and `numericFields`; the version and domain were bumped so two
nodes with different layouts can never claim agreement. A version 1 body is not read as
version 2 and the old fields no longer exist.

`ClusterAuditTrail.project({ vocabulary?, upTo? })` answers after the read barrier;
`projectAudit` refuses a bad `upTo` (`E_AUDIT_PROJECTION_RANGE`), a non-contiguous trail
(`E_AUDIT_PROJECTION_ORDER`), an entry without a valid chain link
(`E_AUDIT_PROJECTION_ENTRY`) and a malformed vocabulary
(`E_AUDIT_PROJECTION_VOCABULARY`), all as `AuditProjectionError`.

```typescript
import { DEFAULT_PROJECTION_VOCABULARY, projectAudit } from '@agentix-e/db-cluster';

const projection = projectAudit(envelopes, {
  vocabulary: {
    id: 'records',
    operations: ['record.create', 'record.store'],
    numericFields: [{ name: 'revision', path: 'details.revision' }],
  },
});
projection.vocabulary.id; // 'records'
projection.operations['record.create']; // count; unknown labels fold into operations.other
projection.numeric[0]?.rows; // sorted [{ value, count }]
DEFAULT_PROJECTION_VOCABULARY.operations; // []
```

## Identity blocks in `details`

The sealed entry is carried unchanged: an `AuditEntry` whose `details.identity`
holds the typed SSO identity block (`@agentix-e/db-node/auth`) replicates through
`AuditRegister` and `ClusterAuditTrail` byte for byte, every replica's `verify()`
checks the same pre-image, and `AuditEntry` exports still verify with node
`verifyTrail`. Identity audit operations (`identity.verify.success`,
`identity.verify.failure`, `identity.authorize`, `identity.attribute.changed`,
`identity.key.rotated`) are not part of the neutral default vocabulary and fold into
`operations.other` unless a caller declares them in its vocabulary; the projection is
at `AUDIT_PROJECTION_VERSION` 2 and its digest covers the vocabulary identity and the
documented body. See
[SSO / OIDC Verification](../../../node/docs/auth/api/sso.md) for the block schema
and the five refusal/storage rules.

## External anchors

An anchor record is the chain head `{ writer, seq, hash }`. `IAnchorWitness` is the
append-only port (`publish(record) -> Promise<boolean>`, `records()`); `AnchorWitness`
implements it in memory or as JSON lines at `path`. Both the live witness and its load
path enforce the same rules:

| Event                                            | Answer                                      |
| ------------------------------------------------ | ------------------------------------------- |
| same writer, seq and hash already recorded       | idempotent, `publish` returns `false`       |
| same writer and seq anchored to a different hash | `E_ANCHOR_CONFLICT` (`AnchorConflictError`) |
| a position below the writer's anchored head      | `E_ANCHOR_ROLLBACK` (`AnchorRollbackError`) |
| malformed record or witness line                 | `E_ANCHOR_RECORD` (`AnchorRecordError`)     |

`AuditAnchorPublisher({ trail, witness })` confirms the trail before publishing:
`publish()` reads the heads and `verify()` through the barrier, refuses a trail whose
verification failed with `E_ANCHOR_TRAIL_INVALID` (`AnchorTrailInvalidError`), then
publishes each head and reports `{ heads, written, existing }`. Its `verify(options?)`
supplies the witness records to the trail as `anchors`, so the report's `external`
section (`anchored`, `matched`, `unanchored`, `mismatched`, `headAnchored`,
`headUnanchored`) is where a missing or mismatched anchor shows up;
`requireAnchors: true` makes an uncovered head fail `ok`.

## Ports

`AuditReplicationPort` (`proposeAt`, `waitForApplied`, `isLeader`, `leaderId`, optional
`readBarrier`) is satisfied by `raftGroupAuditPort(group)` and
`raftAdapterAuditPort(adapter, { appliedTimeoutMs })`.

## Public surface

| Export                                                                                                                                                                      | Kind                     | Purpose                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------- |
| `AUDIT_MARKER`, `AUDIT_VERSION`, `AUDIT_ENTRY_TYPE`                                                                                                                         | const                    | Envelope marker `__dbAudit`, layout version 1, entry type `cluster-audit`       |
| `encodeAudit`, `decodeAudit`, `auditPayload`                                                                                                                                | function                 | Wire encode, strict decode, inner payload extraction                            |
| `AuditRegister`, `AuditTimeoutError`, `verifyAuditEnvelopes`                                                                                                                | class / function         | Deterministic apply side, timeout error, pure trail verifier                    |
| `AuditReplica`, `withAudits`, `frameAudits`, `unframeAudits`                                                                                                                | class / function         | Replica decorator, snapshot framing (`DBAU`)                                    |
| `ClusterAuditTrail`, `IAuditCarrier`                                                                                                                                        | class / interface        | Leader append client and carrier contract                                       |
| `AuditNotOrderedByMemberError`                                                                                                                                              | class                    | Follower refusal, `AUDIT_NOT_ORDERED` (`E_AUDIT_NOT_ORDERED`)                   |
| `AuditKeyConflictError`                                                                                                                                                     | class                    | Same key different draft, `AUDIT_KEY_CONFLICT` (`E_AUDIT_KEY_CONFLICT`)         |
| `AuditEpochStaleError`                                                                                                                                                      | class                    | Epoch below watermark, `AUDIT_EPOCH_STALE` (`E_AUDIT_EPOCH_STALE`)              |
| `AuditCausalParentError`                                                                                                                                                    | class                    | Parent not committed earlier, `AUDIT_CAUSAL_MISSING` (`E_AUDIT_CAUSAL_MISSING`) |
| `DEFAULT_AUDIT_TIMEOUT_MS`                                                                                                                                                  | const                    | Default apply deadline (5 000 ms)                                               |
| `raftGroupAuditPort`, `raftAdapterAuditPort`                                                                                                                                | function                 | Ports over `RaftGroup` and `RaftAdapter`                                        |
| `projectAudit`, `normalizeProjectionVocabulary`, `projectVocabularyIdentity`, `AuditProjectionError`, `DEFAULT_PROJECTION_VOCABULARY`, `PROJECTION_RESULTS`, `PROJECTION_REJECT_CODES`, `AUDIT_PROJECTION_VERSION`, `AUDIT_PROJECTION_DOMAIN`, `AUDIT_VOCABULARY_DOMAIN` | function / class / const | Deterministic read-model projection, vocabulary port and its identity           |
| `AnchorWitness`, `IAnchorWitness`, `AuditAnchorPublisher`                                                                                                                   | class / interface        | Append-only anchor witness and confirm-then-publish path                        |
| `AnchorConflictError`, `AnchorRollbackError`, `AnchorRecordError`, `AnchorTrailInvalidError`, `ANCHOR_CONFLICT`, `ANCHOR_ROLLBACK`, `ANCHOR_RECORD`, `ANCHOR_TRAIL_INVALID` | class / const            | Named anchor refusals and codes                                                 |

## Tests

- Unit: `src/__tests__/unit/IT342-audit-register.test.ts`,
  `src/__tests__/unit/IT342-cluster-audit-trail.test.ts`,
  `src/__tests__/unit/IT344-audit-projection.test.ts`,
  `src/__tests__/unit/IT344-audit-anchors.test.ts`,
  `src/__tests__/unit/IT346-audit-hardening.test.ts` (71 cases across five suites, 100 % per
  dimension on the six files; IT-346 pins exact refusal messages, timer cleanup, framing
  boundaries and verifier invariants).
- E2E: `e2e/tests/audit-carrier.test.ts` (`AUD1..AUD12`) on three real Raft processes over
  mTLS: append and seal, retry, three writers' order and heads, verification and anchors,
  conflict, stale epoch, missing parent, follower refusal, leader kill with a
  `verifyTrail` export, whole-cluster restart, byte-identical projections at the same LSN
  across replicas, anchor publication, idempotent re-publication and tamper detection
  through a witness file, and snapshot-framed audits and artifacts surviving explicit
  Raft log compaction and a full-cluster restart (`DBAU`/`DBAR`).

# Replicated audit trail

`ClusterAuditTrail` (in `src/audit/`) carries the node-side audit chain over Raft. An
append is an ordinary log entry: every replica assigns the same global position (LSN),
seals the same link in the writer's chain and answers retries from the same idempotency
table. The entry's own bytes and its 13-element pre-image are untouched — position, epoch,
idempotency key and causal parent travel in the envelope around the entry — so a trail
exported from a cluster verifies byte for byte with `verifyTrail` from
`@agentix-e/db-node/audit`.

## Wire form

| Field | Meaning |
| ----- | ------- |
| `AUDIT_MARKER = '__dbAudit'`, `AUDIT_VERSION = 1` | Envelope marker and layout version |
| `AUDIT_ENTRY_TYPE = 'cluster-audit'` | Entry type proposed to the log |
| `id` | Request id the proposing member waits on |
| `op: 'append'` | The one operation |
| `writer` | Chain name (`platform`, `tenant/<id>`, ...) |
| `idempotencyKey` | Retry identity; same key + same draft = same event |
| `causalParentHash` | Chain hash of an earlier committed entry, or `null` |
| `epoch` | Leadership epoch; below the register watermark is stale |
| `entry` | Entry fields without a chain link; the register seals at apply |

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
  reads (`entry`, `range`, `entries`, `head`, `heads`, `verify`), and named refusals.

## Failure semantics

| Event | Answer |
| ----- | ------ |
| duplicate key, identical draft | original envelope, `duplicate: true`, no second entry |
| duplicate key, different draft | `E_AUDIT_KEY_CONFLICT` (`AuditKeyConflictError`), state unchanged |
| command epoch below the watermark | `E_AUDIT_EPOCH_STALE` (`AuditEpochStaleError`), state unchanged |
| causal parent not an earlier committed hash | `E_AUDIT_CAUSAL_MISSING` (`AuditCausalParentError`) |
| `append` on a follower | `E_AUDIT_NOT_ORDERED` (`AuditNotOrderedByMemberError`), `leaderId` in a field |
| no answer within the apply deadline | `E_AUDIT_TIMEOUT` (`AuditTimeoutError`), waiter removed |
| audit entry on apply | consumed by the register, never reaches the engine |

## Verification

`verifyAuditEnvelopes(envelopes, options)` (and `register.verify()` over the stored trail)
recomputes every chain link with `verifyTrail`, checks LSN continuity, idempotency-key
uniqueness, epoch monotonicity and causal-parent existence, and compares external anchor
records against committed positions and writer heads.

| Report field | Meaning |
| ------------ | ------- |
| `globalOrder` | LSNs are `1..n` with no hole or duplicate |
| `epochOk` | Envelope epochs never decrease along the log |
| `causalGaps` | Non-null parents naming no earlier committed hash |
| `duplicateKeys` | Keys repeated across envelopes |
| `trail` | The node-side `AuditTrailVerification` (chains, anchor floor accounting) |
| `chains` | Writer heads in writer order |
| `anchorFloor` | The supplied anchor floor, sorted by writer |
| `external.anchored` | True when every writer head is covered and no record failed |
| `external.mismatched` / `unanchored` | Records with a wrong digest / naming no committed position |

`requireAnchors: true` makes an uncovered head fail `ok`; without it a missing anchor
record is still reported as `anchored: false`.

## Ports

`AuditReplicationPort` (`proposeAt`, `waitForApplied`, `isLeader`, `leaderId`, optional
`readBarrier`) is satisfied by `raftGroupAuditPort(group)` and
`raftAdapterAuditPort(adapter, { appliedTimeoutMs })`.

## Public surface

| Export | Kind | Purpose |
| ------ | ---- | ------- |
| `AUDIT_MARKER`, `AUDIT_VERSION`, `AUDIT_ENTRY_TYPE` | const | Envelope marker `__dbAudit`, layout version 1, entry type `cluster-audit` |
| `encodeAudit`, `decodeAudit`, `auditPayload` | function | Wire encode, strict decode, inner payload extraction |
| `AuditRegister`, `AuditTimeoutError`, `verifyAuditEnvelopes` | class / function | Deterministic apply side, timeout error, pure trail verifier |
| `AuditReplica`, `withAudits`, `frameAudits`, `unframeAudits` | class / function | Replica decorator, snapshot framing (`DBAU`) |
| `ClusterAuditTrail`, `IAuditCarrier` | class / interface | Leader append client and carrier contract |
| `AuditNotOrderedByMemberError` | class | Follower refusal, `AUDIT_NOT_ORDERED` (`E_AUDIT_NOT_ORDERED`) |
| `AuditKeyConflictError` | class | Same key different draft, `AUDIT_KEY_CONFLICT` (`E_AUDIT_KEY_CONFLICT`) |
| `AuditEpochStaleError` | class | Epoch below watermark, `AUDIT_EPOCH_STALE` (`E_AUDIT_EPOCH_STALE`) |
| `AuditCausalParentError` | class | Parent not committed earlier, `AUDIT_CAUSAL_MISSING` (`E_AUDIT_CAUSAL_MISSING`) |
| `DEFAULT_AUDIT_TIMEOUT_MS` | const | Default apply deadline (5 000 ms) |
| `raftGroupAuditPort`, `raftAdapterAuditPort` | function | Ports over `RaftGroup` and `RaftAdapter` |

## Tests

- Unit: `src/__tests__/unit/IT342-audit-register.test.ts`,
  `src/__tests__/unit/IT342-cluster-audit-trail.test.ts` (37 cases, 100 % per dimension
  on the four files).
- E2E: `e2e/tests/audit-carrier.test.ts` (`AUD1..AUD9`) on three real Raft processes over
  mTLS: append and seal, retry, three writers' order and heads, verification and anchors,
  conflict, stale epoch, missing parent, follower refusal, leader kill with a
  `verifyTrail` export, and whole-cluster restart.

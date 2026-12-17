# Audit and artifact carriage across datacenters

The federation outbox carries committed audit envelopes and content-addressed artifacts
from the home datacenter to its peers. Each record is stamped with the home and epoch
that produced it, fenced on arrival, mirrored per home, and acknowledged with the same
frame format the CDC pipeline uses. The modules live in `src/carriage/` and are
engine-agnostic: the relay takes the package's `ITransport` and `IOutboxStore` ports,
and the mirror's optional `CarriageSink` is the deployment's apply hook.

## Wire form

| Field                                                      | Meaning                                                                                             |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `CARRIAGE_MARKER = '__dbCarriage'`, `CARRIAGE_VERSION = 1` | Record marker and layout version                                                                    |
| `CARRIAGE_ENTRY_TYPE = 'cluster-carriage'`                 | Outbox entry type and transport frame type                                                          |
| `kind: 'audit'`                                            | Carries a committed `AuditEnvelope` (`lsn`, `epoch`, `idempotencyKey`, `causalParentHash`, `entry`) |
| `kind: 'artifact'`                                         | Carries `{ digest, sizeBytes, content }` with canonical base64 content                              |
| `home`, `epoch`                                            | The datacenter and epoch that produced the record                                                   |

`encodeCarriedRecord` / `decodeCarriedRecord` implement the strict codec. A decode
failure is `CarriageWireError` (`CARRIAGE_WIRE = 'E_CARRIAGE_WIRE'`) with a `reason` of
`marker`, `version` or `shape`; non-canonical base64, unknown kinds and malformed
envelopes are refused at the boundary rather than guessed at.

## Home epoch fence

`CarriageFence` holds the current home and epoch. `admits(record)` refuses by name:

| Refusal                      | Code                                                    | Meaning                                                             |
| ---------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------- |
| `CarriageNotHomeError`       | `CARRIAGE_NOT_HOME` (`E_CARRIAGE_NOT_HOME`)             | The record names a home other than the current one                  |
| `CarriageEpochStaleError`    | `CARRIAGE_EPOCH_STALE` (`E_CARRIAGE_EPOCH_STALE`)       | The record's epoch is below the current epoch                       |
| `CarriageEpochUnleasedError` | `CARRIAGE_EPOCH_UNLEASED` (`E_CARRIAGE_EPOCH_UNLEASED`) | The record claims an epoch this receiver was not promoted to        |
| `CarriagePromotionError`     | `CARRIAGE_PROMOTION` (`E_CARRIAGE_PROMOTION`)           | A promotion that names no home or does not strictly raise the epoch |

`promote(home, epoch)` moves the home and raises the epoch; `state()` reports
`{ home, epoch, promotions }` as a copy.

## Receiving mirror

`CarriageInbox` fences every record and stores the accepted ones. Audit envelopes must
be the next LSN of their home's sequence and a replayed LSN with different content is
refused:

| Refusal                         | Code                                                          | Meaning                                                   |
| ------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------- |
| `CarriageAuditOrderError`       | `CARRIAGE_AUDIT_ORDER` (`E_CARRIAGE_AUDIT_ORDER`)             | An audit envelope that skips or rewinds its home's LSN    |
| `CarriageConflictError`         | `CARRIAGE_CONFLICT` (`E_CARRIAGE_CONFLICT`)                   | The same home/LSN replayed with a different envelope      |
| `CarriageArtifactMismatchError` | `CARRIAGE_ARTIFACT_MISMATCH` (`E_CARRIAGE_ARTIFACT_MISMATCH`) | Artifact bytes do not match their declared size or digest |

Each refusal increments the mirror's `refused` counter. Replays of an identical object
return `status: 'duplicate'` and increment `duplicates` without calling the sink again.
`auditEntries(home?)`, `artifacts(home?)`, `verify()` (per-home continuity summary) and
`state()` read the mirror; `CarriageSink` has optional `applyAudit` and `applyArtifact`
hooks called once per newly applied object.

## Outbox relay

`CarriageRelay` publishes a `CarriedPayload` by writing one outbox entry per target peer
(`CARRIAGE_ENTRY_TYPE`), pumping pending entries over the transport and waiting for the
peer's acknowledgement. `publish(payload, { targets? })` returns the batch `msgId` and a
verdict per target. The relay stamps each record with its current home and epoch
(`setHome(home, epoch)`); `start` / `stop` manage the timer and transport subscription.

| Condition                                | Verdict error                                               |
| ---------------------------------------- | ----------------------------------------------------------- |
| The transport returns `false` or throws  | `CARRIAGE_DELIVERY_REFUSED` (`E_CARRIAGE_DELIVERY_REFUSED`) |
| No acknowledgement before `ackTimeoutMs` | `CARRIAGE_ACK_TIMEOUT` (`E_CARRIAGE_ACK_TIMEOUT`)           |
| The mirror raised a named refusal        | The refusal code and message                                |

Backed-off outbox entries (`nextAttemptAt` in the future) are left parked until their
window passes; entries of other types and entries for unknown targets are skipped.
`status()` reports `published`, `delivered`, `refused`, `received`, `pending`,
`lastError`, `connectedPeers` and the mirror's `inbox` state.

## Public surface

| Export                                                                                                                     | Kind             | Purpose                                                    |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------- |
| `CARRIAGE_MARKER`, `CARRIAGE_VERSION`, `CARRIAGE_ENTRY_TYPE`, `CARRIAGE_WIRE`                                              | const            | Marker, layout version, entry type and refusal code        |
| `CarriageWireError`, `encodeCarriedRecord`, `decodeCarriedRecord`                                                          | class / function | Strict record codec with named refusals                    |
| `CARRIAGE_NOT_HOME`, `CARRIAGE_EPOCH_STALE`, `CARRIAGE_EPOCH_UNLEASED`, `CARRIAGE_PROMOTION`                               | const            | Fence refusal codes                                        |
| `CarriageNotHomeError`, `CarriageEpochStaleError`, `CarriageEpochUnleasedError`, `CarriagePromotionError`, `CarriageFence` | class            | Home and epoch fence                                       |
| `CARRIAGE_AUDIT_ORDER`, `CARRIAGE_CONFLICT`, `CARRIAGE_ARTIFACT_MISMATCH`                                                  | const            | Mirror refusal codes                                       |
| `CarriageAuditOrderError`, `CarriageConflictError`, `CarriageArtifactMismatchError`, `CarriageInbox`                       | class            | Receiving mirror                                           |
| `CARRIAGE_DELIVERY_REFUSED`, `CARRIAGE_ACK_TIMEOUT`, `CarriageRelay`                                                       | const / class    | Outbox carrier, delivery pump and acknowledgement handling |

## Tests

- Unit: `src/__tests__/unit/IT343-carriage-records.test.ts`,
  `src/__tests__/unit/IT343-carriage-relay.test.ts` (22 cases, 100 % per dimension on
  the four modules).
- E2E: `e2e/tests/federation-carriage.test.ts` (`CAR1..CAR5`) — two independent 3-member
  Raft clusters whose leaders exchange carriage frames over TLS 1.3 mTLS: audit and
  artifact carry, duplicate re-delivery, promotion refusing the old home, stale epoch
  refusal, and the new home's records accepted without forking either mirror.

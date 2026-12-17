# Production pieces

Four things a deployment needs that the interfaces do not describe: how a backup
is verified, where it is stored, which snapshots depend on which, and how a
retention duration is written.

## Verification

### `BackupVerifier`

Computes a SHA-256 over a backup and compares it bit-exactly against what the
manifest claims.

```ts
import { BackupVerifier } from "@agentix-e/db-node/backup";

const verifier = new BackupVerifier();
const result = await verifier.verify(snapshot.snapshotId, bytes, {
  expectedChecksum: snapshot.checksum,
});

if (!result.valid) throw new Error(`backup ${snapshot.snapshotId}: ${result.error}`);
```

| Member | Contract |
|---|---|
| `verify(backupId, data, options?)` | Hashes `data` in pieces and compares the digest. `valid` is false when the checksum differs, and `error` says so. Remembers the digest so `getStoredChecksum(backupId)` can answer later |
| `verifyStream(data, options?)` | The same over an `AsyncIterable<Buffer>`, so a backup larger than memory is never held in it. `chunkCount` is the number of pieces the iterable produced |
| `calculateChecksum(data)` | The digest alone, when a caller wants to store it |

`VerifyOptions`:

| Field | Default | Meaning |
|---|---|---|
| `expectedChecksum` | — | Hex SHA-256. Compared bit-exactly when supplied; omitting it makes this a checksum computation rather than a verification |
| `chunkSize` | 64 KB | Size of the pieces the digest is updated with. It changes how many `hash.update` calls a verification makes and therefore `chunkCount` — **not** the digest, because SHA-256 over a byte sequence does not depend on where the sequence was cut. A non-positive or fractional value is refused |

`VerifyResult` carries `valid`, `computedChecksum`, the expected value when one was
supplied, `totalSize`, `chunkCount`, `durationMs` and `error`.

There is no `cleanup` option. One was declared — *"whether temporary data is
deleted after verification"* — and read by no branch, because nothing here creates
temporary data. It was deleted rather than documented: a flag the caller can set
and cannot observe is a promise about a mechanism that does not exist.

## Storage

### The `IStorageBackend` port and its conformance suite

`@agentix-e/db-node` ships the six-method `IStorageBackend` port, two neutral
backends (`FileSystemStorageBackend`, `InMemoryStorageBackend`) and
`runStorageBackendConformance(backend)`, a framework-agnostic suite that returns
`{ ok, checks }` for any implementation. Cloud-backed storage belongs to the
host extension that owns credentials, regions and vendor SDK versions; the host
constructs its backend and injects it through the port into `BackupManager`.

```typescript
import {
  BackupManager,
  DirectoryBackupSource,
  RetentionPolicyEvaluator,
  runStorageBackendConformance,
} from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';

declare const hostBackend: IStorageBackend;
const report = await runStorageBackendConformance(hostBackend);
if (!report.ok) throw new Error(JSON.stringify(report.checks.filter((check) => !check.ok)));
const backups = new BackupManager(
  new DirectoryBackupSource('/var/lib/db/data'),
  hostBackend,
  new RetentionPolicyEvaluator({ maxFullSnapshots: 7, maxTotalBytes: 5e11, keepRecent: 'P7D' }),
);
```

The suite creates a temporary staging directory, exercises `name`, `health`,
upload/list/download, prefix filtering, overwrite, missing-key refusal,
idempotent delete and `getUsageBytes`, then removes the objects it wrote. Run it
in the host extension's tests against its SDK-backed backend so every backend
answers the same contract.

The base packages declare no cloud-vendor SDK in any dependency family
(`@aws-sdk/*`, `@google-cloud/*`, `@smithy/*`, `google-auth-library` are
refused by the dependency-closure gate).

## The backup chain

An incremental stores only what changed since the snapshot named by
`parentSnapshotId`, so it is replayable only on top of that snapshot — which is in
turn replayable only on top of its own parent. Three pure functions over an
inventory keep that true. They are functions rather than manager methods because
they must agree with what a *policy* does, and because malformed metadata (a
self-reference, a cycle, a parent that was never stored) has to be testable
without concurrency in the way.

### `newestCompletedSnapshot(inventory)`

The snapshot an incremental created now should extend, or `null` when the
inventory holds no completed snapshot. Ties go to the later entry, so a directory
listing is a deterministic answer rather than a filesystem-order answer.

### `dependentsOf(inventory, snapshotId)`

Every snapshot that cannot be replayed without `snapshotId`, transitively —
including snapshots that reach it through a chain that passes through a snapshot
already deleted. A delete must cascade over this set: deleting a base and leaving
its incrementals behind produces bytes that are listed, billed and impossible to
replay.

### `unrestorableReason(inventory, snapshot)`

`null` when the snapshot can be replayed; otherwise the sentence that says why:

| Situation | Reason |
|---|---|
| The chain cycles | `parent chain of snapshot X is cyclic at Y` |
| A parent is not in the inventory | `base snapshot Y of incremental X is missing` |
| The root of the chain is not a full snapshot | `incremental snapshot X has no full snapshot at the root of its chain` |

`inventory` is a `ReadonlyMap<string, BackupMetadata>` here and a plain array in
the other two, which is not an inconsistency: a restore has already loaded the
metadata it will walk, and a delete is deciding what to load.

## Duration syntax

### `parseDurationToMs(duration)`

The values `RetentionPolicy.keepRecent` and `RetentionPolicy.minAge` accept:

| Form | Example | Meaning |
|---|---|---|
| ISO-8601 duration | `"P7D"`, `"PT1H"`, `"P1DT2H3M4S"` | Days, hours, minutes, seconds |
| A bare number | `"48"` | Hours. Kept for the form that shipped first |

Two earlier behaviours are gone on purpose: a silent `0` for input it could not
parse — a retention policy that quietly became "keep nothing" — and acceptance of
strings that look like durations and are not (`"1D"`, `"P1W"`, `"PT"`). Both now
throw, and `RetentionPolicyEvaluator` names the field:

```
RetentionPolicy.keepRecent is "1D", which is not a duration: "1D" has no duration component
```

Weeks are not accepted: `P1W` is a legal ISO-8601 duration and matches nothing here.
One spelling for one quantity is worth more than two, and the error names the field,
so a policy written with `P1W` fails at construction rather than at the first sweep.

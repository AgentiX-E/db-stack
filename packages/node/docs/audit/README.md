# @agentix-e/db-node/audit

**Audit log storage and export — record, query, prune, and export audit entries for database engine operations.**

This package provides a complete audit trail system. Components can write structured audit entries (operation, actor, resource, result, severity), query them with flexible filters, prune old entries, and export to JSON format for compliance and analysis.

---

## Features

- **Structured audit entries** — Every entry carries ID, timestamp, operation, actor, resource, result, severity, optional details, and trace ID
- **Flexible query filtering** — Filter by time range, operation, actor, result, severity with pagination (limit/offset)
- **Entry-level operations** — Write, get by ID, count, prune older than timestamp
- **JSON export** — Export to file or string, pretty-printed JSON array format
- **In-memory store** — Fast Map-based storage with ordered traversal for testing and development

`details` is covered by the frozen 13-element audit pre-image, so typed identity
blocks live under `details.identity` without changing the chain format: see
[SSO / OIDC Verification](../auth/api/sso.md) for `AuditIdentityBlock`, the
strict validator, the five named identity audit operations and the carrier
preservation guarantees from this store through cluster replication and
federation carriage.

---

## Installation

```bash
npm install @agentix-e/db-node
```

---

## Quick Start

```typescript
import { InMemoryAuditStore, JsonAuditExporter } from '@agentix-e/db-node/audit';

// Create the audit store
const store = new InMemoryAuditStore();

// Write audit entries
const id1 = await store.write({
  operation: 'USER_LOGIN',
  actor: 'alice',
  resource: 'auth/session',
  result: 'success',
  severity: 'info',
  details: { ip: '10.0.0.1' },
});

const id2 = await store.write({
  operation: 'BACKUP_CREATE',
  actor: 'system',
  resource: 'backup/weekly',
  result: 'success',
  severity: 'info',
});

// Query entries
const failedLogins = await store.query({
  operation: 'USER_LOGIN',
  result: 'failure',
});
console.log(`${failedLogins.length} failed logins`);

// Export to JSON string
const exporter = new JsonAuditExporter(store);
const json = await exporter.exportToString({ format: 'json-array' });
console.log(json);
```

---

## API Reference

### Interfaces

#### `IAuditStore`

| Method                      | Return                            | Description                                                                                                   |
| --------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `write(options)`            | `Promise<string>`                 | Write an audit entry, returns entry ID                                                                        |
| `query(filter)`             | `Promise<AuditEntry[]>`           | Query entries with filters                                                                                    |
| `get(id)`                   | `Promise<AuditEntry \| null>`     | Get entry by ID                                                                                               |
| `count(filter?)`            | `Promise<number>`                 | Count entries matching filter                                                                                 |
| `pruneOlderThan(timestamp)` | `Promise<number>`                 | Give up closed segments last written before the timestamp, recording what each held, and return how many went |
| `verify()`                  | `Promise<AuditTrailVerification>` | Walk the whole trail, check it against the anchor, and report the first break                                 |

#### `IAuditExporter`

| Method                              | Return            | Description                         |
| ----------------------------------- | ----------------- | ----------------------------------- |
| `exportToFile(outputPath, options)` | `Promise<number>` | Export to file, returns entry count |
| `exportToString(options)`           | `Promise<string>` | Export as string                    |

### Types

#### `WriteAuditEntryOptions`

| Field       | Type                                 | Required | Description                        |
| ----------- | ------------------------------------ | -------- | ---------------------------------- |
| `operation` | `string`                             | Yes      | Operation being audited            |
| `actor`     | `string`                             | Yes      | Who performed the operation        |
| `resource`  | `string`                             | Yes      | Resource acted upon                |
| `result`    | `'success' \| 'failure' \| 'denied'` | Yes      | Operation result                   |
| `severity?` | `AuditSeverity`                      | No       | Severity level (default: `'info'`) |
| `details?`  | `Record<string, unknown>`            | No       | Optional details                   |
| `traceId?`  | `string`                             | No       | Trace ID for correlation           |

#### `AuditQueryFilter`

| Field        | Type                                 | Description                      |
| ------------ | ------------------------------------ | -------------------------------- |
| `startTime?` | `Date`                               | Filter by start time (inclusive) |
| `endTime?`   | `Date`                               | Filter by end time (inclusive)   |
| `operation?` | `string`                             | Filter by operation name         |
| `actor?`     | `string`                             | Filter by actor                  |
| `result?`    | `'success' \| 'failure' \| 'denied'` | Filter by result                 |
| `severity?`  | `AuditSeverity`                      | Filter by severity level         |
| `limit?`     | `number`                             | Max results (default: 100)       |
| `offset?`    | `number`                             | Pagination offset                |

---

## Implementations

### `InMemoryAuditStore`

Full implementation of `IAuditStore`. Stores entries in a `Map<string, AuditEntry>` with an ordered array for sequential queries.

- **ID generation:** Uses `randomUUID()` from `node:crypto`
- **Query:** Sequential scan with all filter combinators ANDed together
- **Pruning:** Synchronously filters in-memory data
- **No memory limit** — entries accumulate until explicitly pruned

### `FileAuditStore`

The production store: NDJSON segments on disk, rotation by size or age, gzip
archives, retention by segment age, and queries that read across the live segment
and the archives. Reads and writes each have a port, so the trail can live
somewhere other than the local filesystem without losing either.

**A write is durable when it returns.** `write()` appends the line, syncs the file,
and — once per segment, after its first line — syncs the directory that names it.
A file's existence is a directory entry, and syncing the file does not sync the
name, so without the third step a power cut can leave the entries on the medium
and the segment unreachable. If any step fails, `write()` **rejects**: an id means
"this survives a power loss", and a store that acknowledges an entry it could not
make durable is a store that lies about the one thing it exists to record.

There is no temporary file and no `rename`. An append-only trail does not need
whole-file replacement, and it costs the segment's whole size to perform one per
line — measured at 1 000× the payload before this was changed. Because the append
is an `O_APPEND` write, two processes may append to the same trail without losing
each other's lines.

**A segment name is claimed before it is written to.** The name is chosen by reading
the directory and taking the next sequence number, which two processes can decide at
the same instant — and then both write into one file, one of them rotates it while the
other is still appending, and the reader (which prefers an archive over the plain file
of the same name) stops seeing everything written after the archive was taken. So the
name is created with `O_CREAT | O_EXCL` first; a refusal means somebody else has it,
and the store re-scans rather than guessing an offset. Two processes starting together
therefore get different segments, and concurrent writers of one _trail_ never append to
one _segment_ by accident.

**An archive is published only if it is the whole segment.** If the segment grew while
it was being compressed — a second writer, in the window between rotation and the end
of a gzip — the archive is a prefix, and publishing it would hide every line appended
after it. The partial is discarded and the plain segment stays as the single readable
name. A segment that is _gone_ is a different answer: the archive holds every byte that
was in it, so it is published, because it is now the only copy.

**One sync acknowledges a turn's worth of appends.** The append stays synchronous;
the sync moved to the end of the event-loop turn, and a file sync covers every byte
appended before it, so callers that arrive together share one round trip to the
medium. Measured on the same disk (500 entries, `O_APPEND` + `fsync`):

| Callers                  | Entries | `fsync` | Throughput       |
| ------------------------ | ------- | ------- | ---------------- |
| one at a time (serial)   | 500     | 500     | 101 entries/s    |
| 10 in flight, continuous | 500     | 50      | 981 entries/s    |
| a burst of 500 at once   | 500     | 1       | 20 646 entries/s |

A caller who waits for each write pays exactly what it paid before — one sync — so
the serial figure is unchanged and the gain belongs to concurrency. A write is
acknowledged only after the sync that covers it: a line appended _while_ a flush is
running belongs to the next flush, never to the one in flight.

```typescript
import { FileAuditStore } from '@agentix-e/db-node/audit';

const store = new FileAuditStore({
  dataDir: '/var/lib/db/audit',
  maxFileSize: 50 * 1024 * 1024, // rotate at 50 MB
  retentionDays: 90, // expire closed segments older than this
});

const id = await store.write({
  operation: 'DROP_TABLE',
  actor: 'alice',
  resource: 'orders',
  result: 'success',
});

await store.query({ actor: 'alice' }); // reads the newest segment first
await store.count({ result: 'failure' }); // a fact, not a page
await store.pruneOlderThan(new Date(Date.now() - 30 * 24 * 3600 * 1000));
await store.close(); // waits for background compression
```

| Config          | Default                 | Meaning                                                                                |
| --------------- | ----------------------- | -------------------------------------------------------------------------------------- |
| `dataDir`       | —                       | Directory the store owns; created if absent                                            |
| `maxFileSize`   | 50 MB                   | Rotate when the live segment reaches this                                              |
| `maxAgeMs`      | 24 h                    | Rotate when the live segment is this old                                               |
| `retentionDays` | 90                      | Expire closed segments older than this; `0` disables the sweep                         |
| `filePrefix`    | `audit`                 | Segment name prefix (`<prefix>-YYYYMMDD-NNNN.ndjson[.gz]`)                             |
| `maxScanLines`  | 10 000                  | Bound on what `query()` _reads and returns_; `get()`/`count()` are unbounded           |
| `segmentReader` | `readSegmentFromDisk`   | Read port: `(path, compressed) => string \| null`                                      |
| `fileSystem`    | `nodeDurableFileSystem` | Write port: `append`, `syncFile`, `syncDirectory`, `needsSeparator`                    |
| `claim`         | `O_CREAT \| O_EXCL`     | How a segment name is taken; injectable so both answers (taken, failed) are assertable |

A custom write port must be durable when each method returns — that is the whole
contract, and it is the caller's to keep:

```typescript
import { FileAuditStore, type DurableFileSystem } from '@agentix-e/db-node/audit';

const objectStore: DurableFileSystem = {
  append: (path, data) => bucket.appendObject(path, data),
  syncFile: (path) => bucket.commitObject(path),
  syncDirectory: () => {}, // object stores have no directory entries
  needsSeparator: (path) => bucket.endsWithNewline(path),
};

new FileAuditStore({ dataDir: 'audit/', fileSystem: objectStore });
```

What no test can prove, and what the guarantee therefore does not claim: that a
synced line survives a **power cut** — a killed process leaves the page cache
behind, so `SIGKILL` shows the line is in the file and not that it reached the
medium.

Two consequences worth knowing before you deploy it:

- **A rejected write may still be in the trail.** The append happens before the
  sync, and a failed `fsync` cannot be undone by truncating (that is a second write
  with its own failure mode, and the file may hold another process's bytes). So the
  promise is at-least-once across a failure, never at-most-once: on rejection, retry
  with a fresh id and reconcile duplicates downstream if that matters to you.
- **Archives are published, not written in place.** Compression writes
  `<segment>.ndjson.gz.part` and renames it, so a reader never sees an incomplete
  archive — and never has a complete segment suppressed by one. A `.part` left by a
  killed process is swept when the next store opens the directory.
- **A name and its archive are two views of one segment.** Every reader prefers an
  archive over the plain file of the same name, so the two have to agree about what
  they hold. A process that starts while another is running continues the newest open
  segment (that is what makes a restart a continuation), and when the first process
  archives that segment the second one's next append recreates the plain name. That
  used to hide the line: it was on the disk and invisible to every query. The store
  now compares its file with the archive of its own name after every append and
  before acknowledging the caller, and repairs the disagreement — an archive a longer
  file supersedes is removed, a file that carries nothing its archive does not hold is
  abandoned for a new segment, and two views with different entries are separated by
  renaming the file. A store that starts sweeps the directory for the same condition,
  which repairs the segment of a writer that died before it could. What is left is a
  window of microseconds between that check and the sync; the entry is never lost, and
  the next append or the next start repairs it.

### Tamper evidence

An append-only file records what happened. It does not, by itself, show that nothing was removed — and
"nobody edited the audit log" is a claim an auditor will test with a text editor, not with a lock.

Every entry written now carries a `chain` link:

```typescript
{
  "id": "3f2a…",
  "timestamp": "2026-11-21T09:14:03.115Z",
  "operation": "DROP_TABLE",
  "actor": "alice",
  "chain": { "writer": "b1e0…", "seq": 7, "prev": "9c4d…", "hash": "5a71…" }
}
```

`hash` is the SHA-256 of a pre-image that includes the entry's own content, its writer, its sequence
number and the previous entry **of the same writer**. Editing a line, deleting one, or inserting one by
hand breaks the chain at that point, and `verify()` names where.

The pieces are published because the rule has to be checkable by someone who does not trust the store:

| Export                                    | Meaning                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `CHAIN_DOMAIN`                            | `"db-node/audit/chain/v1"` — the domain separator, so this digest can never be confused with another protocol's |
| `GENESIS_DIGEST`                          | 64 zeros — `prev` for the first entry of a writer                                                               |
| `canonicalJson(value)`                    | JSON with keys sorted at every depth, the exact pre-image                                                       |
| `chainPreimage(entry, writer, seq, prev)` | The 13-element positional array that gets hashed                                                                |
| `chainDigest(preimage)`                   | SHA-256 hex                                                                                                     |
| `sealEntry(entry, writer, seq, prev)`     | The `AuditChainLink` a writer attaches                                                                          |
| `recomputeDigest(entry)`                  | The digest an entry _claims_, recomputed from its content                                                       |
| `verifyTrail(entries, options?)`          | Verify a sequence; returns `AuditTrailVerification`                                                             |
| `verifyPairedTrails(chains)`              | Verify each named chain and pair ops by `traceId`; returns `PairedAuditVerification`                            |
| `parseSegmentText(text)`                  | One segment's bytes as `{ entries, unparsable, tornTail }` — the reader `verify()` and the prune share          |
| `describeVerification(result)`            | One sentence for an operator                                                                                    |

The report itself is a type a consumer can write down: `AuditTrailVerification` names `ChainHead`
(`{ writer, seq, hash }`) for the head of each chain and for the floors an anchor records, and
`VerifyTrailOptions` is the shape a caller passes to `verifyTrail`.

```typescript
import { FileAuditStore, describeVerification } from '@agentix-e/db-node/audit';

const store = new FileAuditStore({ dataDir: '/var/lib/db/audit' });
const result = await store.verify();

if (!result.ok) {
  // "audit trail: first break: 3f2a… (content at seq 7), 1 failure(s), 0 of them unchained"
  console.error(describeVerification(result));
}
```

Seven failure reasons, each a different sentence to an operator:

| Reason         | What it means                                                                       |
| -------------- | ----------------------------------------------------------------------------------- |
| `content`      | The entry's content changed after it was sealed                                     |
| `link`         | `prev` does not name the previous entry of this writer                              |
| `sequence-gap` | The sequence numbers skip — an entry was deleted                                    |
| `anchor-gap`   | The trail resumes _above_ the position the anchor says was pruned                   |
| `anchor-link`  | The trail resumes at the anchor's position but does not name the digest it recorded |
| `unchained`    | The entry carries no link at all (written before this version, or appended by hand) |
| `unparsable`   | The line is not an audit entry                                                      |

**Verification is unbounded, and that is deliberate.** `query()` honours `maxScanLines` because a search
answers a question about a page; a verification capped the same way would answer "intact" about the part
it happened to look at. `verify()` reads every segment and every archive.

Four properties worth knowing before you rely on it:

- **Chains are per writer.** Two processes may append to one trail, and each keeps its own sequence. The
  `writer` id defaults to a fresh UUID per store construction: reusing a name across processes would
  restart the sequence and look exactly like a deleted entry.
- **Writer ids are labels, and namespacing them is sanctioned.** The chain layer never validates a writer
  id, so `tenant/<id>` and `platform` are legal chain names today; each gets its own sequence from
  `GENESIS_DIGEST`, and the `/` is covered by the digest like any other character. A deployment that gives
  each tenant its own chain relies on this contract — a future validator that rejected `/` would break
  every tenant chain silently.
- **Correlation is checkable.** `traceId` is inside the chain pre-image (`entry.traceId ?? null`), so using
  it as the cross-chain op id gives a correlation that cannot be altered without breaking the link.
  `verifyPairedTrails({ platform: platformEntries, 'tenant/acme': tenantEntries })` verifies each chain and
  reports `paired` ops (in every chain) and `unpaired` ops (with `presentIn` and `missingFrom`), plus
  `untagged` for entries that carry no `traceId`. `ok` requires every chain to verify and no op to be
  unpaired.
- **A pruned prefix is not a broken link.** Retention removes whole segments from the front; the first
  surviving entry of a writer may legitimately name a `prev` that is gone. That is why the reason is
  `sequence-gap` only for a gap _inside_ what is present.
- **It is an unkeyed digest, not a signature.** It detects an edit that was not followed by a recompute.
  An administrator who can rewrite the whole file _and_ the chain defeats it. Closing that requires a key
  the administrator does not hold, which is a decision about the deployment's threat model rather than a
  missing feature of this module.
- **A torn final line is reported, not hidden, and it is not a break.** A crash mid-append leaves an
  unterminated last line. If what landed parses, the entry is counted _and_ `tornTail` is `true`: the
  bytes are demonstrably there, and the segment was cut. If it does not parse, the fragment is
  `tornTail` again rather than an `unparsable` line — nobody promised that line, so accusing the file of
  damage would be wrong about the one thing an operator acts on. `unparsable` is for a line _between_
  others, which is a rewrite or a truncation by somebody else.
- **A segment that cannot be read makes the trail not intact.** `tornTail`, `unparsable` and
  `firstFailure` describe damage that was read; `unreadable: true` describes damage that could not be —
  a truncated archive, a volume that went away, a reader that failed. `query()` still serves every
  segment it can (an incident report must not be refused); `verify()` answers `ok: false`, because a
  verification that skipped a file it could not decode would attest to evidence it never saw.

### The anchor: a deleted prefix is a finding

A chain proves what is _present_. Delete the beginning of a trail and every remaining link still holds —
the first survivor names a `prev` nobody can see, which is exactly what a pruned trail looks like. That
forgiveness is necessary (retention prunes) and it is the one deletion the digest cannot report.

So a store records what it gives up. Before a segment is unlinked, `${filePrefix}.anchor` gains a floor
per writer: the sequence number and digest of the last entry that segment held. The file is small,
written to `${filePrefix}.anchor.part`, synced, and renamed into place, so a reader sees the old anchor
or the new one and never a torn one.

```json
{
  "version": 1,
  "generatedAt": "2026-11-22T01:02:03.000Z",
  "pruned": [{ "writer": "b1e0…", "seq": 40, "hash": "9c4d…" }]
}
```

`verify()` reads it and compares:

| What the trail says                                                     | What it means                                                                       |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| first entry is `seq` 41, anchor says 40, `prev` names the anchored hash | anchored — the record accounts for the missing forty                                |
| first entry is `seq` 43, anchor says 40                                 | `anchor-gap` — 41 and 42 are gone and nothing recorded giving them up               |
| first entry is `seq` 41, `prev` names something else                    | `anchor-link` — the entry that survived does not continue the entry that was pruned |
| first entry is `seq` 41, no anchor at all                               | `unanchored` — reported, not a failure                                              |
| the anchor exists and cannot be read                                    | `ok: false`, `anchorUnreadable: true`                                               |

The last two rows are the honest limits, and they are stated here rather than implied away:

- **A legacy trail, or one restored from an archive, starts above 1 with no record.** That is not
  tampering, and calling it tampering would make every trail written before this version unreadable. It
  is counted in `unanchored` so a reader sees it.
- **The anchor is unkeyed, like the chain it anchors.** An attacker with write access to the directory
  can delete the anchor as well as the segments, and then the trail is `unanchored` again. What the
  anchor makes possible is _accountable_ deletion: every prune the store performs is a fact a later
  verification reads, so a hand-deletion after one is a break. A trail that must resist its own
  administrator needs an external witness — the daily digest from `JsonAuditExporter`, a WORM bucket, a
  remote log — and no local file can be one.

Two rules keep the record true:

- **It is written before the unlink, and a prune that cannot write it removes nothing.** A record written
  afterwards leaves a window in which the entries are gone and nothing says why; a prune that failed to
  record is a prune that would make the hole wider.
- **It only ever rises.** Floors are per writer and monotone, so two prunes and two processes converge on
  the highest position each writer has lost. A floor for a writer whose entries are still present is not
  a lie that matters — the check is "the trail does not start _above_ the record", and a trail that
  starts below it is a restored copy.

Two things follow for operators:

- **A segment that does not verify is not pruned.** Retention deletes closed segments by age; before it
  does, the segment is read and checked as a segment (every line parsed, every link inside it holds). A
  break is evidence, and evidence is not destroyed by a cleanup — the file stays, `verify()` names it, and
  the next sweep tries again.
- **A segment that cannot be read is not pruned either.** Its floors cannot be recorded, and an
  unrecorded removal is precisely the state the anchor exists to make impossible.

### `JsonAuditExporter`

Exports entries from an `IAuditStore` to pretty-printed JSON (json-array format). Supports both file and string output.

**Constructor:** `new JsonAuditExporter(store: IAuditStore)`

---

## Usage Examples

### Security Incident Audit Trail

```typescript
import { InMemoryAuditStore } from '@agentix-e/db-node/audit';

class SecurityAuditor {
  constructor(private audit: InMemoryAuditStore) {}

  async recordLoginAttempt(username: string, ip: string, success: boolean) {
    await this.audit.write({
      operation: 'AUTH_LOGIN',
      actor: username,
      resource: `auth/login`,
      result: success ? 'success' : 'failure',
      severity: success ? 'info' : 'warning',
      details: { ip, userAgent: '...' },
    });
  }

  async detectBruteForce(threshold: number, windowMs: number) {
    const now = new Date();
    const windowStart = new Date(now.getTime() - windowMs);

    const failedLogins = await this.audit.query({
      operation: 'AUTH_LOGIN',
      result: 'failure',
      startTime: windowStart,
      endTime: now,
    });

    if (failedLogins.length >= threshold) {
      console.warn(`⚠️  Brute force detected: ${failedLogins.length} failed logins in ${windowMs / 1000}s`);
    }

    return failedLogins;
  }
}
```

### Compliance Export

```typescript
const store = new InMemoryAuditStore();
const exporter = new JsonAuditExporter(store);

// Add some entries
await store.write({
  operation: 'DATA_EXPORT',
  actor: 'admin',
  resource: 'users.csv',
  result: 'success',
  severity: 'info',
});
await store.write({
  operation: 'USER_DELETE',
  actor: 'admin',
  resource: 'users/123',
  result: 'success',
  severity: 'warning',
});

// Export for compliance
const count = await exporter.exportToFile('/audit/compliance-2026-07-12.json', {
  format: 'json-array',
  filter: { startTime: new Date('2026-07-12'), limit: 1000 },
});
console.log(`Exported ${count} entries`);
```

### Audit Pruning

```typescript
const store = new InMemoryAuditStore();

// Write some entries
await store.write({ operation: 'TEST', actor: 'tester', resource: 'test', result: 'success' });

// Prune entries older than 30 days
const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
const pruned = await store.pruneOlderThan(cutoff);

console.log(`Pruned ${pruned} entries`);
console.log(`Remaining: ${await store.count()}`);
```

---

## Testing

```bash
cd packages/node
pnpm exec vitest run src/audit   # Run the audit suite
```

---

## Dependencies

- `@agentix-e/db-node/core` (`^3.1.2`) — Provides `AuditEntry`, `AuditSeverity`, `ImportExportFormat` types

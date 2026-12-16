# Replicated content-addressed artifacts

A content-addressed artifact is identified by one SHA-256 digest of its bytes. The node-side
`ArtifactStore` (`packages/cluster/src/tiering/ArtifactStore.ts`) keeps that identity in memory:
its manifest table is a process-local `Map`, bytes come from a host-owned `IArtifactByteSource`,
and nothing about the map survives a leader change or a restart. `ClusterArtifactStore` is the
replicated layer: the manifest and the bytes commit together as an ordinary Raft log entry, so
every replica computes the same `stored` answer at the same position and a node that never held
the artifact answers for its digest after a failover.

## What is replicated

| Piece | Where it lives | What it guarantees |
| ----- | -------------- | ------------------ |
| Identity | `computeDigest` / `ArtifactDigest` | one SHA-256 hex digest, the same algorithm the node store uses |
| Manifest | `ArtifactManifest` | `digest` and `sizeBytes`, committed with the bytes that justify it |
| Wire form | `ArtifactCommand`, `ARTIFACT_MARKER`, `ARTIFACT_VERSION`, `ARTIFACT_ENTRY_TYPE` | an envelope with `id`, `op: 'put'`, `digest`, `sizeBytes` and canonical base64 `content` |
| Format | `encodeArtifact`, `decodeArtifact`, `artifactPayload`, `ArtifactDecodeFailure` | strict shape and base64 checks; a damaged envelope is consumed, never handed to the engine |
| Register | `ArtifactRegister` | deterministic apply side: `absorb`, `absorbProposed`, `expect`, `bytes`, `manifest`, `verify`, `list`, `state`, `encode`, `decode` |
| Client | `ClusterArtifactStore` | leader-only `put`, barrier-aware `get`, `verify`, `list`, `state` |

`stored` is computed by the register from its own state, never by the proposer: two members that
propose the same bytes both commit an entry and both answer `stored: true` for the first and
`stored: false` for the second, on every replica, in log order.

## Writes, reads and snapshots

```ts
import { ArtifactRegister, ClusterArtifactStore, raftAdapterArtifactPort } from '@agentix-e/db-cluster';

const register = new ArtifactRegister();
const artifacts = new ClusterArtifactStore({ port: raftAdapterArtifactPort(adapter), register });

const { manifest, stored } = await artifacts.put(bytes);
const read = await artifacts.get(manifest.digest);
const verdict = await artifacts.verify(manifest.digest, bytes);
```

- `put` requires leadership; a follower throws `ArtifactNotOrderedByMemberError` with
  `code === 'E_NOT_ORDERED'` and `leaderId` in a field. The write resolves only after this member
  applied the committed entry, and the answer is the one the register computed on apply.
- `get` waits for the port's `readBarrier()` when it is proven and then reads this replica's
  committed state; without a proof it serves the state this replica has applied. Bytes are
  returned as copies, so editing a read cannot rewrite the registry.
- `verify(digest, content)` checks the supplied content first (`E_DIGEST_MISMATCH`), then looks
  up the stored bytes (`E_NO_SOURCE` when absent).
- `ArtifactReplica` is the `IShardReplica` decorator: it consumes artifact entries before the
  engine sees them, reports the higher watermark, frames the register in front of the inner
  snapshot with `frameArtifacts`, and restores it with `unframeArtifacts` (unframed snapshots
  pass straight through).
- `raftGroupArtifactPort` and `raftAdapterArtifactPort` adapt a `RaftGroup` or a bare
  `RaftAdapter` to `ArtifactReplicationPort` (`proposeAt`, `waitForApplied`, `isLeader`,
  `leaderId`, optional `readBarrier`).

## Boundaries the implementation guarantees

- `absorb()` answers `true` for a replayed index as well as a fresh one; a version or shape
  envelope is consumed and counted once across replays and never reaches the engine.
- A committed command whose bytes do not match its declared digest answers
  `E_DIGEST_MISMATCH` (the client throws `ArtifactDigestMismatchError`); one whose size does not
  match answers `E_ARTIFACT_MALFORMED` (`ArtifactMalformedError`). Neither changes state.
- `ArtifactTimeoutError` carries `E_ARTIFACT_TIMEOUT`, the write id and the timeout; the wait
  timer is `unref`'d and is cleared when the write settles or the waiter abandons.
- A snapshot shorter than its twelve-byte header, or without the `DBAR` magic, reads as unframed;
  a header claiming more register bytes than remain is refused with the count that remained.
- Decoding a snapshot verifies every entry's digest and size and replaces the register rather
  than merging into it.

## Types

| Export | What it is |
| ------ | ---------- |
| `ArtifactStore`, `computeDigest`, `ArtifactDigest`, `ArtifactManifest`, `ArtifactResult`, `IArtifactByteSource`, `ArtifactVerificationResult` | The node-side content-addressed primitives and their digest algorithm |
| `ArtifactRegister`, `ArtifactTimeoutError` | The replicated registry and its timeout refusal |
| `ArtifactEntryView`, `ArtifactRegisterState`, `ArtifactWriteAnswer`, `PendingArtifact` | Supporting register types |
| `ArtifactReplica`, `frameArtifacts`, `unframeArtifacts`, `withArtifacts`, `ArtifactSnapshot` | The replica decorator and its snapshot frame |
| `ClusterArtifactStore`, `ClusterArtifactStoreOptions` | The client half |
| `ArtifactReplicationPort`, `ArtifactProposal` | What the client needs from the consensus layer |
| `ArtifactNotOrderedByMemberError`, `ArtifactDigestMismatchError`, `ArtifactMalformedError`, `ARTIFACT_NOT_ORDERED`, `DEFAULT_ARTIFACT_TIMEOUT_MS` | Refusals and the default apply deadline |
| `raftGroupArtifactPort`, `raftAdapterArtifactPort` | Wiring to a `RaftGroup` or a bare `RaftAdapter` |
| `ARTIFACT_MARKER`, `ARTIFACT_VERSION`, `ARTIFACT_ENTRY_TYPE`, `ArtifactCommand`, `ArtifactDecodeFailure`, `encodeArtifact`, `decodeArtifact`, `artifactPayload` | The wire format |

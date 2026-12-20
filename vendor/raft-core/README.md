# @agentix-e/db-raft-core

Raft consensus core for `@agentix-e/db-cluster` — a patched fork of
`@maboke123/raft-core` 0.2.1. Upstream is MIT licensed; see [`LICENSE`](./LICENSE) and
[`NOTICE.md`](./NOTICE.md).

```bash
npm install @agentix-e/db-raft-core
```

```ts
import { RaftNode, LogEntryType } from '@agentix-e/db-raft-core';
```

The package keeps the upstream public surface and module layout: the root entry point
exports the consensus classes, and `./testing` exports the in-memory test transport.

## Why this package exists

The upstream release 0.2.1 has four defects that the db-stack acceptance suite covers with
real multi-process clusters; the fixes live in the JavaScript that executes at runtime.
A `pnpm` patch is applied only in a workspace install, so a published
`@agentix-e/db-cluster` that depended on the upstream name would run unpatched code in
every consumer's process. This package is the patched build itself, pointed at the same
upstream base with the same entry points.

| Fix | What it changes |
| --- | --- |
| Single-voter election | a candidate whose votes already reach quorum becomes leader instead of waiting for a response no peer sends |
| Single-voter commit | a leader with no other voters advances the commit index |
| Snapshot transfer | one snapshot per peer on the wire; completion advances `nextIndex` to `lastIncludedIndex + 1` |
| Follower back-fill | rejection and conflict hints lower a stale `matchIndex` bound so a wiped follower can catch up |

Consumers install this package only through `@agentix-e/db-cluster`; the exports match
upstream so code written against `@maboke123/raft-core` keeps working when the dependency
is aliased.

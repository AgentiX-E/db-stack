# Changelog

All notable changes to `@agentix-e/db-raft-core` are recorded here. The package follows
the version line of the db-stack release it belongs to; the upstream base is
`@maboke123/raft-core` 0.2.1.

## [3.0.0] — 2026-12-20

### Changed

- **First published fork.** Ships the patched consensus core that `@agentix-e/db-cluster`
  already verifies in this repository, so consumers receive the same code instead of
  an unpatched registry dependency plus a workspace-only pnpm patch:
  - a candidate that already holds a quorum becomes leader instead of waiting for a
    `RequestVoteResponse` no peer will send (single-voter groups);
  - a leader with no other voters advances its commit index (single-voter groups);
  - snapshot transfer is bounded to one in flight per peer, advances `nextIndex` to
    `lastIncludedIndex + 1` on completion, and is not restarted per replication decision;
  - follower rejection and conflict hints lower a stale `matchIndex` bound so a follower
    that lost its storage can be back-filled.

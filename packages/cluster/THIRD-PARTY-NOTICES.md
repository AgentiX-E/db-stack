# Third-party notices

`@agentix-e/db-cluster` embeds a modified build of
[`@maboke123/raft-core`](https://www.npmjs.com/package/@maboke123/raft-core) 0.2.1
under `src/raft-core/` (published in `dist/raft-core/`), distributed under the MIT
License. The upstream copyright and permission notice are reproduced below.

The embedded build is a patched fork: a candidate that already holds a quorum
becomes leader immediately (single-voter groups); a leader with no other voters
advances its commit index; snapshot transfer keeps one snapshot in flight per
peer, advances `nextIndex` to `lastIncludedIndex + 1` and is not restarted per
replication decision; and follower rejection/conflict hints lower a stale
`matchIndex` bound so a follower that lost its storage can be back-filled.

## @maboke123/raft-core 0.2.1 — MIT License

Copyright (c) 2026 maboke123

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

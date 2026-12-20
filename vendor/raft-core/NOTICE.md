# Notice

`@agentix-e/db-raft-core` is a modified fork of
[`@maboke123/raft-core`](https://www.npmjs.com/package/@maboke123/raft-core) 0.2.1,
distributed under the MIT License. The upstream copyright notice is preserved in
[`LICENSE`](./LICENSE).

The fork exists because the fixes below live in the JavaScript that executes in a
consumer's process, and a `pnpm` patch is applied only inside this repository's own
install. Shipping the patched build as its own package is what makes a consumer of
`@agentix-e/db-cluster` run the same consensus code the acceptance suite verifies.

The changes are documented in [`README.md`](./README.md) and
[`CHANGELOG.md`](./CHANGELOG.md).

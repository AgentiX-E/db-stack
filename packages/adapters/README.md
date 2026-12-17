# db-adapters — Reference storage engines for PostgreSQL, MySQL and MongoDB

**Published `IStorageEngine` adapters that wire real databases into
`@agentix-e/db-cluster` without changing the cluster, federation or operations
layers.**

Package: `@agentix-e/db-adapters`  
Version: 0.1.0  
License: MIT

---

## What it is

The cluster package owns Raft, snapshots and replay; it asks an engine only to
implement `IStorageEngine`. This package supplies three reference
implementations:

| Entry point                       | Engine                      | Driver           |
| --------------------------------- | --------------------------- | ---------------- |
| `@agentix-e/db-adapters/postgres` | `PostgresStorageEngine`     | `pg`             |
| `@agentix-e/db-adapters/mysql`    | `MysqlStorageEngine`        | `mysql2/promise` |
| `@agentix-e/db-adapters/mongodb`  | `MongoStorageEngine`        | `mongodb`        |
| `@agentix-e/db-adapters`          | shared codec and base class | none             |

Drivers are optional dependencies and are loaded only when an engine first
touches its database. Importing the package or constructing an engine never
requires a driver.

Each adapter stores one key/value table or collection under a validated
identifier, answers the shared JSON workload (`put`, `del`, `get`, `keys`,
`size`, `nop`), produces deterministic sorted snapshots, validates a restore
before touching the database, and wraps a full restore in a transaction on the
SQL engines. Every adapter passes the published `runEngineConformance` suite
against real PostgreSQL, MySQL and MongoDB services in CI.

## Quick start

```ts
import { PostgresStorageEngine } from "@agentix-e/db-adapters/postgres";

const engine = new PostgresStorageEngine({
  connectionString: "postgres://user:pass@localhost:5432/app",
  table: "dbstack_kv",
});
```

## Conformance

```ts
import { describe, it } from "vitest";
import { runEngineConformance } from "@agentix-e/db-cluster/testing";
import { keyValueCodec } from "@agentix-e/db-adapters";
import { PostgresStorageEngine } from "@agentix-e/db-adapters/postgres";

runEngineConformance({
  label: "postgres",
  framework: { describe, it },
  create: () =>
    new PostgresStorageEngine({ connectionString: process.env.DATABASE_URL! }),
  codec: keyValueCodec,
});
```

See [docs/README.md](docs/README.md) for the API reference and operational
limits (512-character keys on the SQL adapters, one collection per database on
MongoDB, and the driver load contract).

# Storage-engine conformance fixture (private)

This directory is private test infrastructure, not a published package. It
implements the published `IStorageEngine` contract from `@agentix-e/db-cluster`
against three real database families — PostgreSQL, MySQL and MongoDB — so CI can
run the 24-check `runEngineConformance` suite against real services and prove the
contract is implementable without shipping vendor-specific adapters in the
product surface.

The fixture is owned by the private `@agentix-e/db-e2e` workspace package. Its
drivers (`pg`, `mysql2`, `mongodb`) are development dependencies of that package
and are loaded lazily by `src/driver.ts`; no vendor driver or adapter appears in
the dependency graph of a published package.

## Running

The suites read connection strings from the environment:

| Variable            | Default                                                  |
| ------------------- | -------------------------------------------------------- |
| `DBSTACK_PG_URL`    | `postgres://dbstack:dbstack@127.0.0.1:5432/dbstack_test` |
| `DBSTACK_MYSQL_URL` | `mysql://dbstack:dbstack@127.0.0.1:3306/dbstack_test`    |
| `DBSTACK_MONGO_URL` | `mongodb://127.0.0.1:27017`                              |

```bash
pnpm --filter @agentix-e/db-e2e run conformance:adapters
pnpm --filter @agentix-e/db-e2e run coverage:adapters
```

The CI `adapters` job starts PostgreSQL 16, MySQL 8.4 and MongoDB 7 service
containers, runs `coverage:adapters`, enforces the 95 % per-dimension threshold
and uploads `coverage-e2e__adapters` for the coverage gate.

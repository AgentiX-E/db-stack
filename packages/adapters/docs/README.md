# db-adapters API reference

`@agentix-e/db-adapters` publishes three reference `IStorageEngine`
implementations and the shared codec they use. The root entry point never loads
a database driver; each adapter lives on its own subpath.

## Entry points

### `PostgresStorageEngine`

`@agentix-e/db-adapters/postgres` exports `PostgresStorageEngine` and its
options interface. The engine stores state in a table with
`key VARCHAR(512) PRIMARY KEY` and `value TEXT`. Writes use
`INSERT ... ON CONFLICT`; restore replaces the table inside one transaction and
rolls back on failure.

```ts
import { PostgresStorageEngine } from "@agentix-e/db-adapters/postgres";

const engine = new PostgresStorageEngine({
  connectionString: "postgres://user:pass@localhost:5432/app",
  table: "dbstack_kv",
});
```

### `MysqlStorageEngine`

`@agentix-e/db-adapters/mysql` exports `MysqlStorageEngine`. The table uses a
binary UTF-8 collation for exact key comparison, `INSERT ... ON DUPLICATE KEY
UPDATE` for writes, and a transaction around restore.

```ts
import { MysqlStorageEngine } from "@agentix-e/db-adapters/mysql";

const engine = new MysqlStorageEngine({
  connectionString: "mysql://user:pass@localhost:3306/app",
  table: "dbstack_kv",
});
```

### `MongoStorageEngine`

`@agentix-e/db-adapters/mongodb` exports `MongoStorageEngine`. The key is the
collection `_id` and the value is the `v` field; restore deletes and re-inserts
after validation.

```ts
import { MongoStorageEngine } from "@agentix-e/db-adapters/mongodb";

const engine = new MongoStorageEngine({
  url: "mongodb://localhost:27017",
  database: "app",
  collection: "dbstack_kv",
});
```

## Shared surface

The root entry point `@agentix-e/db-adapters` exports:

- `KeyValueStorageEngine` — the abstract base that dispatches `apply`, `query`,
  `snapshot`, `restore`, `sizeInBytes` and `close` to seven storage primitives
  and enforces close-before-use rules.
- `keyValueCodec` — the codec passed to `runEngineConformance` for all three
  adapters.
- `decodeKeyValueRequest`, `encodeValueResponse`, `encodeKeysResponse`,
  `encodeSizeResponse`, `encodeSnapshot`, `decodeSnapshot` — the JSON workload
  and deterministic snapshot encoding.
- `validateIdentifier` — rejects table or collection names outside
  `[A-Za-z_][A-Za-z0-9_]{0,62}`.
- `KeyValueCodec`, `KeyValueRequest` — the exported types for codecs and decoded
  requests.

The workload accepts `put`, `del`, `nop` commands and `get`, `keys`, `size`
queries. Snapshots are `{"entries":[[key,value],...]}` sorted by UTF-8 key bytes,
so two snapshots of unchanged state are byte-identical. Restore validates the
whole payload before the database is touched; invalid input leaves the previous
state intact.

## Operating notes

- The SQL adapters limit keys to 512 characters; an oversized key makes restore
  fail and roll back.
- MongoDB replacement deletes and re-inserts; use a replica-set transaction when
  the deployment requires cross-document atomicity.
- Each driver (`pg`, `mysql2`, `mongodb`) is optional and loaded through
  `createRequire` on first use. Importing the package or constructing an engine
  does not load any driver.

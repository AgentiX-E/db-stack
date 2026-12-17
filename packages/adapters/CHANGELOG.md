# Changelog

All notable changes to `@agentix-e/db-adapters` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0]

### Added

- `PostgresStorageEngine`, `MysqlStorageEngine` and `MongoStorageEngine`, each
  implementing `IStorageEngine` over a real database with deterministic snapshots,
  validated restores and transactional replacement on the SQL engines.
- Shared JSON key/value codec (`keyValueCodec`, `decodeKeyValueRequest`,
  `encodeSnapshot`, `decodeSnapshot`) and the `KeyValueStorageEngine` base class.
- Published conformance evidence across all 24 engine checks for each adapter.

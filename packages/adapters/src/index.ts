/**
 * `@agentix-e/db-adapters` — reference `IStorageEngine` implementations for
 * PostgreSQL, MySQL and MongoDB.
 *
 * The root entry point exports the shared JSON key/value codec and base class
 * without loading any database driver. Adapters are published on subpaths so a
 * deployment installs only the driver it uses:
 *
 * ```ts
 * import { PostgresStorageEngine } from '@agentix-e/db-adapters/postgres';
 * ```
 *
 * @module index
 */

export {
  decodeKeyValueRequest,
  decodeSnapshot,
  encodeKeysResponse,
  encodeSizeResponse,
  encodeSnapshot,
  encodeValueResponse,
  keyValueCodec,
} from "./codec";
export type { KeyValueCodec, KeyValueRequest } from "./codec";
export { KeyValueStorageEngine, validateIdentifier } from "./base";

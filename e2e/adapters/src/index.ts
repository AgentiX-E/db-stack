/**
 * Private conformance fixture: `IStorageEngine` implementations for PostgreSQL,
 * MySQL and MongoDB that prove the published engine contract against real
 * database services in CI.
 *
 * This code is test infrastructure, not a product package. The fixture exports
 * the shared JSON key/value codec and base class without loading any driver so
 * each adapter suite imports only what it exercises.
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
} from './codec';
export type { KeyValueCodec, KeyValueRequest } from './codec';
export { KeyValueStorageEngine, validateIdentifier } from './base';

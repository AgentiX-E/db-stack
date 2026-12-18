/**
 * Shared dispatch for the reference storage engines.
 *
 * Every adapter only answers seven storage primitives; the command/query
 * semantics, snapshot framing and lifetime rules live here so the three drivers
 * cannot drift from the published `IStorageEngine` contract. A concrete adapter
 * supplies connection management, schema creation and the primitives; the base
 * refuses operations before validation reaches a database.
 *
 * @module base
 */

import type { EngineApplyContext, IStorageEngine } from '@agentix-e/db-cluster';
import {
  decodeKeyValueRequest,
  decodeSnapshot,
  encodeKeysResponse,
  encodeSizeResponse,
  encodeSnapshot,
  encodeValueResponse,
} from './codec';

/** Storage primitives a concrete adapter implements against one database. */
export abstract class KeyValueStorageEngine implements IStorageEngine {
  readonly name: string;

  private closed = false;

  protected constructor(name: string) {
    this.name = name;
  }

  /** Apply one committed key/value command. `nop` consumes the index only. */
  async apply(_context: EngineApplyContext, payload: Buffer): Promise<void> {
    this.assertOpen();
    const request = decodeKeyValueRequest(payload);
    switch (request.op) {
      case 'put':
        await this.writeEntry(request.key, request.value);
        return;
      case 'del':
        await this.removeEntry(request.key);
        return;
      case 'nop':
        return;
      default:
        throw new Error(`${this.name}: "${request.op}" is not a command`);
    }
  }

  /** Evaluate a key/value query against stored state. */
  async query(request: Buffer): Promise<Buffer> {
    this.assertOpen();
    const decoded = decodeKeyValueRequest(request);
    switch (decoded.op) {
      case 'get':
        return encodeValueResponse(await this.readEntry(decoded.key));
      case 'keys':
        return encodeKeysResponse(await this.listKeys());
      case 'size':
        return encodeSizeResponse(await this.totalBytes());
      default:
        throw new Error(`${this.name}: "${decoded.op}" is not a query`);
    }
  }

  /** Serialize the entire state deterministically. */
  async snapshot(): Promise<Buffer> {
    this.assertOpen();
    return encodeSnapshot(await this.listEntries());
  }

  /** Validate first, then replace the entire state. */
  async restore(snapshot: Buffer): Promise<void> {
    this.assertOpen();
    const entries = decodeSnapshot(snapshot);
    await this.replaceAll(entries);
  }

  /** UTF-8 byte size of the live keys and values; 0 when empty. */
  async sizeInBytes(): Promise<number> {
    this.assertOpen();
    return this.totalBytes();
  }

  /** Release resources; repeated calls are no-ops. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.dispose();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`${this.name}: engine is closed`);
    }
  }

  protected abstract writeEntry(key: string, value: string): Promise<void>;
  protected abstract removeEntry(key: string): Promise<void>;
  protected abstract readEntry(key: string): Promise<string | null>;
  protected abstract listKeys(): Promise<string[]>;
  protected abstract totalBytes(): Promise<number>;
  protected abstract listEntries(): Promise<Array<[string, string]>>;
  protected abstract replaceAll(entries: Array<[string, string]>): Promise<void>;
  protected abstract dispose(): Promise<void>;
}

/** Reject identifiers that would turn into SQL text instead of a known table. */
export function validateIdentifier(kind: string, value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value)) {
    throw new Error(`storage-engine conformance fixture: invalid ${kind} name "${value}"`);
  }
  return value;
}

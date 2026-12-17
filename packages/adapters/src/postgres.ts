/**
 * PostgreSQL reference adapter.
 *
 * State lives in one table (`key VARCHAR(512) PRIMARY KEY, value TEXT`) under a
 * validated identifier. Writes use `INSERT ... ON CONFLICT`, reads are ordered
 * snapshots, and restore replaces the table inside one transaction so a failed
 * insert rolls back to the previous state. The `pg` driver is loaded only when
 * the engine first touches the database.
 *
 * @module postgres
 */

import { KeyValueStorageEngine, validateIdentifier } from "./base";
import { loadDriver } from "./driver";

interface PgResult<T> {
  rows: T[];
}

interface PgClient {
  query<T>(text: string, values?: readonly unknown[]): Promise<PgResult<T>>;
  release(): void;
}

interface PgPool {
  query<T>(text: string, values?: readonly unknown[]): Promise<PgResult<T>>;
  connect(): Promise<PgClient>;
  end(): Promise<void>;
}

interface PgModule {
  Pool: new (config: { connectionString: string }) => PgPool;
}

/** Connection settings for {@link PostgresStorageEngine}. */
export interface PostgresStorageEngineOptions {
  /** PostgreSQL connection string, e.g. `postgres://user:pass@host:5432/db`. */
  connectionString: string;
  /** Table name; defaults to `dbstack_kv`. */
  table?: string;
  /** Engine name reported in logs and conformance titles; defaults to `postgres`. */
  name?: string;
}

/** An `IStorageEngine` backed by a PostgreSQL table. */
export class PostgresStorageEngine extends KeyValueStorageEngine {
  private readonly connectionString: string;
  private readonly table: string;
  private poolPromise: Promise<PgPool> | undefined;

  constructor(options: PostgresStorageEngineOptions) {
    super(options.name ?? "postgres");
    this.connectionString = options.connectionString;
    this.table = validateIdentifier("table", options.table ?? "dbstack_kv");
  }

  private pool(): Promise<PgPool> {
    this.poolPromise ??= this.openPool();
    return this.poolPromise;
  }

  private async openPool(): Promise<PgPool> {
    const { Pool } = loadDriver<PgModule>("pg");
    const pool = new Pool({ connectionString: this.connectionString });
    await pool.query(
      `CREATE TABLE IF NOT EXISTS "${this.table}" (key VARCHAR(512) PRIMARY KEY, value TEXT NOT NULL)`,
    );
    return pool;
  }

  private async rows<T>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<T[]> {
    const result = await (await this.pool()).query<T>(sql, values);
    return result.rows;
  }

  protected async writeEntry(key: string, value: string): Promise<void> {
    await this.rows(
      `INSERT INTO "${this.table}" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, value],
    );
  }

  protected async removeEntry(key: string): Promise<void> {
    await this.rows(`DELETE FROM "${this.table}" WHERE key = $1`, [key]);
  }

  protected async readEntry(key: string): Promise<string | null> {
    const [row] = await this.rows<{ value: string }>(
      `SELECT value FROM "${this.table}" WHERE key = $1`,
      [key],
    );
    return row === undefined ? null : row.value;
  }

  protected async listKeys(): Promise<string[]> {
    const rows = await this.rows<{ key: string }>(
      `SELECT key FROM "${this.table}" ORDER BY key ASC`,
    );
    return rows.map((row) => row.key);
  }

  protected async totalBytes(): Promise<number> {
    const [row] = await this.rows<{ size: string }>(
      `SELECT COALESCE(SUM(OCTET_LENGTH(key) + OCTET_LENGTH(value)), 0) AS size FROM "${this.table}"`,
    );
    return Number(row!.size);
  }

  protected async listEntries(): Promise<Array<[string, string]>> {
    const rows = await this.rows<{ key: string; value: string }>(
      `SELECT key, value FROM "${this.table}" ORDER BY key ASC`,
    );
    return rows.map((row) => [row.key, row.value]);
  }

  protected async replaceAll(entries: Array<[string, string]>): Promise<void> {
    const client = await (await this.pool()).connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM "${this.table}"`);
      for (const [key, value] of entries) {
        await client.query(
          `INSERT INTO "${this.table}" (key, value) VALUES ($1, $2)`,
          [key, value],
        );
      }
      await client.query("COMMIT");
    } catch (error: unknown) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  protected async dispose(): Promise<void> {
    if (this.poolPromise !== undefined) {
      await (await this.poolPromise).end();
    }
  }
}

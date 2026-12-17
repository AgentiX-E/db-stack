/**
 * MySQL / MariaDB reference adapter.
 *
 * State lives in one table (`k VARCHAR(512) PRIMARY KEY, v LONGTEXT`) under a
 * validated identifier with a binary UTF-8 collation so keys compare exactly.
 * Restore runs in one transaction and rolls back if an insert fails. The
 * `mysql2` driver is loaded only when the engine first touches the database.
 *
 * @module mysql
 */

import { KeyValueStorageEngine, validateIdentifier } from "./base";
import { loadDriver } from "./driver";

interface MysqlConnection {
  query<T = unknown>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<[T, unknown]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}

interface MysqlPool {
  query<T = unknown>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<[T, unknown]>;
  getConnection(): Promise<MysqlConnection>;
  end(): Promise<void>;
}

interface MysqlModule {
  createPool(connectionString: string): MysqlPool;
}

/** Connection settings for {@link MysqlStorageEngine}. */
export interface MysqlStorageEngineOptions {
  /** MySQL connection string, e.g. `mysql://user:pass@host:3306/db`. */
  connectionString: string;
  /** Table name; defaults to `dbstack_kv`. */
  table?: string;
  /** Engine name reported in logs and conformance titles; defaults to `mysql`. */
  name?: string;
}

/** An `IStorageEngine` backed by a MySQL or MariaDB table. */
export class MysqlStorageEngine extends KeyValueStorageEngine {
  private readonly connectionString: string;
  private readonly table: string;
  private poolPromise: Promise<MysqlPool> | undefined;

  constructor(options: MysqlStorageEngineOptions) {
    super(options.name ?? "mysql");
    this.connectionString = options.connectionString;
    this.table = validateIdentifier("table", options.table ?? "dbstack_kv");
  }

  private pool(): Promise<MysqlPool> {
    this.poolPromise ??= this.openPool();
    return this.poolPromise;
  }

  private async openPool(): Promise<MysqlPool> {
    const { createPool } = loadDriver<MysqlModule>("mysql2/promise");
    const pool = createPool(this.connectionString);
    await pool.query(
      `CREATE TABLE IF NOT EXISTS \`${this.table}\` (k VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY, v LONGTEXT NOT NULL)`,
    );
    return pool;
  }

  private async rows<T>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<T[]> {
    const [rows] = await (await this.pool()).query<T[]>(sql, values);
    return rows;
  }

  protected async writeEntry(key: string, value: string): Promise<void> {
    await this.rows(
      `INSERT INTO \`${this.table}\` (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`,
      [key, value],
    );
  }

  protected async removeEntry(key: string): Promise<void> {
    await this.rows(`DELETE FROM \`${this.table}\` WHERE k = ?`, [key]);
  }

  protected async readEntry(key: string): Promise<string | null> {
    const [row] = await this.rows<{ v: string }>(
      `SELECT v FROM \`${this.table}\` WHERE k = ?`,
      [key],
    );
    return row === undefined ? null : row.v;
  }

  protected async listKeys(): Promise<string[]> {
    const rows = await this.rows<{ k: string }>(
      `SELECT k FROM \`${this.table}\` ORDER BY k ASC`,
    );
    return rows.map((row) => row.k);
  }

  protected async totalBytes(): Promise<number> {
    const [row] = await this.rows<{ size: string | number }>(
      `SELECT COALESCE(SUM(OCTET_LENGTH(k) + OCTET_LENGTH(v)), 0) AS size FROM \`${this.table}\``,
    );
    return Number(row!.size);
  }

  protected async listEntries(): Promise<Array<[string, string]>> {
    const rows = await this.rows<{ k: string; v: string }>(
      `SELECT k, v FROM \`${this.table}\` ORDER BY k ASC`,
    );
    return rows.map((row) => [row.k, row.v]);
  }

  protected async replaceAll(entries: Array<[string, string]>): Promise<void> {
    const connection = await (await this.pool()).getConnection();
    try {
      await connection.beginTransaction();
      await connection.query(`DELETE FROM \`${this.table}\``);
      for (const [key, value] of entries) {
        await connection.query(
          `INSERT INTO \`${this.table}\` (k, v) VALUES (?, ?)`,
          [key, value],
        );
      }
      await connection.commit();
    } catch (error: unknown) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  protected async dispose(): Promise<void> {
    if (this.poolPromise !== undefined) {
      await (await this.poolPromise).end();
    }
  }
}

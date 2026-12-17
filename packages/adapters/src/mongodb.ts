/**
 * MongoDB reference adapter.
 *
 * State lives in one collection whose `_id` is the key and `v` is the value.
 * Snapshot and restore use the same sorted JSON representation as the SQL
 * adapters, and restore replaces the collection contents after validation. The
 * `mongodb` driver is loaded only when the engine first touches the database.
 *
 * @module mongodb
 */

import { KeyValueStorageEngine, validateIdentifier } from "./base";
import { loadDriver } from "./driver";

interface MongoDocument {
  _id: string;
  v?: string;
}

interface MongoFind {
  sort(order: Record<string, 1 | -1>): { toArray(): Promise<MongoDocument[]> };
}

interface MongoAggregate {
  toArray(): Promise<Array<{ size?: number | string }>>;
}

interface MongoCollection {
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: { upsert: boolean },
  ): Promise<unknown>;
  deleteOne(filter: Record<string, unknown>): Promise<unknown>;
  findOne(filter: Record<string, unknown>): Promise<MongoDocument | null>;
  find(filter: Record<string, unknown>): MongoFind;
  aggregate(pipeline: unknown[]): MongoAggregate;
  deleteMany(filter: Record<string, unknown>): Promise<unknown>;
  insertMany(documents: MongoDocument[]): Promise<unknown>;
}

interface MongoDatabase {
  collection(name: string): MongoCollection;
}

interface MongoClient {
  connect(): Promise<MongoClient>;
  db(name: string): MongoDatabase;
  close(): Promise<void>;
}

interface MongoModule {
  MongoClient: new (url: string) => MongoClient;
}

/** Connection settings for {@link MongoStorageEngine}. */
export interface MongoStorageEngineOptions {
  /** MongoDB connection string, e.g. `mongodb://host:27017`. */
  url: string;
  /** Database name that holds the key/value collection. */
  database: string;
  /** Collection name; defaults to `dbstack_kv`. */
  collection?: string;
  /** Engine name reported in logs and conformance titles; defaults to `mongodb`. */
  name?: string;
}

/** An `IStorageEngine` backed by a MongoDB collection. */
export class MongoStorageEngine extends KeyValueStorageEngine {
  private readonly url: string;
  private readonly database: string;
  private readonly collectionName: string;
  private clientPromise: Promise<MongoClient> | undefined;

  constructor(options: MongoStorageEngineOptions) {
    super(options.name ?? "mongodb");
    this.url = options.url;
    this.database = options.database;
    this.collectionName = validateIdentifier(
      "collection",
      options.collection ?? "dbstack_kv",
    );
  }

  private async client(): Promise<MongoClient> {
    this.clientPromise ??= this.openClient();
    return this.clientPromise;
  }

  private async openClient(): Promise<MongoClient> {
    const { MongoClient } = loadDriver<MongoModule>("mongodb");
    const client = new MongoClient(this.url);
    await client.connect();
    return client;
  }

  private async collection(): Promise<MongoCollection> {
    const client = await this.client();
    return client.db(this.database).collection(this.collectionName);
  }

  protected async writeEntry(key: string, value: string): Promise<void> {
    const collection = await this.collection();
    await collection.updateOne(
      { _id: key },
      { $set: { v: value } },
      { upsert: true },
    );
  }

  protected async removeEntry(key: string): Promise<void> {
    const collection = await this.collection();
    await collection.deleteOne({ _id: key });
  }

  protected async readEntry(key: string): Promise<string | null> {
    const collection = await this.collection();
    const document = await collection.findOne({ _id: key });
    return document === null ? null : document.v!;
  }

  protected async listKeys(): Promise<string[]> {
    const collection = await this.collection();
    const documents = await collection.find({}).sort({ _id: 1 }).toArray();
    return documents.map((document) => document._id);
  }

  protected async totalBytes(): Promise<number> {
    const collection = await this.collection();
    const [row] = await collection
      .aggregate([
        {
          $project: {
            bytes: {
              $add: [{ $strLenBytes: "$_id" }, { $strLenBytes: "$v" }],
            },
          },
        },
        { $group: { _id: null, size: { $sum: "$bytes" } } },
      ])
      .toArray();
    return row === undefined ? 0 : Number(row.size);
  }

  protected async listEntries(): Promise<Array<[string, string]>> {
    const collection = await this.collection();
    const documents = await collection.find({}).sort({ _id: 1 }).toArray();
    return documents.map((document) => [document._id, document.v!]);
  }

  protected async replaceAll(entries: Array<[string, string]>): Promise<void> {
    const collection = await this.collection();
    await collection.deleteMany({});
    if (entries.length === 0) return;
    await collection.insertMany(
      entries.map(([key, value]) => ({ _id: key, v: value })),
    );
  }

  protected async dispose(): Promise<void> {
    if (this.clientPromise !== undefined) {
      await (await this.clientPromise).close();
    }
  }
}

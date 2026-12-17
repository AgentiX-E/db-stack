import { describe, expect, it } from "vitest";

import { runEngineConformance } from "@agentix-e/db-cluster/testing";

import { encodeSnapshot, keyValueCodec } from "./codec";
import { MongoStorageEngine } from "./mongodb";

const URL = process.env.DBSTACK_MONGO_URL ?? "mongodb://127.0.0.1:27017";
const DATABASE = "dbstack_test";
const COLLECTION = "dbstack_conformance_mongo";
const EXTRA = "dbstack_extra_mongo";

const payload = (value: unknown): Buffer =>
  Buffer.from(JSON.stringify(value), "utf8");

async function fresh(collection = COLLECTION): Promise<MongoStorageEngine> {
  const engine = new MongoStorageEngine({
    url: URL,
    database: DATABASE,
    collection,
  });
  await engine.restore(encodeSnapshot([]));
  return engine;
}

runEngineConformance({
  label: "mongodb",
  framework: { describe, it },
  create: () => fresh(),
  codec: keyValueCodec,
});

describe("mongodb adapter lifecycle", () => {
  it("reports the default name and closes safely before opening", async () => {
    const engine = new MongoStorageEngine({ url: URL, database: DATABASE });
    expect(engine.name).toBe("mongodb");
    await engine.close();
    await engine.close();
    await expect(
      engine.apply(
        { shardId: 1, index: 1, applyTerm: 1 },
        keyValueCodec.put("a", "1"),
      ),
    ).rejects.toThrow(/mongodb: engine is closed/);
  });

  it("honours explicit names and refuses unsafe collection identifiers", () => {
    const engine = new MongoStorageEngine({
      url: URL,
      database: DATABASE,
      collection: EXTRA,
      name: "mongo-custom",
    });
    expect(engine.name).toBe("mongo-custom");
    expect(
      () =>
        new MongoStorageEngine({
          url: URL,
          database: DATABASE,
          collection: "bad-name; drop",
        }),
    ).toThrow(/invalid collection name/);
  });

  it("rejects malformed commands, wrong op kinds and malformed snapshots", async () => {
    const engine = await fresh(EXTRA);
    try {
      await engine.apply(
        { shardId: 1, index: 1, applyTerm: 1 },
        payload({ op: "nop" }),
      );
      await expect(
        engine.apply(
          { shardId: 1, index: 2, applyTerm: 1 },
          payload({ op: "get", key: "a" }),
        ),
      ).rejects.toThrow(/not a command/);
      await expect(
        engine.query(payload({ op: "put", key: "a", value: "1" })),
      ).rejects.toThrow(/not a query/);
      await engine.apply(
        { shardId: 1, index: 3, applyTerm: 1 },
        keyValueCodec.put("keep", ""),
      );
      await expect(
        engine.restore(Buffer.from("not-json", "utf8")),
      ).rejects.toThrow(/not valid JSON/);
      expect(
        keyValueCodec.decodeGet(await engine.query(keyValueCodec.get("keep"))),
      ).toBe("");
      const size = JSON.parse(
        (await engine.query(payload({ op: "size" }))).toString(),
      ) as {
        size: number;
      };
      expect(size.size).toBeGreaterThan(0);
    } finally {
      await engine.close();
    }
  });
});

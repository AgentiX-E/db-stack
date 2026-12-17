import { describe, expect, it } from "vitest";

import { runEngineConformance } from "@agentix-e/db-cluster/testing";

import { encodeSnapshot, keyValueCodec } from "./codec";
import { PostgresStorageEngine } from "./postgres";

const URL =
  process.env.DBSTACK_PG_URL ??
  "postgres://dbstack:dbstack@127.0.0.1:5432/dbstack_test";
const TABLE = "dbstack_conformance_pg";
const EXTRA = "dbstack_extra_pg";

const payload = (value: unknown): Buffer =>
  Buffer.from(JSON.stringify(value), "utf8");

async function fresh(table = TABLE): Promise<PostgresStorageEngine> {
  const engine = new PostgresStorageEngine({ connectionString: URL, table });
  await engine.restore(encodeSnapshot([]));
  return engine;
}

runEngineConformance({
  label: "postgres",
  framework: { describe, it },
  create: () => fresh(),
  codec: keyValueCodec,
});

describe("postgres adapter lifecycle", () => {
  it("reports the default name and closes safely before opening", async () => {
    const engine = new PostgresStorageEngine({ connectionString: URL });
    expect(engine.name).toBe("postgres");
    await engine.close();
    await engine.close();
    await expect(
      engine.apply(
        { shardId: 1, index: 1, applyTerm: 1 },
        keyValueCodec.put("a", "1"),
      ),
    ).rejects.toThrow(/postgres: engine is closed/);
  });

  it("honours explicit names and refuses unsafe table identifiers", () => {
    const engine = new PostgresStorageEngine({
      connectionString: URL,
      table: EXTRA,
      name: "pg-custom",
    });
    expect(engine.name).toBe("pg-custom");
    expect(
      () =>
        new PostgresStorageEngine({
          connectionString: URL,
          table: "bad-table; drop",
        }),
    ).toThrow(/invalid table name/);
  });

  it("rejects malformed commands, wrong op kinds and malformed snapshots", async () => {
    const engine = await fresh(EXTRA);
    try {
      await engine.apply(
        { shardId: 1, index: 1, applyTerm: 1 },
        payload({ op: "nop" }),
      );
      expect(
        keyValueCodec.decodeKeys(await engine.query(keyValueCodec.keys())),
      ).toEqual([]);
      await expect(
        engine.apply(
          { shardId: 1, index: 2, applyTerm: 1 },
          payload({ op: "get", key: "a" }),
        ),
      ).rejects.toThrow(/not a command/);
      await expect(
        engine.query(payload({ op: "put", key: "a", value: "1" })),
      ).rejects.toThrow(/not a query/);
      await expect(
        engine.apply(
          { shardId: 1, index: 3, applyTerm: 1 },
          Buffer.from("{", "utf8"),
        ),
      ).rejects.toThrow(/not valid JSON/);
      await engine.apply(
        { shardId: 1, index: 4, applyTerm: 1 },
        keyValueCodec.put("keep", "v"),
      );
      await expect(
        engine.restore(Buffer.from('{"entries":[["k"]]}', "utf8")),
      ).rejects.toThrow(/snapshot entry/);
      expect(
        keyValueCodec.decodeGet(await engine.query(keyValueCodec.get("keep"))),
      ).toBe("v");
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

  it("rolls back a failed restore and leaves the previous state intact", async () => {
    const engine = await fresh(EXTRA);
    try {
      await engine.apply(
        { shardId: 1, index: 1, applyTerm: 1 },
        keyValueCodec.put("keep", "v"),
      );
      const oversized = encodeSnapshot([
        ["keep", "v"],
        ["x".repeat(600), "v"],
      ]);
      await expect(engine.restore(oversized)).rejects.toThrow();
      expect(
        keyValueCodec.decodeKeys(await engine.query(keyValueCodec.keys())),
      ).toEqual(["keep"]);
      expect(
        keyValueCodec.decodeGet(await engine.query(keyValueCodec.get("keep"))),
      ).toBe("v");
    } finally {
      await engine.close();
    }
  });
});

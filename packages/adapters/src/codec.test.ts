import { describe, expect, it } from "vitest";

import {
  decodeKeyValueRequest,
  decodeSnapshot,
  encodeKeysResponse,
  encodeSizeResponse,
  encodeSnapshot,
  encodeValueResponse,
  keyValueCodec,
} from "./codec";

const payload = (value: unknown): Buffer =>
  Buffer.from(JSON.stringify(value), "utf8");

describe("key/value codec", () => {
  it("decodes every command and query and rejects malformed payloads", () => {
    expect(
      decodeKeyValueRequest(payload({ op: "put", key: "a", value: "1" })),
    ).toEqual({
      op: "put",
      key: "a",
      value: "1",
    });
    expect(decodeKeyValueRequest(payload({ op: "del", key: "a" }))).toEqual({
      op: "del",
      key: "a",
    });
    expect(decodeKeyValueRequest(payload({ op: "get", key: "a" }))).toEqual({
      op: "get",
      key: "a",
    });
    expect(decodeKeyValueRequest(payload({ op: "keys" }))).toEqual({
      op: "keys",
    });
    expect(decodeKeyValueRequest(payload({ op: "size" }))).toEqual({
      op: "size",
    });
    expect(decodeKeyValueRequest(payload({ op: "nop" }))).toEqual({
      op: "nop",
    });

    expect(() => decodeKeyValueRequest(Buffer.from("{", "utf8"))).toThrow(
      /not valid JSON/,
    );
    expect(() => decodeKeyValueRequest(payload(null))).toThrow(
      /must be a JSON object/,
    );
    expect(() => decodeKeyValueRequest(payload([1]))).toThrow(
      /must be a JSON object/,
    );
    expect(() => decodeKeyValueRequest(payload({ key: "a" }))).toThrow(
      /missing "op"/,
    );
    expect(() =>
      decodeKeyValueRequest(payload({ op: "put", key: 1, value: "1" })),
    ).toThrow(/"put" requires string key and value/);
    expect(() => decodeKeyValueRequest(payload({ op: "del", key: 1 }))).toThrow(
      /"del" requires a string key/,
    );
    expect(() => decodeKeyValueRequest(payload({ op: "get" }))).toThrow(
      /"get" requires a string key/,
    );
    expect(() => decodeKeyValueRequest(payload({ op: "merge" }))).toThrow(
      /unknown op "merge"/,
    );
  });

  it("round-trips typed responses and sorts key lists", () => {
    expect(JSON.parse(encodeValueResponse(null).toString())).toEqual({
      value: null,
    });
    expect(JSON.parse(encodeValueResponse("").toString())).toEqual({
      value: "",
    });
    expect(JSON.parse(encodeKeysResponse(["b", "a"]).toString())).toEqual({
      keys: ["a", "b"],
    });
    expect(JSON.parse(encodeSizeResponse(12).toString())).toEqual({ size: 12 });
  });

  it("encodes snapshots deterministically and validates restored entries", () => {
    const first = encodeSnapshot([
      ["b", "2"],
      ["a", "1"],
    ]);
    const second = encodeSnapshot([
      ["a", "1"],
      ["b", "2"],
    ]);
    expect(first.equals(second)).toBe(true);
    expect(JSON.parse(first.toString())).toEqual({
      entries: [
        ["a", "1"],
        ["b", "2"],
      ],
    });
    expect(
      encodeSnapshot([
        ["b", "2"],
        ["a", "1"],
        ["b", "3"],
      ]).toString(),
    ).toBe('{"entries":[["a","1"],["b","3"]]}');

    expect(decodeSnapshot(first)).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);
    expect(
      decodeSnapshot(
        payload({
          entries: [
            ["k", "1"],
            ["k", "2"],
          ],
        }),
      ),
    ).toEqual([["k", "2"]]);

    expect(() => decodeSnapshot(Buffer.from("]", "utf8"))).toThrow(
      /not valid JSON/,
    );
    expect(() => decodeSnapshot(payload({}))).toThrow(/missing "entries"/);
    expect(() => decodeSnapshot(payload({ entries: [["k"]] }))).toThrow(
      /entry must be \[string, string\]/,
    );
    expect(() => decodeSnapshot(payload({ entries: [["k", 1]] }))).toThrow(
      /entry must be \[string, string\]/,
    );
    expect(
      encodeSnapshot([["same", "1"]]).equals(encodeSnapshot([["same", "2"]])),
    ).toBe(false);
  });

  it("exposes a codec compatible with the conformance suite", () => {
    expect(keyValueCodec.decodeGet(encodeValueResponse("value"))).toBe("value");
    expect(keyValueCodec.decodeGet(encodeValueResponse(null))).toBeNull();
    expect(keyValueCodec.decodeKeys(encodeKeysResponse(["b", "a"]))).toEqual([
      "a",
      "b",
    ]);
    expect(decodeKeyValueRequest(keyValueCodec.put("k", "v"))).toEqual({
      op: "put",
      key: "k",
      value: "v",
    });
    expect(decodeKeyValueRequest(keyValueCodec.del("k"))).toEqual({
      op: "del",
      key: "k",
    });
    expect(decodeKeyValueRequest(keyValueCodec.get("k"))).toEqual({
      op: "get",
      key: "k",
    });
    expect(decodeKeyValueRequest(keyValueCodec.keys())).toEqual({ op: "keys" });
  });
});

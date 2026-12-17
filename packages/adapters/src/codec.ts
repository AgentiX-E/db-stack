/**
 * The JSON key/value workload shared by every reference adapter.
 *
 * The middleware never inspects engine payloads, so each engine chooses its own
 * encoding. The reference adapters all choose this one so the published
 * conformance suite can register the same codec against PostgreSQL, MySQL and
 * MongoDB without special cases. The command set mirrors the built-in
 * `MemoryStorageEngine`:
 *
 * ```json
 * {"op":"put","key":"a","value":"1"}   // apply
 * {"op":"del","key":"a"}               // apply
 * {"op":"get","key":"a"}               // query  -> {"value":"1"|null}
 * {"op":"keys"}                        // query  -> {"keys":[...]}
 * {"op":"size"}                        // query  -> {"size":n}
 * {"op":"nop"}                         // apply  -> consumes the index, no state change
 * ```
 *
 * Snapshots are deterministic JSON objects with sorted `[key, value]` pairs, so
 * two snapshots of unchanged state are byte-identical for every adapter.
 *
 * @module codec
 */

/** One decoded command or query. */
export type KeyValueRequest =
  | { op: "put"; key: string; value: string }
  | { op: "del"; key: string }
  | { op: "get"; key: string }
  | { op: "keys" }
  | { op: "size" }
  | { op: "nop" };

/**
 * Translates the conformance suite's key/value workload into this package's
 * wire encoding. It is structurally identical to the cluster suite's
 * `KeyValueConformanceCodec`, kept local so the public surface has no test-only
 * type dependency.
 */
export interface KeyValueCodec {
  put(key: string, value: string): Buffer;
  del(key: string): Buffer;
  get(key: string): Buffer;
  keys(): Buffer;
  decodeGet(response: Buffer): string | null;
  decodeKeys(response: Buffer): string[];
}

const INVALID_PREFIX = "@agentix-e/db-adapters:";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseObject(buffer: Buffer, subject: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error(`${INVALID_PREFIX} ${subject} is not valid JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${INVALID_PREFIX} ${subject} must be a JSON object`);
  }
  return parsed;
}

/** Decode one apply or query payload, refusing unknowns at the boundary. */
export function decodeKeyValueRequest(payload: Buffer): KeyValueRequest {
  const record = parseObject(payload, "payload");
  const op = record["op"];
  if (typeof op !== "string") {
    throw new Error(`${INVALID_PREFIX} payload is missing "op"`);
  }
  switch (op) {
    case "put":
      if (
        typeof record["key"] !== "string" ||
        typeof record["value"] !== "string"
      ) {
        throw new Error(
          `${INVALID_PREFIX} "put" requires string key and value`,
        );
      }
      return { op, key: record["key"], value: record["value"] };
    case "del":
    case "get":
      if (typeof record["key"] !== "string") {
        throw new Error(`${INVALID_PREFIX} "${op}" requires a string key`);
      }
      return { op, key: record["key"] };
    case "keys":
    case "size":
    case "nop":
      return { op };
    default:
      throw new Error(`${INVALID_PREFIX} unknown op "${op}"`);
  }
}

/** Encode a `get` response; `null` means absent and is distinct from `""`. */
export function encodeValueResponse(value: string | null): Buffer {
  return Buffer.from(JSON.stringify({ value }), "utf8");
}

/** Encode a sorted `keys` response. */
export function encodeKeysResponse(keys: readonly string[]): Buffer {
  return Buffer.from(JSON.stringify({ keys: [...keys].sort() }), "utf8");
}

/** Encode a `size` response. */
export function encodeSizeResponse(size: number): Buffer {
  return Buffer.from(JSON.stringify({ size }), "utf8");
}

/** Encode sorted entries as the deterministic snapshot representation. */
export function encodeSnapshot(
  entries: Iterable<readonly [string, string]>,
): Buffer {
  const merged = new Map<string, string>();
  for (const [key, value] of entries) merged.set(key, value);
  const sorted = [...merged.entries()].sort(([left], [right]) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
  );
  return Buffer.from(JSON.stringify({ entries: sorted }), "utf8");
}

/**
 * Validate and decode a snapshot before any database is touched.
 *
 * Duplicate keys follow the reference memory engine: the last pair wins. The
 * result is a deduplicated array in snapshot order.
 */
export function decodeSnapshot(snapshot: Buffer): Array<[string, string]> {
  const body = parseObject(snapshot, "snapshot");
  if (!Array.isArray(body["entries"])) {
    throw new Error(`${INVALID_PREFIX} snapshot is missing "entries"`);
  }
  const merged = new Map<string, string>();
  for (const pair of body["entries"]) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      typeof pair[1] !== "string"
    ) {
      throw new Error(
        `${INVALID_PREFIX} snapshot entry must be [string, string]`,
      );
    }
    merged.set(pair[0], pair[1]);
  }
  return [...merged.entries()];
}

/** The codec every reference adapter registers with the conformance suite. */
export const keyValueCodec: KeyValueCodec = {
  put(key, value) {
    return Buffer.from(JSON.stringify({ op: "put", key, value }), "utf8");
  },
  del(key) {
    return Buffer.from(JSON.stringify({ op: "del", key }), "utf8");
  },
  get(key) {
    return Buffer.from(JSON.stringify({ op: "get", key }), "utf8");
  },
  keys() {
    return Buffer.from(JSON.stringify({ op: "keys" }), "utf8");
  },
  decodeGet(response) {
    const parsed = JSON.parse(response.toString("utf8")) as {
      value: string | null;
    };
    return parsed.value;
  },
  decodeKeys(response) {
    const parsed = JSON.parse(response.toString("utf8")) as { keys: string[] };
    return parsed.keys;
  },
};

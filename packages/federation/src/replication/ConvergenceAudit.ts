/**
 * ConvergenceAudit — the key-level answer behind `/control/federation/verify/convergence`.
 *
 * What a digest can and cannot say
 * -------------------------------
 * A digest says *where* two data centres disagree: it hashes one bucket at a
 * time, so equal roots mean equal datasets and a differing leaf names a sixteen
 * key-wide window. That is the right granularity for repair — it is what makes a
 * sweep cost one frame per differing bucket instead of one per key — and it is
 * the wrong granularity for an operator, who needs the key. An endpoint that
 * answered with bucket prefixes would be answering a question nobody asked.
 *
 * So this class does the second step: for each bucket whose leaf hash disagrees,
 * it reads both sides and compares them key by key. It reads through
 * {@link RemoteDatasetView}, which the protocol satisfies with a probe (for the
 * digest) and a paged fetch (for a bucket). Both are reads: an audit that
 * repaired what it found would be a mutation wearing a query's name, and the
 * caller could no longer tell whether the divergence it reported still exists.
 *
 * Four ways a comparison can fail, and none of them silently
 * ---------------------------------------------------------
 *   1. **A side cannot be read.** Its root is `null`, `agreed` is false, and the
 *      diagnosis names the side. Reporting "no divergence" here would be the
 *      worst possible answer: it is the answer an operator would stop looking
 *      after.
 *   2. **The two sides built digests at different depths.** Buckets do not line
 *      up, so the comparison is undefined — not empty, not equal. The diagnosis
 *      names both depths.
 *   3. **A bucket cannot be fetched.** It is listed in `unreadableBuckets` and
 *      the audit is not called agreed, because the keys inside it were never
 *      compared.
 *   4. **Both sides hold the same value at different versions.** Not a
 *      divergence, and deliberately so: the digest hashes a bucket's keys and
 *      values, not their clocks, so this bucket never reaches the read half of
 *      the audit. That is the correct boundary — a clock difference over an equal
 *      value changes no answer a client can observe, and `applyRemote` already
 *      resolves the version if either side writes again. A `version` divergence
 *      kind would therefore be a kind no input could produce, which is a claim
 *      this package does not make.
 *
 * Why the audit is not one of the two sides
 * -----------------------------------------
 * `run(left, right)` takes two remote views. An auditor that compared a peer
 * against *itself* would answer every question about a data centre it is not
 * in — and every question about its own store would be answered by its own
 * store. A node in DC-A auditing DC-B against DC-C is the useful case, and it is
 * the one the signature admits.
 *
 * @module @agentix-e/db-federation
 */

import type { DatasetDigest } from '../interfaces/replication/IAntiEntropy';
import type { DataEntry } from './AntiEntropy';

/** One data centre, reachable the way an audit needs it. */
export interface RemoteDatasetView {
  /** The name this side is reported under. */
  readonly peerId: string;
  /** The digest this side claims right now, or `null` when it cannot be read. */
  digest(): Promise<DatasetDigest | null>;
  /** Every entry of one bucket, or `null` when the bucket could not be read. */
  fetch(prefix: string): Promise<DataEntry[] | null>;
}

/** How one key differs between the two sides. */
export type KeyDivergenceKind =
  /** Only the left side holds the key. */
  | 'left-only'
  /** Only the right side holds the key. */
  | 'right-only'
  /** Both hold it, with different values. */
  | 'value';

/** One key that the two sides do not agree about. */
export interface KeyDivergence {
  readonly key: string;
  readonly kind: KeyDivergenceKind;
  /** The value on the left, `null` when the key is absent there. */
  readonly left: string | null;
  /** The value on the right, `null` when the key is absent there. */
  readonly right: string | null;
}

/** The full result of one audit. */
export interface ConvergenceAuditReport {
  readonly left: string;
  readonly right: string;
  /** The root the left side claimed during this audit, `null` if unreadable. */
  readonly leftRoot: string | null;
  readonly rightRoot: string | null;
  /**
   * Keys examined: the union of the keys in the buckets whose leaves disagreed.
   *
   * Not the size of either dataset — a dataset that agrees needs no examination,
   * and a count that included the agreeing buckets would suggest the audit read
   * more than it did.
   */
  readonly comparedKeys: number;
  readonly divergedBuckets: readonly string[];
  readonly divergedKeys: readonly KeyDivergence[];
  /** Buckets one side did not hand over. */
  readonly unreadableBuckets: readonly string[];
  /** True only when both roots were read, nothing disagreed and nothing was unreadable. */
  readonly agreed: boolean;
  /** Why the audit could not reach a verdict, when it could not. */
  readonly diagnosis: string | null;
}

/**
 * Compare two data centres key by key.
 *
 * Stateless and reusable: every answer is derived from the two views at the
 * moment of the call, so two audits of the same pair cannot disagree because one
 * of them remembered a root.
 */
export class ConvergenceAudit {
  async run(left: RemoteDatasetView, right: RemoteDatasetView): Promise<ConvergenceAuditReport> {
    const [leftDigest, rightDigest] = await Promise.all([left.digest(), right.digest()]);
    const base = {
      left: left.peerId,
      right: right.peerId,
      leftRoot: leftDigest?.root ?? null,
      rightRoot: rightDigest?.root ?? null,
    };

    if (!leftDigest || !rightDigest) {
      const unreadable = !leftDigest ? left.peerId : right.peerId;
      return {
        ...base,
        comparedKeys: 0,
        divergedBuckets: [],
        divergedKeys: [],
        unreadableBuckets: [],
        agreed: false,
        diagnosis: `no digest could be read from ${unreadable}`,
      };
    }

    if (leftDigest.depth !== rightDigest.depth) {
      return {
        ...base,
        comparedKeys: 0,
        divergedBuckets: [],
        divergedKeys: [],
        unreadableBuckets: [],
        agreed: false,
        diagnosis: `depth mismatch: ${left.peerId} built ${leftDigest.depth}, ${right.peerId} built ${rightDigest.depth}`,
      };
    }

    const divergedBuckets = differingBuckets(leftDigest, rightDigest);
    if (divergedBuckets.length === 0) {
      return {
        ...base,
        comparedKeys: 0,
        divergedBuckets: [],
        divergedKeys: [],
        unreadableBuckets: [],
        agreed: true,
        diagnosis: null,
      };
    }

    const divergedKeys: KeyDivergence[] = [];
    const unreadableBuckets: string[] = [];
    let comparedKeys = 0;

    for (const prefix of divergedBuckets) {
      const [leftEntries, rightEntries] = await Promise.all([left.fetch(prefix), right.fetch(prefix)]);
      if (!leftEntries || !rightEntries) {
        unreadableBuckets.push(prefix);
        continue;
      }
      const comparison = compareBucket(leftEntries, rightEntries);
      comparedKeys += comparison.compared;
      divergedKeys.push(...comparison.divergences);
    }

    const agreed = divergedKeys.length === 0 && unreadableBuckets.length === 0;
    return {
      ...base,
      comparedKeys,
      divergedBuckets,
      divergedKeys,
      unreadableBuckets,
      agreed,
      diagnosis:
        unreadableBuckets.length > 0
          ? `${unreadableBuckets.length} bucket(s) could not be read; the keys inside them were not compared`
          : null,
    };
  }
}

/**
 * The buckets whose leaf hashes disagree.
 *
 * Both digests are complete by construction — `AntiEntropy.buildDigest()` emits
 * one leaf per bucket and `decodeDigest()` refuses a digest whose leaf count is
 * not `2 ** depth` — so the two leaf sets name the same prefixes and comparing
 * one against a map of the other can neither miss a bucket nor invent one. An
 * earlier draft walked the union of both sets to handle a missing leaf; that
 * branch was unreachable through the wire format and is not carried.
 */
function differingBuckets(left: DatasetDigest, right: DatasetDigest): string[] {
  const rightLeaves = new Map(right.leaves.map((leaf) => [leaf.prefix, leaf]));
  const differing: string[] = [];

  for (const leaf of left.leaves) {
    if (rightLeaves.get(leaf.prefix)?.hash !== leaf.hash) differing.push(leaf.prefix);
  }

  return differing.sort();
}

/** Compare one bucket's entries, key by key. */
function compareBucket(
  leftEntries: readonly DataEntry[],
  rightEntries: readonly DataEntry[],
): { compared: number; divergences: KeyDivergence[] } {
  const left = new Map(leftEntries.map((entry) => [entry.key, entry]));
  const right = new Map(rightEntries.map((entry) => [entry.key, entry]));
  const keys = [...new Set([...left.keys(), ...right.keys()])].sort();
  const divergences: KeyDivergence[] = [];

  for (const key of keys) {
    const mine = left.get(key);
    const theirs = right.get(key);
    if (!mine) {
      divergences.push({ key, kind: 'right-only', left: null, right: theirs!.value });
      continue;
    }
    if (!theirs) {
      divergences.push({ key, kind: 'left-only', left: mine.value, right: null });
      continue;
    }
    if (mine.value !== theirs.value) {
      divergences.push({ key, kind: 'value', left: mine.value, right: theirs.value });
    }
  }

  return { compared: keys.length, divergences };
}

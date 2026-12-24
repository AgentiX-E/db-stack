/**
 * AntiEntropy mutants — what the tree publishes, what order it imposes.
 *
 * IT-219. The suite that judged this file left 50 mutants alive, and reading
 * them one at a time they were three kinds of question:
 *
 *   - **What does a node publish?** `rangeStart`, `rangeEnd` and the subtree
 *     depths were never read by any case. `lowest`/`highest` could return
 *     either argument — the mutation report offered both — and the leaves'
 *     contents still matched, because contents were all anyone checked.
 *   - **What order does the file impose?** The standing fixture sorts its own
 *     answers, so every `sort` in the implementation was unobservable: a store
 *     that answers newest-first — which is what `buildDigest`'s own comment says
 *     providers do — was never simulated.
 *   - **What does it promise the wire?** The prefix inside a bucket's hash, the
 *     shared empty-bucket constant, the shard name a digest carries, the words
 *     of a refusal.
 *
 * Every assertion here is an exact value rather than a direction. A range that
 * "contains" the right key, a history with "at least one" entry, a bucket list
 * of "one or more" leaves: those are the shapes a wrong implementation also
 * satisfies, and they are what the previous cases asserted.
 *
 * The keys these cases use are found, not written down: a bucket is a property
 * of SHA-256, so the prefixes are computed here from `node:crypto` — the
 * definition of the bucket, not this module's implementation of it.
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntiEntropy, type DataEntry, type DataProvider, type MerklePeer } from './AntiEntropy';
import type { AntiEntropyConfig, DatasetDigest } from '../interfaces/replication/IAntiEntropy';

// ── The key space, computed rather than assumed ──

/** The bucket a key belongs to, from the digest of the key and nothing else. */
function prefixOf(key: string, depth: number): string {
  const hex = createHash('sha256').update(key).digest('hex');
  let bits = '';
  for (let index = 0; index < depth; index += 1) {
    const nibble = Number.parseInt(hex[index >> 2] ?? '0', 16);
    bits += (nibble >> (3 - (index & 3))) & 1 ? '1' : '0';
  }
  return bits;
}

/**
 * Keys grouped by bucket, ascending within each bucket.
 *
 * A deterministic scan rather than a table of literals: the point of the scan is
 * that these are ordinary keys, and a literal chosen to sit in a bucket would be
 * a fixture that stops being ordinary the moment the bucket function is fixed.
 */
function byBucket(seed: string, depth: number, count = 512): Map<string, string[]> {
  const buckets = new Map<string, string[]>();
  for (let index = 0; index < count; index += 1) {
    const key = `${seed}-${index.toString().padStart(4, '0')}`;
    const prefix = prefixOf(key, depth);
    const list = buckets.get(prefix);
    if (list) list.push(key);
    else buckets.set(prefix, [key]);
  }
  for (const list of buckets.values()) list.sort();
  return buckets;
}

function bucketOf(seed: string, depth: number, prefix: string): string[] {
  const list = byBucket(seed, depth).get(prefix);
  if (!list || list.length === 0) throw new Error(`no key in bucket ${prefix}`);
  return list;
}

// ── A store that answers in an order of its choosing ──

/**
 * An in-memory provider with no opinion about order.
 *
 * `key` sorts, `reverse` answers newest-first, `insertion` answers in whatever
 * order the values were written. The real providers this class stands in for are
 * free to do any of the three, and the file's contract is that the digest does
 * not depend on which.
 */
class Store implements DataProvider {
  readonly scans: Array<[string, string]> = [];
  private readonly data = new Map<string, DataEntry>();

  constructor(private readonly order: 'key' | 'reverse' | 'insertion' = 'key') {}

  put(entry: DataEntry): void {
    this.data.set(entry.key, entry);
  }

  delete(key: string): void {
    this.data.delete(key);
  }

  async getRange(start: string, end: string): Promise<DataEntry[]> {
    this.scans.push([start, end]);
    const entries = [...this.data.values()].filter((entry) => entry.key >= start && entry.key <= end);
    if (this.order === 'key') entries.sort((a, b) => a.key.localeCompare(b.key));
    if (this.order === 'reverse') entries.reverse();
    return entries;
  }

  async getEntriesAfter(afterKey: string, limit: number): Promise<DataEntry[]> {
    const sorted = [...this.data.values()].sort((a, b) => a.key.localeCompare(b.key));
    const start = sorted.findIndex((entry) => entry.key > afterKey);
    return start < 0 ? [] : sorted.slice(start, start + limit);
  }

  async apply(key: string, value: string, origin?: { hlc: DataEntry['hlc']; nodeId: string }): Promise<void> {
    const existing = this.data.get(key);
    this.data.set(key, {
      key,
      value,
      hlc: origin?.hlc ?? existing?.hlc ?? { wallTime: 1, logical: 0, nodeId: 'local' },
      nodeId: origin?.nodeId ?? existing?.nodeId ?? 'local',
    });
  }

  async get(key: string): Promise<DataEntry | null> {
    return this.data.get(key) ?? null;
  }
}

function entry(key: string, value: string, wallTime = 1, logical = 0, nodeId = 'n1'): DataEntry {
  return { key, value, hlc: { wallTime, logical, nodeId }, nodeId };
}

function antiEntropy(store: DataProvider, depth: number, nodeId = 'n1'): AntiEntropy {
  const config: AntiEntropyConfig = { nodeId, intervalMs: 1_000, merkleDepth: depth };
  return new AntiEntropy(config, store);
}

/** A digest of an empty dataset, built by a second instance rather than asserted. */
async function emptyDigest(depth: number): Promise<DatasetDigest> {
  return antiEntropy(new Store(), depth, 'peer').buildDigest();
}

/** A peer that answers with a fixed digest and remembers what it was asked. */
function recordingPeer(
  digest: DatasetDigest,
  accepted = true,
): { peer: MerklePeer; seen: Array<{ shardId: string; prefix?: string; entries?: number }> } {
  const seen: Array<{ shardId: string; prefix?: string; entries?: number }> = [];
  const peer: MerklePeer = {
    async exchange(shardId) {
      seen.push({ shardId });
      return { digest, want: [] };
    },
    async push(shardId, prefix, entries) {
      seen.push({ shardId, prefix, entries: entries.length });
      return accepted;
    },
  };
  return { peer, seen };
}

// ── What it asks the store ──

describe('AntiEntropy — the two arguments of a whole-space scan', () => {
  it('asks for the whole key space, in the same two words, from every reader', async () => {
    const store = new Store();
    store.put(entry('a', 'v'));
    const ae = antiEntropy(store, 2);

    await ae.buildMerkleTree();
    await ae.buildDigest();
    await ae.entriesInBucket(prefixOf('a', 2));
    await ae.snapshotEntries();

    // Not "some range that contains the data": the four readers make one
    // promise to the store, and `['', '\uffff']` is it. A narrower scan is a
    // reader that silently stops seeing the tail of the keyspace, which is a
    // divergence no digest can report — both sides would be scanning the same
    // wrong range only if both had the bug.
    expect(store.scans).toEqual([
      ['', '\uffff'],
      ['', '\uffff'],
      ['', '\uffff'],
      ['', '\uffff'],
    ]);
  });
});

// ── What a node publishes ──

describe('AntiEntropy — the range and depth a node publishes', () => {
  it('takes the smaller of its two children, whichever side holds it', async () => {
    const zero = bucketOf('range', 1, '0')[0]!;
    const one = bucketOf('range', 1, '1').at(-1)!;
    // The scan found a bucket-`0` key below a bucket-`1` key, which is the
    // ordinary case and the one that decides which argument is returned.
    expect(zero.localeCompare(one)).toBeLessThan(0);

    const store = new Store();
    store.put(entry(zero, 'v0'));
    store.put(entry(one, 'v1'));
    const tree = await antiEntropy(store, 1).buildMerkleTree();

    expect(tree.rangeStart).toBe(zero);
    expect(tree.rangeEnd).toBe(one);
    expect(tree.count).toBe(2);

    // The children publish the same fact one level down, and they are still
    // leaves: no key of their own beyond the one they hold.
    expect(tree.left?.rangeStart).toBe(zero);
    expect(tree.left?.rangeEnd).toBe(zero);
    expect(tree.right?.rangeStart).toBe(one);
    expect(tree.right?.rangeEnd).toBe(one);
  });

  it('reads an empty left subtree as "nothing here", not as the empty key', async () => {
    const one = bucketOf('range', 1, '1')[0]!;
    const store = new Store();
    store.put(entry(one, 'v'));
    const tree = await antiEntropy(store, 1).buildMerkleTree();

    // The left leaf holds nothing. Its range is empty, and the parent's range
    // is therefore the right child's — not the empty string that compares
    // below every key, which would publish a root range that starts before
    // the first key of the dataset.
    expect(tree.left?.count).toBe(0);
    expect(tree.left?.rangeStart).toBe('');
    expect(tree.left?.rangeEnd).toBe('');
    expect(tree.rangeStart).toBe(one);
    expect(tree.rangeEnd).toBe(one);
  });

  it('reads an empty right subtree as "nothing here", not as a key named after a placeholder', async () => {
    const zero = bucketOf('range', 1, '0')[0]!;
    const store = new Store();
    store.put(entry(zero, 'v'));
    const tree = await antiEntropy(store, 1).buildMerkleTree();

    expect(tree.right?.count).toBe(0);
    expect(tree.right?.rangeEnd).toBe('');
    expect(tree.rangeStart).toBe(zero);
    expect(tree.rangeEnd).toBe(zero);
  });

  it('publishes the depth of each subtree, and the empty range of an empty leaf', async () => {
    const key = bucketOf('depth', 3, '000')[0]!;
    const store = new Store();
    store.put(entry(key, 'v'));
    const tree = await antiEntropy(store, 3).buildMerkleTree();

    // One key, in bucket `000`, so the path down the left spine is occupied
    // and the sibling of every step down it is a leaf that holds nothing.
    expect(tree.prefix).toBe('');
    expect(tree.leftDepth).toBe(2);
    expect(tree.rightDepth).toBe(2);
    expect(tree.left?.prefix).toBe('0');
    expect(tree.left?.leftDepth).toBe(1);
    expect(tree.left?.left?.prefix).toBe('00');
    expect(tree.left?.left?.leftDepth).toBe(0);
    expect(tree.left?.left?.left?.prefix).toBe('000');
    expect(tree.left?.left?.left?.count).toBe(1);
    expect(tree.left?.left?.left?.rangeStart).toBe(key);
    expect(tree.left?.left?.left?.rangeEnd).toBe(key);

    for (const sibling of [tree.left?.left?.right, tree.left?.right, tree.right]) {
      expect(sibling?.count).toBe(0);
      // A leaf that holds nothing says so in both fields rather than naming a
      // key, and `findDiffRanges` is written against exactly that.
      expect(sibling?.rangeStart).toBe('');
      expect(sibling?.rangeEnd).toBe('');
    }
    expect(tree.left?.left?.right?.prefix).toBe('001');
    expect(tree.left?.right?.prefix).toBe('01');
    expect(tree.right?.prefix).toBe('1');
  });

  it('describes an empty dataset as holding nothing, not as holding a key', async () => {
    const tree = await antiEntropy(new Store(), 2).buildMerkleTree();

    expect(tree).toMatchObject({
      count: 0,
      prefix: '',
      rangeStart: '',
      rangeEnd: '\uffff',
      left: null,
      right: null,
      leftDepth: 0,
      rightDepth: 0,
    });
  });
});

// ── What order it imposes ──

describe('AntiEntropy — the order the file imposes on a store that has none', () => {
  it('hashes a bucket the same way whichever order the store answers in', async () => {
    const keys = ['alpha', 'beta', 'gamma', 'delta'];
    const ascending = new Store('key');
    // Newest-first: the order a store with a log-structured tail returns, and
    // the reason `buildDigest` sorts. Two replicas of the same data must agree
    // whatever their stores do.
    const descending = new Store('reverse');
    for (const key of keys) {
      ascending.put(entry(key, `value-${key}`));
      descending.put(entry(key, `value-${key}`));
    }

    const a = await antiEntropy(ascending, 2).buildDigest();
    const b = await antiEntropy(descending, 2).buildDigest();

    expect(b.leaves).toEqual(a.leaves);
    expect(b.root).toBe(a.root);
    expect(b.total).toBe(4);

    // And the tree agrees with the digest, because both reduce the same
    // leaf hashes: a root that is only equal by two implementations agreeing
    // is a root that stops agreeing the first time one of them changes.
    const tree = await antiEntropy(descending, 2).buildMerkleTree();
    expect(tree.hash).toBe(b.root);
  });

  it('returns a snapshot in key order even when the store answers in reverse', async () => {
    const store = new Store('reverse');
    for (const key of ['a', 'b', 'c']) store.put(entry(key, 'v'));

    const snapshot = await antiEntropy(store, 2).snapshotEntries();
    // The chunk index is the resume cursor: a snapshot that reshuffled
    // between two reads would make "I have chunks 0..k" name a different set
    // of keys on the second read.
    expect(snapshot.map((item) => item.key)).toEqual(['a', 'b', 'c']);
    expect((await antiEntropy(store, 2).snapshotEntries()).map((item) => item.key)).toEqual(['a', 'b', 'c']);
  });

  it('returns one bucket, in key order, and nothing from its neighbours', async () => {
    const same = bucketOf('bucket', 1, '0');
    const first = same[0]!;
    const second = same.at(-1)!;
    const outside = bucketOf('bucket', 1, '1')[0]!;
    expect(first).not.toBe(second);

    const store = new Store('reverse');
    store.put(entry(first, 'v1'));
    store.put(entry(second, 'v2'));
    store.put(entry(outside, 'v3'));

    const entries = await antiEntropy(store, 1).entriesInBucket('0');
    // Three keys in the store, two in the bucket: the filter is the bucket
    // boundary, and a bucket that also returns its neighbour's keys is a push
    // that delivers data nobody asked for.
    expect(entries.map((item) => item.key)).toEqual([first, second]);
  });
});

// ── What it promises the wire ──

describe('AntiEntropy — the digest is a wire format', () => {
  it('hashes every empty bucket alike, whatever its name', async () => {
    const digest = await antiEntropy(new Store(), 3).buildDigest();

    expect(digest.leaves).toHaveLength(8);
    // One constant, not one hash per prefix: a hash that depended on the
    // bucket's name would make two nodes that both hold nothing disagree
    // about every empty bucket in the key space.
    expect(new Set(digest.leaves.map((leaf) => leaf.hash)).size).toBe(1);
    expect((await antiEntropy(new Store(), 3).buildMerkleTree()).hash).toBe(digest.root);
  });

  it('counts a value that moved between two keys as a different dataset', async () => {
    const same = bucketOf('moved', 1, '0');
    const left = same[0]!;
    const right = same.at(-1)!;

    const straight = new Store();
    straight.put(entry(left, 'one'));
    straight.put(entry(right, 'two'));

    const swapped = new Store();
    swapped.put(entry(left, 'two'));
    swapped.put(entry(right, 'one'));

    const a = await antiEntropy(straight, 1).buildDigest();
    const b = await antiEntropy(swapped, 1).buildDigest();

    // Same two values in the same bucket, on two different keys. Without the
    // key in the bucket hash these two datasets are one `sha256('one' + 'two')`
    // — so a value that moved would be reported as agreement by the digest and
    // adopted by nobody.
    expect(b.root).not.toBe(a.root);
  });

  it('counts two key sets holding the same values as a divergence', async () => {
    const bucket = bucketOf('collide', 1, '1');
    const first = bucket.slice(0, 2);
    const second = bucket.slice(2, 4);
    expect(new Set([...first, ...second]).size).toBe(4);

    const left = new Store();
    for (const key of first) left.put(entry(key, 'same'));
    const right = new Store();
    for (const key of second) right.put(entry(key, 'same'));

    const a = await antiEntropy(left, 1).buildDigest();
    const b = await antiEntropy(right, 1).buildDigest();

    // Same bucket, same values, four different keys. A bucket hash built from
    // the values alone reports these two datasets as agreement, so a sweep
    // skips the bucket and the two sides never converge — the failure mode a
    // digest exists to prevent, reported by the digest itself.
    expect(a.total).toBe(2);
    expect(b.total).toBe(2);
    expect(b.root).not.toBe(a.root);
  });

  it('names its shard, and borrows `default` when the caller does not', async () => {
    const store = new Store();
    store.put(entry('a', 'v'));
    const ae = antiEntropy(store, 1);

    expect((await ae.buildDigest()).shardId).toBe('default');
    expect((await ae.buildDigest('eu-west')).shardId).toBe('eu-west');

    // The sweep carries the default down to the digest and to both frames.
    const { peer, seen } = recordingPeer(await emptyDigest(1));
    ae.bindPeer('dc-b', peer);
    await ae.syncWith('dc-b');
    await ae.syncAll();
    expect(seen.map((call) => call.shardId)).toEqual(['default', 'default', 'default', 'default']);
  });

  it('reports the time the sweep took, not the clock it started at', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const store = new Store();
      store.put(entry('a', 'v'));
      const ae = antiEntropy(store, 1);
      const digest = await emptyDigest(1);
      ae.bindPeer('dc-b', {
        async exchange() {
          // The clock as it is when the peer answers, not when the sweep began.
          vi.setSystemTime(10_075);
          return { digest, want: [] };
        },
        async push() {
          return true;
        },
      });

      const result = await ae.syncWith('dc-b');

      expect(result.durationMs).toBe(75);
      expect(result.completedAt).toBe(10_075);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts only the entries the peer said it took', async () => {
    const store = new Store();
    store.put(entry('a', 'v1'));
    store.put(entry('b', 'v2'));
    const digest = await emptyDigest(1);

    const refused = antiEntropy(store, 1);
    const refusal = recordingPeer(digest, false);
    refused.bindPeer('dc-b', refusal.peer);
    const rejected = await refused.syncWith('dc-b');

    const accepted = antiEntropy(store, 1);
    const acceptance = recordingPeer(digest, true);
    accepted.bindPeer('dc-b', acceptance.peer);
    const delivered = await accepted.syncWith('dc-b');

    // Both sides were handed the same two entries, and only one peer took
    // them. `pushed` is a claim about the peer's store, not about this side's
    // intent: the acknowledgement is the only thing that turns a hand-off into
    // a delivery, and a sweep that counts its own outgoing frames reports a
    // convergence the peer never performed.
    const handOff = (seen: Array<{ prefix?: string; entries?: number }>): number[] =>
      seen.filter((call) => call.prefix !== undefined).map((call) => call.entries ?? 0);
    expect(handOff(refusal.seen)).toEqual(handOff(acceptance.seen));
    expect(handOff(refusal.seen).reduce((sum, count) => sum + count, 0)).toBe(2);

    expect(rejected.pushed).toBe(0);
    expect(delivered.pushed).toBe(2);
  });
});

// ── What it says and what it remembers ──

describe('AntiEntropy — refusals and history', () => {
  it('names the peers it knows when asked for one it does not', async () => {
    const ae = antiEntropy(new Store(), 1);

    // No peer at all: the message has to say so rather than trail off after
    // a colon. A caller reads this string in a log at three in the morning.
    await expect(ae.syncWith('typo')).rejects.toThrow(
      'no peer bound as typo: bind one with bindPeer() before sweeping (bound: none)',
    );

    const { peer } = recordingPeer(await emptyDigest(1));
    ae.bindPeer('dc-b', peer);
    ae.bindPeer('dc-c', peer);
    await expect(ae.syncWith('typo')).rejects.toThrow('(bound: dc-b, dc-c)');
  });

  it('records one sweep per call, and hands out a copy', async () => {
    const store = new Store();
    store.put(entry('a', 'v'));
    const ae = antiEntropy(store, 1);
    const { peer } = recordingPeer(await emptyDigest(1));
    ae.bindPeer('dc-b', peer);

    expect(ae.getSyncHistory()).toEqual([]);

    await ae.syncWith('dc-b');
    const history = ae.getSyncHistory();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ nodeId: 'dc-b', peerReachable: true });

    // A copy: a caller that appends to it does not rewrite the record the
    // next sweep will be compared against.
    history.push(history[0]!);
    expect(ae.getSyncHistory()).toHaveLength(1);
  });

  it('records a sweep of an unreachable peer as unreachable, once', async () => {
    const ae = antiEntropy(new Store(), 1);
    ae.bindPeer('dc-b', {
      async exchange() {
        return null;
      },
      async push() {
        return true;
      },
    });

    const result = await ae.syncWith('dc-b');
    expect(result.peerReachable).toBe(false);
    expect(ae.getSyncHistory()).toHaveLength(1);
    expect(ae.getSyncHistory()[0]?.peerReachable).toBe(false);
  });
  it('records how long a sweep of an unreachable peer took, too', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(20_000);
      const ae = antiEntropy(new Store(), 1);
      ae.bindPeer('dc-b', {
        async exchange() {
          vi.setSystemTime(20_030);
          return null;
        },
        async push() {
          return true;
        },
      });

      const result = await ae.syncWith('dc-b');

      // The unreachable branch is the one an operator reads most often: a
      // duration of `now + start` is a number nobody can act on, and it is
      // what an arithmetic slip publishes for every peer that is down.
      expect(result).toMatchObject({ peerReachable: false, durationMs: 30, completedAt: 20_030 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('names only the buckets it holds something in, even against a digest it cannot line up', async () => {
    const occupied = bucketOf('absent', 2, '00').slice(0, 2);
    const store = new Store();
    for (const key of occupied) store.put(entry(key, 'v'));
    const ae = antiEntropy(store, 2);
    const mine = await ae.buildDigest();
    // A peer at another depth: not one of this side's four buckets appears in
    // its eight. "Absent" therefore cannot mean "empty" — it means the two
    // sides are describing different partitions, and the safe reading is
    // "send what I have". Sending what I *do not* have is a bucket full of
    // nothing that the peer then applies, counts and reports.
    const theirs = await emptyDigest(3);

    const { push, want } = ae.diff(mine, theirs);

    expect(push).toEqual(['00']);
    expect(want).toEqual([]);
  });

  it('does not hand a peer a bucket that emptied between the digest and the read', async () => {
    const store = new Store();
    store.put(entry('gone', 'v'));
    const ae = antiEntropy(store, 1);
    const digest = await emptyDigest(1);
    const pushes: number[] = [];
    ae.bindPeer('dc-b', {
      async exchange() {
        // The digest and the bucket read are two scans of the same store, and
        // something may land between them. Here the bucket is emptied by a
        // write that wins the race.
        store.delete('gone');
        return { digest, want: [] };
      },
      async push(_shardId, _prefix, entries) {
        pushes.push(entries.length);
        return true;
      },
    });

    const result = await ae.syncWith('dc-b');

    // The difference the digest named is gone. Pushing the empty bucket would
    // tell the peer it holds a bucket it does not, and count a delivery that
    // carried nothing.
    expect(pushes).toEqual([]);
    expect(result.pushed).toBe(0);
  });
});

// ── The timer ──

describe('AntiEntropy — the schedule it owns', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears its interval, and schedules again after a stop', async () => {
    vi.useFakeTimers();
    const store = new Store();
    store.put(entry('a', 'v'));
    const ae = antiEntropy(store, 1);
    const digest = await emptyDigest(1);
    let sweeps = 0;
    ae.bindPeer('dc-b', {
      async exchange() {
        sweeps += 1;
        return { digest, want: [] };
      },
      async push() {
        return true;
      },
    });

    await ae.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sweeps).toBe(3);

    // A stop that leaves the interval running sweeps a datacenter the operator
    // has just taken out of the rotation.
    await ae.stop();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sweeps).toBe(3);

    // And a stop that does not clear the flag makes the restart a no-op: the
    // timer stays dead for the life of the process.
    await ae.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sweeps).toBe(5);
    await ae.stop();
  });

  it('starts under a timer implementation that has no unref', async () => {
    const real = globalThis.setInterval;
    const handles: Array<{ cleared: boolean }> = [];
    // A browser, a worker, a bundled shim: `unref` is a Node idea and the
    // code asks for it optionally. The mutation report offered the
    // unconditional call, which throws the moment the handle has no such
    // method — a middleware that cannot start outside Node.
    globalThis.setInterval = ((handler: () => void) => {
      const handle = { cleared: false };
      handles.push(handle);
      void handler;
      return handle as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;

    try {
      const ae = antiEntropy(new Store(), 1);
      await expect(ae.start()).resolves.toBeUndefined();
      expect(handles).toHaveLength(1);
      await ae.stop();
    } finally {
      globalThis.setInterval = real;
    }
  });
});

// ── The ranges a caller acts on ──

describe('AntiEntropy — the ranges findDiffRanges lists', () => {
  it('lists each occupied leaf once, at its own range, and no empty one', async () => {
    const occupied = bucketOf('ranges', 2, '00').slice(0, 3).sort();
    const far = bucketOf('ranges', 2, '11')[0]!;
    expect(occupied).toHaveLength(3);

    const store = new Store();
    for (const key of [...occupied, far]) store.put(entry(key, `value-${key}`));
    const ae = antiEntropy(store, 2);
    const ranges = await ae.findDiffRanges(await ae.buildMerkleTree());

    // Walk order is bucket order, and each leaf reports the keys it actually
    // holds. An empty leaf contributes a range with two empty endpoints and
    // a leaf that is really an internal node contributes the whole subtree:
    // either one hands the caller a scan it did not need.
    expect(ranges).toEqual([
      { start: occupied[0]!, end: occupied[2]! },
      { start: far, end: far },
    ]);
  });

  it('reports the whole key space for a tree that holds nothing', async () => {
    const ae = antiEntropy(new Store(), 3);
    expect(await ae.findDiffRanges(await ae.buildMerkleTree())).toEqual([{ start: '', end: '\uffff' }]);
  });
});

describe('IT-392 anti-entropy hash, tie-break and timer boundaries', () => {
  it('breaks a locale tie between canonically equal keys at both range ends', async () => {
    const leftKey = '\u00c4';
    const rightKey = 'A\u0308';
    expect(leftKey.localeCompare(rightKey)).toBe(0);
    expect(leftKey).not.toBe(rightKey);
    expect(prefixOf(leftKey, 1)).toBe('0');
    expect(prefixOf(rightKey, 1)).toBe('1');

    const store = new Store();
    store.put(entry(leftKey, 'left'));
    store.put(entry(rightKey, 'right'));
    const tree = await antiEntropy(store, 1).buildMerkleTree();

    expect(tree.left?.rangeStart).toBe(leftKey);
    expect(tree.right?.rangeStart).toBe(rightKey);
    expect(tree.rangeStart).toBe(leftKey);
    expect(tree.rangeEnd).toBe(leftKey);
  });

  it('feeds the bucket prefix into the leaf hash', async () => {
    const key = bucketOf('hash-prefix', 2, '10')[0]!;
    const store = new Store();
    store.put(entry(key, 'value'));
    const digest = await antiEntropy(store, 2).buildDigest();
    const leaf = digest.leaves.find((item) => item.prefix === '10')!;
    const expected = createHash('sha256').update('10').update(key).update('value').digest('hex');
    expect(leaf.hash).toBe(expected);
  });

  it('records a sweep rejected by the timer callback instead of dropping it', async () => {
    const ae = antiEntropy(new Store(), 1);
    const timer = { unref: vi.fn() } as unknown as ReturnType<typeof setInterval>;
    const setSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((() => timer) as unknown as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
    try {
      const sync = vi.spyOn(ae, 'syncAll').mockRejectedValue(new Error('sweep failed'));
      await ae.start();
      expect(timer.unref).toHaveBeenCalled();
      const callback = setSpy.mock.calls[0]![0] as () => void;
      callback();
      await new Promise((resolve) => setImmediate(resolve));
      expect(sync).toHaveBeenCalled();
      expect(ae.getLastError()).toContain('sweep failed');
      await ae.stop();
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});

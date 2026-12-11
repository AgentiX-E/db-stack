/**
 * The edges of a bucket — an acknowledgement, a tree, a timer, a strategy.
 *
 * IT-264. Four small questions the mutation run asked and the suites did not
 * answer, one per file:
 *
 *   - **`cdcAck.parseAck`** — a body that parses but is not an object (`null` is
 *     the one JSON *text* can carry and `typeof` reports as an object), and a
 *     refusal that gives no reason. Nothing in the pipeline sends either, so
 *     neither branch was reachable from the suites that drive the pipeline: the
 *     frames they build are the frames the sender builds.
 *   - **`AntiEntropy.findDiffRanges`** — a node with one child. Every node this
 *     class builds has two children or none, so the walk's guard was only ever
 *     asked the question it was written for. The type allows the other shape, and
 *     the function is public.
 *   - **`AntiEntropy`'s sweep timer** — `unref()`. Removing it changes nothing a
 *     suite can see except that the process no longer exits, which is the whole
 *     reason it is there.
 *   - **the conflict strategy** — the literal `'lww'` the anti-entropy path hands
 *     the resolver. The resolver ignores it today; the call is the contract.
 */

import { describe, expect, it, vi } from 'vitest';
import { ConflictResolver } from './ConflictResolver';
import { reasonOf } from '../core/reason';
import { parseAck } from './cdcAck';
import { AntiEntropy, type DataEntry, type DataProvider, type MerkleNode } from './AntiEntropy';

// ── cdcAck: what an acknowledgement may say ──

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('cdcAck.parseAck — a body that parses is not automatically a refusal', () => {
  it('reads a JSON `null` as a confirmation rather than reaching into it', () => {
    // `typeof null === 'object'`, so a guard that asks only about the type
    // dereferences null on the next clause. A peer that answers `null` has said
    // nothing, and nothing is not a refusal.
    expect(parseAck(encode('null'), 'm-1')).toEqual({ ok: true });
  });

  it('reads a bare string and a bare number as confirmations', () => {
    // Both parse, neither is an object, and neither says `ok: false`. A peer that
    // answers "done" in a shape this build did not invent has still applied the
    // change; calling it a refusal would re-send an applied write for ever.
    expect(parseAck(encode('"done"'), 'm-2')).toEqual({ ok: true });
    expect(parseAck(encode('7'), 'm-3')).toEqual({ ok: true });
  });

  it('names the message when a refusal gives no reason of its own', () => {
    const verdict = parseAck(encode('{"ok":false}'), 'm-4');
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.error).toContain('m-4');
  });

  it('keeps the reason a refusal did give', () => {
    expect(parseAck(encode('{"ok":false,"error":"the table is locked"}'), 'm-5')).toEqual({
      ok: false,
      error: 'the table is locked',
    });
  });

  it('reads an empty body as a confirmation, and unparseable text as a refusal', () => {
    expect(parseAck(new Uint8Array(0), 'm-6')).toEqual({ ok: true });
    const broken = parseAck(encode('{not json'), 'm-7');
    expect(broken.ok).toBe(false);
    expect(broken.ok === false && broken.error).toContain('m-7');
  });

  it('refuses a reason that is not text rather than stringifying an object', () => {
    const verdict = parseAck(encode('{"ok":false,"error":{"code":7}}'), 'm-8');
    expect(verdict).toEqual({ ok: false, error: 'the peer refused m-8' });
  });
});

// ── AntiEntropy: the tree, the timer and the strategy ──

class Store implements DataProvider {
  readonly data = new Map<string, DataEntry>();

  put(key: string, value: string, wallTime = 1, nodeId = 'seed'): DataEntry {
    const entry: DataEntry = { key, value, hlc: { wallTime, logical: 0, nodeId }, nodeId };
    this.data.set(key, entry);
    return entry;
  }

  async getRange(start: string, end: string): Promise<DataEntry[]> {
    return [...this.data.values()]
      .filter((entry) => entry.key >= start && entry.key <= end)
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  async getEntriesAfter(afterKey: string, limit: number): Promise<DataEntry[]> {
    return [...this.data.values()]
      .filter((entry) => entry.key > afterKey)
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(0, limit);
  }

  async apply(key: string, value: string, origin?: { hlc: DataEntry['hlc']; nodeId: string }): Promise<void> {
    this.data.set(key, {
      key,
      value,
      hlc: origin?.hlc ?? { wallTime: 1, logical: 0, nodeId: 'local' },
      nodeId: origin?.nodeId ?? 'local',
    });
  }

  async get(key: string): Promise<DataEntry | null> {
    return this.data.get(key) ?? null;
  }
}

/** A leaf that holds one key. */
function leaf(key: string): MerkleNode {
  return {
    hash: `hash-${key}`,
    prefix: '0',
    rangeStart: key,
    rangeEnd: key,
    count: 1,
    left: null,
    leftDepth: 0,
    right: null,
    rightDepth: 0,
  };
}

function antiEntropy(store: Store, resolver?: ConflictResolver, intervalMs = 0): AntiEntropy {
  return new AntiEntropy({ nodeId: 'node-a', intervalMs, merkleDepth: 1 }, store, resolver);
}

describe('AntiEntropy — a subtree with one child is walked, not called a leaf', () => {
  // `buildTree` gives every internal node two children, so the walk's
  // "neither child" test was only ever asked about leaves. The node type allows
  // the other shape, the method is public, and a caller that built one would get
  // the parent's range back as if it were occupied.
  const parent: MerkleNode = {
    hash: 'parent',
    prefix: '',
    rangeStart: 'whole-subtree-start',
    rangeEnd: 'whole-subtree-end',
    count: 1,
    left: null,
    leftDepth: 0,
    right: null,
    rightDepth: 0,
  };

  it('follows a lone left child', async () => {
    const tree = { ...parent, left: leaf('a'), leftDepth: 1 };
    expect(await antiEntropy(new Store()).findDiffRanges(tree)).toEqual([{ start: 'a', end: 'a' }]);
  });

  it('follows a lone right child', async () => {
    const tree = { ...parent, right: leaf('b'), rightDepth: 1 };
    expect(await antiEntropy(new Store()).findDiffRanges(tree)).toEqual([{ start: 'b', end: 'b' }]);
  });

  it('reports the whole key space for a tree with nothing in it', async () => {
    const empty: MerkleNode = { ...parent, count: 0 };
    expect(await antiEntropy(new Store()).findDiffRanges(empty)).toEqual([{ start: '', end: '\uffff' }]);
  });
});

describe('AntiEntropy — the clock and the strategy it passes on', () => {
  it('does not keep the process alive with its sweep timer', async () => {
    // A sweep is a background duty: an interval that holds the event loop open
    // turns a library into a process that will not exit. `unref` is invisible to
    // every other assertion in this suite, which is why it survived.
    const real = globalThis.setInterval;
    let created: ReturnType<typeof setInterval> | undefined;
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      created = real(fn, ms);
      return created;
    }) as unknown as typeof setInterval;

    const ae = antiEntropy(new Store(), undefined, 60_000);
    try {
      await ae.start();
      expect(created?.hasRef()).toBe(false);
    } finally {
      await ae.stop();
      globalThis.setInterval = real;
    }
  });

  it('does not clear a sweep timer it never set', async () => {
    // `stop()` guards `clearInterval` with the handle it holds. Node ignores
    // `clearInterval(null)`; a caller-supplied timer does not, and this class is
    // handed one by every host that injects a clock (IT-228, IT-223).
    const real = globalThis.clearInterval;
    const cleared: unknown[] = [];
    globalThis.clearInterval = ((handle: unknown) => {
      cleared.push(handle);
    }) as unknown as typeof clearInterval;

    try {
      await antiEntropy(new Store()).stop();
      expect(cleared).toEqual([]);
    } finally {
      globalThis.clearInterval = real;
    }
  });

  it('asks the resolver for last-writer-wins, by name', async () => {
    // The strategy is an argument rather than an assumption: a resolver that grows
    // a second policy has to be able to tell which one the caller wanted, and a
    // literal that reaches it as the empty string is a caller that did not say.
    const resolver = new ConflictResolver('node-a');
    const asked = vi.spyOn(resolver, 'resolve');

    const local = new Store();
    local.put('key-1', 'mine', 1);
    const remote = new Store();
    const theirs = remote.put('key-1', 'theirs', 5);

    await antiEntropy(local, resolver).applyRemote([theirs]);

    expect(asked).toHaveBeenCalledTimes(1);
    expect(asked.mock.calls[0]?.[0]).toBe('key-1');
    expect(asked.mock.calls[0]?.[3]).toBe('lww');
    // And the newer clock won, so the call was not decorative.
    expect(local.data.get('key-1')?.value).toBe('theirs');
  });
});

describe('reasonOf — what a catch is allowed to have thrown', () => {
  it('keeps the name of an Error and stringifies anything else', () => {
    // Four copies of this used to exist, three of them identical. Moving it here
    // is what made its second branch reachable: the copy that could only be
    // reached on a timer was the one no suite could exercise.
    const typeError = new TypeError('the table is locked');
    expect(reasonOf(typeError)).toBe('TypeError: the table is locked');

    // A peer's decoder, a rejected cell, a bare string: a `catch` sees all of
    // them, and none of them has a `name`.
    expect(reasonOf('connection reset')).toBe('connection reset');
    expect(reasonOf(503)).toBe('503');
    expect(reasonOf(null)).toBe('null');
  });
});

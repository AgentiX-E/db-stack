/**
 * The routing half, judged where it is cheap to judge: no wire, no processes.
 *
 * What a routing layer can get wrong is placement and refusal — a key routed to two owners,
 * or a member that decides locally when the owner is gone. Both are asserted here against
 * fakes; the same claims are measured again in `e2e` over mutual TLS, where the fakes are
 * real processes and the cost of being wrong is 180.
 */

import type { DecisionOutcome, IDecisionLog } from '@agentix-e/db-extension';
import { describe, expect, it } from 'vitest';

import {
  DecisionNotOrderedAtSiteError,
  NOT_ORDERED,
  RingDecisionSites,
  RoutedDecisionLog,
  decisionRingIndex,
  decisionSiteRing,
} from '../RoutedDecisionLog';

/** A log that records what it was asked, and answers with whatever the case needs. */
function recordingLog(
  answer: (key: string) => Promise<unknown> = async () => ({ applied: true, value: 1 }),
): IDecisionLog & { readonly reads: string[]; readonly writes: [string, unknown, unknown][] } {
  const reads: string[] = [];
  const writes: [string, unknown, unknown][] = [];
  return {
    reads,
    writes,
    read: async <T>(key: string) => {
      reads.push(key);
      return (await answer(key)) as T | undefined;
    },
    compareAndSet: async <T>(key: string, expect: T | undefined, next: T) => {
      writes.push([key, expect, next]);
      return (await answer(key)) as DecisionOutcome<T>;
    },
  };
}

describe('decisionSiteRing', () => {
  it('sorts, so a site list in any order describes one ring', () => {
    expect(decisionSiteRing(['dc-b', 'dc-a', 'dc-c'])).toEqual(['dc-a', 'dc-b', 'dc-c']);
    expect(decisionSiteRing(['dc-c', 'dc-b', 'dc-a'])).toEqual(['dc-a', 'dc-b', 'dc-c']);
  });

  it('drops duplicates rather than weighting a site by how often it was discovered', () => {
    expect(decisionSiteRing(['dc-a', 'dc-a', 'dc-b'])).toEqual(['dc-a', 'dc-b']);
  });

  it('is frozen: a caller cannot reorder the placement every other member reads', () => {
    const ring = decisionSiteRing(['dc-b', 'dc-a']);
    expect(Object.isFrozen(ring)).toBe(true);
  });
});

describe('decisionRingIndex', () => {
  it('answers the same index for the same key every time', () => {
    expect(decisionRingIndex('orders/budget/monthly', 7)).toBe(decisionRingIndex('orders/budget/monthly', 7));
  });

  it('hashes UTF-8 bytes, not UTF-16 units, so two machines agree on astral keys', () => {
    // FNV-1a over the four bytes `f0 9f 98 80` is 866293256, and 866293256 % 11 is 4. Hash
    // the two UTF-16 units instead — which is what a `charCodeAt` loop does — and the answer
    // is 3. The constant is the discriminator: a key with an emoji in it would land on a
    // different owner on a machine that hashed differently.
    expect(decisionRingIndex('\u{1F600}', 11)).toBe(4);
  });

  it('stays inside the ring for a key of any shape', () => {
    for (const key of ['', 'a', '租户/预算', 'x'.repeat(4096)]) {
      const index = decisionRingIndex(key, 3);
      expect(Number.isInteger(index)).toBe(true);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(3);
    }
  });
});

describe('RingDecisionSites', () => {
  it('refuses a ring with no sites at construction, where the fault is a config line', () => {
    expect(() => new RingDecisionSites({ sites: [] })).toThrow(/at least one site/);
  });

  it('exposes the ring it was built from, sorted', () => {
    expect(new RingDecisionSites({ sites: ['dc-b', 'dc-a'] }).sites).toEqual(['dc-a', 'dc-b']);
  });

  it('names an owner for every key, and only owners it holds', () => {
    const sites = new RingDecisionSites({ sites: ['dc-a', 'dc-b', 'dc-c'] });
    for (const key of ['one', 'two', 'three', 'four', 'five']) {
      expect(sites.sites).toContain(sites.siteOf(key));
    }
  });

  it('places the same key at the same site regardless of the order sites were listed', () => {
    const forward = new RingDecisionSites({ sites: ['dc-a', 'dc-b', 'dc-c'] });
    const backward = new RingDecisionSites({ sites: ['dc-c', 'dc-b', 'dc-a'] });
    for (const key of ['orders/1', 'orders/2', 'orders/3', 'tenants/x/budget']) {
      expect(forward.siteOf(key)).toBe(backward.siteOf(key));
    }
  });

  it('answers no link for a site it has no route to, without inventing one', () => {
    const sites = new RingDecisionSites({ sites: ['dc-a', 'dc-b'], links: { 'dc-a': recordingLog() } });
    expect(sites.linkFor('dc-b')).toBeUndefined();
    expect(sites.linkFor('nowhere')).toBeUndefined();
  });

  it('answers the link it was given', () => {
    const log = recordingLog();
    expect(new RingDecisionSites({ sites: ['dc-a'], links: { 'dc-a': log } }).linkFor('dc-a')).toBe(log);
  });

  it('works without a links argument at all', () => {
    expect(new RingDecisionSites({ sites: ['dc-a'] }).linkFor('dc-a')).toBeUndefined();
  });
});

describe('RoutedDecisionLog', () => {
  it('reads through the owner, not through whichever log is nearest', async () => {
    const local = recordingLog();
    const owner = recordingLog();
    // One site only, so the owner is not a guess: the key is placed there and the local log
    // is a link for a site this ring does not contain.
    const routed = new RoutedDecisionLog(
      new RingDecisionSites({ sites: ['dc-owner'], links: { 'dc-owner': owner, 'dc-elsewhere': local } }),
    );
    await routed.read('budget');
    expect(owner.reads).toEqual(['budget']);
    expect(local.reads).toEqual([]);
  });

  it('orders through the owner, passing the expectation untouched', async () => {
    const owner = recordingLog(async () => ({ applied: true, value: 60, attempts: 2 }));
    const routed = new RoutedDecisionLog(new RingDecisionSites({ sites: ['dc-a'], links: { 'dc-a': owner } }));

    await expect(routed.compareAndSet('budget', 0, 60)).resolves.toEqual({ applied: true, value: 60, attempts: 2 });
    expect(owner.writes).toEqual([['budget', 0, 60]]);
  });

  it('carries a lost comparison through with the value that won', async () => {
    const owner = recordingLog(async () => ({ applied: false, value: 60, attempts: 1 }));
    const routed = new RoutedDecisionLog(new RingDecisionSites({ sites: ['dc-a'], links: { 'dc-a': owner } }));

    await expect(routed.compareAndSet('budget', 0, 60)).resolves.toMatchObject({ applied: false, value: 60 });
  });

  it('refuses with the site named when this member holds no route to it', async () => {
    const routed = new RoutedDecisionLog(new RingDecisionSites({ sites: ['dc-a'] }));

    const error = await routed.read('budget').catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(DecisionNotOrderedAtSiteError);
    expect(error).toMatchObject({ code: NOT_ORDERED, key: 'budget', site: 'dc-a' });
    expect((error as Error).message).toContain("site 'dc-a' owns 'budget'");
    expect((error as Error).message).toContain('no route');
  });

  it('refuses a comparison the same way, so a write cannot slip through a read-only gate', async () => {
    const routed = new RoutedDecisionLog(new RingDecisionSites({ sites: ['dc-a'] }));

    await expect(routed.compareAndSet('budget', undefined, 60)).rejects.toMatchObject({
      code: NOT_ORDERED,
      site: 'dc-a',
    });
  });

  it('turns a transport failure into a refusal that keeps the diagnosis', async () => {
    const broken: IDecisionLog = {
      read: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
      },
      compareAndSet: async () => {
        throw new Error('unreachable');
      },
    };
    const routed = new RoutedDecisionLog(new RingDecisionSites({ sites: ['dc-a'], links: { 'dc-a': broken } }));

    const error = await routed.read('budget').catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: NOT_ORDERED, site: 'dc-a' });
    expect((error as Error).message).toContain('ECONNREFUSED');
    expect((error as { cause?: unknown }).cause).toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('wraps a comparison failure too', async () => {
    const broken: IDecisionLog = {
      read: async () => undefined,
      compareAndSet: async () => {
        throw new Error('tls handshake failed');
      },
    };
    const routed = new RoutedDecisionLog(new RingDecisionSites({ sites: ['dc-a'], links: { 'dc-a': broken } }));

    const error = await routed.compareAndSet('budget', undefined, 1).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toContain('tls handshake failed');
  });

  it('reports a placement fault as a refusal rather than deciding without an owner', async () => {
    const routed = new RoutedDecisionLog({
      siteOf: () => {
        throw new Error('the directory is being rebuilt');
      },
      linkFor: () => recordingLog(),
    });

    const error = await routed.read('budget').catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: NOT_ORDERED, key: 'budget', site: '<unknown>' });
    expect((error as Error).message).toContain('directory is being rebuilt');
  });

  it('reports a link lookup fault with the site it was looking up', async () => {
    const routed = new RoutedDecisionLog({
      siteOf: () => 'dc-a',
      linkFor: () => {
        throw new Error('the link table is sealed');
      },
    });

    // The message carries the cause, so a `catch` that swallowed it and fell through to the
    // no-route refusal would be visible rather than merely quieter.
    await expect(routed.read('budget')).rejects.toThrow(/link table is sealed/);
    await expect(routed.read('budget')).rejects.toMatchObject({ code: NOT_ORDERED, site: 'dc-a' });
  });

  it('passes an inner refusal through unchanged, so a nested router names one site', async () => {
    const inner = new DecisionNotOrderedAtSiteError('budget', 'dc-deep');
    const routed = new RoutedDecisionLog({
      siteOf: () => 'dc-region',
      linkFor: () => ({
        read: async () => {
          throw inner;
        },
        compareAndSet: async () => {
          throw inner;
        },
      }),
    });

    await expect(routed.read('budget')).rejects.toBe(inner);
    await expect(routed.compareAndSet('budget', undefined, 1)).rejects.toBe(inner);
  });

  it('prints a non-Error cause rather than losing it', async () => {
    // A transport is free to reject with the frame it failed on rather than an `Error`.
    class SocketClosed {
      readonly message = 'socket closed';
    }
    const routed = new RoutedDecisionLog({
      siteOf: () => 'dc-a',
      linkFor: () => ({
        read: async () => {
          throw new SocketClosed();
        },
        compareAndSet: async () => undefined as never,
      }),
    });

    await expect(routed.read('budget')).rejects.toThrow(/socket closed/);
  });

  it('prints a cause with no message at all, rather than nothing', async () => {
    const routed = new RoutedDecisionLog({
      siteOf: () => 'dc-a',
      linkFor: () => ({
        read: async () => {
          // A symbol: not an `Error`, not an object with a `message`, and not `undefined` —
          // the three cases the cause clause distinguishes.
          throw Symbol('refused');
        },
        compareAndSet: async () => undefined as never,
      }),
    });

    await expect(routed.read('budget')).rejects.toThrow(/: Symbol\(refused\)$/);
  });

  it('prints an object cause whose message is not a string as the object itself', () => {
    // A thrown frame is an object with fields, not necessarily a `message` string. Reading
    // `message` without checking its type prints `undefined` or a number in place of the
    // cause the operator needs to see.
    expect(new DecisionNotOrderedAtSiteError('k', 'dc-a', { cause: { message: 42 } }).message).toBe(
      "not ordered: site 'dc-a' owns 'k' and did not answer: [object Object]",
    );
    expect(new DecisionNotOrderedAtSiteError('k', 'dc-a', { cause: {} }).message).toBe(
      "not ordered: site 'dc-a' owns 'k' and did not answer: [object Object]",
    );
  });

  it('prints a null cause rather than dereferencing it', () => {
    // `typeof null` is `'object'`, so a guard without `cause !== null` reaches `.message` on
    // null and throws a `TypeError` from inside the error constructor — the refusal replaced
    // by a crash at the moment it is reported.
    expect(new DecisionNotOrderedAtSiteError('k', 'dc-a', { cause: null }).message).toBe(
      "not ordered: site 'dc-a' owns 'k' and did not answer: null",
    );
  });

  it('prints an Error cause by its message, without a branch of its own', () => {
    expect(new DecisionNotOrderedAtSiteError('k', 'dc-a', { cause: new Error('refused') }).message).toBe(
      "not ordered: site 'dc-a' owns 'k' and did not answer: refused",
    );
  });

  it('names an error the same way whether the cause carries a message or not', async () => {
    const noRoute = new DecisionNotOrderedAtSiteError('k', 'dc-a');
    expect(noRoute.message).toBe(
      "not ordered: site 'dc-a' owns 'k' and did not answer: this member holds no route to it",
    );

    const withCause = new DecisionNotOrderedAtSiteError('k', 'dc-a', { cause: new Error('refused') });
    expect(withCause.message).toContain(': refused');
    expect(withCause.name).toBe('DecisionNotOrderedAtSiteError');
  });
});

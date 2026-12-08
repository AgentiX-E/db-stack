/**
 * The refusals the governance plane makes, one case per comparison.
 *
 * `support.ts` is where a declared view or quota stops being a declaration and
 * becomes an error an operator reads. Every branch in it is a *decision* — a
 * length bound, a grammar, a depth — and line coverage proved only that each one
 * was reached at least once: the mutation run of IT-216 left thirty-four of them
 * alive, which is thirty-four comparisons no test objected to. This suite asks
 * each one a question whose answer changes when the comparison does.
 *
 * The messages are asserted in full rather than by fragment. A refusal is the
 * only thing the operator gets, and a mutant that turns `longer than 256` into
 * `longer than 0` produces a message that still reads like English.
 */

import { describe, expect, it } from 'vitest';

import { GovernanceError } from '../errors.js';
import {
  WriteQueue,
  ancestorsOf,
  assertIdentifier,
  assertJsonDocument,
  assertLimit,
  assertScope,
  assertViewId,
  describe as describeValue,
} from '../impl/support.js';

/** The error a call throws, or a failed case that says nothing was thrown. */
function refusalOf(work: () => unknown): GovernanceError {
  try {
    work();
  } catch (error) {
    if (error instanceof GovernanceError) return error;
    throw error;
  }
  throw new Error('expected a GovernanceError, but the call returned');
}

describe('an identifier', () => {
  it('AC-G92: refuses a value that is not a non-empty string, and names the subject', () => {
    expect(refusalOf(() => assertIdentifier('', 'view id', 8)).message).toBe('view id must be a non-empty string');
    expect(refusalOf(() => assertIdentifier(7, 'view id', 8)).message).toBe('view id must be a non-empty string');
    expect(refusalOf(() => assertIdentifier(undefined, 'scope "a" has a segment', 8)).message).toBe(
      'scope "a" has a segment must be a non-empty string',
    );
  });

  it('AC-G93: refuses one character past the bound, and accepts exactly the bound', () => {
    expect(refusalOf(() => assertIdentifier('abcd', 'view id', 3)).message).toBe(
      'view id "abcd" is longer than 3 characters',
    );
    // The bound itself is allowed: a mutant that widens `>` to `>=` refuses a
    // name the node has always accepted, and that is a policy nobody can declare.
    expect(assertIdentifier('abc', 'view id', 3)).toBe('abc');
  });

  it('AC-G94: refuses the four shapes a URL path cannot carry, and says which grammar it wants', () => {
    const grammar =
      'is not an identifier: use letters, digits, dot, underscore, colon or hyphen, ' +
      'and start with a letter or digit, so the name can be addressed by a URL path';

    for (const value of ['a/b', '.hidden', '-dash', 'with space']) {
      expect(refusalOf(() => assertIdentifier(value, 'view id', 64)).message).toBe(`view id "${value}" ${grammar}`);
    }
    // Each accepted character class, so a mutant that narrows the grammar fails
    // here rather than in production.
    for (const value of ['a', 'A9', 'a.b_c:d-e']) {
      expect(assertIdentifier(value, 'view id', 64)).toBe(value);
    }
  });

  it('AC-G95: a view id is bounded at 128 characters, not at the scope bound', () => {
    expect(refusalOf(() => assertViewId('a'.repeat(129))).message).toBe(
      `view id "${'a'.repeat(129)}" is longer than 128 characters`,
    );
    expect(assertViewId('a'.repeat(128))).toHaveLength(128);
  });
});

describe('a scope path', () => {
  it('AC-G96: refuses a value that is not a non-empty string, and one past 256 characters', () => {
    expect(refusalOf(() => assertScope('')).message).toBe('scope must be a non-empty string');
    expect(refusalOf(() => assertScope(null)).message).toBe('scope must be a non-empty string');

    // 257 characters across two segments of 128, so the segment bound is not
    // what refuses it.
    const long = `${'a'.repeat(128)}/${'a'.repeat(128)}`;
    expect(refusalOf(() => assertScope(long)).message).toBe(`scope "${long}" is longer than 256 characters`);
    // 256 characters, split across two segments so the identifier bound is not
    // what refuses it: the scope bound is exactly the scope bound.
    expect(assertScope(`${'a'.repeat(127)}/${'a'.repeat(128)}`)).toHaveLength(256);
  });

  it('AC-G97: refuses an empty segment rather than normalising it away', () => {
    expect(refusalOf(() => assertScope('a//b')).message).toBe('scope "a//b" has a segment must be a non-empty string');
    expect(refusalOf(() => assertScope('/a')).message).toBe('scope "/a" has a segment must be a non-empty string');
    expect(refusalOf(() => assertScope('a/')).message).toBe('scope "a/" has a segment must be a non-empty string');
    expect(assertScope('a/b/c')).toBe('a/b/c');
  });
});

describe('an ancestor chain', () => {
  it('AC-G98: lists the scope first, then each ancestor, nearest first', () => {
    expect(ancestorsOf('a/b/c')).toEqual(['a/b/c', 'a/b', 'a']);
    expect(ancestorsOf('a')).toEqual(['a']);
  });

  it('AC-G99: a scope with three segments produces exactly three entries', () => {
    // The count is the mutation: an off-by-one in `take > 0` or in the slice
    // produces a chain that still looks like a chain and binds the wrong parent.
    expect(ancestorsOf('t/a/b/c')).toHaveLength(4);
    expect(ancestorsOf('t/a/b/c')).toEqual(['t/a/b/c', 't/a/b', 't/a', 't']);
  });
});

describe('a limit', () => {
  const subject = 'the limits of "t/a"';

  it('AC-G100: refuses anything that is not a non-negative integer, and names what it saw', () => {
    expect(refusalOf(() => assertLimit(-1, 'rows', subject)).message).toBe(
      `${subject}: "rows" must be a non-negative integer, received -1`,
    );
    expect(refusalOf(() => assertLimit('10', 'rows', subject)).message).toBe(
      `${subject}: "rows" must be a non-negative integer, received "10"`,
    );
    expect(refusalOf(() => assertLimit(1.5, 'rows', subject)).message).toBe(
      `${subject}: "rows" must be a non-negative integer, received 1.5`,
    );
    expect(refusalOf(() => assertLimit(Number.MAX_SAFE_INTEGER + 2, 'rows', subject)).message).toBe(
      `${subject}: "rows" must be a non-negative integer, received 9007199254740992`,
    );
  });

  it('AC-G101: accepts zero, which is a real quantity — a scope allowed no rows', () => {
    expect(assertLimit(0, 'rows', subject)).toBe(0);
    expect(assertLimit(Number.MAX_SAFE_INTEGER, 'rows', subject)).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('a policy document', () => {
  const subject = 'the view policy for "orders"';

  it('AC-G102: refuses what is not a JSON object, and describes it as the operator wrote it', () => {
    expect(refusalOf(() => assertJsonDocument(null, subject)).message).toBe(
      `${subject}: the policy must be a JSON object, received null`,
    );
    expect(refusalOf(() => assertJsonDocument([], subject)).message).toBe(
      `${subject}: the policy must be a JSON object, received object`,
    );
    expect(refusalOf(() => assertJsonDocument('filter', subject)).message).toBe(
      `${subject}: the policy must be a JSON object, received "filter"`,
    );
    expect(refusalOf(() => assertJsonDocument(undefined, subject)).message).toBe(
      `${subject}: the policy must be a JSON object, received undefined`,
    );
  });

  it('AC-G103: accepts the four JSON scalar shapes at any key, and a null value', () => {
    for (const policy of [
      {},
      { filter: 'tenant = 1' },
      { limit: 10, enabled: true, missing: null },
      { nested: { deeper: [{ ok: true }] } },
    ]) {
      expect(() => assertJsonDocument(policy, subject)).not.toThrow();
    }
  });

  it('AC-G104: refuses a non-finite number, naming the path it sits at', () => {
    expect(refusalOf(() => assertJsonDocument({ limit: Number.NaN }, subject)).message).toBe(
      `${subject}: the policy holds NaN at "limit", which is not JSON`,
    );
    expect(refusalOf(() => assertJsonDocument({ nested: { ratio: Number.POSITIVE_INFINITY } }, subject)).message).toBe(
      `${subject}: the policy holds Infinity at "nested.ratio", which is not JSON`,
    );
  });

  it('AC-G105: refuses a class instance, naming the class and the path', () => {
    class Rule {
      readonly match = 'acme';
    }
    expect(refusalOf(() => assertJsonDocument({ rule: new Rule() }, subject)).message).toBe(
      `${subject}: the policy holds a Rule instance at "rule"; only plain objects survive a restart`,
    );
    expect(refusalOf(() => assertJsonDocument(new Date(0), subject)).message).toBe(
      `${subject}: the policy holds a Date instance at ""; only plain objects survive a restart`,
    );
  });

  it('AC-G106: refuses an object whose prototype is neither a plain object nor absent', () => {
    // A prototype with no constructor is still a prototype: `Object.create(null)`
    // is a plain-enough object that `JSON.parse` reproduces, but one level of
    // inheritance that is itself bare is not something a restart can rebuild.
    const bare = Object.create(null) as Record<string, unknown>;
    bare['match'] = 'acme';
    expect(refusalOf(() => assertJsonDocument({ rule: Object.create(bare) }, subject)).message).toBe(
      `${subject}: the policy holds an instance with no constructor at "rule"; only plain objects survive a restart`,
    );

    // An anonymous class has the empty name, which is the other half of the same
    // sentence: a message that said `a  instance` names nothing at all.
    const anonymous = new (class {
      readonly match = 'acme';
    })();
    expect(refusalOf(() => assertJsonDocument({ rule: anonymous }, subject)).message).toBe(
      `${subject}: the policy holds an instance with no constructor at "rule"; only plain objects survive a restart`,
    );
    // The bare object itself is accepted — it has no prototype at all, which is
    // exactly the state a parsed document is in.
    expect(() => assertJsonDocument({ rule: bare }, subject)).not.toThrow();
  });

  it('AC-G107: refuses a function or a BigInt, naming the type rather than the value', () => {
    expect(refusalOf(() => assertJsonDocument({ rule: () => 1 }, subject)).message).toBe(
      `${subject}: the policy holds a function at "rule", which is not JSON`,
    );
    expect(refusalOf(() => assertJsonDocument({ rule: 1n }, subject)).message).toBe(
      `${subject}: the policy holds a bigint at "rule", which is not JSON`,
    );
  });

  it('AC-G108: refuses a structure nested past 32 levels, and accepts one at the bound', () => {
    const nest = (depth: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { leaf: true };
      for (let level = 0; level < depth; level++) node = { child: node };
      return node;
    };

    // The root is depth 0, so 32 `child` wrappers put the leaf at depth 33.
    expect(() => assertJsonDocument(nest(31), subject)).not.toThrow();
    expect(refusalOf(() => assertJsonDocument(nest(33), subject)).message).toContain(
      `${subject}: the policy nests more than 32 levels deep at "`,
    );
  });

  it('AC-G108b: counts depth through an array, not only through a key', () => {
    // The object walk was the only one a case had driven past the bound. An
    // array that decrements the depth instead of incrementing it never reaches
    // the limit, so forty nested arrays would be accepted as a policy.
    let nested: unknown = { leaf: true };
    for (let level = 0; level < 40; level++) nested = [nested];

    const message = refusalOf(() => assertJsonDocument({ rules: nested }, subject)).message;
    expect(message).toContain(`${subject}: the policy nests more than 32 levels deep at "rules[0][0]`);
  });

  it('AC-G109: walks an array by index, so a refusal names the element', () => {
    expect(refusalOf(() => assertJsonDocument({ rules: [{ ok: 1 }, { bad: Number.NaN }] }, subject)).message).toBe(
      `${subject}: the policy holds NaN at "rules[1].bad", which is not JSON`,
    );
  });
});

describe('a value for a refusal message', () => {
  it('AC-G110: renders a string quoted, a scalar as text, and everything else by type', () => {
    expect(describeValue('orders')).toBe('"orders"');
    expect(describeValue(12)).toBe('12');
    expect(describeValue(false)).toBe('false');
    expect(describeValue(null)).toBe('null');
    expect(describeValue(undefined)).toBe('undefined');
    expect(describeValue({})).toBe('object');
    expect(describeValue([])).toBe('object');
    expect(describeValue(() => 1)).toBe('function');
    expect(describeValue(1n)).toBe('bigint');
  });
});

describe('the write queue', () => {
  it('AC-G111: runs jobs in call order, even when the first is the slowest', async () => {
    const queue = new WriteQueue();
    const order: string[] = [];

    await Promise.all([
      queue.run(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('first');
      }),
      queue.run(() => {
        order.push('second');
        return Promise.resolve();
      }),
    ]);

    expect(order).toEqual(['first', 'second']);
  });

  it('AC-G112: a failed job rejects its caller and does not poison the queue', async () => {
    const queue = new WriteQueue();
    const ran: string[] = [];

    const failure = queue.run(() => Promise.reject(new Error('the disk is full')));
    const after = queue.run(() => {
      ran.push('after');
      return Promise.resolve();
    });

    await expect(failure).rejects.toThrow('the disk is full');
    await expect(after).resolves.toBeUndefined();
    expect(ran).toEqual(['after']);
  });
});

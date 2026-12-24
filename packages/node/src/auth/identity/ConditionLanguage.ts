/**
 * The closed, total, bounded condition language shared by tenancy bindings and
 * decision policies.
 *
 * One operator set (thirteen operators), one node budget (64), one nesting budget
 * (8), one child budget (16 per `all`/`any`) and one list budget (64 values per
 * `in`/`nin`) are shared by every condition surface. Each surface supplies its
 * own reference roots and resolver; evaluation never performs I/O, reads a clock,
 * uses randomness or coerces a value into a different type. A missing attribute,
 * a wrong type or a comparison over a non-number is false, never an exception.
 *
 * Array-valued attributes have explicit total semantics:
 *   - `eq`/`ne` compare JSON values structurally, so two arrays are equal when
 *     their elements are equal in order;
 *   - `in` is true when a scalar attribute is a member of the list, or when an
 *     array attribute shares at least one element with the list;
 *   - `nin` is true when the attribute is present and `in` would be false;
 *   - `prefix` and the numeric comparisons apply to string and number values only.
 */

export type ConditionOperator =
  'eq' | 'ne' | 'in' | 'nin' | 'exists' | 'prefix' | 'lt' | 'lte' | 'gt' | 'gte' | 'all' | 'any' | 'not';

export type Condition = Readonly<Record<string, unknown>>;

/** Operators the language accepts, in documentation order. */
export const CONDITION_OPERATORS: readonly ConditionOperator[] = Object.freeze([
  'eq',
  'ne',
  'in',
  'nin',
  'exists',
  'prefix',
  'lt',
  'lte',
  'gt',
  'gte',
  'all',
  'any',
  'not',
]);

/** Maximum nodes in one condition tree. */
export const MAX_CONDITION_NODES = 64;

/** Maximum nesting depth of one condition tree. */
export const MAX_CONDITION_DEPTH = 8;

/** Maximum children under one `all` or `any`. */
export const MAX_CONDITION_CHILDREN = 16;

/** Maximum values in one `in` or `nin` list. */
export const MAX_CONDITION_LIST = 64;

/** A resolver for a validated reference string, or `undefined` when absent. */
export type ConditionReferenceResolver = (reference: string) => unknown;

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  // JSON arrays and objects with the same index keys would otherwise compare equal:
  // the array/object distinction is part of the value's type.
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (left === null || right === null) return false;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  const leftKeys = Object.keys(left as Record<string, unknown>);
  const rightKeys = Object.keys(right as Record<string, unknown>);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(right, key) &&
      sameJsonValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
  );
}

type BinaryPair = [string, unknown];

/** A binary operator's `[reference, operand]` pair, or null when the shape is not a pair. */
function pairOf(argument: unknown): BinaryPair | null {
  if (!Array.isArray(argument) || argument.length !== 2) return null;
  return argument as BinaryPair;
}

/**
 * Evaluate a validated condition tree.
 *
 * `isReference` decides which strings are references (on both the left and the
 * right of a binary operator, matching the tenancy relation syntax), and
 * `readReference` resolves a reference to its value. An unknown operator, a
 * malformed node or a missing attribute evaluates to false.
 */
export function evaluateConditionTree(
  condition: Condition | null | undefined,
  isReference: (value: string) => boolean,
  readReference: ConditionReferenceResolver,
): boolean {
  if (condition === null || condition === undefined) return true;
  if (typeof condition !== 'object' || Array.isArray(condition)) return false;
  const operator = Object.keys(condition)[0] as string;
  const argument = condition[operator];
  const scalar = (operand: unknown): unknown =>
    typeof operand === 'string' && isReference(operand) ? readReference(operand) : operand;
  switch (operator) {
    case 'all':
      return (
        Array.isArray(argument) && argument.every((child) => evaluateConditionTree(child, isReference, readReference))
      );
    case 'any':
      return (
        Array.isArray(argument) && argument.some((child) => evaluateConditionTree(child, isReference, readReference))
      );
    case 'not':
      return !evaluateConditionTree(argument as Condition, isReference, readReference);
    case 'exists':
      return typeof argument === 'string' && isReference(argument) && readReference(argument) !== undefined;
    case 'eq': {
      const pair = pairOf(argument);
      if (pair === null) return false;
      const [ref, value] = pair;
      const actual = readReference(ref);
      if (actual === undefined) return false;
      return sameJsonValue(actual, scalar(value));
    }
    case 'ne': {
      const pair = pairOf(argument);
      if (pair === null) return false;
      const [ref, value] = pair;
      const actual = readReference(ref);
      if (actual === undefined) return false;
      const expected = scalar(value);
      return expected !== undefined && !sameJsonValue(actual, expected);
    }
    case 'in':
    case 'nin': {
      const pair = pairOf(argument);
      if (pair === null) return false;
      const [ref, list] = pair;
      const actual = readReference(ref);
      if (actual === undefined || !Array.isArray(list)) return false;
      const member = Array.isArray(actual)
        ? actual.some((item) => list.some((entry) => sameJsonValue(item, scalar(entry))))
        : list.some((entry) => sameJsonValue(actual, scalar(entry)));
      return operator === 'in' ? member : !member;
    }
    case 'prefix': {
      const pair = pairOf(argument);
      if (pair === null) return false;
      const [ref, rawPrefix] = pair;
      const actual = readReference(ref);
      const prefix = scalar(rawPrefix);
      return typeof actual === 'string' && typeof prefix === 'string' && actual.startsWith(prefix);
    }
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const pair = pairOf(argument);
      if (pair === null) return false;
      const [ref, rawRight] = pair;
      const left = readReference(ref);
      const right = scalar(rawRight);
      if (typeof left !== 'number' || typeof right !== 'number') return false;
      if (operator === 'lt') return left < right;
      if (operator === 'lte') return left <= right;
      if (operator === 'gt') return left > right;
      return left >= right;
    }
    default:
      return false;
  }
}

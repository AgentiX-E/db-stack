/**
 * Deep-freeze a value and every object reachable through its own keys.
 *
 * `null` and primitives are returned untouched. The recursion walks
 * `Reflect.ownKeys` so a value that reached the loop without being an object
 * would fail loudly instead of looking like an empty record.
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze((value as Record<PropertyKey, unknown>)[key]);
  }
  return Object.freeze(value);
}

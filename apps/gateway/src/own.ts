// A lookup in a table of our own (a constant record) by a key that may come from outside: own
// keys only, so "constructor" and its kin find nothing rather than Object's prototype.

/** `table[key]` when `key` is one of the table's own keys, else undefined. */
export function ownValue<T>(
  table: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

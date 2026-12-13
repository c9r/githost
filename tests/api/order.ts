/** Array.prototype.sort's own default order, spelled out as a comparator: by each element's string form. */
export function defaultOrder(a: unknown, b: unknown): number {
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

// Possible duplicates: which open issues' titles are like one, by the words they share.

/** An open issue, pull request or numbered issue file. */
interface Titled {
  readonly number: number;
  readonly title: string;
}

/** A title's words, folded: lowercase letters and digits, words of three or more. */
function wordsOf(title: string): Set<string> {
  return new Set(
    title
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3),
  );
}

/** Alike: at least two shared words, or every word of the shorter title. */
function alike(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
  shared: number,
): boolean {
  const shorter = Math.min(a.size, b.size);
  return shared >= 2 || (shorter > 0 && shared === shorter);
}

/**
 * The `limit` of `among` most like `title`: each word they share counts for more the fewer of `among`
 * hold it, so "login" says more than "the". Equal ones are newest first.
 */
function closest<T extends Titled>(
  title: string,
  among: readonly T[],
  limit: number,
): T[] {
  const want = wordsOf(title);
  if (want.size === 0) return [];
  const read = among.map((item) => {
    const have = wordsOf(item.title);
    const shared = [...want].filter((w) => have.has(w));
    return { item, have, shared };
  });
  const holding = new Map<string, number>();
  for (const { shared } of read)
    for (const w of shared) holding.set(w, (holding.get(w) ?? 0) + 1);
  return read
    .filter(({ have, shared }) => alike(want, have, shared.length))
    .map(({ item, shared }) => ({
      item,
      score: shared.reduce((sum, w) => sum + 1 / (holding.get(w) ?? 1), 0),
    }))
    .sort((a, b) =>
      a.score === b.score ? b.item.number - a.item.number : b.score - a.score,
    )
    .slice(0, limit)
    .map(({ item }) => item);
}

export { alike, closest, wordsOf };

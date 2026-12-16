// Which repositories are asked for the titles of the issues statuses named (./issue-titles.ts). Pure,
// so it's tested without a server (test/standing-answers.test.ts).

/** An issue a status named: the repository, and its number or its file there. */
export type AskedIssue = { readonly repoId: number } & (
  | { readonly number: number }
  | { readonly path: string }
);

/** The most issues one read asks about (repo's Said.MAX_ISSUES). */
const ISSUES = 50;

export const titleKey = (i: AskedIssue): string =>
  `${i.repoId} ${"number" in i ? `#${i.number}` : i.path}`;

/** Of `issues`, newest first, those of the first `most` repositories the viewer reads, each once. */
export function titlesToAsk(
  issues: readonly AskedIssue[],
  reads: (repoId: number) => boolean,
  most: number,
): ReadonlyMap<number, readonly AskedIssue[]> {
  const asks = new Map<number, Map<string, AskedIssue>>();
  for (const i of issues) {
    if (!reads(i.repoId)) continue;
    const held = asks.get(i.repoId);
    if (held === undefined) {
      if (asks.size < most) asks.set(i.repoId, new Map([[titleKey(i), i]]));
    } else if (held.size < ISSUES) held.set(titleKey(i), i);
  }
  return new Map([...asks].map(([id, m]) => [id, [...m.values()]]));
}

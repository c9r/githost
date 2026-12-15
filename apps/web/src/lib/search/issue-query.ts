// An issue search's query as repo's reviews read takes it (lib/search/read.ts searchIssues): no
// imports, so its unit test runs without the Workers runtime.

/** An issue search as repo answers it: words in titles, bodies and comments, and the qualifiers it maps onto filters. */
export interface IssueQuery {
  /** The words, without qualifiers; null for none. */
  readonly words: string | null;
  readonly state: "open" | "closed" | "all";
  readonly kind: "issue" | "pull" | null;
  readonly filter: "involved" | "authored" | "all";
  /** is:merged: only merged pull requests (repo's "closed" holds both). */
  readonly merged: boolean;
  /** Qualifiers repo doesn't answer yet, as typed: searched without them. */
  readonly ignored: readonly string[];
}

/**
 * `q` as repo's reviews read takes it: is:open, is:closed, is:merged, is:issue, is:pr,
 * author:@me and involves:@me narrow the read; any other qualifier is ignored (and said so).
 * `base` is the page's own narrowing: Involving you starts from involves:@me.
 */
export function issueQuery(
  q: string,
  base: Pick<IssueQuery, "filter" | "kind" | "state">,
): IssueQuery {
  let { state, kind, filter } = base;
  let merged = false;
  const words: string[] = [];
  const ignored: string[] = [];
  for (const t of q.split(/\s+/).filter((w) => w !== "")) {
    const m = /^(-?[a-z-]+):(.+)$/i.exec(t);
    if (m === null) {
      words.push(t);
      continue;
    }
    const k = (m[1] ?? "").toLowerCase();
    const v = (m[2] ?? "").toLowerCase();
    if (k === "is" && (v === "open" || v === "closed")) state = v;
    else if (k === "is" && v === "merged") {
      state = "closed";
      kind = "pull";
      merged = true;
    } else if (k === "is" && v === "issue") kind = "issue";
    else if (k === "is" && (v === "pr" || v === "pull")) kind = "pull";
    else if (k === "author" && v === "@me") filter = "authored";
    else if (k === "involves" && v === "@me") filter = "involved";
    else ignored.push(t);
  }
  return {
    words: words.length > 0 ? words.join(" ") : null,
    state,
    kind,
    filter,
    merged,
    ignored,
  };
}

// Parsing a code search query (`q`) for the gateway: the gateway resolves the qualifiers that
// pick repositories (`repo:`, `org:`, `user:`); everything else passes through to the engine
// unchanged (`path:`, `language:`, `extension:`, `NOT`, `OR`, "phrases", /regex/, `case:yes`).

/** Today every repository belongs to the built-in org `acceptance` (platform MODEL.md §1). */
export const OWNER = "acceptance";

export interface ParsedQuery {
  /** The query the engine sees: `q` minus repo:/org:/user: qualifiers. */
  text: string;
  /** Repository names from `repo:` (owner stripped), or null when there were none. */
  repos: string[] | null;
  /** Owners from `org:` and `user:`, lowercased, or null when there were none. */
  owners: string[] | null;
}

/** Split `q` into terms, keeping "quoted phrases" and /regex/ terms whole. */
export function terms(q: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < q.length) {
    while (i < q.length && /\s/.test(q[i])) i++;
    if (i >= q.length) break;
    const start = i;
    let quote: string | null = null;
    while (i < q.length) {
      const c = q[i];
      if (quote) {
        if (c === "\\" && quote === "/") i++;
        else if (c === quote) quote = null;
      } else if (c === '"' || (c === "/" && (i === start || q[i - 1] === ":"))) quote = c;
      else if (/\s/.test(c)) break;
      i++;
    }
    out.push(q.slice(start, i));
  }
  return out;
}

export function parseQuery(q: string): ParsedQuery {
  const keep: string[] = [];
  let repos: string[] | null = null;
  let owners: string[] | null = null;
  for (const t of terms(q)) {
    const m = /^(repo|org|user):(.+)$/i.exec(t);
    if (!m) {
      keep.push(t);
      continue;
    }
    const v = m[2].replace(/^"(.*)"$/, "$1");
    if (m[1].toLowerCase() === "repo") {
      const slash = v.indexOf("/");
      // `owner/name`: an owner other than ours names a repository that doesn't exist here.
      const name = slash < 0 ? v : v.slice(0, slash).toLowerCase() === OWNER ? v.slice(slash + 1) : `\0${v}`;
      (repos ??= []).push(name);
    } else (owners ??= []).push(v.toLowerCase());
  }
  return { text: keep.join(" "), repos, owners };
}

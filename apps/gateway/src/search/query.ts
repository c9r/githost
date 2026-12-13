// Parsing a code search query (`q`) for the gateway: the gateway resolves the qualifiers that
// pick repositories (`repo:`, `org:`, `user:`, `fork:`); everything else passes through to the engine
// unchanged (`path:`, `language:`, `extension:`, `NOT`, `OR`, "phrases", /regex/, `case:yes`).

/** Today every repository belongs to the built-in org `acceptance` (platform MODEL.md §1). */
import { qualifierHandle } from "./names";
/** The acceptance org (older callers). */
export const OWNER = "acceptance";

export interface ParsedQuery {
  /** The query the engine sees: `q` minus repo:/org:/user: qualifiers. */
  text: string;
  /** Repository names from `repo:` (owner stripped), or null when there were none. */
  repos: string[] | null;
  /** Owners from `org:` and `user:`, lowercased, or null when there were none. */
  owners: string[] | null;
  /** `fork:true` or `fork:only` (GitHub's), or null. Forks named by `repo:` are always searched. */
  fork: "true" | "only" | null;
}

/** Split `q` into terms, keeping "quoted phrases" and /regex/ terms whole. */
export function terms(q: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < q.length) {
    while (i < q.length && /\s/.test(q.charAt(i))) i++;
    if (i >= q.length) break;
    const start = i;
    let quote: string | null = null;
    while (i < q.length) {
      const c = q.charAt(i);
      if (quote) {
        if (c === "\\" && quote === "/") i++;
        else if (c === quote) quote = null;
      } else if (
        c === '"' ||
        (c === "/" && (i === start || q.charAt(i - 1) === ":"))
      )
        quote = c;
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
  let fork: ParsedQuery["fork"] = null;
  for (const t of terms(q)) {
    const f = /^fork:(true|only|false)$/i.exec(t)?.[1];
    if (f !== undefined) {
      const v = f.toLowerCase();
      fork = v === "true" ? "true" : v === "only" ? "only" : null;
      continue;
    }
    const [, qualifier, value] = /^(repo|org|user):(.+)$/i.exec(t) ?? [];
    if (qualifier === undefined || value === undefined) {
      keep.push(t);
      continue;
    }
    const v = value.replace(/^"(.*)"$/, "$1");
    if (qualifier.toLowerCase() === "repo") {
      // A malformed name can't exist here: kept, impossible, so the access check refuses it.
      (repos ??= []).push(qualifierHandle(v) ?? `\0${v}`);
    } else (owners ??= []).push(v.toLowerCase());
  }
  return { text: keep.join(" "), repos, owners, fork };
}

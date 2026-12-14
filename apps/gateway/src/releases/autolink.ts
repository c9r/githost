// Autolink candidates in a conversation's text, as GitHub links them: `#n` and `owner/repo#n`
// (collab's references(), issues/refs.ts), `@login` (collab's mentions(), issues/store.ts), and
// commit ids. Pure and bounded. The caller resolves them in one fixed call each (Repo
// linkFacts, the accounts directory) and the engine's renderer links them
// (crates/engine/src/markdown.rs, Refs), which resolves the commit ids itself. Foreign
// `owner/repo#n` are linked there without a lookup (a lookup per repository would grow with the
// body, and say whether an issue exists in a repository the reader may not see).
import { references, MAX_REFS } from "../issues/refs";
import { mentions } from "../issues/store";

/** Commit ids (7–40 hex) in prose; code spans and blocks are skipped. */
const SHA = /(?<![\w@/&#.-])([0-9a-f]{7,40})(?![\w-])/g;
/** At most this many mentions and commit ids are taken from one text. */
export const MAX_MENTIONS = 20;
export const MAX_SHAS = 20;

const prose = (t: string) =>
  t.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");

export interface Candidates {
  numbers: number[];
  logins: string[];
  shas: string[];
}

/** What one text might link: its local issue numbers, mentioned logins and commit id prefixes. */
export function candidates(text: string, full: string): Candidates {
  // Code spans and blocks out first, so a #n or @x in code doesn't take a lookup slot.
  const t = prose(text);
  const numbers = references(t)
    .filter(
      (r) => r.repo === null || r.repo.toLowerCase() === full.toLowerCase(),
    )
    .map((r) => r.number)
    .slice(0, MAX_REFS);
  const logins = mentions(t).slice(0, MAX_MENTIONS);
  const shas = [...new Set([...t.matchAll(SHA)].map((m) => m[1]!))].slice(
    0,
    MAX_SHAS,
  );
  return { numbers, logins, shas };
}

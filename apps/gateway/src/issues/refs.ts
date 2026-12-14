// References between issues in text: `#n` and `owner/repo#n` (cross-references), and GitHub's
// closing keywords before them ("Fixes #3", "closes owner/repo#4"). Pure. Code (fenced blocks and
// inline spans) is ignored, as GitHub does.

export interface Ref {
  /** `owner/repo` when written, else null (this repository). */
  repo: string | null;
  number: number;
}

/**
 * At most this many references are taken from one text for cross-references and links: each
 * writes a timeline event and a notification in its issue, and a text naming more is a list, not
 * a reference. Closing keywords have no cap: "Fixes #n" always closes n (a 65,536-character body
 * holds at most 9,362 of them, "fix #1" and a separator each: local rows, no subrequests).
 */
export const MAX_REFS = 20;

/** `#n` and `owner/repo#n`: clone it (`new RegExp(REF.source, "g")`) before iterating; it is /g. */
export const REF =
  /(?<![\w/#&@.-])(?:([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}))?#(\d{1,9})\b/g;
const CLOSING =
  /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\b:?\s+((?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})?#\d{1,9})\b/gi;

function prose(text: string | null | undefined): string {
  return (text ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

function collect(
  matches: Iterable<{ repo: string | null; number: number }>,
  cap = MAX_REFS,
): Ref[] {
  const out = new Map<string, Ref>();
  for (const r of matches) {
    if (!(r.number > 0)) continue;
    const key = `${r.repo?.toLowerCase() ?? ""}#${r.number}`;
    if (!out.has(key)) out.set(key, r);
    if (out.size >= cap) break;
  }
  return [...out.values()];
}

/** Every `#n` / `owner/repo#n` in prose, once each. */
export function references(text: string | null | undefined): Ref[] {
  return collect(
    [...prose(text).matchAll(REF)].map((m) => ({
      repo: m[1] ?? null,
      number: Number(m[2]),
    })),
  );
}

/** The references a closing keyword names ("Fixes #3, closes #4" → 3, 4): every one, no cap. */
export function closingReferences(text: string | null | undefined): Ref[] {
  return collect(
    [...prose(text).matchAll(CLOSING)].flatMap(([, ref]) => {
      if (ref === undefined) return [];
      // `owner/repo#n` or `#n`: the regex puts one `#` in every match.
      const hash = ref.indexOf("#");
      const repo = ref.slice(0, hash);
      return [
        {
          repo: repo === "" ? null : repo,
          number: Number(ref.slice(hash + 1)),
        },
      ];
    }),
    Infinity,
  );
}

/** Is `ref` this repository (`full` is `owner/name`; acceptance repositories also by bare name)? */
export function isLocal(ref: Ref, full: string): boolean {
  return ref.repo === null || ref.repo.toLowerCase() === full.toLowerCase();
}

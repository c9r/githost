// The closing keywords a text names ("Fixes #3, closes #4"), as GitHub reads them. Pure, so the
// closing pass (issues-closing.ts) and what an ask is for (notify/notify-asked.ts) read them alike.

/** References one text names that are read, at most: one commit always fits a step. */
const CLOSING_REFS = 50;

/** A closing reference: `#n` (repo null) or `owner/name#n`. */
interface ClosingRef {
  readonly repo: string | null;
  readonly number: number;
}

const CLOSING =
  /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\b:?\s+((?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})?#\d{1,9})\b/gi;

/** Text outside code: fenced blocks and inline spans are ignored, as GitHub does. */
function prose(text: string | null): string {
  return (text ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/** The references a closing keyword names ("Fixes #3, closes #4" → 3, 4), once each. */
function closingReferences(text: string | null): ClosingRef[] {
  const out = new Map<string, ClosingRef>();
  for (const m of prose(text).matchAll(CLOSING)) {
    const ref = m[1];
    if (ref === undefined) continue;
    const hash = ref.indexOf("#");
    const repo = ref.slice(0, hash);
    const number = Number(ref.slice(hash + 1));
    if (!(number > 0)) continue;
    const key = repo.toLowerCase() + "#" + String(number);
    if (!out.has(key))
      out.set(key, { repo: repo === "" ? null : repo, number });
    if (out.size >= CLOSING_REFS) break;
  }
  return [...out.values()];
}

/** The first issue in its own repository that a pull request's description closes; null for none. */
function closesHere(number: number, body: string | null): number | null {
  return (
    closingReferences(body).find((r) => r.repo === null && r.number !== number)
      ?.number ?? null
  );
}

export type { ClosingRef };
export { CLOSING_REFS, closesHere, closingReferences };

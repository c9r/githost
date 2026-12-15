// A conversation's Markdown as HTML: issue and pull request bodies, comments, reviews and their
// comments, and release notes, all through the engine's one renderer (crates/engine/src/markdown.rs),
// as READMEs and Markdown files are, with GitHub's references linked as GitHub links them.
//
// References: the candidates in every body (`#n` and `owner/repo#n`, issues/refs.ts; `@login`,
// issues/store.ts; commit ids) are looked up in one fixed call each, in parallel: Repo linkFacts
// (issue numbers, and the packs when there are commit ids) and the accounts directory. Then one
// engine call renders every body and resolves the commit ids itself. So at most 3 subrequests for
// a page of bodies, whatever it holds, and none when every body is empty. Foreign `owner/repo#n`
// are linked without a lookup (a lookup per repository would grow with the text, and say whether
// an issue exists in a repository the reader may not see).
//
// A review comment's ```suggestion block is drawn by the page as the change it proposes (the lines
// it replaces come from the comment's anchor, collab/Body.astro), so a body is rendered in
// segments, cut where a suggestion block stands, and the segments are joined with SUGGESTION_MARK.
// The mark is a comment the sanitizer would strip from user text, so it can only be ours.
import type { DurableObjectStub } from "@cloudflare/workers-types";
import type { Env } from "./env";
import type { Repo } from "./repo";
import type { CollabCtx } from "./issues/http";
import { codeJson } from "./code/engine";
import { references, MAX_REFS } from "./issues/refs";
import { mentions, teamMentions } from "./issues/store";
import { lookupAccounts } from "./registry-client";

/** Where a body's suggestion block stood, in its body_html (apps/web/src/lib/markdown.ts has the same). */
export const SUGGESTION_MARK = "<!--githost:suggestion-->";

/** Commit ids (7–40 hex) in prose; code spans and blocks are skipped. */
const SHA = /(?<![\w@/&#.-])([0-9a-f]{7,40})(?![\w-])/g;
/** At most this many mentions and commit ids are taken from one text. */
export const MAX_MENTIONS = 20;
export const MAX_SHAS = 20;
/** At most this many logins and commit ids are looked up for one page of bodies. */
const MAX_LOOKUPS = 100;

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
  // `@owner/name` may be an agent, and a bare `@name` in the owner's repository may be the
  // owner's agent of that name (it wins over a user's): both are looked up with the plain logins.
  const bare = mentions(t).slice(0, MAX_MENTIONS);
  const owner = full.slice(0, full.indexOf("/"));
  const logins = [
    ...bare,
    ...teamMentions(t),
    ...(owner !== "" ? bare.map((l) => `${owner}/${l}`) : []),
  ];
  const shas = [...new Set([...t.matchAll(SHA)].map((m) => m[1]!))].slice(
    0,
    MAX_SHAS,
  );
  return { numbers, logins, shas };
}

/**
 * A body cut where each ```suggestion block stands (the blocks themselves left out): n blocks give
 * n + 1 segments. Fences are found as the web's splitBody finds them, so both count the same
 * blocks; any other fenced block stays in its segment, whole.
 */
export function suggestionSegments(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const segs: string[][] = [[]];
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/.exec(lines[i]!);
    if (fence === null) {
      segs.at(-1)!.push(lines[i]!);
      continue;
    }
    let j = i + 1;
    while (j < lines.length && !lines[j]!.trim().startsWith(fence[1]!)) j++;
    if (fence[2] === "suggestion") segs.push([]);
    else segs.at(-1)!.push(...lines.slice(i, j + 1));
    i = j;
  }
  return segs.map((s) => s.join("\n"));
}

/** The repository the bodies belong to. */
export interface Place {
  env: Env;
  /** Its storage key (`r<id>`), for the engine. */
  key: string;
  /** Its path on the site (`owner/name`, or `acceptance/name`): references link under it. */
  full: string;
  stub: DurableObjectStub<Repo>;
}

/**
 * Each body as HTML, in order ("" for an empty one), or undefined past what one engine call
 * renders (the page then shows that body as text). At most 3 subrequests (above).
 */
export async function bodiesHtml(
  p: Place,
  bodies: readonly (string | null | undefined)[],
): Promise<(string | undefined)[]> {
  const texts = bodies.map((b) => b ?? "");
  if (texts.every((t) => t.trim() === "")) return texts.map(() => "");
  const cand = texts.map((t) => candidates(t, p.full));
  const numbers = [...new Set(cand.flatMap((x) => x.numbers))];
  const logins = [
    ...new Set(cand.flatMap((x) => x.logins.map((l) => l.toLowerCase()))),
  ].slice(0, MAX_LOOKUPS);
  const shas = [...new Set(cand.flatMap((x) => x.shas))].slice(0, MAX_LOOKUPS);
  const [facts, accounts] = await Promise.all([
    numbers.length > 0 || shas.length > 0
      ? p.stub.linkFacts(numbers, shas.length > 0)
      : { issues: [], packs: [] },
    logins.length > 0 ? lookupAccounts(p.env, logins) : [],
  ]);
  const segs = texts.map(suggestionSegments);
  const out = await codeJson<{ html: string[] }>(
    p.env,
    p.key,
    "markdown",
    facts.packs,
    {
      docs: segs.flat(),
      shas,
      refs: {
        full: p.full,
        issues: Object.fromEntries(facts.issues.map((k) => [k.number, k.pull])),
        accounts: Object.fromEntries(
          accounts.map((a) => [a.login.toLowerCase(), a.type]),
        ),
      },
    },
  );
  let at = 0;
  return segs.map((s) => {
    const html = s.map((_, i) => out.html[at + i]);
    at += s.length;
    return html.every((h) => h !== undefined)
      ? html.join(SUGGESTION_MARK)
      : undefined;
  });
}

/** The repository a collab request is about, as bodiesHtml renders under it. */
export function placeOf(
  c: Pick<CollabCtx, "env" | "key" | "stub" | "htmlBase">,
): Place {
  return {
    env: c.env,
    key: c.key,
    full: new URL(c.htmlBase).pathname.replace(/^\/+/, ""),
    stub: c.stub,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A bundle part (issues/http.ts part()): what its own GET answered. */
interface Part {
  status: number;
  body: unknown;
}

/**
 * A page bundle's bodies as HTML (ours: …/issues/:n/page, …/pulls/:n/page): every object in the
 * given parts that has a `body` (the part's own object, or each object of its list) gains
 * `body_html`, all in one bodiesHtml(). If the renderer fails, the page still answers, without
 * `body_html`, and shows the bodies as text.
 */
export async function withBodiesHtml(
  c: Pick<CollabCtx, "env" | "key" | "stub" | "htmlBase">,
  parts: readonly (Part | undefined)[],
): Promise<void> {
  const objs = parts
    .filter((p): p is Part => p !== undefined && p.status === 200)
    .flatMap((p): unknown[] => (Array.isArray(p.body) ? p.body : [p.body]))
    .filter(isRecord)
    .filter((o) => typeof o.body === "string" || o.body === null);
  if (objs.length === 0) return;
  const html = await bodiesHtml(
    placeOf(c),
    objs.map((o) => (typeof o.body === "string" ? o.body : null)),
  ).catch(() => []);
  objs.forEach((o, i) => {
    const h = html[i];
    if (h !== undefined) o.body_html = h;
  });
}

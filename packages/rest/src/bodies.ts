// A conversation's Markdown as HTML: issue and pull request bodies, comments, reviews and their
// comments, release notes. Every front shows them (web's pages, api's `body_html` and
// `Accept: …html`, mcp), so the composition lives here (platform-lead, 2026-12-15). Ported from the
// gateway's bodies.ts.
//
// Rendering is presentation, so collab's reads answer raw `body` and the front composes. A page of
// bodies costs at most 3 calls, whatever it holds:
// 1. the Repo's link facts (collab's GET /issues/link-facts): which `#n` here exist, and which are
//    pull requests;
// 2. the directory batch: which `@login`s exist, and their kind (people, organizations, and owned
//    agents by `owner/name`);
// 3. one engine render on RepoService /code (`markdown`), which also resolves commit id prefixes
//    against the repository's packs.
// The first two run in parallel, and each is skipped when the page names nothing for it; nothing
// runs for a page whose bodies are all empty.
//
// References in another repository (`owner/repo#n`) are linked without a lookup. A lookup per
// repository would grow with the text, and would say whether an issue exists in a repository the
// reader may not see.
//
// A review comment's ```suggestion block is drawn by the page as the change it proposes, so a body
// is rendered in segments, cut where each suggestion block stands, and the segments' HTML joined
// with SUGGESTION_MARK. The mark is an HTML comment the sanitizer strips from user text, so it can
// only be ours.

import type { CodeActions } from "@githost/engine/contract";
import {
  MAX_LOOKUP,
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  type Reads,
} from "@githost/directory/read";

type MarkdownParams = CodeActions["markdown"]["params"];
type MarkdownAnswer = CodeActions["markdown"]["answer"];

/** Where a suggestion block stood in a body's HTML (web's lib/markdown.ts has the same). */
export const SUGGESTION_MARK = "<!--githost:suggestion-->";

/** At most this many references, mentions and commit ids are taken from one text. */
export const MAX_REFS = 20;
export const MAX_MENTIONS = 20;
export const MAX_SHAS = 20;
/** At most this many commit ids a page asks the engine to resolve (the markdown action's bound). */
export const MAX_PAGE_SHAS = 100;
/** At most this many issue numbers a page asks link facts about (the route's bound is 2000). */
export const MAX_PAGE_NUMBERS = 2000;

/** Calls a page of bodies makes at most: link facts, the directory batch, the render. */
export const BOUNDS = { bodiesHtml: 3 } as const;

/** What bodiesHtml calls, bound to the one repository whose bodies they are. */
export interface BodyPorts {
  readonly directory: Reads;
  /** Collab's GET /issues/link-facts on this repository: the numbers asked that exist. */
  linkFacts(numbers: readonly number[]): Promise<{
    readonly issues: readonly {
      readonly number: number;
      readonly pull: boolean;
    }[];
  }>;
  /** RepoService POST /code `markdown` on this repository. */
  markdown(params: MarkdownParams): Promise<MarkdownAnswer>;
}

/** The repository the bodies belong to: its `owner/name` as the site names it. */
export interface BodyPlace {
  readonly full: string;
}

/** `#n` and `owner/repo#n`; cloned before each use, since it is /g. */
const REF =
  /(?<![\w/#&@.-])(?:([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}))?#(\d{1,9})\b/g;
/**
 * `@login`, not inside a word or a code span's backtick, and not the owner's half of an
 * `@owner/name`: naming someone's agent (or an org's team) doesn't mention its owner.
 */
const MENTION =
  /(?:^|[^\w`])@([A-Za-z0-9][A-Za-z0-9._-]{0,99})(?![A-Za-z0-9._-]|\/[A-Za-z0-9])/g;
/** `@owner/name` (an owned agent; GitHub's `@org/team` has the same shape), owner's and slug characters. */
const SLASHED =
  /(?:^|[^\w`])@([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})/g;
/** At most this many `@owner/name` mentions are taken from one text. */
export const MAX_SLASHED = 10;
/** The most of the owner's teams one write tells: the Repo's MAX_MENTION_TEAMS (reach.ts). */
export const MAX_TEAMS = 10;
/** Commit ids (7 to 40 hex digits) in prose. */
const SHA = /(?<![\w@/&#.-])([0-9a-f]{7,40})(?![\w-])/g;

/** Text with code (fenced blocks and inline spans) blanked out: references in code aren't links. */
const prose = (t: string): string =>
  t.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");

export interface Candidates {
  readonly numbers: readonly number[];
  readonly logins: readonly string[];
  /**
   * The repository owner's teams the text may mention: `@<owner>/<slug>`'s slugs, lowercased, from
   * the same slashed candidates (so within MAX_SLASHED). A write passes them to Repo as `teams`,
   * which expands them through the org's Tenant; a slug that names no team, or an agent, is left out there.
   */
  readonly teams: readonly string[];
  readonly shas: readonly string[];
}

/** What one text might link: its issue numbers here, the logins it mentions, its commit id prefixes. */
export function candidates(text: string, full: string): Candidates {
  const t = prose(text);
  const here = full.toLowerCase();
  const numbers = new Set<number>();
  for (const m of t.matchAll(new RegExp(REF.source, "g"))) {
    const repo = m[1];
    const n = Number(m[2]);
    if (n > 0 && (repo === undefined || repo.toLowerCase() === here))
      numbers.add(n);
    if (numbers.size >= MAX_REFS) break;
  }
  const bare = new Set<string>();
  for (const [, login] of t.matchAll(MENTION)) {
    if (login !== undefined) bare.add(login.replace(/[._-]+$/, ""));
    if (bare.size >= MAX_MENTIONS) break;
  }
  // A bare `@name` in the owner's repository may be the owner's agent of that name, which wins
  // over a person's: the engine links it as the agent when `owner/name` is a Bot.
  const owner = full.slice(0, full.indexOf("/"));
  const slashed = new Set<string>();
  for (const [, o, name] of t.matchAll(SLASHED)) {
    if (o !== undefined && name !== undefined)
      slashed.add(`${o}/${name.replace(/[._-]+$/, "")}`.toLowerCase());
    if (slashed.size >= MAX_SLASHED) break;
  }
  const logins = [
    ...bare,
    ...slashed,
    ...(owner !== "" ? [...bare].map((l) => `${owner}/${l}`) : []),
  ];
  const shas = [...new Set([...t.matchAll(SHA)].map((m) => m[1] ?? ""))]
    .filter((s) => s !== "")
    .slice(0, MAX_SHAS);
  const prefix = owner.toLowerCase() + "/";
  const teams =
    owner === ""
      ? []
      : [...slashed]
          .filter((l) => l.startsWith(prefix))
          .map((l) => l.slice(prefix.length));
  return { numbers: [...numbers], logins, teams, shas };
}

/** Names a notice lists before it counts the rest. */
const MAX_NAMED_LEFT = 10;

/**
 * The names one write's `texts` mention and don't tell, each once, as written: past what one text's
 * mentions take (MAX_MENTIONS, MAX_SLASHED), and past what they share, the names one directory
 * batch looks up (MAX_LOOKUP) and the owner's teams one write tells (MAX_TEAMS). Whether
 * `@owner/name` is an agent or a team isn't known here, so past MAX_TEAMS an agent may be named too.
 */
export function leftOut(
  texts: readonly (string | undefined)[],
  full: string,
): readonly string[] {
  const named = new Map<string, string>();
  const found = texts.flatMap((text) => {
    if (text === undefined) return [];
    const t = prose(text);
    for (const [, login] of t.matchAll(MENTION)) {
      const l = (login ?? "").replace(/[._-]+$/, "");
      named.set(l.toLowerCase(), l);
    }
    for (const [, o, name] of t.matchAll(SLASHED)) {
      const l = `${o ?? ""}/${(name ?? "").replace(/[._-]+$/, "")}`;
      named.set(l.toLowerCase(), l);
    }
    return [candidates(text, full)];
  });
  const told = new Set(loginsOf(found));
  const owner = full.slice(0, full.indexOf("/")).toLowerCase();
  const teams = [...new Set(found.flatMap((c) => c.teams))];
  for (const slug of teams.slice(MAX_TEAMS)) told.delete(`${owner}/${slug}`);
  return [...named].filter(([key]) => !told.has(key)).map(([, l]) => l);
}

/**
 * The logins `texts` might mention between them, lowercased, for a write's one directory batch:
 * each text's own candidates, at most `room` in all.
 */
export function loginsIn(
  texts: readonly (string | undefined)[],
  full: string,
  room = MAX_LOOKUP,
): readonly string[] {
  return loginsOf(
    texts.map((t) => candidates(t ?? "", full)),
    room,
  );
}

function loginsOf(
  found: readonly Candidates[],
  room = MAX_LOOKUP,
): readonly string[] {
  return [
    ...new Set(found.flatMap((c) => c.logins.map((l) => l.toLowerCase()))),
  ].slice(0, Math.max(0, room));
}

/** What to say to whoever wrote `texts` when they name more than are told; undefined when all are. */
export function leftOutNotice(
  texts: readonly (string | undefined)[],
  full: string,
): string | undefined {
  const names = leftOut(texts, full);
  if (names.length === 0) return undefined;
  const more = names.length - MAX_NAMED_LEFT;
  return `One write tells only so many people and teams. Not told: ${names
    .slice(0, MAX_NAMED_LEFT)
    .map((l) => "@" + l)
    .join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}.`;
}

/**
 * A body cut where each ```suggestion block stands (the blocks themselves left out): n blocks give
 * n + 1 segments. Fences are found as web's splitBody finds them, so both count the same blocks;
 * any other fenced block stays whole in its segment.
 */
export function suggestionSegments(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const segs: string[][] = [[]];
  const last = (): string[] => segs[segs.length - 1] ?? [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = /^\s*(```+|~~~+)\s*([\w-]*)\s*$/.exec(line);
    if (fence === null) {
      last().push(line);
      continue;
    }
    const mark = fence[1] ?? "```";
    let j = i + 1;
    while (j < lines.length && !(lines[j] ?? "").trim().startsWith(mark)) j++;
    if (fence[2] === "suggestion") segs.push([]);
    else last().push(...lines.slice(i, j + 1));
    i = j;
  }
  return segs.map((s) => s.join("\n"));
}

/**
 * Which of `logins` exist, lowercased, and their kind: one directory batch, or none. People and
 * organizations by login (an old login follows its rename); owned agents by `owner/name` (the
 * directory's agents index, live agents only), as `Bot`.
 */
async function accountKinds(
  r: Reads,
  logins: readonly string[],
): Promise<Record<string, string>> {
  const plain = logins.filter((l) => !l.includes("/"));
  const owned = logins.filter((l) => l.includes("/"));
  if (plain.length === 0 && owned.length === 0) return {};
  const [people, agents] = await batch(r, [
    accountsByLoginsQuery(plain),
    agentsByLoginsQuery(owned),
  ]);
  return Object.fromEntries([
    ...people.map((a) => [a.asked, a.type] as const),
    ...agents.map((g) => [g.asked, "Bot"] as const),
  ]);
}

/**
 * Each body as HTML, in order: "" for an empty one, or undefined for one past what one render
 * answers (the page shows that body as text). At most 3 calls (BOUNDS). An error from a call is
 * thrown as it came, so a grant refusal reaches the front's retry; a front that would rather show
 * text catches it.
 */
export async function bodiesHtml(
  ports: BodyPorts,
  place: BodyPlace,
  bodies: readonly (string | null | undefined)[],
): Promise<(string | undefined)[]> {
  const texts = bodies.map((b) => b ?? "");
  if (texts.every((t) => t.trim() === "")) return texts.map(() => "");
  const cand = texts.map((t) => candidates(t, place.full));
  const numbers = [...new Set(cand.flatMap((c) => c.numbers))].slice(
    0,
    MAX_PAGE_NUMBERS,
  );
  const logins = [
    ...new Set(cand.flatMap((c) => c.logins.map((l) => l.toLowerCase()))),
  ].slice(0, MAX_LOOKUP);
  const shas = [...new Set(cand.flatMap((c) => c.shas))].slice(
    0,
    MAX_PAGE_SHAS,
  );
  const [facts, accounts] = await Promise.all([
    numbers.length > 0 ? ports.linkFacts(numbers) : { issues: [] },
    accountKinds(ports.directory, logins),
  ]);
  const segs = texts.map(suggestionSegments);
  const out = await ports.markdown({
    docs: segs.flat(),
    ...(shas.length > 0 ? { shas } : {}),
    refs: {
      issues: Object.fromEntries(
        facts.issues.map((i) => [String(i.number), i.pull]),
      ),
      accounts,
    },
  });
  let at = 0;
  return segs.map((s) => {
    const html = s.map((_, i) => out.html[at + i]);
    at += s.length;
    return html.every((h) => h !== undefined)
      ? html.join(SUGGESTION_MARK)
      : undefined;
  });
}

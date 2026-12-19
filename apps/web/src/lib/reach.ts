/**
 * Reaching an agent from a comment (program repo projects/design/review/reach-agent/DESIGN.md, and
 * projects/design/reach-ui/NOTES.md for what the frames decided): the words the comment form says
 * about each agent a draft mentions, the mention parser, and the read. Pure, so the server's render,
 * the form's script and the tests share it. There's no choice to make: a mention asks the agent to look
 * now, whoever writes it, and the line says what that does before the comment is sent.
 *
 * The read is web's own `GET /-/read/reach?agent=<name>&repo=<owner/name>` (one per completed mention,
 * at most a handful a draft), with the session cookie; api has the same read for tokens. Where it
 * answers 404 (a person, or nobody), no line shows.
 */
import { agentPath, issuePath, repoPath } from "./format.ts";
import { issueSlug } from "@githost/lib/record-page";

/** `uncertain` is all that someone outside is told, whatever is so. */
export type ReachState =
  | "uncertain"
  | "working"
  | "asleep"
  | "away"
  | "stopped"
  | "exhausted"
  | "elsewhere";

/** What a session works toward: an issue (`number`) or an issue file (`path`). Never a pull request. */
export interface ReachGoal {
  repo: string;
  number?: number | undefined;
  path?: string | undefined;
  /** Null when the issue file has no title. */
  title: string | null;
}

/** The read for someone outside: the same whatever the agent is doing or has left to spend. */
export interface OutsideRead {
  login: string;
  state: "uncertain";
  owner: string;
}

/** The read, as runner sends it (runner-lead, 2026-12-14). */
export interface ReachRead {
  /** The agent's whole name, `owner/name`, however the draft named it. */
  login: string;
  state: Exclude<ReachState, "uncertain">;
  goal: ReachGoal | null;
  /** The agent's person. */
  owner: string;
  /** Whose budget a wake spends. */
  funder: string;
  /** The viewer is the agent's person or in its chain: they see Start it… and Fund it…. */
  manage: boolean;
}

/** The page the comment box is on: an issue, an issue file, or a pull request. */
export interface ReachHere {
  kind: "issue" | "file" | "pull";
  repo: string;
  number?: number | undefined;
  path?: string | undefined;
}

/** Agents shown with a row; more are counted in one line. */
export const MAX_ROWS = 5;
/** Reads one draft may make: a mention of a person reads too (and answers 404), so a little over the rows. */
export const MAX_READS = 8;

/** The read's URL for an agent, for a repository. */
export const reachUrl = (login: string, repo: string): string =>
  `/-/read/reach?${new URLSearchParams({ agent: login, repo: fullName(repo) })}`;

/** The repository's full name, `owner/name`: the page's handle is the bare name for acceptance's. */
const fullName = (repo: string): string => repoPath(repo).slice(1);

/** Working: its live session runs, toward a goal here or none ("working"), or elsewhere. */
export const isWorking = (state: ReachState): boolean =>
  state === "working" || state === "elsewhere";

/**
 * Mentions in a draft: `@login`, or an agent's `@owner/name`, in prose (not in fenced or inline code,
 * not in a quote). A name still being typed reads nothing: one the caret is at the end of isn't
 * counted, wherever it is in the draft and whatever already follows it (a line comment's box starts
 * with a suggested change and its newline). Lowercased, in order, once each.
 */
export function mentions(draft: string, caret = -1): string[] {
  // What isn't prose is blanked, not cut, so a match's place is its place in the draft.
  const blank = (t: string) => t.replace(/[^\n]/g, " ");
  let fence = false;
  const prose = draft
    .split("\n")
    .map((line) => {
      if (/^ {0,3}(```|~~~)/.test(line)) {
        fence = !fence;
        return blank(line);
      }
      return fence || /^ {0,3}>/.test(line) ? blank(line) : line;
    })
    .join("\n")
    .replace(/`[^`\n]*`/g, blank);
  const out: string[] = [];
  for (const m of prose.matchAll(
    /(?:^|[^\w@/.`-])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)?)(?=[\s.,;:!?)\]]|$)/gim,
  )) {
    const name = m[1]!;
    const end = m.index + m[0].length;
    // Still being typed: the caret is right after it. Elsewhere, it's finished, even last in the draft.
    if (end === caret || (caret < 0 && end === prose.length)) continue;
    const login = name.toLowerCase();
    if (!out.includes(login)) out.push(login);
  }
  return out;
}

/** The goal is this page's own subject. A goal is never a pull request, so on one it never is. */
export function goalIsHere(goal: ReachGoal, here: ReachHere | null): boolean {
  if (
    here === null ||
    here.kind === "pull" ||
    fullName(goal.repo) !== fullName(here.repo)
  )
    return false;
  return (
    (goal.number !== undefined && goal.number === here.number) ||
    (goal.path !== undefined && goal.path === here.path)
  );
}

/** Where the goal's link goes. */
export const goalHref = (g: ReachGoal): string =>
  g.number !== undefined
    ? issuePath(g.repo, g.number)
    : `${repoPath(g.repo)}/issues/${issueSlug(g.path ?? "")
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`;

/**
 * The goal's reference after its title, as GitHub writes one: "#6" in the repository being read,
 * "acme/atlas#6" from any other. An issue file has none.
 */
export const goalRef = (g: ReachGoal, hereRepo?: string): string | null =>
  g.number === undefined
    ? null
    : g.repo === hereRepo
      ? `#${g.number}`
      : `${g.repo}#${g.number}`;

/** One piece of the state sentence: words, or a link. */
export type Piece = {
  text: string;
  href?: string | undefined;
  cls?: string | undefined;
};

/**
 * The state, said first, as pieces after the agent's name: "is working on this issue.", "is working on
 * ‹title› #6." (or "acme/atlas#6." from another repository), "is asleep.", "is stopped. It reads this when ines starts it again. Start it…".
 * Then, for one that's working or asleep, when it reads the comment: now (repo's issues-reach.ts).
 */
export function statePieces(
  login: string,
  r: ReachRead | OutsideRead,
  here: ReachHere | null,
  viewer: string,
): Piece[] {
  if (r.state === "uncertain")
    return [{ text: " may not read this right away." }];
  const p: Piece[] = [];
  switch (r.state) {
    case "working":
      if (r.goal === null) p.push({ text: " is working." });
      // Only an issue or an issue file can be "this": goalIsHere is never true on a pull request.
      else if (goalIsHere(r.goal, here))
        p.push({ text: " is working on this issue." });
      else {
        // Its title, then its reference; untitled, the reference or the file's name is the link.
        const ref = goalRef(r.goal, here?.repo);
        const file =
          (r.goal.path ?? "").split("/").at(-1)?.replace(/\.md$/, "") ?? "";
        const label = r.goal.title ?? ref ?? file;
        p.push(
          { text: " is working on " },
          { text: label, href: goalHref(r.goal) },
        );
        if (ref !== null && r.goal.title !== null)
          p.push({ text: ` ${ref}`, cls: "reach-ref" });
        p.push({ text: "." });
      }
      break;
    case "asleep":
      p.push({ text: " is asleep." });
      break;
    case "away":
      // On a person's own machine, which githost can't start.
      p.push({
        text: " is asleep. It reads this when Claude Code is next opened on its machine.",
      });
      break;
    case "stopped":
      p.push({
        text: ` is stopped. It reads this when ${r.owner} starts it again.`,
      });
      if (r.manage)
        p.push(
          { text: " " },
          { text: "Start it…", href: agentPath(login), cls: "reach-go" },
        );
      break;
    case "exhausted":
      p.push({
        text: ` is out of budget. It reads this once ${r.funder} funds it.`,
      });
      if (r.manage)
        p.push(
          { text: " " },
          {
            text: "Fund it…",
            href: `${agentPath(login)}#budget`,
            cls: "reach-go",
          },
        );
      break;
    case "elsewhere":
      // Its goal is in a repository this page can't name: say where it is no further.
      p.push({ text: " is working elsewhere." });
      break;
  }
  if (isWorking(r.state) || r.state === "asleep")
    p.push({ text: ` ${nowWords(r, viewer)}` });
  return p;
}

/** What being asked to look now does. A wake that spends someone else's budget says whose. */
export function nowWords(
  r: Pick<ReachRead, "state" | "funder">,
  viewer: string,
): string {
  if (isWorking(r.state)) return "It reads this after the step it's on.";
  return r.funder === viewer
    ? "It starts on its runner and reads this first."
    : `It wakes, on the budget ${r.funder} gave it, and reads this first.`;
}

/** The line for agents past the rows. */
export const moreWords = (n: number): string =>
  `…and ${n} more ${n === 1 ? "agent, who reads" : "agents, who read"} it too.`;

/**
 * A comment's mentions as the account ids repo's comment write takes. `found` is the directory's
 * answer, by login in any case; a login it didn't find is left out.
 */
export function mentionIds(
  mentioned: readonly string[],
  found: ReadonlyMap<string, number>,
): number[] {
  const byLogin = new Map(
    [...found].map(([l, id]): [string, number] => [l.toLowerCase(), id]),
  );
  return [
    ...new Set(
      mentioned.flatMap((l) => {
        const id = byLogin.get(l.toLowerCase());
        return id === undefined ? [] : [id];
      }),
    ),
  ];
}

/** The mark a sent comment carries: what its author did, as collab judged it at submit, never what
 *  happened to the agent afterwards (its page and session say that). A plain send has none. On a
 *  comment: `reach: [{ "agent": "builder-7", "act": "now" }]` (design-head, 2026-12-14). */
export interface ReachMark {
  agent: string;
  act: "now";
}

/** The mark's words after the verb: " and asked builder-7 to look now", " and asked builder-7 and
 *  scout to look now". The same whether the agent was working or asleep: the ask is the same. */
export function markWords(
  agents: string[],
): { lead: string; names: string[]; tail: string } | null {
  if (agents.length === 0) return null;
  return { lead: " and asked ", names: agents, tail: " to look now" };
}

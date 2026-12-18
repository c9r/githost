/**
 * Reaching an agent from a comment (program repo projects/design/review/reach-agent/DESIGN.md, and
 * projects/design/reach-ui/NOTES.md for what the frames decided): the words the comment form says
 * about each agent a draft mentions, the mention parser, and the read. Pure, so the server's render,
 * the form's script and the tests share it. There's no choice to make: a mention by someone who can
 * write here asks the agent to look now, and the line says so before the comment is sent.
 *
 * The read is runner's `GET /api/v3/users/<agent>/reach?repo=<owner/name>` (one per completed
 * mention, at most a handful a draft). Until runner serves it, it answers 404 and no line shows,
 * which is the same comment a person gets without JavaScript.
 */
import { agentPath, issuePath, repoPath } from "./format.ts";
import { issueSlug } from "@githost/lib/record-page";

export type ReachState =
  | "working"
  | "asleep"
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

/** The read, as runner sends it (runner-lead, 2026-12-14). */
export interface ReachRead {
  state: ReachState;
  goal: ReachGoal | null;
  /** The agent's person. */
  owner: string;
  /** Whose budget a wake spends. */
  funder: string;
  /** The viewer's mention asks it to look now. Judged on the server for the viewer; the submit judges again. */
  may_now: boolean;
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
  `/api/v3/users/${encodeURIComponent(login)}/reach?${new URLSearchParams({ repo: fullName(repo) })}`;

/** The repository's full name, `owner/name`: the page's handle is the bare name for acceptance's. */
const fullName = (repo: string): string => repoPath(repo).slice(1);

/** Working: its live session runs, toward a goal here or none ("working"), or elsewhere. */
export const isWorking = (state: ReachState): boolean =>
  state === "working" || state === "elsewhere";

/** The viewer's mention asks it to look now: the role, and an agent a comment can reach now. */
export const asksNow = (r: Pick<ReachRead, "may_now" | "state">): boolean =>
  r.may_now && (isWorking(r.state) || r.state === "asleep");

/**
 * Mentions in a draft: `@login` or an agent's `@owner/name` in prose (not in fenced or inline code, not in a quote), and only once
 * something follows the name, so a name still being typed reads nothing. Lowercased, in order, once each.
 */
export function mentions(draft: string): string[] {
  let fence = false;
  const prose = draft
    .split("\n")
    .filter((line) => {
      if (/^ {0,3}(```|~~~)/.test(line)) {
        fence = !fence;
        return false;
      }
      return !fence && !/^ {0,3}>/.test(line);
    })
    .join("\n")
    .replace(/`[^`\n]*`/g, "");
  const out: string[] = [];
  // `@login`, or an agent's `@owner/name` (its login: a person's or an organization's, then its
  // name, which may hold dots, so a sentence's last one is the sentence's).
  for (const m of prose.matchAll(
    /(?:^|[^\w@/.`-])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9][a-z0-9._-]*)?)(?=[\s,;:!?)\]]|\.(?:\s|$))/gim,
  )) {
    const login = m[1]!.toLowerCase().replace(/[._-]+$/, "");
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

/** The goal's short reference after its title ("atlas#6"); an issue file has none. */
export const goalRef = (g: ReachGoal): string | null =>
  g.number !== undefined ? `${g.repo.split("/").at(-1)}#${g.number}` : null;

/** One piece of the state sentence: words, or a link. */
export type Piece = {
  text: string;
  href?: string | undefined;
  cls?: string | undefined;
};

/**
 * The state, said first, as pieces after the agent's name: "is working on this issue.", "is working on
 * ‹title› atlas#6.", "is asleep.", "is stopped. It reads this when ines starts it again. Start it…".
 * Then when it reads the comment: a writer's mention asks it to look now (repo's issues-reach.ts),
 * anyone else's waits for its next pause or wake.
 */
export function statePieces(
  login: string,
  r: ReachRead,
  here: ReachHere | null,
  viewer: string,
): Piece[] {
  const p: Piece[] = [];
  switch (r.state) {
    case "working":
      if (r.goal === null) p.push({ text: " is working." });
      // Only an issue or an issue file can be "this": goalIsHere is never true on a pull request.
      else if (goalIsHere(r.goal, here))
        p.push({ text: " is working on this issue." });
      else {
        // Its title, then its reference; untitled, the reference or the file's name is the link.
        const ref = goalRef(r.goal);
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
  if (asksNow(r)) p.push({ text: ` ${nowWords(r, viewer)}` });
  else if (isWorking(r.state) || r.state === "asleep")
    p.push({ text: ` ${sendWords(r.state)}` });
  return p;
}

/** When it reads the comment if it isn't asked to look now. */
export const sendWords = (state: ReachState): string =>
  isWorking(state)
    ? "It reads this at its next pause."
    : "It reads this when it next wakes.";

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
  `…and ${n} more ${n === 1 ? "agent, who reads" : "agents, who read"} it at their next pause.`;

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

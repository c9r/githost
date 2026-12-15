/**
 * Reaching an agent from a comment (program repo projects/design/review/reach-agent/DESIGN.md): what
 * the comment form says about each agent a draft mentions, and what it offers. The words live here,
 * once, for the server's render and the form's script alike.
 *
 * PROTOTYPE (proposal/reach-ui/1): the read is runner's future `GET /api/v3/users/<agent>/reach`,
 * stubbed by `demoReads` from the page's query (`?reach-demo`), so the frames can show every case.
 * Nothing here talks to the API yet.
 */

export type ReachState = "working" | "asleep" | "stopped" | "exhausted" | "elsewhere";

/** What a session is working toward: an issue, or an issue file. */
export interface ReachGoal {
  repo: string;
  number?: number;
  path?: string;
  title: string;
}

/** The read, as runner sends it (DESIGN.md "Settled"), plus the two fields the page needs to keep
 *  role logic on the server (`default`, `manage`): see the prototype's notes. */
export interface ReachRead {
  login: string;
  state: ReachState;
  goal: ReachGoal | null;
  /** The agent's person. */
  owner: string;
  /** Whose budget a wake spends. */
  funder: string;
  /** The viewer may choose "now" (judged on the server for the viewer; the submit judges again). */
  may_now: boolean;
  /** Proposed: what the server would apply if the viewer didn't touch the control. */
  default: "now" | "send";
  /** Proposed: the viewer is the agent's person or in its chain (sees Start it… / Fund it…). */
  manage: boolean;
}

export type Choice = "now" | "send";

/** The control's form, for comparing them on the page (`?reach-form=`). */
export type ReachForm = "check" | "radio" | "seg";

/** Mentions in a draft: `@login` in prose, not in code or a quote, and complete (something follows
 *  it). Case-folded, in order, each once. */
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
  // Complete: something follows the name. A mention at the very end is still being typed.
  for (const m of prose.matchAll(/(?:^|[^\w@/.`-])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?=[\s.,;:!?)\]])/gim)) {
    const login = m[1]!.toLowerCase();
    if (!out.includes(login)) out.push(login);
  }
  return out;
}

/** The page the comment box is on. */
export interface ReachHere {
  kind: "issue" | "file" | "pull";
  repo: string;
  number?: number;
  path?: string;
}

/** The goal in words: "this issue" when it's the page's own, else its title. */
export function goalIsHere(goal: ReachGoal, here: ReachHere | null): boolean {
  // A goal is an issue or an issue file, never a pull request: on a pull request it's never "this".
  if (here === null || here.kind === "pull" || goal.repo !== here.repo) return false;
  return (goal.number !== undefined && goal.number === here.number) || (goal.path !== undefined && goal.path === here.path);
}

/** The state, said first: "builder-7 is working on this issue." The goal's title is a link the
 *  script builds; this returns the parts around it. */
export function stateWords(r: ReachRead, here: boolean): { lead: string; goal: "here" | "link" | null; tail: string } {
  switch (r.state) {
    case "working":
      return r.goal === null ? { lead: " is working.", goal: null, tail: "" } : here ? { lead: " is working on this issue.", goal: "here", tail: "" } : { lead: " is working on ", goal: "link", tail: "." };
    case "asleep":
      return { lead: " is asleep.", goal: null, tail: "" };
    case "stopped":
      return { lead: ` is stopped. It reads this when ${r.owner} starts it again.`, goal: null, tail: "" };
    case "exhausted":
      return { lead: ` is out of budget. It reads this once ${r.funder} funds it.`, goal: null, tail: "" };
    case "elsewhere":
      return { lead: " reads this when it next checks in.", goal: null, tail: "" };
  }
}

/** When it reads the comment if it's only sent. */
export function sendWords(r: ReachRead): string {
  return r.state === "working" ? "It reads this at its next pause." : "It reads this when it next wakes.";
}

/** The two choices' labels: [send, now]. */
export function choiceLabels(r: ReachRead): [string, string] {
  return r.state === "working" ? ["At its next pause", "Interrupt now"] : ["When it next wakes", "Wake it now"];
}

/** The single checkbox's label (the "check" form). */
export function checkLabel(r: ReachRead): string {
  return r.state === "working" ? "Interrupt it now" : "Wake it now";
}

/** What "now" does, said under it. A wake that spends someone else's budget says whose. */
export function nowWords(r: ReachRead, viewer: string): string {
  if (r.state === "working") return "It reads this after the step it's on.";
  return r.funder === viewer ? "It starts on its runner and reads this first." : `Waking it spends the budget ${r.funder} gave it.`;
}

/** The verb the submit button takes when "now" is chosen. */
export function nowVerb(r: Pick<ReachRead, "state">): string {
  return r.state === "working" ? "interrupt" : "wake";
}

/** The primary button's words for the choices made. */
export function buttonWords(base: string, chosen: { r: Pick<ReachRead, "login" | "state">; c: Choice }[]): string {
  const now = chosen.filter((x) => x.c === "now");
  if (now.length === 0) return base;
  if (now.length === 1) return `${base} and ${nowVerb(now[0]!.r)} ${now[0]!.r.login}`;
  return `${base} and reach ${now.length} agents now`;
}

/** The mark on a sent comment, in its head after the verb: what the commenter chose, and what
 *  happened. A plain send has no mark. */
export type ReachMark = { act: "woke" | "interrupted" | "sent"; agent: string };

// ---- The stub (prototype only) ------------------------------------------------------------------

/** The seed's agents as the frames need them. ines owns builder-7, scout and planner; rhea owns
 *  docs-writer; pat owns ledger-bot; auditor works elsewhere. */
const DEMO: Record<string, Omit<ReachRead, "may_now" | "default" | "manage" | "login">> = {
  "builder-7": { state: "working", goal: null, owner: "ines", funder: "ines" },
  scout: { state: "asleep", goal: null, owner: "ines", funder: "ines" },
  planner: { state: "stopped", goal: null, owner: "ines", funder: "ines" },
  "docs-writer": { state: "asleep", goal: null, owner: "rhea", funder: "rhea" },
  "ledger-bot": { state: "exhausted", goal: null, owner: "pat", funder: "pat" },
  auditor: { state: "elsewhere", goal: null, owner: "auditor", funder: "auditor" },
};

/**
 * The stubbed reads for the page's query, or null without `?reach-demo`:
 * - `reach=<login>.<state>,…` overrides an agent's state;
 * - `reach-as=reader` takes the role away (everyone else here is a writer; ines owns her agents);
 * - `reach-goal=here|other|none` what a working agent works toward (default here);
 * - `reach-default=send` makes a working agent's default "At its next pause" (the comparison).
 */
export function demoReads(url: URL, viewer: string, here: ReachHere | null): ReachRead[] | null {
  const q = url.searchParams;
  if (!q.has("reach-demo")) return null;
  const states = new Map((q.get("reach") ?? "").split(",").filter(Boolean).map((p) => p.split(".") as [string, ReachState]));
  const reader = q.get("reach-as") === "reader";
  const goalKind = q.get("reach-goal") ?? "here";
  const other: ReachGoal = { repo: "atlas", number: 8, title: "Document the reverse endpoint" };
  // "here": the page's own issue; on a pull request, builder-7's real goal, the issue it fixes.
  const own: ReachGoal = here === null || here.kind === "pull" ? { repo: "atlas", number: 6, title: "Queries with diacritics return 404" } : { repo: here.repo, ...(here.number !== undefined ? { number: here.number } : {}), ...(here.path !== undefined ? { path: here.path } : {}), title: "" };
  return Object.entries(DEMO).map(([login, d]) => {
    const state = states.get(login) ?? d.state;
    const manage = !reader && d.owner === viewer;
    const may_now = !reader && (state === "working" || state === "asleep");
    const goal = state !== "working" || goalKind === "none" ? null : goalKind === "other" ? other : own;
    const def: Choice = !may_now ? "send" : state === "working" ? (q.get("reach-default") === "send" ? "send" : "now") : manage ? "now" : "send";
    return { login, ...d, state, goal, may_now, default: def, manage };
  });
}

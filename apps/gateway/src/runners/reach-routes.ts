// What a comment box shows about an agent before someone asks it something (program
// projects/runner/notebooks/design.md, "Who may reach whose agent" and "The commenter chooses"):
//
//   GET /users/:agent/reach?repo=owner/name → {state, goal, owner, funder, may_now, default, manage}
//
// Judged for the viewer, on the repository where the comment is (`repo`):
// - `state`: `working` (its live session runs, toward a goal here or none), `elsewhere` (it runs
//   toward a goal in another repository), `asleep`, `stopped` (no live session), or `exhausted`
//   (its budget is spent: nothing reaches it until it's funded).
// - `may_now`: the viewer may interrupt or wake it: its tree (its person, or anyone in its
//   chain), or a writer here where the agent can write too. Never for a stopped or exhausted one.
// - `default`: what the box starts on. Working: `now` for anyone who may. Asleep: `now` for its
//   tree, `send` for other writers (a wake spends someone else's budget). Otherwise `send`.
// - `manage`: the viewer is its person or in its chain (the box offers Start it… and Fund it…).
// - `goal`: its live session's goal, with its title, only when the goal is in this repository;
//   a goal elsewhere isn't named (the viewer may not be able to read it).
//
// A pure read of what's stored. Subrequests, fixed: the viewer's authorize() on `repo` (≤ 3),
// the agent's Account (1), the agent's own role there (authorizeAs: 2), and the goal's title
// (1, only for a goal here): ≤ 7.
import { parseRepo } from "../accounts/names";
import type { Goal } from "./runners";
import { ghFail, ghJson, type Route, type V3Ctx } from "../api/v3";
import { rank } from "../auth/actions";
import { authorize, authorizeAs } from "../auth/authorize";
import { accountStubByLogin, repoStub } from "../env";

/** The most subrequests one reach read makes. */
export const REACH_CALLS = 7;

export type ReachState =
  | "working"
  | "elsewhere"
  | "asleep"
  | "stopped"
  | "exhausted";

export interface Reach {
  state: ReachState;
  goal:
    | { repo: string; number: number; title: string | null }
    | { repo: string; path: string; title: string | null }
    | null;
  owner: string;
  funder: string;
  may_now: boolean;
  default: "now" | "send";
  manage: boolean;
}

const lc = (s: string) => s.toLowerCase();

/** The state and default, from what's stored and who's asking (no I/O; exported for its tests). */
export function judge(r: {
  session: { state: string; goal: Goal | null } | null;
  exhausted: boolean;
  here: string;
  tree: boolean;
  writers: boolean;
}): { state: ReachState; mayNow: boolean; default: "now" | "send" } {
  const s = r.session;
  const state: ReachState = r.exhausted
    ? "exhausted"
    : s === null
      ? "stopped"
      : s.state === "asleep"
        ? "asleep"
        : s.goal !== null && lc(s.goal.repo) !== lc(r.here)
          ? "elsewhere"
          : "working";
  const mayNow =
    state !== "stopped" && state !== "exhausted" && (r.tree || r.writers);
  const now =
    mayNow &&
    // Working or elsewhere: now. Asleep: now only for its tree.
    (state !== "asleep" || r.tree);
  return { state, mayNow, default: now ? "now" : "send" };
}

async function reach(c: V3Ctx): Promise<Response> {
  const here = c.url.searchParams.get("repo") ?? "";
  const rn = parseRepo(here);
  if (rn === undefined)
    return ghFail(422, "repo is the owner/name the comment is in");
  // The viewer on the repository the comment is in: they must be able to read it.
  const viewer = await authorize(c.env, c.req, rn, { action: "contents:read" });
  if (viewer.badCredentials) return ghFail(401, "Bad credentials");
  if (viewer.principal === null) return ghFail(401, "Requires authentication");
  if (viewer.policy === null || !viewer.can("contents:read").ok)
    return ghFail(404, "Not Found");
  const agent = await accountStubByLogin(c.env, c.params.agent ?? "").reachOf();
  if (agent === null) return ghFail(404, "Not Found");
  const me = lc(viewer.subject.login);
  const manage =
    lc(agent.owner) === me || agent.chain.some((l) => lc(l) === me);
  // A writer here, where the agent writes too, is its teammate (design.md): the agent's own role.
  const viewerWrites = rank(viewer.role()) >= rank("write");
  const agentWrites =
    viewerWrites &&
    rank(
      (
        await authorizeAs(c.env, { login: agent.login, id: agent.id }, rn)
      ).role(),
    ) >= rank("write");
  const j = judge({
    session: agent.session,
    exhausted: agent.exhausted,
    here: rn.full,
    tree: manage,
    writers: viewerWrites && agentWrites,
  });
  const g = agent.session?.goal ?? null;
  let goal: Reach["goal"] = null;
  if (g !== null && lc(g.repo) === lc(rn.full)) {
    const id =
      "number" in g
        ? ({ kind: "issue", number: g.number } as const)
        : ({ kind: "file", path: g.path } as const);
    const conv = await repoStub(c.env, rn.full)
      .conversation(id, "")
      .catch(() => null);
    const title = conv?.subject.title ?? null;
    goal =
      "number" in g
        ? { repo: g.repo, number: g.number, title }
        : { repo: g.repo, path: g.path, title };
  }
  const out: Reach = {
    state: j.state,
    goal,
    owner: agent.owner,
    // Whose budget it spends: the agent that made it, else its person or organization.
    funder: agent.creator ?? agent.owner,
    may_now: j.mayNow,
    default: j.default,
    manage,
  };
  return ghJson(out);
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: "/users/:agent/reach",
    action: "public",
    handler: reach,
  },
];

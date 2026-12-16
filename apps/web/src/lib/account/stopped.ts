// "Which of my agents aren't running, and why?" (program#379): every agent of a person's or an
// organization's as auth keeps its tree, filtered to those with no live session, each with why its
// last session ended in the runner's or Claude Code's own words (the owner's Tenant has its newest
// session moment), the goal it had, and whether the viewer may start it again (auth judges, per
// agent, as a start would: StopOps.standingOf).
//
// A tree page is 50 agents, and the filter keeps those of them that aren't running: a page can
// hold none, and its Next still goes on, so nobody is missed however large the tree.
//
// Bounds, in subrequests: the tree 1 (again from the top for a refused cursor 1), the session
// moments 1, which goals' repositories the viewer reads 1: 4 at most, whatever the tree's size.
import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Goal } from "../sessions";
import type { Services } from "../services/request";
import type { AgentsOwner } from "./agents";
import { compactOf, type ShownCompact } from "./people-index";
import { TREE_DEPTH, TREE_PAGE, goalOf, goalsRead } from "./tree";

/** Where an agent's newest session stands, as its owner's Tenant has it. */
export type SessionNow = Tenant.Status.AgentNow;

/** An agent that isn't running. */
export interface StoppedRow {
  readonly login: string;
  readonly session: ShownCompact;
  /** Its newest session moment: why it isn't running, with the runner's words. Null: none known. */
  readonly now: SessionNow | null;
  /** The goal it had, where the viewer may read its repository. */
  readonly on: Goal | null;
  /** The viewer may start it again (auth's judgment for this page). */
  readonly mayStart: boolean;
  /** Its organization's person left, so it's stopped until someone in the organization takes it. */
  readonly creatorLeft: boolean;
}

export interface StoppedPage {
  readonly rows: readonly StoppedRow[];
  /** How many agents the page looked through, running or not. */
  readonly scanned: number;
  /** The cursor for the next page; null: the last. */
  readonly next: string | null;
}

/** Whether an agent has no live session: never started, ended, failed, or out of budget. */
export function notRunning(a: Agents.Listed): boolean {
  const c = compactOf(a);
  return !a.key.revoked && (c.state === "none" || c.state === "exhausted");
}

/**
 * A page of `owner`'s agents that aren't running, after `after` (null: from the top). null where
 * auth refuses the viewer the tree (403, 404). A cursor auth refuses (400) reads the first page.
 */
export async function stoppedPage(
  s: Services,
  owner: AgentsOwner,
  after: string | null,
): Promise<StoppedPage | null> {
  const ask = (cursor: string | null) =>
    s.withSeal(async (on) => {
      s.budget.spend("auth agents tree");
      return AgentsClient.agentTree(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: owner.id },
        { under: null, depth: TREE_DEPTH, after: cursor, limit: TREE_PAGE },
      );
    });
  const page = await ask(after).catch((e: unknown) => {
    if (!(e instanceof HttpError)) throw e;
    if (after !== null && e.status === 400) return ask(null);
    if (e.status === 403 || e.status === 404) return null;
    throw e;
  });
  if (page === null) return null;
  const stopped = page.agents.filter(notRunning);
  const [moments, reads] = await Promise.all([
    sessionMoments(
      s,
      owner,
      stopped.map((a) => a.key.accountId),
    ),
    goalsRead(s, stopped),
  ]);
  const shown = (goal: string | null): Goal | null => {
    const g = goal === null ? null : goalOf(goal);
    return g !== null && reads.has(g.repo.toLowerCase()) ? g : null;
  };
  return {
    rows: stopped.map((a) => ({
      login: a.key.login,
      session: compactOf(a),
      now: moments.get(a.key.accountId) ?? null,
      on: shown(a.goal),
      mayStart: a.mayStart,
      creatorLeft: a.creatorLeft,
    })),
    scanned: page.agents.length,
    next: page.next,
  };
}

/** Each of `ids`' newest session moment, from the owner's Tenant (1): none where it won't say. */
async function sessionMoments(
  s: Services,
  owner: AgentsOwner,
  ids: readonly number[],
): Promise<ReadonlyMap<number, SessionNow>> {
  if (ids.length === 0) return new Map();
  const answer = await s
    .withSeal(async (on) => {
      s.budget.spend("tenant feed agents");
      return Tenant.feedAgents(
        {
          TenantDomain: (await s.env()).TenantDomain,
          token: on ?? undefined,
        },
        { tenantId: owner.id },
        ids,
      );
    })
    .catch((e: unknown) => {
      // The list stands without why: refused, or the Tenant down, each is "none known".
      if (e instanceof HttpError) return null;
      throw e;
    });
  return new Map(
    (answer?.agents ?? []).flatMap((x) =>
      x.now === null ? [] : [[x.agentId, x.now] as const],
    ),
  );
}

/** What a session moment says of an agent that isn't running, in a few words. */
export function whyWords(now: SessionNow | null, row: StoppedRow): string {
  if (row.creatorLeft) return "Stopped: the person it worked for left";
  if (row.session.state === "exhausted") return "Out of budget";
  if (now === null) return "Not running";
  if (now.moment === "failed")
    return now.why === "start"
      ? "Failed to start"
      : now.why === "wake-refused"
        ? "Its runner wouldn't wake it"
        : "Its last turn failed";
  if (now.moment === "ended")
    switch (now.why) {
      case "budget":
        return "Ran out of budget";
      case "runner-lost":
        return "Its runner was lost";
      case "renewed":
        return "Ended for a fresh session";
      case "retired":
        return "Retired";
      case "revoked":
        return "Revoked";
      default:
        return "Stopped";
    }
  return "Not running";
}

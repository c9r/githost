// What each agent spent on each issue here (program #389), told by auth after the agent's usage reports
// and kept for "where the work stands" and the issue sidebar.
//
// rev-auth's conditions on keeping it here:
// - Only auth tells it (the route's `usage/goal` claim), acting for the agent: the agent is the
//   claim's, never the body's.
// - Only for an issue that exists here, and only while the agent can read this repository
//   (can(issues:read) for it, as it stands now). The goal is the agent's own words, so without this an
//   agent could aim its goal at a stranger's issue and write its spend onto their board. A row refused
//   is answered `accepted: false`, and auth counts that money as not said.
// - Never exported (export-tables.ts), and read only through the budget-read filter.
import { HttpError } from "@githost/lib/http-error";
import type * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as RecordSql from "../record/record-sql.ts";
import * as RecordEvent from "../events/record.ts";
import * as Can from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as SpendSql from "./spend-sql.ts";
import type * as Spend from "./spend.ts";

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const field = (from: unknown, name: string): unknown =>
  typeof from === "object" && from !== null
    ? Reflect.get(from, name)
    : undefined;

/** What every telling carries, or null. */
function parseTold(body: unknown): Spend.Told | null {
  const ownerId = field(body, "ownerId");
  const budgetId = field(body, "budgetId");
  const microUsd = field(body, "microUsd");
  const at = field(body, "at");
  return isCount(ownerId) &&
    ownerId > 0 &&
    isCount(budgetId) &&
    budgetId > 0 &&
    isCount(microUsd) &&
    isCount(at)
    ? { ownerId, budgetId, microUsd, at }
    : null;
}

/** The issue a body names, and the agent's chain; or null. */
function parseOn(
  body: unknown,
): Pick<Spend.GoalBody, "issue" | "chain"> | null {
  const number = field(field(body, "issue"), "number");
  const path = field(field(body, "issue"), "path");
  if (
    !isCount(ownerId) ||
    !isCount(microUsd) ||
    !isCount(turns) ||
    !isCount(lastAt)
  )
    return null;
  if (isCount(number) && number >= 1 && path === undefined)
    return { ownerId, issue: { number }, microUsd, turns, lastAt };
  if (typeof path === "string" && path !== "" && number === undefined)
    return { ownerId, issue: { path }, microUsd, turns, lastAt };
  return null;
}

/** POST /spend/goal's body, or null when it isn't one. */
function parseGoal(body: unknown): Spend.GoalBody | null {
  const told = parseTold(body);
  const on = parseOn(body);
  return told === null || on === null ? null : { ...told, ...on };
}

/** POST /spend/spent's body, or null when it isn't one. */
function parseSpent(body: unknown): Spend.SpentBody | null {
  const on = parseOn(body);
  const ownerId = field(body, "ownerId");
  const budgetId = field(body, "budgetId");
  const funded = field(body, "funded");
  return on !== null && isCount(ownerId) && isCount(budgetId) && isCount(funded)
    ? { ...on, ownerId, budgetId, funded }
    : null;
}

/** The agent the claim acts for: auth's `usage/goal` claim names it. */
function agentOf(access: Repo.ContextAccess): number {
  const { claims } = access;
  if (claims?.kind !== "service" || claims.acting.kind !== "for")
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "This route takes a claim for an agent",
    });
  return claims.acting.id;
}

/**
 * The key an issue here is kept under ("#12", or ":path" for an issue file without a number), or
 * undefined when no such issue is here: a number no issue or issue file holds, or a path that isn't an
 * issue file.
 */
function issueKey(
  access: Repo.ContextAccess,
  issue: Spend.Issue,
): string | undefined {
  const { sql } = access.context;
  if ("number" in issue)
    return IssuesSql.selectRow(sql, issue.number) !== undefined ||
      IssuesSql.selectFilePath(sql, issue.number) !== undefined
      ? "#" + String(issue.number)
      : undefined;
  const number = IssuesSql.selectFileNumber(sql, issue.path);
  if (number !== undefined) return "#" + String(number);
  return RecordSql.selectFileRow(sql, "record_files", issue.path)?.kind ===
    "issue"
    ? ":" + issue.path
    : undefined;
}

/** The agent as it stands here now, if it may read issues; a refusal (403 or 404) is undefined, anything else throws. */
async function reader(
  access: Repo.ContextAccess,
  agentId: number,
  ownerId: number,
): Promise<Acts.Def | undefined> {
  try {
    const answer = await Can.canNow(
      access,
      { accountId: agentId, ownerId },
      "issues:read",
      {},
      [],
    );
    return answer.act;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return undefined;
    throw error;
  }
}

/** The issue's key and the agent's act, if it's here and the agent reads here; undefined otherwise. */
async function told(
  access: Repo.ContextAccess,
  agentId: number,
  body: Pick<Spend.GoalBody, "issue" | "ownerId" | "chain">,
): Promise<{ readonly key: string; readonly act: Acts.Def } | undefined> {
  const key = issueKey(access, body.issue);
  if (key === undefined) return undefined;
  const act = await reader(access, agentId, body.ownerId, body.chain);
  return act === undefined ? undefined : { key, act };
}

/** POST /spend/goal: keep the agent's spend on an issue here, if it exists and the agent reads here. */
async function tellGoal(
  access: Repo.ContextAccess,
  body: Spend.GoalBody,
): Promise<Spend.GoalAnswer> {
  const agentId = agentOf(access);
  const on = await told(access, agentId, body);
  if (on === undefined) return { accepted: false };
  SpendSql.put(access.context.sql, on.key, agentId, body);
  return { accepted: true };
}

export { parseGoal, tellGoal };

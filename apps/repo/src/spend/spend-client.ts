// The spend aspect's typed client (backend-client): one function per route in spend-routes.ts, each
// one call to `r<repoId>`, on issues-client.ts's callRepo.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Spend from "./spend.ts";

/** `POST /spend/goal`: auth tells what an agent has spent on one issue here (auth `usage/goal`). */
async function tellGoal(
  access: CollabAccess,
  repoId: number,
  body: Spend.GoalBody,
): Promise<Spend.GoalAnswer> {
  return (
    await callRepo(access, repoId, "POST", "/spend/goal", body)
  ).json<Spend.GoalAnswer>();
}

/** `GET /spend`: the largest rows here, or one issue's; unfiltered, so filter before showing. */
async function listSpend(
  access: CollabAccess,
  repoId: number,
  q: { readonly limit: number; readonly issue?: Spend.Issue | undefined },
): Promise<Spend.Rows> {
  const params = new URLSearchParams({ limit: String(q.limit) });
  if (q.issue !== undefined) {
    if ("number" in q.issue) params.set("number", String(q.issue.number));
    else params.set("path", q.issue.path);
  }
  return (
    await callRepo(access, repoId, "GET", "/spend?" + params.toString())
  ).json<Spend.Rows>();
}

/** `POST /spend/rule`: auth tells what an agent has spent in one rule's sessions (auth `usage/cause`). */
async function tellRule(
  access: CollabAccess,
  repoId: number,
  body: Spend.RuleBody,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/spend/rule", body);
}

/** `POST /spend/spent`: auth tells that the budget an agent works on an issue from is used up (auth `usage/goal`). */
async function tellSpent(
  access: CollabAccess,
  repoId: number,
  body: Spend.SpentBody,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/spend/spent", body);
}

/** `GET /spend/rules`: the largest rule rows here; unfiltered, so filter before showing. */
async function listRules(
  access: CollabAccess,
  repoId: number,
  limit: number,
): Promise<Spend.RuleRows> {
  return (
    await callRepo(access, repoId, "GET", "/spend/rules?limit=" + String(limit))
  ).json<Spend.RuleRows>();
}

export { listRules, listSpend, tellGoal, tellRule, tellSpent };

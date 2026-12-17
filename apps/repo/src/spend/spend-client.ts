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

export { tellGoal };

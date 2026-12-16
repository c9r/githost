// EngineService's planning calls (plan-route.ts), as repo makes them: one subrequest each, under
// repo's `ci.plan` seal. The answer is made from a file that may be hostile, by our own code: its
// shape is the module's, and what it asks for is the caller's to check.
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type { ServiceAccess } from "./engine.ts";
import type * as Plan from "./plan.ts";

interface PlanAccess extends ServiceAccess {
  /** repo's seal to the engine: a service claim for `ci.plan`. */
  readonly seal: string;
}

async function call<T>(
  access: PlanAccess,
  route: "start" | "step",
  input: Plan.Start | Plan.Step,
): Promise<Plan.Planned<T>> {
  const res = await access.EngineService.fetch("https://engine/plan/" + route, {
    method: "POST",
    headers: {
      authorization: "Bearer " + access.seal,
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res.json<Plan.Planned<T>>();
}

/** Which of a commit's workflows an event starts, each with its jobs. */
const start = (
  access: PlanAccess,
  input: Plan.Start,
): Promise<Plan.Planned<Plan.Started>> => call(access, "start", input);

/** What a run does next. */
const step = (
  access: PlanAccess,
  input: Plan.Step,
): Promise<Plan.Planned<Plan.Stepped>> => call(access, "step", input);

export type { PlanAccess as Access };
export { start, step };

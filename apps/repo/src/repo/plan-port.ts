// What the Repo Domain needs of the engine's planner (EngineService /plan, @githost/engine/plan), as
// one interface, so tests fake it. Each call is one subrequest. A throw is tried again later; an
// `error` in the answer is final: these files can't be planned.
import type * as Plan from "@githost/engine/plan";

interface PlanPort {
  /** Which of a commit's workflows an event starts, each with its jobs. */
  start(input: Plan.Start): Promise<Plan.Planned<Plan.Started>>;
  /** What a run does next. */
  step(input: Plan.Step): Promise<Plan.Planned<Plan.Stepped>>;
}

export type { PlanPort as Port };

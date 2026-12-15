// What the Repo Domain needs of the engine's Runner (plat-pack's RunnerDomain, one per dispatch, named
// by the dispatch id), as one interface, so tests fake it with no namespace. Each call is one
// subrequest, with repo's service claim for `runner.dispatch` (ports.ts). The contract is agreed with
// plat-pack: POST /dispatch {dispatch, token} answers 202 (taken) or 409 (it has it already); anything
// else is tried again later.
import type * as Dispatch from "../ci/ci-dispatch.ts";

interface RunnerPort {
  /**
   * Hand `dispatch` to its Runner. `token` is the runner's credential until its jobs have their own:
   * a `dispatch` claim for this dispatch only (plat-record's), null until lib states it.
   */
  dispatch(
    dispatch: Dispatch.Wire,
    token: string | null,
  ): Promise<Dispatch.Sent>;
}

export type { RunnerPort as Port };

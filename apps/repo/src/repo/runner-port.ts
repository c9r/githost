// What the Repo Domain needs of the engine's Runner (plat-pack's RunnerDomain, one per dispatch, named
// by the dispatch id), as one interface, so tests fake it with no namespace. Each call is one
// subrequest, with repo's service claim for `runner.dispatch` (ports.ts). The contract is agreed with
// plat-pack: POST /dispatch {dispatch, token} answers 202 (taken) or 409 (it has it already); anything
// else is tried again later.
import type * as Dispatch from "../ci/ci-dispatch.ts";

interface RunnerPort {
  /**
   * Hand `dispatch` (of repository `repoId`) to its Runner, with the runner's credential until its
   * jobs have their own: `dispatch` claims for this dispatch only, minted by the port.
   */
  dispatch(dispatch: Dispatch.Wire, repoId: number): Promise<Dispatch.Sent>;
}

export type { RunnerPort as Port };

// The stops aspect: at an agent's home, what the agent had going when it was stopped, as its page
// lists it. A stop is one fact, the agent's `stopped_at` here, and whatever would act for the agent
// asks this home at that moment (repo/can.ts), so nothing is told of a stop and nothing waits on this
// list: a repository it leaves out costs the page a line.
import type * as AgentWork from "../../agent-work/agent-work.ts";

/** A pull request it had set to merge by itself. */
interface StopPull extends AgentWork.Pull {
  readonly repoId: number;
}

/** An unfinished run the agent had started. */
interface StopRun extends AgentWork.Run {
  readonly repoId: number;
}

/**
 * `GET /stops/:accountId`: what the agent holds in the repositories it last worked in, while it's
 * stopped, revoked or retired. For the agent, anyone in its chain, or the Tenant's owners: the reader
 * re-checks that it reads the repositories it names (POST /reads/readable).
 */
interface StopLeft {
  /** Every repository it worked in was asked and answered; false: these are from those that did. */
  readonly done: boolean;
  /** Pull requests it had set to merge by themselves, by auto-merge or a merge queue: none will. */
  readonly merging: number;
  /** The first MAX_NAMED of those. */
  readonly pulls: readonly StopPull[];
  /**
   * CI runs it had started that haven't finished. Each ends at its next report, within a minute; a
   * retired agent's go on, unless it was stopped or revoked first.
   */
  readonly running: number;
  /** The first MAX_NAMED of those. */
  readonly runs: readonly StopRun[];
}

/** The repositories asked, the ones it last worked in: a call each. */
const MAX_ASKED = 20;

export type { StopPull as Pull, StopRun as Run, StopLeft as Left };
export { MAX_ASKED };

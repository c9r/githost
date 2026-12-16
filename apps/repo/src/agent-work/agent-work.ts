// What an agent holds in one repository, as its home asks: the merges it set to happen by themselves
// and the CI runs it started, which its page lists once it's stopped, and the work a
// retired agent hands back to its creator.

/** A pull request the agent set to merge by itself, by auto-merge or a place in a merge queue. */
interface AgentWorkPull {
  readonly number: number;
  readonly title: string;
}

/** A CI run the agent started that hasn't finished. */
interface AgentWorkRun {
  readonly runId: number;
  /** Its workflow's name. */
  readonly name: string;
}

/** `GET /agent-work/:agentId`. */
interface AgentWorkAnswer {
  /** How many pull requests it set to merge by themselves, and the first MAX_NAMED by number. */
  readonly merging: number;
  readonly pulls: readonly AgentWorkPull[];
  /** How many runs it started haven't finished, and the newest MAX_NAMED. */
  readonly running: number;
  readonly runs: readonly AgentWorkRun[];
}

/**
 * `POST /hand-back`: a retired agent's work here goes to whoever answers for it now (auth's retire
 * saga, a repository a step, again while `more`).
 */
interface HandBackBody {
  readonly agentId: number;
  /** The agent's owner, as the timeline names the agent the work came from. */
  readonly ownerId: number;
  /**
   * Who takes the work: its creator, an agent (its owner then given) or a person; `chain`, an agent
   * creator's own chain (its maker first), empty for a person, so its role here is judged as it acts.
   */
  readonly to: {
    readonly accountId: number;
    readonly ownerId: number | null;
    readonly chain: readonly number[];
  };
}

interface HandBackAnswer {
  /** Assignments, review requests and its own pull requests handed back in this visit. */
  readonly handed: number;
  /**
   * Of those, the ones whose new hands it couldn't be put in: `to` may not be assigned here (it
   * holds no role here, or no longer does), so the agent was only taken off. Not counted: the
   * agent's own open pull requests here, which are left as they are where `to` may not be assigned.
   * Nothing changes them, so every visit would find them again, and a repository is visited again
   * whenever another on the saga's page has more, so a count here would grow with the visits. Where
   * its pulls were left is for a read of the repository's open pulls by the agent, not this tally.
   */
  readonly unreached: number;
  /** There's more of its work here: visit again. */
  readonly more: boolean;
}

/** Of each kind of work, what one visit hands back. */
const MAX_HANDED = 25;

/** Pull requests, and runs, one answer names; and one agent's page. */
const MAX_NAMED = 20;

export type {
  HandBackAnswer,
  HandBackBody,
  AgentWorkPull as Pull,
  AgentWorkRun as Run,
  AgentWorkAnswer as Answer,
};
export { MAX_HANDED, MAX_NAMED };

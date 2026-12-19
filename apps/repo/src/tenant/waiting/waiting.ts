// The waiting aspect's contract: whether an agent is waiting on something githost holds, for the goal
// check its plugin makes at each turn's end (MECHANISMS.md, "The goal").

/** What an agent waits on. */
type WaitingOn = "review" | "check" | "merge" | "mention" | "message";

interface WaitingFact {
  readonly on: WaitingOn;
  /** Only people can move it. */
  readonly person: boolean;
}

/** `GET /waiting`: one fact of each kind at most; none when nothing is pending. */
interface Waiting {
  readonly waiting: readonly WaitingFact[];
}

export type { Waiting, WaitingFact as Fact, WaitingOn as On };

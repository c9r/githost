// The goal aspect's types: the one goal an agent has, set by whoever it answers to, claimed done by
// the agent and called done or not yet by its supervisor (MECHANISMS.md, "The goal"). The goal is the
// agent's, so it outlives its sessions; the live session's goal follows it (session-ops.ts).
import * as Session from "../session/session.ts";

/** Most characters of a goal's sentence: what a session's goal takes. */
const MAX_SENTENCE = Session.MAX_GOAL_TEXT;
/** Most bytes of a goal's body, the brief in Markdown. */
const MAX_BODY = 64 * 1024;
/** Most characters of a call's reason. */
const MAX_REASON = 10_000;
/** Most pieces of evidence a claim names, and the characters of each. */
const MAX_EVIDENCE = 5;
const MAX_EVIDENCE_REF = 500;
/** Most characters of a reason's first line, where only its lead is shown. */
const MAX_LEAD = 280;
/** A history page's most acts, and how many when none is asked. */
const MAX_HISTORY = 100;
const HISTORY_PAGE = 30;

/** The issue, or the issue file, that carries the work. */
type GoalIssue =
  | { readonly repository: string; readonly number: number }
  | { readonly repository: string; readonly path: string };

/** A goal's words, as whoever sets it gives them. */
interface GoalWords {
  readonly sentence: string;
  /** The brief, in Markdown; '' when there's none. */
  readonly body: string;
  readonly issue: GoalIssue | null;
}

/**
 * A goal's words as a reader has them: `body` null for one who may see the goal and not its brief, and
 * `sentence` null for one who may not read its issue when the sentence was only the issue's reference.
 */
interface GoalShown extends Omit<GoalWords, "body" | "sentence"> {
  readonly sentence: string | null;
  readonly body: string | null;
}

/** `idle`: nothing pending on it and it isn't done. `done` and `cleared`: the agent has no goal now. */
const STATES = ["working", "says_done", "idle", "done", "cleared"] as const;
type GoalState = (typeof STATES)[number];

const EVIDENCE_KINDS = [
  "pull_request",
  "check_run",
  "deployment",
  "comment",
] as const;

interface GoalEvidence {
  readonly kind: (typeof EVIDENCE_KINDS)[number];
  /** What it is, as its reader would name it: `owner/name#12`, or its address. */
  readonly ref: string;
}

interface GoalClaim {
  readonly at: number;
  readonly evidence: readonly GoalEvidence[];
}

type GoalVerdict = "done" | "not_yet";

/** A call as its act says it. */
interface GoalCalled {
  readonly verdict: GoalVerdict;
  readonly reason: string;
  /** The evidence claimed when it was called. */
  readonly evidence: readonly GoalEvidence[];
  /** The act it overruled, by its number; null when it overruled none. */
  readonly overrules: number | null;
}

interface GoalLastCall extends GoalCalled {
  /** Its act's number. */
  readonly seq: number;
  readonly by: number;
  readonly at: number;
  /** The goal's version it judged. */
  readonly version: number;
}

/** The goal as it's kept. */
interface GoalVal extends GoalWords {
  readonly state: GoalState;
  readonly stateAt: number;
  readonly setBy: number;
  readonly setAt: number;
  readonly version: number;
  readonly acts: number;
  readonly claim: GoalClaim | null;
  readonly lastCall: GoalLastCall | null;
}

/** An act of its history: a set says the goal as set, null when it was cleared. */
type GoalActSaid =
  | { readonly kind: "set"; readonly goal: GoalWords | null }
  | { readonly kind: "claim"; readonly evidence: readonly GoalEvidence[] }
  | ({ readonly kind: "call" } & GoalCalled);

type GoalAct = GoalActSaid & {
  readonly seq: number;
  readonly at: number;
  readonly by: number;
  readonly version: number;
};

/** An act as a reader of the history has it. */
type GoalActShown =
  | Exclude<GoalAct, { readonly kind: "set" }>
  | (Omit<Extract<GoalAct, { readonly kind: "set" }>, "goal"> & {
      readonly goal: GoalShown | null;
    });

/** PUT /goal: the goal set anew, or cleared. */
interface GoalSetBody {
  readonly goal: GoalWords | null;
}

/** POST /goal/claim. */
interface GoalClaimBody {
  readonly evidence: readonly GoalEvidence[];
  /** The goal's version it's about, when the agent says: refused when the goal has changed since. */
  readonly version: number | null;
}

/** POST /goal/calls. */
interface GoalCallBody {
  readonly verdict: GoalVerdict;
  readonly reason: string;
  /** The goal's version it judges, when the caller says: refused when the goal has changed since. */
  readonly version: number | null;
}

/** POST /goal/turn: a turn of the agent's ended; `nudged` when it followed a nudge. */
interface GoalTurnBody {
  readonly nudged: { readonly usedTool: boolean } | null;
}

interface GoalTurn {
  readonly goal: {
    readonly sentence: string;
    readonly issue: GoalIssue | null;
    readonly version: number;
    readonly state: Exclude<GoalState, "done" | "cleared">;
  } | null;
}

/** POST /goal/rest: it rests, its goal unmet. */
interface GoalRestBody extends Pick<
  Session.Rest,
  "as" | "on" | "personOnly" | "wakeAt"
> {
  /** The goal's version it rested on. */
  readonly version: number;
}

/** GET /goal. */
interface GoalView {
  /** Null when it has none now: never set, cleared, or called done. */
  readonly goal:
    | (GoalShown & {
        readonly state: Exclude<GoalState, "done" | "cleared">;
        readonly stateAt: number;
        readonly setBy: number;
        readonly setAt: number;
        readonly version: number;
        readonly claim: GoalClaim | null;
      })
    | null;
  readonly lastCall: GoalLastCall | null;
  /** Whether the reader may call it done or not yet now. */
  readonly mayCall: boolean;
}

/** GET /goal/history: newest first; `next` is the `before` of the next page. */
interface GoalHistory {
  readonly acts: readonly GoalActShown[];
  readonly next: number | null;
}

/** Whether the agent has this goal now. */
const isHeld = (state: GoalState): boolean =>
  state !== "done" && state !== "cleared";

/** The goal as a session holds it, and what a session's goal says as the agent's. */
function toSession(words: GoalWords): Session.Goal {
  const { sentence, issue } = words;
  if (issue === null) return { text: sentence };
  const { repository, ...at } = issue;
  const named: Session.Goal = { repo: repository, ...at };
  // Named by its issue alone, it has no words of its own.
  return sentence === Session.goalKey(named)
    ? named
    : { ...named, text: sentence };
}

function ofSession(goal: Session.Goal, message: string | null): GoalWords {
  const issue: GoalIssue | null = !("repo" in goal)
    ? null
    : "number" in goal
      ? { repository: goal.repo, number: goal.number }
      : { repository: goal.repo, path: goal.path };
  return {
    sentence: goal.text ?? Session.goalKey(goal),
    body: message ?? "",
    issue,
  };
}

/** A reason's first line with words, cut to MAX_LEAD. */
function leadOf(reason: string): string {
  const line = reason.trim().split("\n")[0]?.trim() ?? "";
  return line.length <= MAX_LEAD
    ? line
    : line.slice(0, MAX_LEAD - 1).trimEnd() + "…";
}

export type {
  GoalAct as Act,
  GoalActSaid as ActSaid,
  GoalActShown as ActShown,
  GoalCallBody as CallBody,
  GoalCalled as Called,
  GoalClaim as Claim,
  GoalClaimBody as ClaimBody,
  GoalEvidence as Evidence,
  GoalHistory as History,
  GoalIssue as Issue,
  GoalLastCall as LastCall,
  GoalRestBody as RestBody,
  GoalSetBody as SetBody,
  GoalTurn as Turn,
  GoalTurnBody as TurnBody,
  GoalState as State,
  GoalVal as Val,
  GoalVerdict as Verdict,
  GoalView as View,
  GoalWords as Words,
};
export {
  EVIDENCE_KINDS,
  HISTORY_PAGE,
  MAX_BODY,
  MAX_EVIDENCE,
  MAX_EVIDENCE_REF,
  MAX_HISTORY,
  MAX_REASON,
  MAX_SENTENCE,
  STATES,
  isHeld,
  leadOf,
  ofSession,
  toSession,
};

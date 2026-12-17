// The decisions aspect's types: a question put to an account about a subject (a pull request's
// review or merge, a fork run's approval, a free-form ask), which its holder approves, answers with
// feedback, or hands on (delegates); whoever handed it on may take it back. Ported from the
// gateway's repo/decisions.ts (program projects/platform/notebooks/delegation.md). Principals are
// account ids: the gateway's logins, and its "id not known yet", are gone.
import type * as Acts from "../acts/acts.ts";
import type * as Repo from "../repo/repo.ts";
import type { Role } from "../repo/actions.ts";

type DecisionKind = "review" | "merge" | "run_approval" | "ask";
type DecisionAct = "approve" | "feedback" | "delegate" | "take_back";
/** What a held run's approval is about (ci's changeOf): `author`, whose change it is, can't give it. */
interface RunChange {
  readonly ref: string | null;
  readonly askedBy: Repo.Actor;
  /** The act that set the run going. */
  readonly act: Acts.Def;
  readonly author: Repo.Actor | null;
}
type DecisionState = "open" | "approved" | "feedback" | "taken_back";

/**
 * One hand-off: `from` gave the decision to `to`. The accounts a decision is asked of and handed to
 * are named by id alone (a route can't tell an agent from a person, and a guess would lie); who
 * asked and who decided acted here, so can() gave their whole Actor.
 */
interface DecisionHop {
  readonly from: Repo.AccountId;
  readonly to: Repo.AccountId;
  readonly note: string | null;
  readonly at: Repo.Millis;
}

/** A decision as stored, with its hops in order. */
interface DecisionVal {
  readonly id: number;
  readonly kind: DecisionKind;
  /** The issue or pull request's number, or the run's id for run_approval. */
  readonly subject: number;
  /** The ref it's about (a pull request's base), or null. */
  readonly ref: string | null;
  readonly title: string;
  readonly question: string | null;
  readonly state: DecisionState;
  readonly askedBy: Repo.Actor;
  readonly askedOf: Repo.AccountId;
  /** Who decides now: askedOf, or the last hop's `to`. */
  readonly holder: Repo.AccountId;
  readonly chain: readonly DecisionHop[];
  /** The change's author (the author rule), or null for an ask. */
  readonly author: Repo.Actor | null;
  readonly decidedBy: Repo.Actor | null;
  readonly decidedAt: Repo.Millis | null;
  readonly note: string | null;
  /** Whether an approval counted toward the requirement; null until approved. */
  readonly counts: boolean | null;
  /** A merge decision: the head it approved. */
  readonly head: Repo.Oid | null;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/** What a decision rule needs to know of the decision. */
interface DecisionFacts {
  readonly kind: DecisionKind;
  readonly state: DecisionState;
  readonly askedOf: Repo.AccountId;
  readonly holder: Repo.AccountId;
  readonly chain: readonly {
    readonly from: Repo.AccountId;
    readonly to: Repo.AccountId;
  }[];
  readonly author: Repo.AccountId | null;
}

/** Who is acting, as can() answered: never raised by a delegation. */
interface Decider {
  readonly actor: Repo.Actor;
  /** An agent's chain, creator first, ending at a person; [] for a person. */
  readonly chain: readonly Repo.AccountId[];
  readonly role: Role | null;
}

type DecideResult =
  | { readonly ok: true; readonly counts: boolean; readonly reason?: string }
  | {
      readonly ok: false;
      readonly status: 403 | 409 | 422;
      readonly reason: string;
    };

/** What the caller may do on a decision (the API's `viewer`). */
interface DecisionViewer {
  readonly approve:
    | {
        readonly allowed: true;
        readonly counts: boolean;
        readonly reason?: string;
      }
    | { readonly allowed: false; readonly reason: string };
  readonly feedback:
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string };
  readonly delegate:
    | {
        readonly allowed: true;
        readonly suggested: readonly Repo.AccountId[];
        /** The asker, when handing it back to them is open. */
        readonly asker: Repo.AccountId | null;
      }
    | { readonly allowed: false; readonly reason: string };
  readonly takeBack: { readonly allowed: boolean };
}

/** A decision with what the caller may do on it. */
interface DecisionRead extends DecisionVal {
  readonly viewer: DecisionViewer | null;
}

/** POST /decisions: ask a decision (kinds ask and merge; reviews and runs are asked by their own flows). */
interface DecisionAsk {
  readonly kind: "ask" | "merge";
  readonly subject: number;
  readonly askedOf: Repo.AccountId;
  readonly question: string | null;
}

/** POST /decisions/:id: an act on it. */
interface DecisionActInput {
  readonly action: DecisionAct;
  /** delegate: an account, or "asker" to hand it back to whoever asked. */
  readonly to?: Repo.AccountId | "asker" | undefined;
  readonly note?: string | null | undefined;
  /** Whom the note mentions: told by the review it becomes. */
  readonly mentions?: readonly Repo.AccountId[] | undefined;
  /** The owner's teams the note mentions, as slugs: the route expands them (NotifyTeams). */
  readonly mentionedTeams?: readonly string[] | undefined;
}

/** GET /decisions's filters. */
interface DecisionList {
  readonly state: "open" | "closed" | "all";
  readonly holder?: Repo.AccountId | undefined;
  readonly kind?: DecisionKind | undefined;
  readonly subject?: number | undefined;
  readonly page: number;
  readonly perPage: number;
}

interface DecisionPage extends Repo.Versioned {
  readonly items: readonly DecisionRead[];
  readonly total: number;
}

/** Hand-offs a decision may have. */
const MAX_CHAIN = 3;
/** Open decisions one subject may have (a review request per reviewer, a merge, asks). */
const MAX_OPEN_PER_SUBJECT = 50;
/** A note (delegate, decide, take back), at most, in characters. */
const NOTE_CHARS = 2000;
/** A question, at most, in characters. */
const QUESTION_CHARS = 2000;
const PAGE_MAX = 100;

export type {
  RunChange,
  DecisionKind as Kind,
  DecisionAct as Act,
  DecisionState as State,
  DecisionHop as Hop,
  DecisionVal as Val,
  DecisionFacts as Facts,
  Decider,
  DecideResult,
  DecisionViewer as Viewer,
  DecisionRead as Read,
  DecisionAsk as Ask,
  DecisionActInput as ActInput,
  DecisionList as List,
  DecisionPage as Page,
};
export {
  MAX_CHAIN,
  MAX_OPEN_PER_SUBJECT,
  NOTE_CHARS,
  QUESTION_CHARS,
  PAGE_MAX,
};

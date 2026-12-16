// The timeline aspect's types: what an agent said, was told and did, one list newest first, read at
// its home (timeline-ops.ts). Messages are this aspect's own rows; the rest are read where they're
// kept (status, views' actor_feed), so nothing is stored twice.
import type * as Status from "../status/status.ts";

/** One acts call's most acts, and an act's words' most bytes (auth's outbox drains in these). */
const MAX_ACTS = 20;
const MAX_WORDS = 16 * 1024;
/** A page's most events. */
const MAX_PAGE = 100;
/** The most agents one read of several covers: whoever spoke last first. */
const MAX_AGENTS = 100;
/** One recording call's most messages: the Inbox drains its outbox in batches of this. */
const MAX_RECORD = 20;
/** A message's most bytes, as the Inbox takes it (threads-ops.ts MAX_TEXT). */
const MAX_TEXT = 16 * 1024;

type TimelineKind = "message" | "status" | "push" | "act";
const KINDS: readonly TimelineKind[] = ["message", "status", "push", "act"];

type TimelineAccountKind = "user" | "agent";

/** A message, as the Inbox records it once for each end that's an agent homed here. */
interface TimelineRecorded {
  /** The Inbox's id for the message, the same at both ends. */
  readonly id: string;
  readonly at: number;
  /** The agent whose timeline it goes in. */
  readonly accountId: number;
  readonly direction: "sent" | "received";
  readonly fromId: number;
  readonly fromKind: TimelineAccountKind;
  readonly toId: number;
  readonly toKind: TimelineAccountKind;
  readonly text: string;
  /** The sender's session, when its credential was the session's own. */
  readonly session: string | null;
}

interface TimelineRecordBody {
  readonly messages: readonly TimelineRecorded[];
}

interface TimelineRecordAnswer {
  /** How many were new: recording one again changes nothing. */
  readonly recorded: number;
}

/** Who did an act, as auth had them. */
interface TimelineBy {
  readonly id: number;
  readonly login: string;
  /** How they stood to the agent: auth's word (its creator, an owner, a site administrator…). */
  readonly rank: string;
}

/**
 * What was done to an agent, as auth records it (its AgentAct) and sends here: made (words: its
 * brief), goal (words: the goal), started, stopped, funded (amount), retired, renewed, reassigned
 * (creators). A `what` githost doesn't know yet is kept and shown as it is.
 */
interface TimelineActIn {
  /** auth's id for the act: the same act sent again changes nothing. */
  readonly id: string;
  readonly agentId: number;
  readonly at: number;
  readonly what: string;
  /** Null for nobody: a budget spent, a date passed. */
  readonly by: TimelineBy | null;
  readonly session: string | null;
  /** The brief, the goal, or why. */
  readonly words: string | null;
  readonly amount: number | null;
  /** The act it followed from (a revoke higher up), when it did. */
  readonly cause: string | null;
  /** A reassign's old and new creator. */
  readonly creators: { readonly from: number; readonly to: number } | null;
}

interface TimelineActsBody {
  readonly acts: readonly TimelineActIn[];
}

interface TimelineBase {
  /** Unique in the list: its kind's letter and its row. */
  readonly id: string;
  readonly at: number;
  /** The agent it's about. */
  readonly agentId: number;
}

interface TimelineMessage extends TimelineBase {
  readonly kind: "message";
  /** As the agent sees it. */
  readonly direction: "sent" | "received";
  readonly fromId: number;
  readonly fromKind: TimelineAccountKind;
  readonly toId: number;
  readonly toKind: TimelineAccountKind;
  readonly text: string;
  readonly session: string | null;
}

interface TimelineStatus extends TimelineBase {
  readonly kind: "status";
  readonly status: Status.Val;
}

interface TimelinePush extends TimelineBase {
  readonly kind: "push";
  readonly repoId: number;
  readonly ref: string;
  /** Null when the ref was made. */
  readonly before: string | null;
  /** Null when the ref was deleted. */
  readonly after: string | null;
}

interface TimelineAct extends TimelineBase {
  readonly kind: "act";
  readonly act: TimelineActIn;
}

type TimelineEvent =
  | TimelineMessage
  | TimelineStatus
  | TimelinePush
  | TimelineAct;

/** Whose: one agent's, those of the agents one account made, or every agent's here. */
type TimelineOf =
  | { readonly kind: "agent"; readonly accountId: number }
  | { readonly kind: "creator"; readonly accountId: number }
  | { readonly kind: "all" }
  /** A set of agents homed here (at most MAX_AGENTS), each read as one agent's. */
  | { readonly kind: "agents"; readonly accountIds: readonly number[] };

interface TimelineQuery {
  readonly of: TimelineOf;
  /** Only messages with this account, for one agent: what that account reads of it. */
  readonly with: number | null;
  /** Empty for every kind. */
  readonly kinds: readonly TimelineKind[];
  /** The last page's `next`; null from the newest. */
  readonly before: string | null;
  /** 1–MAX_PAGE. */
  readonly limit: number;
}

interface TimelinePage {
  /** Newest first. */
  readonly events: readonly TimelineEvent[];
  /** The next page's `before`; null at the end. */
  readonly next: string | null;
  /** Pushes are kept from here (views' retention); messages and statuses for as long as the Tenant. */
  readonly retainedSince: number;
}

export type {
  TimelineAct as Act,
  TimelineActIn as ActIn,
  TimelineActsBody as ActsBody,
  TimelineBy as By,
  TimelineAccountKind as AccountKind,
  TimelineEvent as Event,
  TimelineKind as Kind,
  TimelineMessage as Message,
  TimelineOf as Of,
  TimelinePage as Page,
  TimelinePush as Push,
  TimelineQuery as Query,
  TimelineRecordAnswer as RecordAnswer,
  TimelineRecordBody as RecordBody,
  TimelineRecorded as Recorded,
  TimelineStatus as StatusEvent,
};
export {
  KINDS,
  MAX_ACTS,
  MAX_AGENTS,
  MAX_PAGE,
  MAX_RECORD,
  MAX_TEXT,
  MAX_WORDS,
};

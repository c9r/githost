// The timeline aspect's types: what an agent said, was told and did, and what was done to it, one
// list newest first, read at its home (timeline-ops.ts). Messages are this aspect's own rows; the rest
// are read where they're kept (status, views' actor_feed, the audit log's copies), so nothing is
// stored twice.
import type * as Audit from "@githost/lib/audit";
import type * as Ingest from "../ingest/ingest.ts";
import type * as Status from "../status/status.ts";

/** A page's most events. */
const MAX_PAGE = 100;
/** The most agents one read of several covers: whoever spoke last first. */
const MAX_AGENTS = 100;
/** One recording call's most messages: the Inbox drains its outbox in batches of this. */
const MAX_RECORD = 20;
/** A message's most bytes, as the Inbox takes it (threads-ops.ts MAX_TEXT). */
const MAX_TEXT = 16 * 1024;

type TimelineKind = "message" | "status" | "push" | "act" | "session";
const KINDS: readonly TimelineKind[] = [
  "message",
  "status",
  "push",
  "act",
  "session",
];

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
  /** The program a person sent it through: their token's name then (githost#112); null otherwise. */
  readonly via: string | null;
  /**
   * For one received: whether it steers the agent, from a person or an agent above it in its chain
   * (the stream's notes). False for one sent.
   */
  readonly steering: boolean;
}

/** That the agent heard a message it received: its session acknowledged the delivery carrying it. */
interface TimelineHeard {
  /** The message's id, as recorded. */
  readonly id: string;
  /** The agent that heard it. */
  readonly accountId: number;
  readonly at: number;
  /** The session whose credential acknowledged it; null when it wasn't a session's. */
  readonly session: string | null;
}

interface TimelineRecordBody {
  readonly messages: readonly TimelineRecorded[];
  /** At most MAX_RECORD, with the messages. */
  readonly heard: readonly TimelineHeard[];
}

interface TimelineRecordAnswer {
  /** How many were new: recording one again changes nothing. */
  readonly recorded: number;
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
  /** The program a person sent it through (TimelineRecorded's via). */
  readonly via: string | null;
  /** For one received: whether it steers the agent (from a person or its chain). */
  readonly steering: boolean;
  /** When the agent heard one it received, and in which session; null while it hasn't. */
  readonly heard: TimelineHeardAt | null;
}

/** Where an agent heard a message: its session's step, placed by time against its moments. */
interface TimelineHeardAt {
  readonly at: number;
  /** Null when it wasn't heard in a session (its own token outside one). */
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

/**
 * Something done to the agent, as the audit log has it (copies from auth, `on` the agent): made,
 * retired, its grant, its goal set, stopped, funded, handed to another creator. Ids and states only:
 * no words (a goal's text isn't in the log).
 */
interface TimelineAct extends TimelineBase {
  readonly kind: "act";
  /** The press it was part of: the entries one act made share it. */
  readonly act: string;
  /** Audit.What as the entry was written; a newer writer's word is passed on as it is. */
  readonly what: string;
  /** Null: nobody (a date passed, or it followed from something else: `why`). */
  readonly by: Audit.By | null;
  readonly admin: boolean;
  /** The session whose credential did it, when it was one. */
  readonly session: string | null;
  /** What it followed from, when nobody did it directly. */
  readonly why: string | null;
  /** Null: it was given. */
  readonly before: Audit.State | null;
  /** Null: it was taken away. */
  readonly after: Audit.State | null;
}

/** A moment of one of the agent's sessions: started, resumed, waiting until a time, failed, ended. */
interface TimelineSession extends TimelineBase {
  readonly kind: "session";
  readonly session: string;
  readonly moment: Ingest.SessionMoment;
  readonly why: Ingest.SessionWhy | null;
  /** When it carries on by itself: a waiting moment's. */
  readonly until: number | null;
  /** The runner's own words, as it said them. */
  readonly detail: string | null;
  /** Who stopped or retired it, by account id: an ended moment's, when someone did. */
  readonly by: number | null;
}

/**
 * Someone's visit to the agent's machine (program#394): the `machine` acts one person did on it, each within
 * VISIT_GAP_MS of the one before, folded into one event as they're read, so every page and tool says it
 * as one line. Read with the acts (kind `act`); `at` is its last act's.
 */
interface TimelineVisit extends TimelineBase {
  readonly kind: "visit";
  readonly by: Audit.By | null;
  /** Its first act and its last, ms. */
  readonly from: number;
  readonly to: number;
  /** The agent's session it was in, as its last act said. */
  readonly session: string | null;
  /** How many shells it opened, files it took out, and files it put in. */
  readonly shell: number;
  readonly took: number;
  readonly put: number;
}

/** A gap with nothing done that ends a visit: the design's ten minutes. */
const VISIT_GAP_MS = 10 * 60_000;

type TimelineEvent =
  | TimelineMessage
  | TimelineStatus
  | TimelinePush
  | TimelineAct
  | TimelineSession
  | TimelineVisit;

/** Whose: one agent's, those of the agents one account made, or every agent's here. */
type TimelineOf =
  | { readonly kind: "agent"; readonly accountId: number }
  | { readonly kind: "creator"; readonly accountId: number }
  | { readonly kind: "all" }
  /** A set of agents homed here (at most MAX_AGENTS), each read as one agent's. */
  | { readonly kind: "agents"; readonly accountIds: readonly number[] };

interface TimelineQuery {
  readonly of: TimelineOf;
  /** Messages only those that steer the agent: received from a person or its chain. */
  readonly steering: boolean;
  /** Only messages with this account, for one agent: what that account reads of it. */
  readonly with: number | null;
  /** Empty for every kind. */
  readonly kinds: readonly TimelineKind[];
  /**
   * Acts only of these audit `what`s (`machine`: a person in its codespace, folded into visits); empty for
   * every act. Other kinds aren't narrowed by it.
   */
  readonly what: readonly string[];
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
  /** Pushes are kept from here (views' retention); messages, statuses and acts for as long as the Tenant. */
  readonly retainedSince: number;
  /** One agent's whole timeline: how many steering notes it hasn't heard yet. Null otherwise. */
  readonly unheard: number | null;
  /**
   * One agent's whole timeline: its newest status, where it stands now, however far back the page
   * reaches; null where it has none, or its newest was removed. Null otherwise.
   */
  readonly latest: Status.Val | null;
  /**
   * One agent's whole timeline: the newest status of each agent it made, newest first (at most
   * MADE_SAID). Empty otherwise.
   */
  readonly made: readonly Status.Val[];
}

export type {
  TimelineAccountKind as AccountKind,
  TimelineAct as Act,
  TimelineEvent as Event,
  TimelineHeard as Heard,
  TimelineHeardAt as HeardAt,
  TimelineKind as Kind,
  TimelineMessage as Message,
  TimelineOf as Of,
  TimelinePage as Page,
  TimelinePush as Push,
  TimelineSession as SessionEvent,
  TimelineQuery as Query,
  TimelineRecordAnswer as RecordAnswer,
  TimelineRecordBody as RecordBody,
  TimelineRecorded as Recorded,
  TimelineStatus as StatusEvent,
  TimelineVisit as Visit,
};
export { KINDS, MAX_AGENTS, MAX_PAGE, MAX_RECORD, MAX_TEXT, VISIT_GAP_MS };

// The Inbox Domain's contract (program design/inbox.md, ../inbox-domain.md): one per principal,
// named `i<accountId>`, holding its notification threads, the slots that settle them, the wake,
// watches, open decisions, involvement search, mutes and push devices. The shapes are the
// gateway's (apps/gateway/src/events/inbox.ts, slots.ts, emit.ts), keyed by account and
// repository ids instead of logins. A front shows names by resolving the ids in one directory read.

import type * as Shapes from "@githost/github-shapes/notifications";
import type { Principal as ClaimsPrincipal } from "@githost/lib/claims";
import type { StandIn } from "@githost/directory/read";
import type * as Inbound from "@githost/lib/inbound";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { Role } from "../repo/actions.ts";

/** The address of an Inbox: its principal's account id (a person or an agent). */
interface InboxRef {
  readonly accountId: number;
}

interface InboxVal extends InboxRef {
  readonly createdAt: number;
  /** When its agent was retired: what's addressed to it goes to who stands in for it (heir-ops.ts). */
  readonly retiredAt: number | null;
}

function inboxObjectName(ref: InboxRef): string {
  return "i" + String(ref.accountId);
}

/**
 * A repository, as a thread names it. Its owner's login and type are the directory's: a front
 * resolves them with the names it shows (Repo, which records notifications, holds only ids).
 */
interface RepoRef {
  readonly repoId: number;
  readonly tenantId: number;
  readonly visibility: "public" | "private" | "internal";
}

/** Who caused something: an account (actor-ref.ts makes one). */
interface ActorRef {
  readonly accountId: number;
  readonly kind: "User" | "Bot";
  /** An agent's owner; null for a person, and for an agent whose owner its sender didn't know. */
  readonly ownerId: number | null;
  /**
   * Who answered for an agent that sent a message, as its credential said then (its creator first):
   * they may ask whether it was read. Absent for anyone else's line.
   */
  readonly above?: readonly number[];
  /**
   * The program a person's message was sent through: their token's name, "mona via agent-programs"
   * (githost#112), as it was then. Absent for anything a person did themselves, and for an agent's.
   */
  readonly via?: string;
}

type SubjectType =
  | "Issue"
  | "PullRequest"
  | "Commit"
  | "Release"
  | "CheckSuite"
  | "Discussion"
  | "File"
  | "AccountNotice"
  | "Session"
  | "Message"
  | "RepositoryInvitation"
  | "OrganizationInvitation"
  | "Hook"
  /** An agent's ask for a key, at its repository (`id` is the ask's): answered on its own page. */
  | "KeyAsk";

interface Subject {
  readonly type: SubjectType;
  readonly number?: number | undefined;
  /** A File subject's path in the repository. */
  readonly path?: string | undefined;
  /**
   * A Message subject's id: its thread is keyed by it. An account notice's: one cause (an incident)
   * that many of its notices share, which fold into one thread (FoldedNotice).
   */
  readonly id?: string | undefined;
  readonly title: string;
  readonly url: string;
  /**
   * An account notice that folds (it has an `id`): its title once it counts more than one actor,
   * with `{n}` for how many ("{n} of your agents stopped at once"), and the page for them all.
   */
  readonly many?: { readonly title: string; readonly url: string } | undefined;
  /** A folded notice's actors so far, as the thread keeps them (never on a delivery). */
  readonly folded?: readonly number[] | undefined;
}

/** A notification reason: github-shapes' one reasons table (REASONS) names each, with its properties. */
type Reason = Shapes.Reason;

/** What a watch's notification covers. */
interface WatchMatch {
  readonly watchId: string;
  readonly ref: string;
  readonly before: string;
  readonly after: string;
  readonly paths: readonly string[];
  readonly total: number;
}

type Facets = Readonly<Record<string, string>>;

/** A subject's state after an event, and before it where the emitter knows (slots). */
interface SlotState {
  readonly v: number;
  readonly now: Facets;
  readonly was: Facets;
}

/**
 * A watch's answer, which is gone with it: what happened in githost's words, and what its watcher
 * had asked, in theirs. Carried as JSON in the slot's one facet, `done`.
 */
interface DoneFacet {
  readonly what: string;
  /** What the line's actor did where it isn't `what` itself ("started" a build); else "". */
  readonly how: string;
  readonly askedAt: number;
  readonly why: string;
}

/**
 * Another issue or pull request named this one (issues-xref.ts): this repository's own (`here`) or
 * a public one's, by its number and title then, with the sentence that named it; or a private
 * repository's, whose words stay in it, so only that it was named.
 */
type Referenced =
  | {
      readonly from: "here" | "public";
      readonly number: number;
      readonly title: string;
      readonly words: string;
      /** The other repository's id, for a public one: its name is said with the number. */
      readonly repoId?: number | undefined;
    }
  | { readonly from: "private" }
  /** Or one that couldn't be checked as the thread was read; never stored. */
  | { readonly from: "unchecked" };

/** Which of a subject's texts was written: its kind on the wire (a delivery's `said`). */
type WroteWhat = "comment" | "review_comment" | "review";

/**
 * Something written on the subject, as a notification says it (githost#96): who wrote it, when,
 * its opening words (`words`, ≤ EXCERPT_CHARS) and whether it went on (`more`), and the paragraphs
 * that @mention someone (`passages`), for the front, which knows who reads, to quote the one naming
 * them. A copy of someone's words, kept only while unheard: slots-ops.ts drops it once heard, and a
 * deletion takes it back from whoever hasn't heard it yet.
 */
interface Wrote {
  readonly kind: "wrote";
  readonly what: WroteWhat;
  readonly id: number;
  readonly by: number;
  readonly at: number;
  readonly words: string;
  readonly more: boolean;
  readonly passages: readonly string[];
}

type Change =
  | ({ readonly kind: "referenced" } & Referenced)
  | { readonly kind: "assigned"; readonly on: boolean }
  | { readonly kind: "review_requested"; readonly on: boolean }
  /** Workflow runs here wait for approval. */
  | { readonly kind: "approval_requested" }
  | { readonly kind: "comments"; readonly count: number }
  | { readonly kind: "mentioned" }
  /**
   * A comment or review posted on the subject: who wrote it, and what (githost#96).
   */
  | Wrote
  | { readonly kind: "goal"; readonly to: string }
  | { readonly kind: "message"; readonly text: string }
  | {
      readonly kind: "edited";
      readonly field: "title" | "body" | "labels" | "milestone";
    }
  | {
      readonly kind: "state";
      readonly to: "open" | "closed" | "merged";
    }
  | { readonly kind: "draft"; readonly on: boolean }
  | {
      readonly kind: "reviewed";
      readonly verdict: "approved" | "changes_requested" | "commented";
    }
  /** A merge the agent had arranged here was put down when `by` stopped it. */
  | {
      readonly kind: "merge_off";
      readonly what: "auto_merge" | "queue";
      readonly by: string;
    }
  | {
      readonly kind: "head";
      readonly from: string;
      readonly to: string;
      readonly commits?: number | undefined;
    }
  | {
      readonly kind: "range";
      readonly from: string;
      readonly to: string;
      readonly paths: readonly string[];
      readonly total: number;
      readonly globs?: readonly string[] | undefined;
    }
  | { readonly kind: "next"; readonly on: boolean }
  /** A register.ts's hook; `on`: what set it off ("when ines labeled #12"), null when not said. */
  | {
      readonly kind: "said";
      readonly hook: string;
      readonly on: string | null;
      readonly text: string;
    }
  | ({ readonly kind: "done" } & DoneFacet)
  | { readonly kind: "event"; readonly reason: string };

/** What changed since the principal last saw a subject, as its slot settled it. */
interface NetChange {
  /** Who made the changes (≤ 5). */
  readonly by: readonly number[];
  readonly items: readonly Change[];
  /** The changes as one plain line, for agents. */
  readonly text: string;
}

/** The item's snapshot for involvement search. */
interface Involved {
  readonly kind: "issue" | "pull" | "commit" | "file" | "session";
  readonly key: string;
  readonly title: string;
  readonly authorId: number | null;
  readonly updatedAt: number;
}

/** `POST /deliver`: a notification arriving, from the notify-deliver consumer (repo) or an account notice (auth). */
interface Delivery {
  /** The event's id: a thread ignores an event it already has (queues are at-least-once). */
  readonly event: string;
  /** Null for an account notice. */
  readonly repo: RepoRef | null;
  readonly subject: Subject;
  /** Null when the delivery only carries `involved`. */
  readonly reason: Reason | null;
  readonly involved: Involved | null;
  readonly actor: ActorRef | null;
  /** Meant for this retired agent, and delivered to its nearest active ancestor. */
  readonly retiredMentionId: number | null;
  readonly watch: WatchMatch | null;
  readonly state: SlotState | null;
  /** The actor's own change: a look at the subject, never a notification. */
  readonly look: boolean;
  /**
   * The words of something already told were edited or deleted: each facet in `state.now` replaces the
   * one held under its name ("" takes it back), wherever this Inbox keeps it. It tells nobody
   * anything: a facet that isn't held is left alone, and nothing rings.
   */
  readonly rewrite?: boolean | undefined;
  /** The recipient reads the repository as a site administrator. */
  readonly admin: boolean;
  /** How the comment that mentions the recipient asked to be heard; absent or null: no choice. */
  readonly reach?: ReachChoice | null | undefined;
  readonly at: number;
}

/**
 * How a mentioned agent hears a comment, as the Repo judged it (issues-reach.ts): `now` interrupts
 * or wakes it; `send` waits for its next pause and never wakes it.
 */
type ReachChoice = "now" | "send";

/**
 * Who's asking (design/inbox.md): the line's actor as the agent whose Inbox this is sees them. The
 * agent's own person; an agent above it in its chain; someone who, like the agent, can write the
 * repository; or anyone else who reads it.
 */
type Relation = "person" | "tree" | "teammate" | "reader";

/**
 * An agent's upward chain, as its own credential last said it: its owner, and who made it, up to the
 * person it starts from, nearest first. `version` is the grant's it came with; an older one changes
 * nothing.
 */
interface Chain {
  readonly owner: number;
  readonly chain: readonly number[];
  readonly version: number;
}

/** Why a repository isn't named: its reader can't read it now, or that couldn't be checked. */
type Hidden = "unreadable" | "unchecked";

interface Thread {
  readonly threadId: number;
  readonly repo: RepoRef | null;
  /**
   * A thread in a repository whose Tenant couldn't be asked just now: it shows its type and times
   * alone (`repo`, its title, words and actor are left out) until a later read can ask. One its reader
   * can't read now isn't shown at all. Absent on every other thread.
   */
  readonly hidden?: "unchecked" | undefined;
  readonly subject: Subject;
  readonly reason: string;
  readonly unread: boolean;
  readonly updatedAt: number;
  readonly lastReadAt: number | null;
  readonly actor: ActorRef | null;
  /**
   * The actor's relation to the agent, as the settle turn that rang the line read it. Null on a
   * person's Inbox, and where the line has no actor.
   */
  readonly relation: Relation | null;
  /** The actor's role on the repository at that turn; null with no repository, or none there. */
  readonly role: Role | null;
  readonly retiredMentionId: number | null;
  readonly watch: WatchMatch | null;
  /** How its unread change asked to be heard: `now` if any part did, `send` if every part did. */
  readonly reach: ReachChoice | null;
  /** Null once read. */
  readonly change: NetChange | null;
  /** A message's whole text. */
  readonly text: string | null;
}

interface ThreadsQuery {
  readonly all: boolean;
  readonly participating: boolean;
  readonly since: number | null;
  readonly before: number | null;
  readonly repoId: number | null;
  /**
   * Only a repository's threads (GitHub's list), or only the account's own, which have none
   * (account notices and messages: GET /api/v3/user/notices); both when not given.
   */
  readonly place?: ThreadPlace | undefined;
  /** Only threads there for this reason. */
  readonly reason?: Reason | undefined;
  /**
   * Only what's ready for the reader (READY_FOR_YOU) and the account's own notices, messages aside:
   * a page that puts these first reads them whole, however many newer threads there are.
   */
  readonly ready?: boolean | undefined;
  readonly cursor: string | null;
  /** 1–100. */
  readonly limit: number;
  /** Threads to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

/** Where a thread is: in a repository, or the account's own (no repository). */
type ThreadPlace = "repository" | "account";

interface ThreadsAnswer extends Withheld {
  readonly threads: readonly Thread[];
  readonly next: string | null;
}

interface CountAnswer extends Withheld {
  /** The unread open threads, at most 100: past 99 a reader shows "99+". */
  readonly unread: number;
}

/** Mark read: everything up to `lastReadAt`, optionally in one repository. */
interface ReadBody {
  readonly lastReadAt: number;
  readonly repoId: number | null;
}

interface SubjectsReadBody {
  readonly subjects: readonly {
    readonly repoId: number;
    readonly type: SubjectType;
    readonly number: number | null;
    readonly path: string | null;
  }[];
}

/**
 * One delivery on the agents' channel: what was ready, oldest first, leased together and acked
 * together by its one id.
 */
interface Taken {
  /**
   * 16 hex digits, a hash of the threads and where each stood: the same content offered again
   * carries the same id, so a session that has it already knows it.
   */
  readonly deliveryId: string;
  readonly threads: readonly Thread[];
  /** Ready threads past this delivery's: they come in the next one. */
  readonly more: number;
  /** The lease's end: unacked past it, they're takeable again. */
  readonly leaseUntil: number;
}

/**
 * What a narrowed credential sees (inbox-scope.ts): a fine-grained token's, an agent's grant's, or
 * both. Null in its place: nothing narrows the caller.
 */
interface Scope {
  /** The token's repositories; null: every one. */
  readonly repos: readonly number[] | null;
  /** The grant's, which a public repository needn't be among; null: every one. */
  readonly granted: readonly number[] | null;
  /** The permissions it leaves out, of those a line may ask for. */
  readonly lacks: readonly string[];
  /** Whether it sees lines with no repository: notices, messages and goals. */
  readonly own: boolean;
}

/**
 * What an answer left out of what the caller may have waiting: permissions by GitHub's names, and
 * "account" for lines with no repository. Absent when nothing is.
 */
interface Withheld {
  readonly withheld?: readonly string[];
}

/** `POST /deliveries/take`: what was ready, leased to the taker; null when nothing is. */
interface TakeAnswer extends Withheld {
  readonly delivery: Taken | null;
}

type ChannelFrame =
  | { readonly kind: "ready"; readonly delivery: Taken }
  | ({ readonly kind: "hello"; readonly pending: number } & Withheld);

interface AsleepBody {
  readonly sessionId: string;
  readonly at: number;
}

/** Which watch: a repository's watches are named by their watcher, so the id is the repository's. */
interface WatchCopyRef {
  readonly repoId: number;
  readonly watchId: string;
}

/** What a watch that answers once waits on (`run/41`), why, and when it ends unanswered. */
interface WatchOnceCopy {
  readonly thing: string;
  readonly why: string;
  readonly expiresAt: number;
}

/**
 * The principal's copy of a watch, as the repository's stream puts it (`inbox/watch-put`, the
 * Repo's watches-ops.ts): ref null is the default branch; paths are the globs.
 */
interface WatchCopy extends WatchCopyRef {
  readonly ref: string | null;
  readonly paths: readonly string[];
  /** Set on a watch that answers once: what it waits on, in place of paths. */
  readonly once?: WatchOnceCopy | undefined;
}

interface Watch extends WatchCopy {
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastRangAt: number | null;
}

/** `POST /feed`: open decisions asked of the principal, from Repo's record (versioned per path). */
interface DecisionEntry {
  readonly repoId: number;
  readonly path: string;
  readonly v: number;
  readonly open: boolean;
  readonly askedAt: number;
  readonly card: Readonly<Record<string, unknown>>;
}

interface FeedBody {
  readonly decisions: readonly DecisionEntry[];
}

interface DecisionsAnswer extends Withheld {
  readonly decisions: readonly DecisionEntry[];
  readonly total: number;
}

interface DecisionReposAnswer {
  readonly repoIds: readonly number[];
  readonly more: boolean;
}

interface InvolvedQuery {
  readonly q: string;
  readonly cursor: string | null;
  readonly limit: number;
}

interface InvolvedAnswer {
  readonly items: readonly (Involved & { readonly repoId: number })[];
  readonly next: string | null;
}

type MuteKind = "repo" | "thread" | "subject";

interface Mute {
  readonly kind: MuteKind;
  readonly label: string;
  /** The repository's id, the thread's id, or the subject's key. */
  readonly key: string;
  /**
   * What it holds back: the repository's id, or for a thread or subject the subject's key
   * (`<repoId>|<Type>|<id>`, as `Issue|12`), so a list can name it without another read.
   */
  readonly target: string;
  /** The repository it's in (a repository mute's own id); null for an account notice's subject, and in a list when its owner doesn't read it now. */
  readonly repoId: number | null;
  readonly until: number | null;
  readonly createdAt: number;
}

/** Quiet hours: no push between start and end (minutes after midnight) in the zone (IANA). */
interface Quiet {
  readonly start: number;
  readonly end: number;
  readonly zone: string;
}

/** A browser's PushSubscription. The endpoint is a credential: it's never answered back. */
interface Subscription {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

/** At most this many push devices per account (the gateway's cap). */
const MAX_DEVICES = 10;

/** 422 `full`: the sentence the PUT answers past MAX_DEVICES. */
const DEVICES_FULL_MESSAGE =
  "at most " +
  String(MAX_DEVICES) +
  " devices: remove one in Settings › Notifications first";

/**
 * 422 `push-service`: the sentence for a subscription whose endpoint isn't at a known push service.
 * The allowlist is the Inbox's own check, since the Inbox is what posts to the endpoint (an SSRF
 * guard): fcm.googleapis.com, *.push.services.mozilla.com, *.push.apple.com, *.notify.windows.com,
 * and the origins PUSH_ORIGINS names. Callers check only the subscription's shape.
 */
const PUSH_SERVICE_MESSAGE =
  "subscription must be a browser's PushSubscription (endpoint at a known push service, keys.p256dh, keys.auth)";

/**
 * `PUT /devices/:deviceId`. The caller picks the id (web: a hash of the endpoint, so one endpoint
 * is one device). A renewed subscription (the service worker's pushsubscriptionchange) names the
 * deviceId it replaces in `renews`, and keeps that device's name and quiet hours unless these give
 * new ones. 422 `full` past MAX_DEVICES, 422 `push-service` for an endpoint not allowed.
 */
interface DevicePut {
  readonly subscription: Subscription;
  /** Required unless `renews` is set. */
  readonly name: string | null;
  readonly quiet: Quiet | null;
  readonly renews: string | null;
}

/** `POST /devices/:deviceId/test`: what the push service answered the test push. */
interface DeviceTestAnswer {
  readonly result: "sent" | "gone" | "retry" | "refused";
}

/** `PATCH /devices/:deviceId`: rename, or set or clear quiet hours. */
interface DevicePatch {
  readonly name?: string | undefined;
  readonly quiet?: Quiet | null | undefined;
}

interface Device {
  readonly deviceId: string;
  readonly name: string;
  /** How it's reached: "webpush" today. */
  readonly channel: "webpush";
  /** The push service's host, for the reader ("Apple", "Google"); never the endpoint. */
  readonly pushService: string;
  readonly quiet: Quiet | null;
  readonly createdAt: number;
  /** When a push last reached it, or a test did. */
  readonly lastUsedAt: number | null;
}

/**
 * `POST /marks/:thing`: a read marker for something that isn't a thread (the home feed, a
 * project's record). Moves it to `at` unless it's already later (two tabs can't move it back);
 * `at: 0` only reads.
 */
interface MarkBody {
  readonly at: number;
}

interface MarkAnswer {
  /** Where the mark stood before this call; null if never set. */
  readonly previous: number | null;
}

interface ViewingBody {
  readonly threadId: number | null;
  readonly until: number;
}

/** One hour's counters (push-sql.ts Counter says each); `hour` is the hour's start. */
interface StatsHour {
  readonly hour: number;
  readonly delivered: number;
  readonly pushed: number;
  readonly pushes: number;
  readonly taken: number;
  readonly takes: number;
  readonly nil: number;
  readonly fold: number;
}

/** The wake queue's messages (auth consumes them; apps/auth's isWakeQueueMessage until lib holds it). */
type WakeMessage =
  | {
      readonly kind: "wake";
      readonly agentId: number;
      /** ≤ 100 ids. */
      readonly authors: readonly number[];
      /** What its first author wrote that waits (lib's Inbound.WakeMessage, as `asked` is). */
      readonly from?: Inbound.WakeFrom | undefined;
      /** The newest its owner, or someone in its chain, addressed to it. */
      readonly asked?: Inbound.WakeAsked | undefined;
      readonly reasons: readonly string[];
      readonly at: number;
    }
  | {
      /** It listens again after a wake or a gone; or nothing has listened for a while. */
      readonly kind: "took" | "gone";
      readonly agentId: number;
      readonly at: number;
    }
  /** Lines only others asked for wait: let in if a budget covers the agent. */
  | { readonly kind: "cover"; readonly agentId: number; readonly at: number };

/** What a client needs to call an Inbox (backend-client): the namespace, and the caller's seal for this call. */
interface InboxDomainAccess {
  /** The namespace binding, as far as the client uses it (env.InboxDomain satisfies it). */
  readonly InboxDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
}

/** A page by opaque cursor. */
interface PageQuery {
  readonly cursor: string | null;
  /** 1–100. */
  readonly limit: number;
  /** Items to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

interface DecisionsQuery extends PageQuery {
  /** Only these repositories; empty: all. */
  readonly repoIds: readonly number[];
}

/** A repository the principal watches, and since when: its copy of the Repo's row. */
interface RepoSubscription {
  readonly repoId: number;
  readonly at: number;
}

interface SubscriptionsAnswer {
  readonly subscriptions: readonly RepoSubscription[];
  readonly next: string | null;
}

interface WatchesAnswer {
  readonly watches: readonly Watch[];
  readonly next: string | null;
}

interface MutesAnswer {
  readonly mutes: readonly Mute[];
  readonly next: string | null;
}

interface MutePut {
  /** What's muted, in words: an issue's title, a repository's full name. */
  readonly label: string;
  readonly until: number | null;
}

interface DevicesAnswer {
  readonly devices: readonly Device[];
}

interface StatsAnswer {
  readonly hours: readonly StatsHour[];
}

/**
 * `POST /messages`: a message from the sender (the principal) to this Inbox's owner, delivered as a
 * Message thread. Mutes apply.
 */
interface MessageBody {
  readonly text: string;
  /** The repository it's about, if any. */
  readonly repoId: number | null;
}

interface MessageAnswer {
  readonly messageId: string;
  /** It may not be read right away: to an agent, from outside its tree. Absent otherwise. */
  readonly uncertain?: true;
  /** Who has it, where the recipient is a retired agent; absent when the recipient does. */
  readonly to?: StandIn;
  /** Sent while the sender's other acts are refused (held-ops.ts): what it can't do, and why. */
  readonly held?: Held;
}

/** The state an agent was in when a message went through for it anyway (githost#77). */
interface Held {
  readonly state: "suspended" | "grant-not-home" | "narrowed";
  /** Said of the agent, for whoever it wrote to: "it was suspended by mona at …". */
  readonly why: string;
}

/**
 * `GET /messages/:messageId`, asked by its sender, this Inbox's owner, or whoever answers for either:
 * when it was sent, and when it was read, which for an agent is when its session took it in
 * (ack_delivery). Null until then. Absent where a person read it and the message isn't from one of
 * their own agents: when a person reads is theirs.
 */
interface MessageState {
  readonly messageId: string;
  readonly sentAt: number;
  readonly readAt?: number | null;
}

/**
 * Who sends a message, as their credential says, and the program a person sent it through (lib's
 * viaOf), if any.
 */
type Sender = Pick<
  ClaimsPrincipal,
  "kind" | "id" | "login" | "owner" | "chain" | "session"
> & { readonly via?: string | undefined };

/** `POST /forwarded/deliveries`: what was addressed to a retired agent, for who stands in for it. */
interface ForwardedDeliveries {
  readonly deliveries: readonly Delivery[];
}

/** `POST /forwarded/message`: a message sent to `meantFor`, a retired agent. */
interface ForwardedMessage {
  readonly sender: Sender;
  readonly message: MessageBody;
  readonly meantFor: number;
  /** Its id, when it was already delivered to `meantFor`: heard once, however often it's sent. */
  readonly id: string | null;
}

/** `PUT /retired`. */
interface RetiredBody {
  readonly at: number;
}

export type {
  Wrote,
  WroteWhat,
  Referenced,
  Quiet,
  Subscription,
  MarkBody,
  MarkAnswer,
  MessageBody,
  Held,
  MessageAnswer,
  MessageState,
  Sender,
  ForwardedDeliveries,
  ForwardedMessage,
  RetiredBody,
  InboxDomainAccess as DomainAccess,
  PageQuery,
  DecisionsQuery,
  RepoSubscription,
  SubscriptionsAnswer,
  WatchesAnswer,
  MutesAnswer,
  MutePut,
  DevicesAnswer,
  DevicePatch,
  StatsAnswer,
  ThreadPlace,
  InboxRef as Ref,
  InboxVal as Val,
  RepoRef,
  ActorRef,
  Chain,
  Relation,
  SubjectType,
  Subject,
  ReachChoice,
  Reason,
  WatchMatch,
  SlotState,
  Change,
  NetChange,
  Involved,
  Delivery,
  Hidden,
  Thread,
  ThreadsQuery,
  ThreadsAnswer,
  CountAnswer,
  ReadBody,
  SubjectsReadBody,
  Taken,
  ChannelFrame,
  Scope,
  Withheld,
  TakeAnswer,
  AsleepBody,
  WatchCopy,
  WatchOnceCopy,
  DoneFacet,
  WatchCopyRef,
  Watch,
  DecisionEntry,
  FeedBody,
  DecisionsAnswer,
  DecisionReposAnswer,
  InvolvedQuery,
  InvolvedAnswer,
  MuteKind,
  Mute,
  DevicePut,
  DeviceTestAnswer,
  Device,
  ViewingBody,
  StatsHour,
  WakeMessage,
};
export {
  DEVICES_FULL_MESSAGE,
  MAX_DEVICES,
  PUSH_SERVICE_MESSAGE,
  inboxObjectName as objectName,
};

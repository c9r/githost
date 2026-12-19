// Ingest (design/tenant.md, "Ingest"): a batch of ≤ MAX_DELIVER_EVENTS from one stream, applied in
// order and once, in one transaction. Account's stream (auth → repo) and each Repo's stream (repo)
// deliver here with an ack in the answer: `acked` lets the sender prune, `resendFrom` says where to
// pick up after a gap. An event the Tenant can't apply (a contract bug between versions, or one
// that throws, such as a CHECK its row breaks) is rolled back alone, recorded in `refused` and acked
// past, and kept whole: `POST /ingest/replay` applies it again once a deploy has fixed the cause.
// An event that narrows someone's authority never leaves the old, wider authority standing: one that
// throws denies its agent (fails closed) or, where it can't, stalls the stream as before (AUTHORITY).
import type * as DefaultChecks from "../../default-checks/default-checks.ts";
import * as ReviewsOps from "../reviews/reviews-ops.ts";
import { failedCause, failedWhy } from "@githost/lib/failed-turn";
import { HttpError, errorText } from "@githost/lib/http-error";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit-acts.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as FactsOps from "../facts/facts-ops.ts";
import { ZERO_OID } from "../../refs/refs.ts";
import * as FeedSql from "../feed/feed-sql.ts";
import * as MadeOps from "../reach/made-ops.ts";
import { grantOf, stopOf } from "../reach/reach-grant.ts";
import * as ReachAskersOps from "../reach/reach-askers-ops.ts";
import * as ReachOps from "../reach/reach-ops.ts";
import * as Reach from "../reach/reach.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as TenantSql from "../tenant-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as UsageOps from "../usage/usage-ops.ts";
import { isAgentId } from "@githost/directory/read";
import { isAgentSize } from "@githost/lib/agent-size";
import { isIdleMinutes, isMachineState } from "@githost/lib/machine-state";
import { excerptIn } from "../../events/excerpt.ts";
import { withoutSentence } from "../../events/words.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as WaitingOps from "../waiting/waiting-ops.ts";
import type * as Directory from "../directory/directory.ts";
import * as Reviews from "../reviews/reviews.ts";
import type * as Usage from "../usage/usage.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import type * as Listing from "../listing/listing.ts";
import * as ListingFillOps from "../listing/listing-fill-ops.ts";
import * as ListingGoal from "../listing/listing-goal.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as RetiredSql from "../listing/retired-sql.ts";
import * as SpendOps from "../listing/spend-ops.ts";
import * as IngestSql from "./ingest-sql.ts";
import * as Ingest from "./ingest.ts";
import {
  MAX_DELIVER_EVENTS,
  SEARCH_TEXT,
  type AgentStopped,
  type DeliverAnswer,
  type StreamEvent,
  type StreamRef,
  type Subject,
} from "./ingest.ts";

// ---- reading a body ----

type Json = Readonly<Record<string, unknown>>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string";

/** A session moment's detail: a failed turn's as its cause (failed-turn.ts), whatever was sent. */
function detailOf(v: unknown, why: Ingest.SessionWhy | null): string | null {
  if (!isStr(v) || v.trim() === "") return null;
  return why === "turn" ? failedCause(v) : failedWhy(v);
}

/** A feed event's subject, or null where it's absent or malformed: the event stands without it. */
function parseSubject(v: unknown): Subject | null {
  if (typeof v !== "object" || v === null) return null;
  const kind: unknown = Reflect.get(v, "kind");
  const id: unknown = Reflect.get(v, "id");
  return isStr(kind) && isStr(id) ? { kind, id } : null;
}
const isIntOrNull = (v: unknown): v is number | null => v === null || isInt(v);
/** A row's last push: null, or the ref and who pushed it. */
const isLastPush = (v: unknown): v is Directory.LastPush | null =>
  v === null || (isObject(v) && isStr(v.ref) && isIntOrNull(v.accountId));
const isIds = (v: unknown): v is readonly number[] =>
  Array.isArray(v) && v.every(isInt);
const isVisibility = (v: unknown): v is Directory.Visibility =>
  v === "public" || v === "private" || v === "internal";
const isAccountKind = (v: unknown): v is Directory.AccountKind =>
  v === "User" || v === "Organization" || v === "Bot";

function parseStream(v: unknown): StreamRef | null {
  if (!isObject(v) || !isInt(v.id)) return null;
  if (v.kind !== "repo" && v.kind !== "account") return null;
  if (v.epoch === undefined) return { kind: v.kind, id: v.id };
  if (!isInt(v.epoch) || v.epoch < 0) return null;
  return { kind: v.kind, id: v.id, epoch: v.epoch };
}

function parseLimits(v: unknown): Usage.Limits | null {
  if (!isObject(v) || !isStr(v.plan)) return null;
  if (v.unlimited === true) return { unlimited: true, plan: v.plan };
  if (
    v.unlimited !== false ||
    typeof v.grace !== "number" ||
    !isInt(v.storageBytes) ||
    !isInt(v.repoCount) ||
    !isInt(v.ciSeconds) ||
    !isStr(v.label) ||
    !isStr(v.account) ||
    !isStr(v.page)
  )
    return null;
  return {
    unlimited: false,
    plan: v.plan,
    label: v.label,
    account: v.account,
    page: v.page,
    grace: v.grace,
    storageBytes: v.storageBytes,
    repoCount: v.repoCount,
    ciSeconds: v.ciSeconds,
  };
}

function parseReview(v: unknown): Reviews.Entry | null {
  if (
    !isObject(v) ||
    !isInt(v.repoId) ||
    !isInt(v.number) ||
    (v.kind !== "issue" && v.kind !== "pull") ||
    (v.state !== "open" && v.state !== "closed" && v.state !== "merged") ||
    !isStr(v.title) ||
    !isInt(v.authorId) ||
    !isIds(v.involved) ||
    !isIds(v.assignees) ||
    !isIds(v.requested) ||
    !isIds(v.labelIds) ||
    v.labelIds.length > Reviews.MAX_LABELS ||
    !isIntOrNull(v.parent) ||
    !isIntOrNull(v.typeId) ||
    !isInt(v.createdAt) ||
    !isInt(v.updatedAt) ||
    !isIntOrNull(v.closedAt) ||
    !isIntOrNull(v.mergedAt)
  )
    return null;
  const queue = v.kind === "pull" ? queueOf(v.queue) : null;
  if (queue === undefined) return null;
  // `comments` and `pull` came later: an entry sent without them is still one.
  const pull = v.kind === "pull" ? ReviewsOps.parsePull(v.pull) : null;
  return {
    repoId: v.repoId,
    number: v.number,
    kind: v.kind,
    state: v.state,
    title: v.title,
    authorId: v.authorId,
    involved: v.involved,
    assignees: v.assignees,
    requested: v.requested,
    labelIds: v.labelIds,
    parent: v.parent,
    typeId: v.typeId,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    closedAt: v.closedAt,
    mergedAt: v.mergedAt,
    comments: isInt(v.comments) ? v.comments : 0,
    pull,
    queue,
  };
}

/** A pull's queue entry, or null for none; undefined when it doesn't read. */
function queueOf(v: unknown): Reviews.Queue | null | undefined {
  if (v === null) return null;
  return isObject(v) &&
    isStr(v.base) &&
    isInt(v.seq) &&
    (v.state === "queued" ||
      v.state === "building" ||
      v.state === "landing" ||
      v.state === "failed") &&
    isInt(v.enqueuedAt)
    ? { base: v.base, seq: v.seq, state: v.state, enqueuedAt: v.enqueuedAt }
    : undefined;
}

/** A cause's and an about id's longest. */
const MAX_STOPPED = 100;

/** What stopped an agent, or null for nothing; undefined when it doesn't read. */
function stoppedOf(v: unknown): AgentStopped | null | undefined {
  if (v === null) return null;
  if (!isObject(v) || !isObject(v.about)) return undefined;
  const { kind, id } = v.about;
  const isShort = (s: unknown): s is string =>
    isStr(s) && s !== "" && s.length <= MAX_STOPPED;
  return isShort(v.cause) &&
    (kind === "account" || kind === "runner") &&
    isShort(id) &&
    isInt(v.since) &&
    isIntOrNull(v.until)
    ? {
        cause: v.cause,
        about: { kind, id },
        since: v.since,
        until: v.until,
      }
    : undefined;
}

/** A repository's label: a name, six hex digits of color, and whether it's deleted. */
function labelOf(v: unknown): Reviews.Label | null {
  return isObject(v) &&
    isInt(v.labelId) &&
    isStr(v.name) &&
    v.name !== "" &&
    isStr(v.color) &&
    /^[0-9a-f]{6}$/.test(v.color) &&
    typeof v.deleted === "boolean"
    ? {
        labelId: v.labelId,
        name: v.name,
        color: v.color,
        deleted: v.deleted,
      }
    : null;
}

const BRANCH_STATES = ["passing", "failing", "none"] as const;
const NEWER = ["checking", "unchecked"] as const;

/** Whether a default branch passes, as repo/checks carries it. */
function checksOf(v: unknown): DefaultChecks.Val | null {
  if (!isObject(v)) return null;
  const state = BRANCH_STATES.find((s) => s === v.state);
  const newer = v.newer === null ? null : NEWER.find((n) => n === v.newer);
  const check = v.check === null ? null : checkOf(v.check);
  const on = v.on === null ? null : onOf(v.on);
  return state !== undefined &&
    newer !== undefined &&
    check !== undefined &&
    on !== undefined &&
    isIntOrNull(v.since) &&
    (v.commit === null || isStr(v.commit))
    ? { state, since: v.since, commit: v.commit, check, newer, on }
    : null;
}

function checkOf(v: unknown): DefaultChecks.Check | undefined {
  return isObject(v) &&
    isStr(v.name) &&
    (v.url === null || isStr(v.url)) &&
    isIntOrNull(v.run)
    ? { name: v.name, url: v.url, run: v.run }
    : undefined;
}

function onOf(v: unknown): DefaultChecks.On | undefined {
  return isObject(v) &&
    isInt(v.number) &&
    isStr(v.title) &&
    typeof v.isPull === "boolean"
    ? { number: v.number, title: v.title, isPull: v.isPull }
    : undefined;
}

/** Who a review/upsert adds: its mentions, at most the Repo's 50 a text, and a comment's author. */
function addedOf(v: unknown): Reviews.PeopleAdded | null {
  return isObject(v) &&
    isIds(v.mentioned) &&
    v.mentioned.length <= MAX_ADDED_MENTIONS &&
    isIntOrNull(v.commenter)
    ? { mentioned: v.mentioned, commenter: v.commenter }
    : null;
}

/** The most mentions one event adds: the Repo's 50 a text (issues-parse.ts MENTIONS_MAX). */
const MAX_ADDED_MENTIONS = 50;

/** A run's compact states (auth's Session.Compact). */
const RUN_STATES: readonly Listing.RunState[] = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
  "unheard",
  "none",
];
/** The longest goal a run fact carries: a repository's full name and an issue file's path. */
const MAX_GOAL = 1024;
/** The longest model id or effort a model fact carries, and the most models its cap names. */
const MAX_MODEL = 128;
const MAX_MODELS = 64;

function isModelOrNull(v: unknown): v is string | null {
  return v === null || (isStr(v) && v !== "" && v.length <= MAX_MODEL);
}

/** One event, or null when it isn't one this version knows how to apply. */
function parseEvent(v: unknown): StreamEvent | null {
  if (!isObject(v) || !isInt(v.seq) || !isInt(v.at) || !isStr(v.type))
    return null;
  const base = { seq: v.seq, at: v.at };
  switch (v.type) {
    case "account/created":
      return isInt(v.accountId) &&
        isStr(v.login) &&
        isAccountKind(v.kind) &&
        isIntOrNull(v.ownerId) &&
        isStr(v.name)
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            login: v.login,
            kind: v.kind,
            ownerId: v.ownerId,
            name: v.name,
          }
        : null;
    case "account/renamed":
      return isInt(v.accountId) && isStr(v.login)
        ? { ...base, type: v.type, accountId: v.accountId, login: v.login }
        : null;
    case "account/profile":
      return isInt(v.accountId) && isStr(v.name)
        ? { ...base, type: v.type, accountId: v.accountId, name: v.name }
        : null;
    case "account/deleted":
    case "account/revoked":
    case "account/retired":
      return isInt(v.accountId)
        ? { ...base, type: v.type, accountId: v.accountId }
        : null;
    case "account/session": {
      const moment = Ingest.SESSION_MOMENTS.find((m) => m === v.moment);
      const why =
        v.why === null ? null : Ingest.SESSION_WHYS.find((w) => w === v.why);
      return isInt(v.accountId) &&
        isStr(v.session) &&
        v.session !== "" &&
        moment !== undefined &&
        why !== undefined &&
        (moment === "waiting" ? isInt(v.until) : v.until === null) &&
        (v.detail === null ||
          (isStr(v.detail) && v.detail.length <= Ingest.MAX_SESSION_DETAIL))
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            session: v.session,
            moment,
            why,
            until: moment === "waiting" && isInt(v.until) ? v.until : null,
            detail: detailOf(v.detail, why),
            // Absent from a moment its Account wrote before it said who.
            by: moment === "ended" && isInt(v.by) ? v.by : null,
          }
        : null;
    }
    case "account/run": {
      const state = RUN_STATES.find((r) => r === v.state);
      // Absent from a run its Account wrote before it said what stopped it.
      const stopped = stoppedOf(v.stopped ?? null);
      return isInt(v.accountId) &&
        stopped !== undefined &&
        state !== undefined &&
        isIntOrNull(v.since) &&
        (v.session === null || (isStr(v.session) && v.session !== "")) &&
        (v.goal === null || (isStr(v.goal) && v.goal.length <= MAX_GOAL))
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            state,
            since: v.since,
            session: v.session,
            goal: v.goal,
            stopped,
          }
        : null;
    }
    case "account/spend":
      return isInt(v.accountId) &&
        isInt(v.spent) &&
        v.spent >= 0 &&
        isIntOrNull(v.budget) &&
        isInt(v.allotted) &&
        v.allotted >= 0 &&
        isIntOrNull(v.exhaustedAt) &&
        // Absent from a spend its Account told before it kept its own.
        (v.own === undefined || (isInt(v.own) && v.own >= 0)) &&
        (v.ownSince === undefined || isIntOrNull(v.ownSince))
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            spent: v.spent,
            budget: v.budget,
            allotted: v.allotted,
            exhaustedAt: v.exhaustedAt,
            own: v.own ?? null,
            ownSince: v.ownSince ?? null,
          }
        : null;
    case "account/machine": {
      const m: unknown = v.machine;
      if (!isInt(v.accountId)) return null;
      if (m === null)
        return { ...base, type: v.type, accountId: v.accountId, machine: null };
      if (typeof m !== "object") return null;
      const size: unknown = Reflect.get(m, "size");
      const state: unknown = Reflect.get(m, "state");
      const since: unknown = Reflect.get(m, "since");
      const idle: unknown = Reflect.get(m, "idleMinutes");
      const repoId: unknown = Reflect.get(m, "repoId");
      const loginOf: unknown = Reflect.get(m, "loginOf");
      return isAgentSize(size) &&
        (state === null || isMachineState(state)) &&
        isIntOrNull(since) &&
        (idle === null || isIdleMinutes(idle)) &&
        isIntOrNull(repoId) &&
        isIntOrNull(loginOf)
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            machine: { size, state, since, idleMinutes: idle, repoId, loginOf },
          }
        : null;
    }
    case "account/model": {
      const allowed = v.modelsAllowed;
      const models = Array.isArray(allowed)
        ? allowed.filter((m): m is string => m !== null && isModelOrNull(m))
        : null;
      return isInt(v.accountId) &&
        isModelOrNull(v.model) &&
        isModelOrNull(v.effort) &&
        isModelOrNull(v.effortMax) &&
        (allowed === null ||
          (Array.isArray(allowed) &&
            allowed.length <= MAX_MODELS &&
            models?.length === allowed.length))
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            model: v.model,
            effort: v.effort,
            modelsAllowed: models,
            effortMax: v.effortMax,
          }
        : null;
    }
    case "account/goal": {
      const state = ListingGoal.STATES.find((g) => g === v.state);
      const claim = v.claim === null ? null : ListingGoal.claimOf(v.claim);
      const lastCall =
        v.lastCall === null ? null : ListingGoal.callOf(v.lastCall);
      return isInt(v.accountId) &&
        state !== undefined &&
        isStr(v.sentence) &&
        v.sentence.length <= ListingGoal.MAX_WORDS &&
        isInt(v.setBy) &&
        isInt(v.setAt) &&
        claim !== undefined &&
        lastCall !== undefined
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            state,
            sentence: v.sentence,
            setBy: v.setBy,
            setAt: v.setAt,
            claim,
            lastCall,
            // A fact told before facts carried it has none.
            version: isInt(v.version) ? v.version : null,
          }
        : null;
    }
    case "account/plan": {
      const limits = parseLimits(v.limits);
      return isInt(v.accountId) && limits !== null
        ? { ...base, type: v.type, accountId: v.accountId, limits }
        : null;
    }
    case "account/caps":
      return isInt(v.accountId) && isInt(v.repositories) && v.repositories > 0
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            repositories: v.repositories,
          }
        : null;
    case "account/chain": {
      const ids = Array.isArray(v.chain) ? v.chain.filter(isInt) : [];
      return isInt(v.accountId)
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            chain:
              Array.isArray(v.chain) &&
              ids.length === v.chain.length &&
              ids.length <= Reach.MAX_CHAIN
                ? ids
                : "unreadable",
          }
        : null;
    }
    case "account/grant": {
      const grant = grantOf(v.grant);
      const stopped = stopOf(v.stopped);
      return isInt(v.accountId) && isInt(v.version) && v.version >= 0
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            version: v.version,
            grant:
              grant === undefined || stopped === undefined
                ? "unreadable"
                : grant,
            stopped: stopped ?? null,
          }
        : null;
    }
    case "repo/created":
      return isInt(v.repoId) &&
        isStr(v.name) &&
        isInt(v.ownerId) &&
        isVisibility(v.visibility)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            name: v.name,
            ownerId: v.ownerId,
            visibility: v.visibility,
            createdAt: isInt(v.createdAt) ? v.createdAt : undefined,
          }
        : null;
    case "repo/made":
      return isInt(v.repoId) &&
        isIds(v.makers) &&
        v.makers.length <= 1 + Reach.MAX_CHAIN
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            makers: v.makers,
            cause: Audit.parseCause(v.cause),
          }
        : null;
    case "repo/renamed":
      return isInt(v.repoId) && isStr(v.name)
        ? { ...base, type: v.type, repoId: v.repoId, name: v.name }
        : null;
    case "repo/visibility":
      return isInt(v.repoId) && isVisibility(v.visibility)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            visibility: v.visibility,
          }
        : null;
    case "repo/facts":
      return isInt(v.repoId) &&
        (v.description === null || isStr(v.description)) &&
        (v.defaultBranch === null || isStr(v.defaultBranch)) &&
        isIntOrNull(v.parentId) &&
        isInt(v.updatedAt) &&
        isIntOrNull(v.pushedAt) &&
        isLastPush(v.lastPush) &&
        isInt(v.refs) &&
        isInt(v.openPulls) &&
        (v.archived === undefined || typeof v.archived === "boolean") &&
        (v.publicStatuses === undefined ||
          typeof v.publicStatuses === "boolean")
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            description: v.description,
            defaultBranch: v.defaultBranch,
            parentId: v.parentId,
            updatedAt: v.updatedAt,
            pushedAt: v.pushedAt,
            lastPush: v.lastPush,
            refs: v.refs,
            openPulls: v.openPulls,
            ...(v.archived === undefined ? {} : { archived: v.archived }),
            ...(v.publicStatuses === undefined
              ? {}
              : { publicStatuses: v.publicStatuses }),
          }
        : null;
    case "repo/checks": {
      const checks = checksOf(v.checks);
      return isInt(v.repoId) && checks !== null
        ? { ...base, type: v.type, repoId: v.repoId, checks }
        : null;
    }
    case "repo/label": {
      const label = labelOf(v.label);
      return isInt(v.repoId) && label !== null
        ? { ...base, type: v.type, repoId: v.repoId, label }
        : null;
    }
    case "repo/removed":
      return isInt(v.repoId)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            why:
              v.why === "repository-transferred" ? v.why : "repository-purged",
            cause: Audit.parseCause(v.cause),
          }
        : null;
    case "repo/deleted":
    case "repo/tags-replaced":
      return isInt(v.repoId)
        ? { ...base, type: v.type, repoId: v.repoId }
        : null;
    case "feed/event":
      return isInt(v.repoId) &&
        isIntOrNull(v.actorId) &&
        isIntOrNull(v.actorHome) &&
        isStr(v.kind) &&
        isObject(v.payload) &&
        isIds(v.involved)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            actorId: v.actorId,
            actorHome: v.actorHome,
            kind: v.kind,
            payload: withoutSentence(v.payload),
            involved: v.involved,
            subject: parseSubject(v.subject),
            title: isStr(v.title) ? v.title : null,
          }
        : null;
    case "feed/reworded": {
      const subject = parseSubject(v.subject);
      const excerpt = excerptIn(v.excerpt);
      return isInt(v.repoId) &&
        isInt(v.authorId) &&
        isIntOrNull(v.authorHome) &&
        subject !== null &&
        excerpt !== null
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            subject,
            authorId: v.authorId,
            authorHome: v.authorHome,
            excerpt,
          }
        : null;
    }
    case "review/upsert": {
      const entry = parseReview(v.entry);
      const added = addedOf(v.added);
      if (entry === null || added === null) return null;
      // Bounded here too: what a sender sends is never more than the index keeps.
      return isStr(v.text)
        ? {
            ...base,
            type: v.type,
            entry,
            added,
            text: v.text.slice(0, SEARCH_TEXT),
          }
        : { ...base, type: v.type, entry, added };
    }
    case "review/removed":
      return isInt(v.repoId) && isInt(v.number)
        ? { ...base, type: v.type, repoId: v.repoId, number: v.number }
        : null;
    default:
      return null;
  }
}

/** The body's stream and each event's seq and payload (null: not one this version applies). */
interface ParsedBatch {
  readonly stream: StreamRef;
  readonly events: readonly {
    readonly seq: number;
    readonly event: StreamEvent | null;
    /** As it arrived, kept when it's rejected. */
    readonly raw: unknown;
  }[];
}

function parseDeliver(body: unknown): ParsedBatch {
  const contract = (message: string): never => {
    throw new HttpError({ status: 400, type: "contract", message });
  };
  if (!isObject(body)) return contract("Body is not an object");
  const stream = parseStream(body.stream);
  if (stream === null) return contract("stream must be {kind, id}");
  if (!Array.isArray(body.events)) return contract("events must be a list");
  if (body.events.length > MAX_DELIVER_EVENTS)
    throw new HttpError({
      status: 413,
      type: "too-many-events",
      message: "At most " + String(MAX_DELIVER_EVENTS) + " events a batch",
    });
  const events = body.events.map((e: unknown) => {
    const seq =
      isObject(e) && isInt(e.seq) ? e.seq : contract("Every event needs a seq");
    return { seq, event: parseEvent(e), raw: e };
  });
  for (let i = 1; i < events.length; i++)
    if (events[i]?.seq !== (events[i - 1]?.seq ?? 0) + 1)
      contract("Events must be in seq order and contiguous");
  return { stream, events };
}

// ---- applying ----

/** No permission on no repository. */
function allowsNothing(grant: Reach.AgentGrant): boolean {
  return (
    Object.keys(grant.scopes).length === 0 &&
    grant.repos !== "all" &&
    grant.repos.length === 0
  );
}

/** Apply one event that belongs to `stream`; false when this Tenant can't (it's then refused). */
function applyEvent(
  context: Tenant.Context,
  stream: StreamRef,
  e: StreamEvent,
): boolean {
  const sql = context.sql;
  switch (e.type) {
    case "account/created":
    case "account/renamed":
    case "account/profile":
    case "account/deleted":
    case "account/plan":
    case "account/caps":
    case "account/revoked":
    case "account/retired":
    case "account/grant":
    case "account/chain":
    case "account/session":
    case "account/run":
    case "account/spend":
    case "account/model":
    case "account/goal":
    case "account/machine":
      if (stream.kind !== "account" || stream.id !== e.accountId) return false;
      break;
    case "repo/created":
    case "repo/made":
    case "repo/renamed":
    case "repo/visibility":
    case "repo/facts":
    case "repo/checks":
    case "repo/label":
    case "repo/deleted":
    case "repo/removed":
    case "repo/tags-replaced":
    case "feed/event":
    case "feed/reworded":
    case "review/removed":
      if (stream.kind !== "repo" || stream.id !== e.repoId) return false;
      break;
    case "review/upsert":
      if (stream.kind !== "repo" || stream.id !== e.entry.repoId) return false;
      break;
  }
  const owner = context.entity.tenantId;
  if (stream.kind === "account") ListingFillOps.before(context, stream.id);
  switch (e.type) {
    case "account/created":
      DirectorySql.putAccount(sql, {
        accountId: e.accountId,
        login: e.login,
        kind: e.kind,
        name: e.name,
        ownerId: e.ownerId,
      });
      // The owner's listing: one row for each agent this Tenant is home to.
      if (e.kind === "Bot" && e.ownerId === owner)
        ListingSql.insert(sql, owner, {
          accountId: e.accountId,
          login: e.login,
          name: e.name,
          at: e.at,
        });
      return true;
    case "account/renamed":
      DirectorySql.renameAccount(sql, e.accountId, e.login);
      ListingSql.setNames(sql, e.accountId, { login: e.login });
      return true;
    case "account/profile":
      DirectorySql.setAccountName(sql, e.accountId, e.name);
      ListingSql.setNames(sql, e.accountId, { name: e.name });
      return true;
    case "account/run":
      ListingSql.setRun(
        sql,
        e.accountId,
        { state: e.state, since: e.since, session: e.session },
        e.goal,
        e.stopped,
        e.at,
      );
      return true;
    case "account/spend":
      if (
        ListingSql.setSpend(
          sql,
          e.accountId,
          {
            spent: e.spent,
            budget: e.budget,
            allotted: e.allotted,
            exhaustedAt: e.exhaustedAt,
            own: e.own ?? null,
            ownSince: e.ownSince ?? null,
          },
          e.at,
        )
      )
        SpendOps.heard(context, Date.now());
      return true;
    case "account/model":
      ListingSql.setChoice(
        sql,
        e.accountId,
        {
          model: e.model,
          effort: e.effort,
          modelsAllowed: e.modelsAllowed,
          effortMax: e.effortMax,
        },
        e.at,
      );
      return true;
    case "account/goal":
      ListingSql.setGoal(
        sql,
        e.accountId,
        {
          state: e.state,
          sentence: e.sentence,
          setBy: e.setBy,
          setAt: e.setAt,
          claim: e.claim,
          lastCall: e.lastCall,
          version: e.version,
        },
        e.at,
      );
      return true;
    case "account/machine":
      ListingSql.setMachine(sql, e.accountId, e.machine, e.at);
      return true;
    case "account/deleted":
      ListingSql.remove(sql, e.accountId);
      RetiredSql.remove(sql, e.accountId);
      DirectorySql.removeAccount(sql, e.accountId);
      ReachSql.deleteAgentKeys(sql, e.accountId);
      // The audit log keeps the id, and no longer says whose it was.
      AuditSql.removeNames(
        sql,
        "account",
        e.accountId,
        "account-deleted",
        Date.now(),
      );
      MadeOps.gone(context, e.accountId);
      return true;
    case "account/plan":
      // The payer's limits: only this Tenant's own account pays here.
      if (e.accountId !== context.entity.tenantId) return false;
      UsageOps.setLimits(sql, e.limits);
      return true;
    case "account/caps":
      // Only this Tenant's own account owns its repositories here.
      if (e.accountId !== context.entity.tenantId) return false;
      UsageOps.setRepositoryCap(sql, e.repositories);
      return true;
    case "account/revoked":
      ReachOps.revoked(context, e.accountId);
      ListingSql.setRevoked(sql, e.accountId, e.at);
      return true;
    case "account/retired":
      ListingSql.remove(sql, e.accountId);
      // For good: the lists of agents at work leave it out, and so do the organization's members and
      // teams.
      DirectorySql.retireAccount(sql, e.accountId, e.at);
      // What it last said stays in its team's list, marked retired.
      RetiredSql.place(sql, e.accountId);
      if (
        AuditActs.following(context, e.at, "retired", () =>
          ReachSql.removeMember(sql, e.accountId),
        ) !== undefined
      )
        ReachAskersOps.changed(context);
      // It stays retired: no key reaches it again, so it holds nobody above it to the rule on replacing
      // tokens. A revoked agent can be restored, and keeps its rows.
      ReachSql.deleteAgentKeys(sql, e.accountId);
      // A repository's collaborators stop listing it as its maker's.
      MadeOps.gone(context, e.accountId);
      ReachOps.retired(context, e.accountId, Date.now());
      // And every other organization's that counts it as a member.
      ViewsOps.retired(context, e.accountId, Date.now());
      return true;
    case "account/session":
      TimelineSql.insertSession(sql, e);
      return true;
    case "account/chain":
      // An unreadable chain is kept as none: only the agent and the home's owners read its pages.
      DirectorySql.setChain(
        sql,
        e.accountId,
        e.chain === "unreadable" ? null : e.chain,
        e.at,
        !TimelineSql.spokeBefore(sql, e.accountId, e.at),
      );
      if (e.chain !== "unreadable")
        ListingSql.setChain(sql, owner, e.accountId, e.chain);
      MadeOps.chained(
        context,
        e.accountId,
        e.chain === "unreadable" ? null : e.chain,
      );
      return e.chain !== "unreadable";
    case "account/grant":
      ReachOps.putGrant(context, e.accountId, e, Date.now());
      ListingSql.setStop(
        sql,
        e.accountId,
        e.stopped === null
          ? null
          : { at: e.stopped.at, by: e.stopped.by, why: e.stopped.why ?? "" },
        e.at,
      );
      // auth tells a revoked agent's home a grant that allows nothing (agents-ops.ts homeGrant), and
      // its own again on a restore. One its owner left with nothing can't work either.
      if (e.grant !== "unreadable") {
        const revokedAt =
          e.grant !== null && allowsNothing(e.grant) ? e.at : null;
        DirectorySql.setRevoked(sql, e.accountId, revokedAt);
        ListingSql.setRevoked(sql, e.accountId, revokedAt);
      }
      // An unreadable one is logged as refused, saying what it does to the agent: until its grant
      // is saved again, it's refused everything (no-grant), and only this log says why.
      if (e.grant === "unreadable")
        console.error(
          "tenant t" +
            String(context.entity.tenantId) +
            ": agent " +
            String(e.accountId) +
            "'s grant version " +
            String(e.version) +
            " is unreadable (off its shape or past a cap), so the agent is refused (no-grant) until its owner saves its grant again",
        );
      return e.grant !== "unreadable";
    case "repo/created":
      DirectorySql.putRepo(sql, {
        repoId: e.repoId,
        name: e.name,
        ownerId: e.ownerId,
        visibility: e.visibility,
        createdAt: e.createdAt ?? e.at,
      });
      return true;
    case "repo/made":
      ReachOps.made(context, e.repoId, e.makers, e.cause, Date.now());
      return true;
    case "repo/renamed":
      DirectorySql.renameRepo(sql, e.repoId, e.name);
      return true;
    case "repo/visibility":
      DirectorySql.setVisibility(sql, e.repoId, e.visibility);
      TenantSql.bumpEpoch(sql);
      // Each direct grantee's home lists the grant by whether it's public: tell them again.
      ViewsOps.visibilityChanged(context, e.repoId, Date.now());
      return true;
    case "repo/facts":
      // A repository not listed here (deleted, in its window) takes none: its restore sends them.
      DirectorySql.setFacts(sql, {
        repoId: e.repoId,
        description: e.description,
        defaultBranch: e.defaultBranch,
        parentId: e.parentId,
        updatedAt: e.updatedAt,
        pushedAt: e.pushedAt ?? 0,
        lastPushRef: e.lastPush?.ref ?? null,
        lastPushId: e.lastPush?.accountId ?? null,
        refs: e.refs,
        openPulls: e.openPulls,
        archived: e.archived ?? null,
        publicStatuses: e.publicStatuses ?? null,
      });
      return true;
    case "repo/checks":
      // As with facts: a repository not listed here takes none, and its restore sends them.
      DirectorySql.setChecks(sql, e.repoId, e.checks);
      return true;
    case "repo/label":
      ReviewsSql.putLabel(sql, e.repoId, e.label);
      return true;
    case "repo/deleted":
      // Only the listing row: what a restore needs stays (ingest.ts RepoDeletedEvent).
      DirectorySql.unlistRepo(sql, e.repoId);
      TenantSql.bumpEpoch(sql);
      return true;
    case "repo/removed":
      AuditActs.following(
        context,
        Date.now(),
        e.why,
        () =>
          ViewsOps.repoGone(context, e.repoId, Date.now(), () =>
            DirectorySql.removeRepo(sql, e.repoId),
          ),
        e.cause,
      );
      FeedSql.removeRepoEvents(sql, e.repoId);
      ReviewsSql.removeRepoReviews(sql, e.repoId);
      WaitingOps.closed(context, e.repoId, null);
      TenantSql.bumpEpoch(sql);
      return true;
    case "repo/tags-replaced":
      FeedSql.markReplaced(
        sql,
        e.repoId,
        FeedSql.ALL_TAGS,
        FeedSql.selectHead(sql).seq,
      );
      // The feed's head doesn't move, so a page read before this mustn't answer for one after it.
      TenantSql.bumpEpoch(sql);
      return true;
    case "feed/event": {
      const seq = FeedSql.insertEvent(sql, e);
      const { ref } = e.payload;
      if (
        e.kind === "refs.pushed" &&
        typeof ref === "string" &&
        e.payload["old"] !== ZERO_OID &&
        // As the repository keeps a tip (RefsSql.keeps): `forced` unknown counts as forced.
        (e.payload["forced"] !== false || e.payload["new"] === ZERO_OID)
      )
        FeedSql.markReplaced(sql, e.repoId, ref, seq);
      WaitingOps.wrote(context, e);
      const now = Date.now();
      RetentionOps.written(context, now);
      // An agent's act: its home keeps a copy for its activity, wherever it acted.
      if (e.actorId !== null && e.actorHome !== null && isAgentId(e.actorId))
        ViewsOps.acted(
          context,
          e.actorHome,
          e.actorId,
          {
            seq,
            at: e.at,
            repoId: e.repoId,
            actorId: e.actorId,
            kind: e.kind,
            payload: e.payload,
            subject: e.subject,
            title: e.title,
          },
          now,
        );
      return true;
    }
    case "feed/reworded":
      FeedSql.reword(sql, e.repoId, e.subject, e.excerpt);
      if (e.authorHome !== null && isAgentId(e.authorId))
        ViewsOps.reworded(
          context,
          e.authorHome,
          {
            accountId: e.authorId,
            repoId: e.repoId,
            subject: e.subject,
            excerpt: e.excerpt,
          },
          Date.now(),
        );
      return true;
    case "review/upsert":
      ReviewsSql.upsertReview(sql, e.entry, e.text ?? "", e.at);
      ReviewsSql.addedPeople(sql, e.entry.repoId, e.entry.number, e.added);
      if (e.entry.state !== "open")
        WaitingOps.closed(context, e.entry.repoId, e.entry.number);
      RetentionOps.written(context, Date.now());
      return true;
    case "review/removed":
      ReviewsSql.removeReview(sql, e.repoId, e.number);
      WaitingOps.closed(context, e.repoId, e.number);
      return true;
  }
}

/** How applying one event went: applied, or why not and, when it threw, what it threw. */
type Applied =
  | { readonly applied: true }
  | {
      readonly applied: false;
      readonly why: string;
      readonly thrown?: unknown;
    };

/**
 * Apply one event in a savepoint of its own (nested transactions are savepoints). One that throws
 * (a CHECK its row breaks, a bug) is rolled back alone, so the events behind it can go on. Thrown out
 * of the batch, one such event stalled its whole stream, an agent's grant changes with it, until
 * someone found it (githost/lead's, 2026-12-17: a session's `remote-control` moment a CHECK refused
 * held its stream half an hour).
 */
function applied(context: Tenant.Context, apply: () => boolean): Applied {
  try {
    return context.storage.transactionSync(apply)
      ? { applied: true }
      : { applied: false, why: "not for this Tenant" };
  } catch (error) {
    return { applied: false, why: errorText(error), thrown: error };
  }
}

/**
 * The events that narrow someone's authority, and what one that throws does instead of being
 * refused and acked past, which would leave the old, wider authority standing, silently:
 * - `deny`: an agent's grant, revoke, retire or delete. The agent is denied here (its grant reads as
 *   none, so every Domain refuses it no-grant) until a grant applies again: its next one, or this
 *   event replayed. Only an agent has a grant here; a person's event stalls.
 * - `stall`: the batch fails and its sender retries it, as every throw did before: a repository cap
 *   an administrator lowered, an agent's chain
 *   (who reads and steers it), a repository made private, deleted or removed. Loud, and nothing
 *   narrower to fall back to here.
 */
const AUTHORITY: Readonly<
  Partial<Record<StreamEvent["type"], "deny" | "stall">>
> = {
  "account/grant": "deny",
  "account/revoked": "deny",
  "account/retired": "deny",
  "account/deleted": "deny",
  "account/caps": "stall",
  "account/chain": "stall",
  "repo/visibility": "stall",
  "repo/deleted": "stall",
  "repo/removed": "stall",
};

/**
 * Deny an agent here: its grant row keeps its version and reads as no grant (ReachOps.putGrant's
 * unreadable grant), and the repositories that hold its grant forget it. A grant at that version or
 * newer replaces it. False when it has no grant here, so it's denied already (no-grant).
 */
function deny(context: Tenant.Context, accountId: number): boolean {
  const held = ReachSql.selectGrant(context.sql, accountId);
  if (held === undefined) return false;
  ReachSql.putGrant(context.sql, accountId, {
    version: held.version,
    limits: JSON.stringify("unreadable"),
    given: null,
    stopped: held.stopped,
    stoppedBy: held.stoppedBy,
    resumedAt: held.resumedAt,
    endedAt: held.endedAt,
  });
  ReachAskersOps.changed(context);
  return true;
}

/**
 * An authority event that threw: deny its agent and say so, or throw it on, stalling the batch.
 * Whichever it is, the old, wider authority doesn't stand.
 */
function failClosed(
  context: Tenant.Context,
  event: StreamEvent,
  thrown: unknown,
): string {
  const how = AUTHORITY[event.type];
  if (
    how === "deny" &&
    "accountId" in event &&
    isAgentId(event.accountId) &&
    applied(context, () => {
      deny(context, event.accountId);
      return true;
    }).applied
  )
    return "agent " + String(event.accountId) + " denied until it applies";
  throw thrown;
}

/**
 * `POST /replication/deliver`: apply the batch in one transaction. Events at or before the last
 * ack are acked again (a resend); a batch that starts past the next seq is answered `resendFrom`
 * and nothing is applied.
 */
function deliver(context: Tenant.Context, body: unknown): DeliverAnswer {
  const batch = parseDeliver(body);
  try {
    return applyBatch(context, batch);
  } catch (error) {
    // The whole batch failed: its sender retries it, so say here what it met, in words a log keeps.
    console.error(
      "stream: delivery failed at tenant t" +
        String(context.entity.tenantId) +
        " from " +
        batch.stream.kind +
        " " +
        String(batch.stream.id) +
        ": " +
        errorText(error),
    );
    throw error;
  }
}

/**
 * The events that say what something is now, each replacing the one before on its stream: a name, a
 * profile, a plan, a cap, a chain, a visibility, a repository's facts. A refused one replayed after a
 * newer one applied would set it back (rev-auth's: an old visibility or chain re-widening), so replay
 * refuses it. A grant carries its own version; the rest add (a moment, a feed event) or end.
 */
const STATES: ReadonlySet<StreamEvent["type"]> = new Set<StreamEvent["type"]>([
  "account/renamed",
  "account/profile",
  "account/plan",
  "account/caps",
  "account/chain",
  "account/run",
  "account/spend",
  "account/model",
  "account/goal",
  "account/machine",
  "repo/renamed",
  "repo/visibility",
  "repo/facts",
  "repo/checks",
]);

/** Apply one readable event: undefined when it applied, else why it's refused (or it throws: AUTHORITY). */
function refusal(
  context: Tenant.Context,
  stream: StreamRef,
  epoch: number,
  event: StreamEvent,
  now: number,
): string | undefined {
  const done = applied(context, () => {
    if (!applyEvent(context, stream, event)) return false;
    if (STATES.has(event.type))
      IngestSql.setLatest(context.sql, stream, event.type, event.seq);
    // Search's facts follow what this changed (facts-ops.ts), from this Tenant's queue.
    if (stream.kind === "repo")
      FactsOps.changed(context, event.type, stream.id, epoch, event.seq, now);
    else FactsOps.ownerChanged(context, event.type, stream.id, now);
    return true;
  });
  if (done.applied) return undefined;
  if (!("thrown" in done) || AUTHORITY[event.type] === undefined)
    return done.why;
  return done.why + "; " + failClosed(context, event, done.thrown);
}

function applyBatch(
  context: Tenant.Context,
  batch: ParsedBatch,
): DeliverAnswer {
  return context.storage.transactionSync((): DeliverAnswer => {
    const here = IngestSql.selectStream(context.sql, batch.stream);
    const epoch = batch.stream.epoch ?? 0;
    if (epoch < here.epoch)
      throw new HttpError({
        status: 410,
        type: "stream-superseded",
        message:
          "This stream's epoch " +
          String(epoch) +
          " is older than the " +
          String(here.epoch) +
          " held here",
      });
    // A newer epoch (a transfer) starts the stream over at seq 1.
    const acked = epoch > here.epoch ? 0 : here.ackedSeq;
    if (epoch > here.epoch) IngestSql.clearLatest(context.sql, batch.stream);
    const first = batch.events[0];
    if (first === undefined) return { acked, refused: [] };
    if (first.seq > acked + 1) return { resendFrom: acked + 1 };
    const refused: number[] = [];
    let last = acked;
    const now = Date.now();
    for (const { seq, event, raw } of batch.events) {
      if (seq <= acked) continue;
      const why =
        event === null
          ? "unreadable"
          : refusal(context, batch.stream, epoch, event, now);
      if (why !== undefined) {
        IngestSql.insertRejected(context.sql, batch.stream, seq, now, raw, why);
        RetentionOps.written(context, now);
        console.error(
          "tenant t" +
            String(context.entity.tenantId) +
            ": refused " +
            batch.stream.kind +
            " " +
            String(batch.stream.id) +
            " seq " +
            String(seq) +
            " (" +
            (event === null ? "" : event.type + ": ") +
            why +
            ")",
        );
        refused.push(seq);
      }
      last = seq;
    }
    if (last > acked) IngestSql.setAckedSeq(context.sql, batch.stream, last);
    const entity = TenantSql.select(context.sql);
    if (entity !== undefined) context.entity = entity;
    return { acked: last, refused };
  });
}

// ---- refused events, applied again ----

/** The most refused events a page lists. */
const REFUSED_PAGE = 100;

/** A refused event on the wire: its stream, seq, type, when it was refused, and the event. */
function refusedShape(row: IngestSql.RejectedRow) {
  let event: unknown;
  try {
    event = JSON.parse(row.event);
  } catch {
    event = row.event;
  }
  const type = isObject(event) && isStr(event.type) ? event.type : null;
  return {
    stream: { kind: row.kind, id: row.id },
    seq: row.seq,
    type,
    refused_at: new Date(row.at).toISOString(),
    // Why it was refused, or why it stays (the last replay's); null for one kept before reasons were.
    why: row.why,
    event,
  };
}

/**
 * `GET /ingest/refused?after=&limit=`: the events this Tenant refused and keeps, oldest first, each
 * whole. `after` is the page before's `next`.
 */
function refused(context: Tenant.Context, url: URL) {
  const asked = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = isInt(asked)
    ? Math.min(REFUSED_PAGE, Math.max(1, asked))
    : REFUSED_PAGE;
  const after = cursorOf(url.searchParams.get("after"));
  const rows = IngestSql.selectRejected(context.sql, after, limit);
  const last = rows.at(-1);
  return {
    refused: rows.map(refusedShape),
    next:
      rows.length < limit || last === undefined
        ? null
        : [last.at, last.kind, last.id, last.seq].join(":"),
  };
}

function cursorOf(v: string | null) {
  if (v === null) return null;
  const [at, kind, id, seq] = v.split(":");
  const n = (x: string | undefined): number => Number.parseInt(x ?? "", 10);
  if (
    (kind !== "repo" && kind !== "account") ||
    !isInt(n(at)) ||
    !isInt(n(id)) ||
    !isInt(n(seq))
  )
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "after must be a page's next",
    });
  return { at: n(at), kind, id: n(id), seq: n(seq) };
}

/**
 * `POST /ingest/replay {stream: {kind, id}, seq}`: apply a refused event again, once a deploy has
 * fixed what refused it, as an event delivered now: what it narrows fails closed as on delivery
 * (AUTHORITY), and an agent denied for it applies its grant. Applied, it's forgotten; refused
 * again, it's kept, and the answer says why. 404 when no such event is kept.
 *
 * Applied after what its stream delivered since: a grant older than the agent's changes nothing (its
 * version), and a state event a newer one of its type has replaced is refused 409 superseded (STATES):
 * it stays kept, for whoever looks into it, and pruned with the rest.
 */
function replay(context: Tenant.Context, body: unknown) {
  const ask = isObject(body) ? body : {};
  const stream = parseStream(ask.stream);
  if (stream === null || !isInt(ask.seq))
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "body must be {stream: {kind, id}, seq}",
    });
  const seq = ask.seq;
  const row = IngestSql.selectOneRejected(context.sql, stream, seq);
  if (row === undefined)
    throw new HttpError({
      status: 404,
      type: "not-refused",
      message: "No such refused event is kept here",
    });
  const out = replayKept(context, stream, seq, row.event, Date.now());
  if (out.kind === "superseded")
    throw new HttpError({
      status: 409,
      type: "superseded",
      message:
        (out.by === "seq" ? "seq " : "version ") +
        String(out.newer) +
        " of this stream's " +
        out.type +
        " has applied since, so this one is forgotten: replaying it would set it back",
    });
  return out.kind === "applied"
    ? { applied: true, stream, seq }
    : { applied: false, stream, seq, why: out.why };
}

/**
 * What replaying a kept event did: applied (and forgotten), kept with why, or superseded (and
 * forgotten): a newer one of its kind applied since, by seq, or for a grant by its version.
 */
type Replayed =
  | { readonly kind: "applied" }
  | { readonly kind: "kept"; readonly why: string }
  | ({ readonly kind: "superseded"; readonly type: string } & Outdated);

/** What outdates a kept event: a later seq of a latest-wins type, or a newer grant version held. */
type Outdated = { readonly by: "seq" | "version"; readonly newer: number };

/**
 * Whether a newer event of its kind has applied since `event`: a later seq of a state type (STATES),
 * or, for a grant, a newer version held here (ReachSql's upsert takes no older one anyway).
 */
function supersededBy(
  context: Tenant.Context,
  stream: StreamRef,
  event: StreamEvent,
): Outdated | undefined {
  if (STATES.has(event.type)) {
    const newer = IngestSql.selectLatest(context.sql, stream, event.type);
    return newer > event.seq ? { by: "seq", newer } : undefined;
  }
  if (event.type === "account/grant") {
    const held = ReachSql.selectGrant(context.sql, event.accountId)?.version;
    return held !== undefined && held > event.version
      ? { by: "version", newer: held }
      : undefined;
  }
  return undefined;
}

/**
 * A kept event (`raw`, as it arrived) applied again as delivered now, in the caller's transaction:
 * POST /ingest/replay's, and the replay a change of code runs (refused-replay-ops.ts). With `only`,
 * an event of any other type is left kept, untouched, for an administrator to replay by hand.
 */
function replayKept(
  context: Tenant.Context,
  stream: StreamRef,
  seq: number,
  raw: string,
  now: number,
  only?: ReadonlySet<StreamEvent["type"]>,
): Replayed {
  const event = parseEvent(JSON.parse(raw));
  // Outdated, whoever replays it: it could only set back what a newer one set. It leaves the list,
  // since nothing is left to decide.
  const outdated =
    event === null ? undefined : supersededBy(context, stream, event);
  if (event !== null && outdated !== undefined) {
    IngestSql.deleteRejected(context.sql, stream, seq);
    return { kind: "superseded", type: event.type, ...outdated };
  }
  if (event !== null && only !== undefined && !only.has(event.type)) {
    const why = "authority: replay by hand";
    IngestSql.setRejectedWhy(context.sql, stream, seq, why);
    return { kind: "kept", why };
  }
  const epoch = IngestSql.selectStream(context.sql, stream).epoch;
  const why =
    event === null
      ? "unreadable"
      : (() => {
          try {
            return refusal(context, { ...stream, epoch }, epoch, event, now);
          } catch (error) {
            // An authority event that can't apply and can't deny its agent: kept, and nothing changed.
            return errorText(error);
          }
        })();
  if (why === undefined) IngestSql.deleteRejected(context.sql, stream, seq);
  else IngestSql.setRejectedWhy(context.sql, stream, seq, why);
  const entity = TenantSql.select(context.sql);
  if (entity !== undefined) context.entity = entity;
  return why === undefined ? { kind: "applied" } : { kind: "kept", why };
}

export { deliver, parseEvent, refused, replay, replayKept };
export type { Replayed };

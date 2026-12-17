// Ingest (design/tenant.md, "Ingest"): a batch of ≤ MAX_DELIVER_EVENTS from one stream, applied in
// order and once, in one transaction. Account's stream (auth → repo) and each Repo's stream (repo)
// deliver here with an ack in the answer: `acked` lets the sender prune, `resendFrom` says where to
// pick up after a gap. An event the Tenant can't apply (a contract bug between versions, or one
// that throws, such as a CHECK its row breaks) is rolled back alone,
// recorded in `refused` and acked past, never retried.
import * as ReviewsOps from "../reviews/reviews-ops.ts";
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
import { excerptIn } from "../../events/excerpt.ts";
import * as ViewsOps from "../views/views-ops.ts";
import type * as Directory from "../directory/directory.ts";
import * as Reviews from "../reviews/reviews.ts";
import type * as Usage from "../usage/usage.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import * as IngestSql from "./ingest-sql.ts";
import * as Ingest from "./ingest.ts";
import {
  MAX_DELIVER_EVENTS,
  SEARCH_TEXT,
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
            detail: isStr(v.detail) && v.detail.trim() !== "" ? v.detail : null,
            // Absent from a moment its Account wrote before it said who.
            by: moment === "ended" && isInt(v.by) ? v.by : null,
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
        isInt(v.openPulls)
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
          }
        : null;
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
            payload: v.payload,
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
      if (stream.kind !== "account" || stream.id !== e.accountId) return false;
      break;
    case "repo/created":
    case "repo/made":
    case "repo/renamed":
    case "repo/visibility":
    case "repo/facts":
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
  switch (e.type) {
    case "account/created":
      DirectorySql.putAccount(sql, {
        accountId: e.accountId,
        login: e.login,
        kind: e.kind,
        name: e.name,
        ownerId: e.ownerId,
      });
      return true;
    case "account/renamed":
      DirectorySql.renameAccount(sql, e.accountId, e.login);
      return true;
    case "account/profile":
      DirectorySql.setAccountName(sql, e.accountId, e.name);
      return true;
    case "account/deleted":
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
      return true;
    case "account/retired":
      // For good: the lists of agents at work leave it out, and so do the organization's members and
      // teams.
      DirectorySql.retireAccount(sql, e.accountId, e.at);
      if (
        AuditActs.following(context, e.at, "agent-retired", () =>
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
      );
      MadeOps.chained(
        context,
        e.accountId,
        e.chain === "unreadable" ? null : e.chain,
      );
      return e.chain !== "unreadable";
    case "account/grant":
      ReachOps.putGrant(context, e.accountId, e, Date.now());
      // auth tells a revoked agent's home a grant that allows nothing (agents-ops.ts homeGrant), and
      // its own again on a restore. One its owner left with nothing can't work either.
      if (e.grant !== "unreadable")
        DirectorySql.setRevoked(
          sql,
          e.accountId,
          e.grant !== null && allowsNothing(e.grant) ? e.at : null,
        );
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
      });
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
      RetentionOps.written(context, Date.now());
      return true;
    case "review/removed":
      ReviewsSql.removeReview(sql, e.repoId, e.number);
      return true;
  }
}

/**
 * Apply one event in a savepoint of its own (nested transactions are savepoints): undefined when it
 * applied, else why not. One that throws (a CHECK its row breaks, a bug) is rolled back alone and
 * refused, so the events behind it go on. Thrown out of the batch, one such event stalled its
 * whole stream, an agent's grant changes with it, until someone found it (githost/lead's, 2026-12-17:
 * a session's `remote-control` moment a CHECK refused held its stream half an hour).
 */
function applied(
  context: Tenant.Context,
  apply: () => boolean,
): string | undefined {
  try {
    return context.storage.transactionSync(apply)
      ? undefined
      : "not for this Tenant";
  } catch (error) {
    return errorText(error);
  }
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
          : applied(context, () => {
              if (!applyEvent(context, batch.stream, event)) return false;
              // Search's facts follow what this changed (facts-ops.ts), from this Tenant's queue.
              if (batch.stream.kind === "repo")
                FactsOps.changed(
                  context,
                  event.type,
                  batch.stream.id,
                  epoch,
                  seq,
                  now,
                );
              else
                FactsOps.ownerChanged(
                  context,
                  event.type,
                  batch.stream.id,
                  now,
                );
              return true;
            });
      if (why !== undefined) {
        IngestSql.insertRejected(context.sql, batch.stream, seq, now, raw);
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

export { deliver, parseEvent };

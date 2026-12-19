// The views aspect's ops (org-views-design.md, fed views piece 2). As a sender: when an account's
// standing here changes (a member's role, a direct grant, neither), tell its home in order, through
// this Tenant's outbox. As a home: apply a sender's items once each, in order, and keep each
// account's sources with what they signed last.
import { isAgentId } from "@githost/directory/read";
import * as ChainSince from "@githost/lib/chain-since";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { excerptIn } from "../../events/excerpt.ts";
import { withoutSentence } from "../../events/words.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as AuditActs from "../audit-acts.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as MadeOps from "../reach/made-ops.ts";
import * as MadeRepos from "../reach/made-repos.ts";
import * as ReachAskersOps from "../reach/reach-askers-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Feed from "../feed/feed.ts";
import type * as Ingest from "../ingest/ingest.ts";
import * as Reach from "../reach/reach.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import * as TenantClient from "../tenant-client.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsSql from "./views-sql.ts";
import * as Views from "./views.ts";
import { MAX_RECEIVE_ITEMS } from "./views.ts";

/** The most sources one account's home answers: what one merge reads, at most. */
const MAX_SOURCES = 16;

/** The first retry waits this long, doubling to RETRY_CAP_MS. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 10 * 60_000;
/** A home still 404 after this many retries (about a day) is taken as gone. */
const GIVE_UP_ATTEMPTS = 160;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

// ---- as a sender ----

/**
 * An account's home: an agent's is its owner's Tenant, a person's their own. The directory knows an
 * agent this Tenant holds, and reach the home of another owner's agent it has granted (read from the
 * directory's id blocks then); any other account is taken as a person (a home that isn't there is
 * retried, then dropped).
 */
function homeOf(context: Tenant.Context, accountId: number): number | null {
  const a = DirectorySql.selectAccount(context.sql, accountId);
  if (a?.kind === "Bot" && a.ownerId !== null) return a.ownerId;
  // An agent has no Tenant of its own: without a recorded home, nothing can be told.
  if (isAgentId(accountId))
    return ReachSql.selectAgentHome(context.sql, accountId);
  return accountId;
}

/**
 * The account's standing here changed (membership, a direct grant): queue what its home should now
 * know, in the caller's transaction. A member is a source with its role; a non-member with a direct
 * grant, a source with none; anyone else, not a source. This Tenant's own account is never one.
 */
function standingChanged(
  context: Tenant.Context,
  accountId: number,
  now: number,
): number | null {
  const tenantId = context.entity.tenantId;
  if (accountId === tenantId) return null;
  const home = homeOf(context, accountId);
  if (home === null || home === tenantId) return null;
  const member = ReachSql.selectMember(context.sql, accountId);
  const item: Views.Item =
    member !== undefined
      ? { kind: "source", accountId, role: member.role }
      : ReachSql.hasAccess(context.sql, accountId)
        ? { kind: "source", accountId, role: null }
        : { kind: "unsource", accountId };
  ViewsSql.append(context.sql, home, item);
  scheduleDelivery(context, home, now, 0);
  return home;
}

/**
 * An agent homed here retired: each organization it's a member of is told, in the caller's
 * transaction, so none of them lists it any more. Only its home hears of a retirement itself.
 */
function retired(
  context: Tenant.Context,
  accountId: number,
  now: number,
): void {
  for (const org of ViewsSql.selectMemberSources(context.sql, accountId)) {
    ViewsSql.append(context.sql, org, { kind: "retired", accountId });
    scheduleDelivery(context, org, now, 0);
  }
}

/** A member agent's home says it retired: it leaves the members and teams here. */
function leftByRetiring(
  context: Tenant.Context,
  accountId: number,
  from: number,
): void {
  if (!isAgentId(accountId) || homeOf(context, accountId) !== from) return;
  const now = Date.now();
  // As its home's own leaving is (ingest's account/retired): in an act, which reach's triggers ask of
  // every write to members.
  const left = AuditActs.following(context, now, "agent-retired", () =>
    ReachSql.removeMember(context.sql, accountId),
  );
  if (left === undefined) return;
  ReachAskersOps.changed(context);
  standingChanged(context, accountId, now);
}

/**
 * A direct grant here was written (`role`) or withdrawn (null): tell the grantee's home which
 * repository, what role and whether it's public here, in the caller's transaction, after
 * `standingChanged`'s item for a grant and before it for a withdrawal, so the home's sources and
 * grants agree in outbox order.
 */
function grantChanged(
  context: Tenant.Context,
  repoId: number,
  accountId: number,
  role: Reach.Role | null,
  now: number,
): void {
  const tenantId = context.entity.tenantId;
  if (accountId === tenantId) return;
  const home = homeOf(context, accountId);
  if (home === null || home === tenantId) return;
  ViewsSql.append(
    context.sql,
    home,
    role === null
      ? { kind: "ungranted", accountId, repoId }
      : {
          kind: "granted",
          accountId,
          repoId,
          role,
          public:
            DirectorySql.selectRepo(context.sql, repoId)?.visibility ===
            "public",
        },
  );
  scheduleDelivery(context, home, now, 0);
}

/**
 * A repository here became public or stopped being: each direct grant's home is told again, so it
 * lists the grant to anyone signed in only while the repository is public. In the caller's
 * (ingest's) transaction, after the visibility is written; one outbox item per grant, no calls.
 */
function visibilityChanged(
  context: Tenant.Context,
  repoId: number,
  now: number,
): void {
  for (const g of ReachSql.repoGrants(context.sql, repoId))
    grantChanged(context, repoId, g.accountId, g.role, now);
}

/**
 * An agent homed at `home` acted here (`event`, this Tenant's feed row): its home keeps a copy for
 * its activity, in the caller's (ingest's) transaction. At its own home, the copy is written at
 * once; elsewhere it goes through the outbox like any item.
 */
function acted(
  context: Tenant.Context,
  home: number,
  accountId: number,
  event: Feed.Item,
  now: number,
): void {
  if (home === context.entity.tenantId) {
    ViewsSql.putActed(context.sql, accountId, home, event);
    RetentionOps.written(context, now);
    return;
  }
  ViewsSql.append(context.sql, home, { kind: "acted", accountId, event });
  scheduleDelivery(context, home, now, 0);
}

/**
 * What an agent homed at `home` wrote here was edited, deleted or restored: the copy its home keeps
 * takes the words as they stand, the way `acted` sent it, so it can't arrive before the copy does.
 */
function reworded(
  context: Tenant.Context,
  home: number,
  r: Omit<Views.Reworded, "kind">,
  now: number,
): void {
  if (home === context.entity.tenantId) {
    ViewsSql.rewordActed(context.sql, r);
    return;
  }
  ViewsSql.append(context.sql, home, { kind: "reworded", ...r });
  scheduleDelivery(context, home, now, 0);
}

const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const MEMBER_ROLES: readonly string[] = ["owner", "member"];
const INVITE_ROLES: readonly string[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
  "owner",
  "member",
];

/** An invitation as an item carries it; null when it doesn't read as one. */
function invitationOf(v: unknown): Reach.Invitation | null {
  if (typeof v !== "object" || v === null) return null;
  const f = (k: string): unknown => Reflect.get(v, k);
  const kind = f("kind");
  const repoId = f("repoId");
  const role = f("role");
  const inviteId = f("inviteId");
  const inviteeId = f("inviteeId");
  const invitedBy = f("invitedBy");
  const createdAt = f("createdAt");
  const expiresAt = f("expiresAt");
  const refs = patternsOf(f("refs"));
  const paths = patternsOf(f("paths"));
  if (
    refs === undefined ||
    paths === undefined ||
    !(kind === "org" || kind === "repo") ||
    !(repoId === null || isInt(repoId)) ||
    typeof role !== "string" ||
    !INVITE_ROLES.includes(role) ||
    !isInt(inviteId) ||
    !isInt(inviteeId) ||
    !isInt(invitedBy) ||
    !isInt(createdAt) ||
    !isInt(expiresAt)
  )
    return null;
  const base = { inviteId, inviteeId, invitedBy, createdAt, expiresAt };
  if (kind === "org")
    return (role === "owner" || role === "member") &&
      refs === null &&
      paths === null
      ? { ...base, kind, repoId: null, role, refs, paths }
      : null;
  return repoId !== null &&
    (role === "read" ||
      role === "triage" ||
      role === "write" ||
      role === "maintain" ||
      role === "admin")
    ? { ...base, kind, repoId, role, refs, paths }
    : null;
}

/** A list of patterns as an item carries it (null: every one); undefined when it isn't one. */
function patternsOf(v: unknown): readonly string[] | null | undefined {
  if (v === null) return null;
  if (!Array.isArray(v)) return undefined;
  const list: string[] = [];
  for (const p of v) {
    if (typeof p !== "string") return undefined;
    list.push(p);
  }
  return list;
}

/** A feed row's subject as an item carries it; undefined when it doesn't read as one. */
function subjectIn(v: unknown): Ingest.Subject | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const kind: unknown = Reflect.get(v, "kind");
  const id: unknown = Reflect.get(v, "id");
  return typeof kind === "string" && typeof id === "string"
    ? { kind, id }
    : undefined;
}

/** A feed row as an `acted` item carries it; null when it doesn't read as one. */
function feedItemOf(v: unknown): Feed.Item | null {
  if (typeof v !== "object" || v === null) return null;
  const f = (k: string): unknown => Reflect.get(v, k);
  const seq = f("seq");
  const at = f("at");
  const repoId = f("repoId");
  const actorId = f("actorId");
  const kind = f("kind");
  const payload = f("payload");
  const subject = f("subject");
  const title = f("title");
  if (
    !isInt(seq) ||
    !isInt(at) ||
    !isInt(repoId) ||
    !(actorId === null || isInt(actorId)) ||
    typeof kind !== "string" ||
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    !(title === null || typeof title === "string")
  )
    return null;
  const about = subject === null ? null : subjectIn(subject);
  if (about === undefined) return null;
  return {
    seq,
    at,
    repoId,
    actorId,
    kind,
    payload: withoutSentence(Object.fromEntries(Object.entries(payload))),
    subject: about,
    title,
  };
}

/** An outbox item, from the outbox or from a sender's body; null when it doesn't read as one. */
function parseItem(v: unknown): Views.Item | null {
  if (typeof v !== "object" || v === null) return null;
  const kind: unknown = Reflect.get(v, "kind");
  const accountId: unknown = Reflect.get(v, "accountId");
  if (!isInt(accountId)) return null;
  switch (kind) {
    case "unsource":
    case "retired":
      return { kind, accountId };
    case "source": {
      const role: unknown = Reflect.get(v, "role");
      return role === null ||
        (typeof role === "string" && MEMBER_ROLES.includes(role))
        ? {
            kind,
            accountId,
            role: role === "owner" ? "owner" : role === null ? null : "member",
          }
        : null;
    }
    case "invited": {
      const invitation = invitationOf(Reflect.get(v, "invitation"));
      return invitation === null ? null : { kind, accountId, invitation };
    }
    case "uninvited": {
      const inviteId: unknown = Reflect.get(v, "inviteId");
      return isInt(inviteId) ? { kind, accountId, inviteId } : null;
    }
    case "granted": {
      const repoId: unknown = Reflect.get(v, "repoId");
      const role: unknown = Reflect.get(v, "role");
      const isPublic: unknown = Reflect.get(v, "public");
      return isInt(repoId) &&
        Reach.isRole(role) &&
        typeof isPublic === "boolean"
        ? { kind, accountId, repoId, role, public: isPublic }
        : null;
    }
    case "ungranted": {
      const repoId: unknown = Reflect.get(v, "repoId");
      return isInt(repoId) ? { kind, accountId, repoId } : null;
    }
    case "acted": {
      const event = feedItemOf(Reflect.get(v, "event"));
      return event === null ? null : { kind, accountId, event };
    }
    case "reworded": {
      const repoId: unknown = Reflect.get(v, "repoId");
      const subject = subjectIn(Reflect.get(v, "subject"));
      const excerpt = excerptIn(Reflect.get(v, "excerpt"));
      return isInt(repoId) && subject !== undefined && excerpt !== null
        ? { kind, accountId, repoId, subject, excerpt }
        : null;
    }
    default:
      return null;
  }
}

function itemOf(text: string): Views.Item {
  const item = parseItem(JSON.parse(text));
  if (item === null) throw new Error("bad outbox item");
  return item;
}

/**
 * An invitation here was made (or replaced one): queue it to the invitee's home, in the caller's
 * transaction. An invitee with no home known here (another's agent) isn't told.
 */
function invited(
  context: Tenant.Context,
  invitation: Reach.Invitation,
  now: number,
): void {
  const home = homeOf(context, invitation.inviteeId);
  if (home === null || home === context.entity.tenantId) return;
  ViewsSql.append(context.sql, home, {
    kind: "invited",
    accountId: invitation.inviteeId,
    invitation,
  });
  scheduleDelivery(context, home, now, 0);
}

/**
 * An invitation here is gone (accepted, declined, revoked, its repository with it): tell the home.
 * The home it goes to, or null when there's none to tell.
 */
function uninvited(
  context: Tenant.Context,
  inviteeId: number,
  inviteId: number,
  now: number,
): number | null {
  const home = homeOf(context, inviteeId);
  if (home === null || home === context.entity.tenantId) return null;
  ViewsSql.append(context.sql, home, {
    kind: "uninvited",
    accountId: inviteeId,
    inviteId,
  });
  scheduleDelivery(context, home, now, 0);
  return home;
}

/**
 * A repository here is going: each of its invitations' and direct grants' homes is told, before
 * they go with it. Then, once `remove` has taken its rows, each grantee's standing is re-sent: the
 * last direct grant here may have been all of it (unsource).
 */
function repoGone<T>(
  context: Tenant.Context,
  repoId: number,
  now: number,
  remove: () => T,
): T {
  for (const i of ReachSql.selectRepoInvitations(context.sql, repoId))
    uninvited(context, i.inviteeId, i.inviteId, now);
  const grantees = ReachSql.repoGrants(context.sql, repoId).map((g) => {
    grantChanged(context, repoId, g.accountId, null, now);
    return g.accountId;
  });
  // What its makers reached as theirs, they reach no longer once it's gone from here.
  MadeRepos.left(context, repoId);
  const removed = remove();
  for (const id of grantees) standingChanged(context, id, now);
  return removed;
}

/** Repo's `views` claim for one call to `home`. */
async function homeAccess(
  context: Tenant.Context,
): Promise<Tenant.DomainAccess> {
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "views", anonymous: true },
    rid: crypto.randomUUID(),
  });
  return { TenantDomain: context.env.TenantDomain, token };
}

/**
 * One delivery of what `home` hasn't acked, up to MAX_RECEIVE_ITEMS: one call. `attempt` counts
 * the failures before it, which decides when a lasting 404 is taken as gone.
 */
async function deliver(
  context: Tenant.Context,
  home: number,
  attempt = 0,
): Promise<"done" | "more" | "failed"> {
  const { sql } = context;
  const cursor = ViewsSql.selectCursor(sql, home);
  if (cursor === undefined || cursor.acked >= cursor.lastSeq) return "done";
  const rows = ViewsSql.selectPending(
    sql,
    home,
    cursor.acked,
    MAX_RECEIVE_ITEMS,
  );
  const first = rows[0];
  if (first === undefined) return "done";
  let answer: Views.ReceiveAnswer;
  try {
    answer = await TenantClient.receiveViews(
      await homeAccess(context),
      { tenantId: home },
      {
        from: context.entity.tenantId,
        first: first.seq,
        items: rows.map((r) => itemOf(r.item)),
      },
    );
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 0;
    if (status === 410 || (status === 404 && attempt >= GIVE_UP_ATTEMPTS)) {
      console.error(
        "views: home t" + String(home) + " is gone (" + String(status) + ")",
      );
      ViewsSql.dropHome(sql, home);
      return "done";
    }
    console.error("views: delivery to t" + String(home) + " failed", error);
    return "failed";
  }
  if ("resendFrom" in answer) {
    // The home has applied more than this cursor knew (a lost ack): catch up to it.
    if (answer.resendFrom - 1 > cursor.acked) {
      ViewsSql.ackThrough(sql, home, answer.resendFrom - 1);
      return "more";
    }
    console.error(
      "views: t" +
        String(home) +
        " asks to resend from " +
        String(answer.resendFrom) +
        ", before what this outbox holds",
    );
    return "failed";
  }
  const acked = ViewsSql.ackThrough(sql, home, answer.applied);
  return acked < cursor.lastSeq ? "more" : "done";
}

/**
 * What `accountId`'s home hasn't acked, delivered within the request that changed it, so its next
 * read there sees the change (an invitation made, answered or withdrawn): one call. The delivery
 * queued with the change still runs and finds nothing left; one that fails here is left to it. Safe
 * beside it: the home applies each item once, and the ack only moves forward.
 */
async function deliverNow(
  context: Tenant.Context,
  accountId: number,
): Promise<void> {
  const home = homeOf(context, accountId);
  if (home === null || home === context.entity.tenantId) return;
  await deliver(context, home);
}

/** Queue `home`'s delivery for `dueAt`, unless one is queued for no later (due_at is the mark). */
function scheduleDelivery(
  context: Tenant.Context,
  home: number,
  dueAt: number,
  attempt: number,
): void {
  const cursor = ViewsSql.selectCursor(context.sql, home);
  if (cursor === undefined) return;
  if (cursor.dueAt !== null && cursor.dueAt <= dueAt) return;
  ViewsSql.setDue(context.sql, home, dueAt);
  QueueSql.enqueue(
    context.sql,
    { type: "views/deliver", home, attempt },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt },
  );
}

/** `views/deliver`: clear the mark, deliver, and queue the next if anything is left. */
async function deliverQueued(
  context: Tenant.Context,
  home: number,
  attempt: number,
): Promise<void> {
  ViewsSql.setDue(context.sql, home, null);
  const result = await deliver(context, home, attempt);
  const now = Date.now();
  if (result === "more") scheduleDelivery(context, home, now, 0);
  if (result === "failed")
    scheduleDelivery(
      context,
      home,
      now + Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS),
      attempt + 1,
    );
}

// ---- as a home ----

/**
 * `POST /views/receive`: a sender's items, applied once each in order. A batch that starts past
 * what's applied asks for a resend; one that overlaps skips what's done. One transaction, no call.
 */
function receive(
  context: Tenant.Context,
  body: Views.ReceiveBody,
): Views.ReceiveAnswer {
  if (body.items.length > MAX_RECEIVE_ITEMS)
    contract("At most " + String(MAX_RECEIVE_ITEMS) + " items");
  const { sql } = context;
  return context.storage.transactionSync((): Views.ReceiveAnswer => {
    const applied = ViewsSql.selectApplied(sql, body.from);
    if (body.first > applied + 1) return { resendFrom: applied + 1 };
    let at = applied;
    body.items.forEach((item, i) => {
      const seq = body.first + i;
      if (seq <= at) return;
      switch (item.kind) {
        case "source":
          ViewsSql.putSource(sql, item.accountId, body.from, item.role);
          break;
        case "unsource":
          ViewsSql.removeSource(sql, item.accountId, body.from);
          // No reach there at all: no grant there either.
          ViewsSql.removeGrantsFrom(sql, item.accountId, body.from);
          break;
        case "retired":
          leftByRetiring(context, item.accountId, body.from);
          break;
        case "invited":
          ViewsSql.putReceived(sql, item.accountId, body.from, item.invitation);
          break;
        case "uninvited":
          ViewsSql.removeReceived(
            sql,
            item.accountId,
            body.from,
            item.inviteId,
          );
          break;
        case "granted":
          ViewsSql.putGrant(
            sql,
            item.accountId,
            body.from,
            item.repoId,
            item.role,
            item.public,
          );
          break;
        case "ungranted":
          ViewsSql.removeGrant(sql, item.accountId, body.from, item.repoId);
          break;
        case "acted":
          ViewsSql.putActed(sql, item.accountId, body.from, item.event);
          RetentionOps.written(context, Date.now());
          break;
        case "reworded":
          ViewsSql.rewordActed(sql, item);
          break;
      }
      at = seq;
    });
    ViewsSql.setApplied(sql, body.from, at);
    return { applied: at };
  });
}

/** `GET /views/sources`: the account's sources, at most MAX_SOURCES, and how many it has. */
function sources(
  context: Tenant.Context,
  accountId: number,
): Views.SourcesAnswer {
  // An agent another agent made reaches what the agent above it that a person made is given.
  const from = MadeOps.of(context, accountId)?.anchorId ?? accountId;
  return {
    sources: ViewsSql.selectSources(context.sql, from, MAX_SOURCES).map(
      (s) => ({
        sourceId: s.sourceId,
        role: s.role,
        sig: s.sig,
        epoch: s.epoch,
      }),
    ),
    total: ViewsSql.countSources(context.sql, from),
  };
}

/** The most received invitations one page answers. */
const RECEIVED_PAGE = 100;

/**
 * `GET /views/invitations`: the account's unexpired received invitations, oldest first, a page of
 * at most RECEIVED_PAGE after `cursor` (`<createdAt>.<tenantId>.<inviteId>`). Null: every account's
 * this home holds (a person's home holds only theirs and their agents').
 */
function received(
  context: Tenant.Context,
  accountId: number | null,
  cursor: string | null,
  now: number,
): Views.ReceivedAnswer {
  let after: [number, number, number] | null = null;
  if (cursor !== null && cursor !== "") {
    const parts = cursor.split(".").map(Number);
    const [a, b, c] = parts;
    if (
      parts.length !== 3 ||
      a === undefined ||
      b === undefined ||
      c === undefined ||
      !parts.every(Number.isSafeInteger)
    )
      return contract("cursor is not one this list gave");
    after = [a, b, c];
  }
  const rows = ViewsSql.selectReceived(
    context.sql,
    accountId,
    now,
    after,
    RECEIVED_PAGE,
  );
  const last = rows.at(-1);
  return {
    invitations: rows.map((row) => ({
      ...row,
      refs: ViewsSql.patterns(row.refs),
      paths: ViewsSql.patterns(row.paths),
    })),
    cursor:
      rows.length === RECEIVED_PAGE && last !== undefined
        ? String(last.createdAt) +
          "." +
          String(last.tenantId) +
          "." +
          String(last.inviteId)
        : null,
  };
}

/**
 * Whether being in an agent's chain still counts for `p` here: a person in an org's agent's chain
 * stays there after leaving the org, and counts only while they're a member (auth's isChainMember).
 */
const keepsChain = (
  access: Tenant.ContextAccess,
  p: ReturnType<typeof TenantAuth.principalOf>,
): boolean =>
  p.kind === "agent" ||
  access.context.entity.kind === "User" ||
  ReachSql.selectMember(access.context.sql, p.id) !== undefined;

/**
 * An agent of this Tenant's, read as auth's agent pages admit readers (session-ops' requireReader):
 * the agent itself, any account in its chain (its person while they belong here, and each parent
 * agent), and this Tenant's owners (its person, or the org's owners). The chain is the home's own record (account/chain,
 * from auth's tree), never a caller's: none kept, only the agent and the owners read. 404 for
 * anyone else, and for an account that isn't an agent homed here. Answers the chain kept ([] for
 * none), which caps the roles the agent's pages show.
 */
function requireAgentReader(
  access: Tenant.ContextAccess,
  accountId: number,
): readonly number[] {
  const { sql } = access.context;
  const agent = DirectorySql.selectAccount(sql, accountId);
  const chain = DirectorySql.selectChain(sql, accountId) ?? [];
  const p = TenantAuth.principalOf(access);
  if (
    agent === undefined ||
    agent.kind !== "Bot" ||
    agent.ownerId !== access.context.entity.tenantId ||
    !(
      p.id === accountId ||
      (chain.includes(p.id) && keepsChain(access, p)) ||
      TenantAuth.isOwner(access, p)
    )
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such agent here",
    });
  return chain;
}

/**
 * From when the caller may read what an agent was told and told others (MECHANISMS.md section 6): the
 * agent itself and its person owner always, and its chain as it stands now, each from when they came to
 * be above it (0: since it was made). Undefined for anyone else. Narrower than requireAgentReader, as
 * auth's transcript read is: an organization's owner outside the chain doesn't, nor does any
 * fine-grained token, whose permissions name repositories and never an agent's conversations.
 */
function wordsSince(
  access: Tenant.ContextAccess,
  accountId: number,
): number | undefined {
  const { sql, entity } = access.context;
  const p = TenantAuth.principalOf(access);
  if (p.token !== null) return undefined;
  const agent = DirectorySql.selectAccount(sql, accountId);
  if (agent?.kind !== "Bot" || agent.ownerId !== entity.tenantId)
    return undefined;
  if (
    p.id === accountId ||
    (entity.kind === "User" && TenantAuth.isOwner(access, p))
  )
    return 0;
  const chain = DirectorySql.selectChain(sql, accountId) ?? [];
  return chain.includes(p.id) && keepsChain(access, p)
    ? ChainSince.sinceOf(DirectorySql.selectSince(sql, accountId), p.id)
    : undefined;
}

/**
 * `GET /views/activity`: an agent's activity, at its home: every event it acted in, here and at
 * any other Tenant, newest first, from what's kept (`retainedSince`, the feed's 90 days). Each is
 * the feed row as its Tenant kept it at the time; the reader re-checks that it still reads the
 * repositories (POST /reads/readable). `kinds` keeps only events of those kinds (at most
 * MAX_ACTIVITY_KINDS; none: every kind), each read from its own index range. For the agent, its chain, or the Tenant's owners. No calls.
 */
function activity(
  access: Tenant.ContextAccess,
  q: Views.ActivityQuery,
  now: number,
): Views.ActivityAnswer {
  requireAgentReader(access, q.accountId);
  let before: [number, number, number] | null = null;
  if (q.cursor !== null && q.cursor !== "") {
    const parts = q.cursor.split(".").map(Number);
    const [a, b, c] = parts;
    if (
      parts.length !== 3 ||
      a === undefined ||
      b === undefined ||
      c === undefined ||
      !parts.every(Number.isSafeInteger)
    )
      return contract("cursor is not one this list gave");
    before = [a, b, c];
  }
  if (q.kinds.length > Views.MAX_ACTIVITY_KINDS)
    contract(
      "kinds names at most " + String(Views.MAX_ACTIVITY_KINDS) + " kinds",
    );
  const retainedSince = now - RetentionOps.KEEP_MS;
  const newer = (x: ViewsSql.ActedRow, y: ViewsSql.ActedRow): number =>
    y.at !== x.at
      ? y.at - x.at
      : y.tenantId !== x.tenantId
        ? y.tenantId - x.tenantId
        : y.seq - x.seq;
  // Each kind asked reads its own index range, a page at most; the newest of them make the page.
  const rows = (q.kinds.length === 0 ? [null] : [...new Set(q.kinds)])
    .flatMap((kind) =>
      ViewsSql.selectActed(
        access.context.sql,
        q.accountId,
        retainedSince,
        before,
        kind,
        q.limit + 1,
      ),
    )
    .toSorted(newer)
    .slice(0, q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    events: page.map((r): Views.ActivityEvent => {
      const payload: unknown = JSON.parse(r.payload);
      return {
        tenantId: r.tenantId,
        seq: r.seq,
        at: r.at,
        repoId: r.repoId,
        actorId: q.accountId,
        kind: r.kind,
        payload:
          typeof payload === "object" &&
          payload !== null &&
          !Array.isArray(payload)
            ? Object.fromEntries(Object.entries(payload))
            : {},
        subject:
          r.subjectKind !== null && r.subjectId !== null
            ? { kind: r.subjectKind, id: r.subjectId }
            : null,
        title: r.title,
      };
    }),
    cursor:
      rows.length > q.limit && last !== undefined
        ? String(last.at) + "." + String(last.tenantId) + "." + String(last.seq)
        : null,
    retainedSince,
  };
}

/** How many of the home's repositories one agent-repositories page looks at, at most. */
const AGENT_REPOS_WINDOW = 1_000;

/**
 * Who reads an account's repositories here, and how much: an agent's (requireAgentReader: its
 * chain caps the roles, every one shows), or the person whose Tenant this is. A person's are for
 * anyone signed in: the person and their agents see every one, here and elsewhere, within the
 * viewer's token and grant (agentRepos); anyone else
 * sees only the ones here they can see themselves (`seen`, with their chain), and of those
 * elsewhere only the public ones (the home doesn't know who else reads a private one; a front
 * re-checks each against what its viewer reads). 404 for anyone else's.
 */
function reposReader(
  access: Tenant.ContextAccess,
  accountId: number,
): {
  readonly chain: readonly number[];
  readonly seen: ReachSql.RankSql | null;
  readonly elsewhere: "all" | "public";
} {
  const tenant = access.context.entity;
  if (tenant.kind !== "User" || accountId !== tenant.tenantId)
    return {
      chain: requireAgentReader(access, accountId),
      seen: null,
      elsewhere: "all",
    };
  const viewer = TenantAuth.principalOf(access);
  if (TenantAuth.isInside(access, viewer))
    return { chain: [], seen: null, elsewhere: "all" };
  return {
    chain: [],
    seen: ReachSql.lowestRank([viewer.id, ...viewer.chain], {
      public: true,
      direct: true,
    }),
    elsewhere: "public",
  };
}

/**
 * `GET /views/repos`: an agent's or the Tenant's person's repositories, at the home, by id: the
 * home's own it ranks on by its own standing, with the role it acts with (an agent's capped by the
 * chain the home keeps), and its direct grants at other Tenants, with the role as granted
 * (`effective` false: the cap there isn't known here). An agent another agent made has the standing
 * and the grants of the agent above it that a person made, within its own grant. Repositories it reaches through an org's
 * membership aren't here: they're on the org's page (listing them would read every org). Readers
 * and what they see: reposReader. One window of AGENT_REPOS_WINDOW of the home's repositories a
 * page, so a page may be short, even empty, with `next` to follow. No calls.
 */
function agentRepos(
  access: Tenant.ContextAccess,
  q: Views.AgentReposQuery,
): Views.AgentReposAnswer {
  const context = access.context;
  const { sql } = context;
  const tenantId = context.entity.tenantId;
  const reader = reposReader(access, q.accountId);
  const after = q.after === null || q.after === "" ? 0 : Number(q.after);
  if (!Number.isSafeInteger(after) || after < 0)
    contract("after is not one this list gave");
  const through = ReachSql.repoWindowEnd(sql, after, AGENT_REPOS_WINDOW);
  // Only what the viewer's token and grant reach, whoever it reads as (main's tokenHandles and
  // grantIds), and for an agent another agent made, what its own grant does.
  const within = TenantAuth.reposWithin(access, TenantAuth.principalOf(access));
  const made = MadeOps.of(context, q.accountId);
  const granted = made?.repos ?? null;
  const only =
    within === null
      ? granted
      : granted === null
        ? within
        : within.filter((id) => granted.includes(id));
  const home: Views.AgentRepo[] = ReachSql.rankedRepos(
    sql,
    q.accountId,
    reader.chain,
    reader.seen,
    only,
    after,
    through,
    q.limit + 1,
  ).flatMap((r) => {
    const role = ReachSql.roleAt(r.rank);
    return role === null
      ? []
      : [{ repoId: r.repoId, tenantId, role, effective: true }];
  });
  const elsewhere: Views.AgentRepo[] = ViewsSql.selectGrants(
    sql,
    made?.anchorId ?? q.accountId,
    after,
    through,
    q.limit + 1,
    reader.elsewhere === "public",
    only,
  ).map((g) => ({ ...g, effective: false }));
  const merged = [...home, ...elsewhere].sort((a, b) => a.repoId - b.repoId);
  const page = merged.slice(0, q.limit);
  const last = page.at(-1);
  return {
    repos: page,
    next:
      merged.length > q.limit && last !== undefined
        ? String(last.repoId)
        : through === null
          ? null
          : String(through),
  };
}

export {
  MAX_SOURCES,
  acted,
  reworded,
  activity,
  agentRepos,
  deliver,
  deliverNow,
  deliverQueued,
  grantChanged,
  invited,
  parseItem,
  receive,
  received,
  repoGone,
  wordsSince,
  requireAgentReader,
  sources,
  retired,
  standingChanged,
  uninvited,
  visibilityChanged,
};

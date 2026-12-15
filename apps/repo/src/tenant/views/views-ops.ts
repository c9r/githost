// The views aspect's ops (org-views-design.md, fed views piece 2). As a sender: when an account's
// standing here changes (a member's role, a direct grant, neither), tell its home in order, through
// this Tenant's outbox. As a home: apply a sender's items once each, in order, and keep each
// account's sources with what they signed last.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Reach from "../reach/reach.ts";
import * as TenantClient from "../tenant-client.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsSql from "./views-sql.ts";
import type * as Views from "./views.ts";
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
 * agent this Tenant holds; any other account is taken as a person (an agent's grant outside its
 * owner's org is rare, and a home that isn't there is retried, then dropped).
 */
function homeOf(context: Tenant.Context, accountId: number): number | null {
  const a = DirectorySql.selectAccount(context.sql, accountId);
  if (a?.kind === "Bot" && a.ownerId !== null) return a.ownerId;
  // An agent this Tenant holds no row for: its home is its owner's, which isn't known here, and
  // an agent has no Tenant of its own. It reads what it was granted directly.
  return isAgentId(accountId) ? null : accountId;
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

/** An outbox item, from the outbox or from a sender's body; null when it doesn't read as one. */
function parseItem(v: unknown): Views.Item | null {
  if (typeof v !== "object" || v === null) return null;
  const kind: unknown = Reflect.get(v, "kind");
  const accountId: unknown = Reflect.get(v, "accountId");
  if (!isInt(accountId)) return null;
  switch (kind) {
    case "unsource":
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

/** An invitation here is gone (accepted, declined, revoked, its repository with it): tell the home. */
function uninvited(
  context: Tenant.Context,
  inviteeId: number,
  inviteId: number,
  now: number,
): void {
  const home = homeOf(context, inviteeId);
  if (home === null || home === context.entity.tenantId) return;
  ViewsSql.append(context.sql, home, {
    kind: "uninvited",
    accountId: inviteeId,
    inviteId,
  });
  scheduleDelivery(context, home, now, 0);
}

/** A repository here is going: each of its invitations' homes is told, before they go with it. */
function repoGone(context: Tenant.Context, repoId: number, now: number): void {
  for (const i of ReachSql.selectRepoInvitations(context.sql, repoId))
    uninvited(context, i.inviteeId, i.inviteId, now);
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
  return {
    sources: ViewsSql.selectSources(context.sql, accountId, MAX_SOURCES).map(
      (s) => ({
        sourceId: s.sourceId,
        role: s.role,
        sig: s.sig,
        epoch: s.epoch,
      }),
    ),
    total: ViewsSql.countSources(context.sql, accountId),
  };
}

/** The most received invitations one page answers. */
const RECEIVED_PAGE = 100;

/**
 * `GET /views/invitations`: the account's unexpired received invitations, oldest first, a page of
 * at most RECEIVED_PAGE after `cursor` (`<createdAt>.<tenantId>.<inviteId>`).
 */
function received(
  context: Tenant.Context,
  accountId: number,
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

export {
  MAX_SOURCES,
  deliver,
  deliverQueued,
  invited,
  parseItem,
  receive,
  received,
  repoGone,
  sources,
  standingChanged,
  uninvited,
};

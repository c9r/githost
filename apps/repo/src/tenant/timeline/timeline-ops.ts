// The timeline aspect's ops: one list of what an agent said (its statuses), was told and told others
// (messages, whole) and pushed, newest first, at its home. What was done to it (its brief, goals,
// starts, stops, funds) joins once auth audits those acts and copies them here (plat-retire). A lead's agents read together are the
// agents it made here (at most MAX_AGENTS), merged into one list.
//
// Who reads: whoever reads the agent's statuses (status-ops.ts: itself, its chain, the Tenant's
// owners), or for the agents one account made, whoever reads that account's. And the other end of a
// conversation reads that conversation alone: `with` set to itself, messages only.
//
// Pushes are the agent's own acts wherever it acted, as views keeps them (90 days); the front
// leaves out the repositories its caller doesn't read, as it does for activity.
//
// No calls. A page is at most three index reads, one per kind, each of at most `limit + 1` rows,
// merged by (at, kind, row) so a cursor lands exactly between two events.
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as StatusOps from "../status/status-ops.ts";
import * as StatusSql from "../status/status-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import { isInt, isObject, isStr, type Json } from "../tenant-parse.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as Timeline from "./timeline.ts";
import * as TimelineSql from "./timeline-sql.ts";

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const ACCOUNT_KINDS: readonly Timeline.AccountKind[] = ["user", "agent"];
const isAccountKind = (v: unknown): v is Timeline.AccountKind =>
  ACCOUNT_KINDS.some((k) => k === v);

function recordedOf(v: unknown): Timeline.Recorded {
  if (
    !isObject(v) ||
    !isStr(v.id) ||
    v.id === "" ||
    !isInt(v.at) ||
    !isInt(v.accountId) ||
    (v.direction !== "sent" && v.direction !== "received") ||
    !isInt(v.fromId) ||
    !isAccountKind(v.fromKind) ||
    !isInt(v.toId) ||
    !isAccountKind(v.toKind) ||
    !isStr(v.text) ||
    new TextEncoder().encode(v.text).length > Timeline.MAX_TEXT ||
    (v.session !== null && !isStr(v.session))
  )
    return contract(
      "each message is {id, at, accountId, direction, fromId, fromKind, toId, toKind, text, session}",
    );
  if ((v.direction === "sent" ? v.fromId : v.toId) !== v.accountId)
    return contract("a message is the agent's own: sent by it or to it");
  return {
    id: v.id,
    at: v.at,
    accountId: v.accountId,
    direction: v.direction,
    fromId: v.fromId,
    fromKind: v.fromKind,
    toId: v.toId,
    toKind: v.toKind,
    text: v.text,
    session: v.session,
  };
}

/** `POST /timeline/messages`'s body: at most MAX_RECORD. */
function parseRecord(body: Json): Timeline.RecordBody {
  if (
    !isObject(body) ||
    !Array.isArray(body.messages) ||
    body.messages.length > Timeline.MAX_RECORD
  )
    return contract(
      "messages is a list of at most " + String(Timeline.MAX_RECORD),
    );
  return { messages: body.messages.map(recordedOf) };
}

/**
 * `POST /timeline/messages` (the Inbox's outbox): keep each message for its agent. One for an
 * account that isn't an agent homed here is left out: the Inbox asked the directory, and this
 * Tenant knows its own.
 */
function record(
  context: Tenant.Context,
  body: Timeline.RecordBody,
): Timeline.RecordAnswer {
  const { sql, entity, storage } = context;
  let recorded = 0;
  storage.transactionSync(() => {
    for (const m of body.messages) {
      const agent = DirectorySql.selectAccount(sql, m.accountId);
      if (agent?.kind !== "Bot" || agent.ownerId !== entity.tenantId) continue;
      if (TimelineSql.insertMessage(sql, m)) recorded++;
    }
  });
  return { recorded };
}

/** A kind's place among events at the same millisecond: higher first. */
const RANK: Readonly<Record<Timeline.Kind, number>> = {
  message: 3,
  status: 2,
  push: 1,
};

/** Where a page ended: `<at>.<rank>.<a>.<b>`, the last event's order key. */
type Place = readonly [number, number, number, number];

function placeOf(before: string | null): Place | null {
  if (before === null) return null;
  const parts = before.split(".").map(Number);
  if (parts.length !== 4 || !parts.every(Number.isSafeInteger))
    return contract("before is a page's next, as it was given");
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

const LOW = Number.MIN_SAFE_INTEGER;
const HIGH = Number.MAX_SAFE_INTEGER;

/** The bound a kind reads below: older than the place, ties at its millisecond broken by rank. */
function boundFor(
  place: Place | null,
  rank: number,
): readonly [number, number, number] {
  if (place === null) return [HIGH, HIGH, HIGH];
  const [at, r, a, b] = place;
  return rank < r ? [at, HIGH, HIGH] : rank > r ? [at, LOW, LOW] : [at, a, b];
}

type Keyed = { readonly key: Place; readonly event: Timeline.Event };

const newerFirst = (x: Keyed, y: Keyed): number => {
  for (let i = 0; i < 4; i++) {
    const d = y.key[i]! - x.key[i]!;
    if (d !== 0) return d;
  }
  return 0;
};

/** Whose, and what the caller may read of it: everything, or one conversation. */
function readersOf(
  access: Tenant.ContextAccess,
  q: Timeline.Query,
): { readonly ids: readonly number[]; readonly with: number | null } {
  const { sql, entity } = access.context;
  if (q.of.kind === "agents") {
    if (q.with !== null) return contract("with is for one agent's timeline");
    if (q.of.accountIds.length > Timeline.MAX_AGENTS)
      return contract("agentIds names at most " + String(Timeline.MAX_AGENTS));
    // Each as one agent's, and those the caller doesn't read are left out rather than refusing the
    // set: a supervisor's tree comes from auth, and an agent made a moment ago may not have reached
    // this directory yet. Left out says nothing: it reads the same as an agent with no events.
    const ids = [...new Set(q.of.accountIds)].filter((id) => {
      try {
        StatusOps.requireAgent(access, id);
        return true;
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return false;
        throw error;
      }
    });
    return { ids, with: null };
  }
  if (q.of.kind !== "agent") {
    if (q.with !== null) return contract("with is for one agent's timeline");
    if (q.of.kind === "creator")
      StatusOps.requireCreator(access, q.of.accountId);
    else StatusOps.requireAll(access);
    const ids = DirectorySql.selectAgentIds(
      sql,
      entity.tenantId,
      q.of.kind === "creator" ? q.of.accountId : null,
      null,
      Timeline.MAX_AGENTS,
    ).map((a) => a.id);
    return { ids, with: null };
  }
  const agentId = q.of.accountId;
  try {
    StatusOps.requireAgent(access, agentId);
    return { ids: [agentId], with: q.with };
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
    // The other end of a conversation: theirs alone, of an agent homed here.
    const p = TenantAuth.principalOf(access);
    const agent = DirectorySql.selectAccount(sql, agentId);
    // Only once they've spoken: anyone else isn't told the agent is here.
    if (
      q.with === null ||
      q.with !== p.id ||
      agent?.kind !== "Bot" ||
      agent.ownerId !== entity.tenantId ||
      !TimelineSql.spokeWith(sql, agentId, p.id)
    )
      throw error;
    return { ids: [agentId], with: p.id };
  }
}

/** `GET /timeline`: newest first. */
function list(
  access: Tenant.ContextAccess,
  q: Timeline.Query,
  now: number,
): Timeline.Page {
  const { sql } = access.context;
  const readers = readersOf(access, q);
  const place = placeOf(q.before);
  const retainedSince = now - RetentionOps.KEEP_MS;
  const wanted = (k: Timeline.Kind): boolean =>
    readers.ids.length > 0 &&
    // A conversation is its messages.
    (readers.with === null || k === "message") &&
    (q.kinds.length === 0 || q.kinds.includes(k));
  const take = q.limit + 1;
  const keyed: Keyed[] = [];
  if (wanted("message")) {
    const [at, a] = boundFor(place, RANK.message);
    for (const m of TimelineSql.selectMessages(
      sql,
      readers.ids,
      readers.with,
      [at, a],
      take,
    ))
      keyed.push({
        key: [m.at, RANK.message, m.seq, 0],
        event: {
          id: "m" + String(m.seq),
          at: m.at,
          agentId: m.accountId,
          kind: "message",
          direction: m.direction,
          fromId: m.fromId,
          fromKind: m.fromKind,
          toId: m.toId,
          toKind: m.toKind,
          text: m.text,
          session: m.session,
        },
      });
  }
  if (wanted("status")) {
    const [at, a] = boundFor(place, RANK.status);
    for (const s of StatusSql.listOf(sql, readers.ids, [at, a], take))
      keyed.push({
        key: [s.at, RANK.status, s.id, 0],
        event: {
          id: "s" + String(s.id),
          at: s.at,
          agentId: s.agentId,
          kind: "status",
          status: s,
        },
      });
  }
  if (wanted("push")) {
    for (const r of ViewsSql.selectPushesOf(
      sql,
      readers.ids,
      retainedSince,
      boundFor(place, RANK.push),
      take,
    )) {
      const payload: unknown = JSON.parse(r.payload);
      const field = (name: string): string | null => {
        const v: unknown = isObject(payload) ? payload[name] : undefined;
        return typeof v === "string" && !/^0+$/.test(v) ? v : null;
      };
      keyed.push({
        key: [r.at, RANK.push, r.tenantId, r.seq],
        event: {
          id: "p" + String(r.tenantId) + "." + String(r.seq),
          at: r.at,
          agentId: r.accountId,
          kind: "push",
          repoId: r.repoId,
          ref: field("ref") ?? "",
          before: field("old"),
          after: field("new"),
        },
      });
    }
  }
  keyed.sort(newerFirst);
  const page = keyed.slice(0, q.limit);
  const last = page.at(-1);
  return {
    events: page.map((k) => k.event),
    next:
      keyed.length > q.limit && last !== undefined ? last.key.join(".") : null,
    retainedSince,
  };
}

export { list, parseRecord, record };

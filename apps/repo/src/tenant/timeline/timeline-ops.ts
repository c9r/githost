// The timeline aspect's ops: one list of what an agent said (its statuses), was told and told others
// (messages, whole) and pushed, what was done to it (acts: made, its grant, goals set, stops,
// funds, from auth's audit log copied here), and its sessions' moments (started, waiting, failed,
// ended, from its Account's stream), newest first, at its home. A lead's agents read
// together are the agents it made here (at most MAX_AGENTS), merged into one list.
//
// Who reads: whoever reads the agent's statuses (status-ops.ts: itself, its chain, the Tenant's
// owners), or for the agents one account made, whoever reads that account's. And the other end of a
// conversation reads that conversation alone: `with` set to itself, messages only.
//
// Who reads the messages among them is narrower (MECHANISMS.md section 6; ViewsOps.wordsSince): the
// agent itself, its person owner and its chain, with a full credential, and someone who came to be
// above it later (adopting it, say) the messages from then on. An organization's owner
// outside the chain reads the rest of the list, and of its messages only their own with the agent.
// A fine-grained token reads no message.
//
// Pushes are the agent's own acts wherever it acted, as views keeps them (90 days); the front
// leaves out the repositories its caller doesn't read, as it does for activity.
//
// No calls. A page is at most six index reads, one per kind (two for messages), each of at most `limit + 1` rows,
// merged by (at, kind, row) so a cursor lands exactly between two events; and for one agent's,
// a count of the steering notes it hasn't heard, over a partial index of only those.
//
// The stream (`steering`): an agent's statuses beside the notes that steer it, from a person or an
// agent above it in its chain, each with when its session heard it.
import type * as Audit from "@githost/lib/audit";
import * as ChainSince from "@githost/lib/chain-since";
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as StatusOps from "../status/status-ops.ts";
import * as StatusSql from "../status/status-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import { isInt, isObject, isStr, type Json } from "../tenant-parse.ts";
import * as ViewsOps from "../views/views-ops.ts";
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
    (v.session !== null && !isStr(v.session)) ||
    // The program a person sent it through; absent or null for one they sent themselves.
    (v.via !== undefined &&
      v.via !== null &&
      (!isStr(v.via) || v.via === "")) ||
    typeof v.steering !== "boolean"
  )
    return contract(
      "each message is {id, at, accountId, direction, fromId, fromKind, toId, toKind, text, session, via?, steering}",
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
    via: v.via ?? null,
    steering: v.steering,
  };
}

function heardOf(v: unknown): Timeline.Heard {
  if (
    !isObject(v) ||
    !isStr(v.id) ||
    v.id === "" ||
    !isInt(v.accountId) ||
    !isInt(v.at) ||
    (v.session !== null && !isStr(v.session))
  )
    return contract("each heard is {id, accountId, at, session}");
  return { id: v.id, accountId: v.accountId, at: v.at, session: v.session };
}

/** `POST /timeline/messages`'s body: at most MAX_RECORD of each. */
function parseRecord(body: Json): Timeline.RecordBody {
  if (
    !isObject(body) ||
    !Array.isArray(body.messages) ||
    body.messages.length > Timeline.MAX_RECORD ||
    !Array.isArray(body.heard) ||
    body.heard.length > Timeline.MAX_RECORD
  )
    return contract(
      "messages and heard are lists of at most " + String(Timeline.MAX_RECORD),
    );
  return {
    messages: body.messages.map(recordedOf),
    heard: body.heard.map(heardOf),
  };
}

/**
 * `POST /timeline/messages` (the Inbox's outbox): keep each message for its agent, then mark those
 * it heard. One for an account that isn't an agent homed here is left out: the Inbox asked the
 * directory, and this Tenant knows its own. The outbox is drained in order, so a message is here
 * before it's heard.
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
    for (const h of body.heard) TimelineSql.hear(sql, h);
  });
  return { recorded };
}

/** A kind's place among events at the same millisecond: higher first. */
const RANK: Readonly<Record<Timeline.Kind, number>> = {
  message: 3,
  status: 2,
  push: 1,
  act: 0,
  // At the same millisecond, what was said and done in a session comes after it started.
  session: -1,
};

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const textOrNull = (v: unknown): string | null =>
  typeof v === "string" ? v : null;
const stateOrNull = (v: unknown): Audit.State | null =>
  isRecord(v) ? v : null;

/** Who acted, as the entry has it: lib's Audit.By, or null for nobody or a shape this can't read. */
function byOf(v: unknown): Audit.By | null {
  if (!isRecord(v) || !isInt(v.id) || !Array.isArray(v.chain)) return null;
  const kind = (["user", "agent", "connector", "account"] as const).find(
    (k) => k === v.kind,
  );
  if (kind === undefined) return null;
  return {
    kind,
    id: v.id,
    owner: isInt(v.owner) ? v.owner : null,
    chain: v.chain.filter(isInt),
  };
}

/** An act from its audit row: its entry's own fields, read defensively, since any version wrote it. */
function actOf(r: TimelineSql.ActRow): Timeline.Act {
  const e: unknown = JSON.parse(r.entry);
  const entry = isRecord(e) ? e : {};
  const through = isRecord(entry.through) ? entry.through : {};
  const from = isRecord(entry.from) ? entry.from : {};
  return {
    id: "a" + String(r.seq),
    at: r.at,
    agentId: r.agentId,
    kind: "act",
    act: textOrNull(entry.act) ?? "",
    what: textOrNull(entry.what) ?? "",
    by: byOf(entry.by),
    admin: entry.admin === true,
    session: textOrNull(through.session),
    why: textOrNull(from.why),
    before: stateOrNull(entry.before),
    after: stateOrNull(entry.after),
  };
}

/**
 * A page's `machine` acts folded into visits: newest first, each person's acts on one agent within
 * VISIT_GAP_MS of each other become one visit, in the place of its newest. A shell open for longer is one
 * visit however quiet: read newest first, a `closed` holds the visit open until its `shell`. Other events
 * stay where they are.
 */
function foldVisits(
  events: readonly Timeline.Event[],
): readonly Timeline.Event[] {
  const out: Timeline.Event[] = [];
  /** The visit being gathered for each agent and person: its index in `out`, and shells closed in it not yet opened. */
  const open = new Map<string, { at: number; closed: number }>();
  for (const e of events) {
    if (e.kind !== "act" || e.what !== "machine") {
      out.push(e);
      continue;
    }
    const op = e.after?.["op"];
    const key = String(e.agentId) + "." + String(e.by?.id ?? "");
    const gathering = open.get(key);
    const was = gathering === undefined ? undefined : out[gathering.at];
    const closed = op === "closed" ? 1 : 0;
    const opened = op === "shell" ? 1 : 0;
    if (
      gathering !== undefined &&
      was?.kind === "visit" &&
      (gathering.closed > 0 || was.from - e.at <= Timeline.VISIT_GAP_MS)
    ) {
      out[gathering.at] = {
        ...was,
        id: "v" + e.id.slice(1),
        from: e.at,
        shell: was.shell + opened,
        took: was.took + (op === "take" ? 1 : 0),
        put: was.put + (op === "put" ? 1 : 0),
      };
      gathering.closed = Math.max(0, gathering.closed + closed - opened);
      continue;
    }
    open.set(key, { at: out.length, closed });
    out.push({
      id: "v" + e.id.slice(1),
      at: e.at,
      agentId: e.agentId,
      kind: "visit",
      by: e.by,
      from: e.at,
      to: e.at,
      session:
        typeof e.after?.["session"] === "string" ? e.after["session"] : null,
      shell: opened,
      took: op === "take" ? 1 : 0,
      put: op === "put" ? 1 : 0,
    });
  }
  return out;
}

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
      p.token !== null ||
      agent?.kind !== "Bot" ||
      agent.ownerId !== entity.tenantId ||
      !TimelineSql.spokeWith(sql, agentId, p.id)
    )
      throw error;
    return { ids: [agentId], with: p.id };
  }
}

/**
 * The messages the caller may read of `ids`' timelines, as sets to read: every one for the agents
 * whose words are theirs to read, from when they came to be above each, and their own conversation
 * with each otherwise.
 */
function wordsOf(
  access: Tenant.ContextAccess,
  ids: readonly number[],
  other: number | null,
): readonly {
  readonly of: readonly TimelineSql.Span[];
  readonly with: number | null;
}[] {
  const p = TenantAuth.principalOf(access);
  if (p.token !== null) return [];
  const spans = ids.map((id) => ({
    id,
    since: ViewsOps.wordsSince(access, id) ?? ChainSince.NEVER,
  }));
  const whole = spans.map(({ id, since }): TimelineSql.Span => [
    id,
    since,
    ChainSince.NEVER,
  ]);
  const own = spans.map(({ id, since }): TimelineSql.Span => [id, 0, since]);
  return [
    { of: whole, with: other },
    ...(other === null || other === p.id ? [{ of: own, with: p.id }] : []),
  ]
    .map((set) => ({ ...set, of: set.of.filter(([, from, to]) => from < to) }))
    .filter((set) => set.of.length > 0);
}

/** How many of the agents it made a whole read says the newest words of. */
const MADE_SAID = 20;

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
    for (const m of wordsOf(access, readers.ids, readers.with).flatMap((set) =>
      TimelineSql.selectMessages(
        sql,
        set.of,
        set.with,
        q.steering,
        [at, a],
        take,
      ),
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
          via: m.via,
          steering: m.steering === 1,
          heard:
            m.heardAt === null ? null : { at: m.heardAt, session: m.heardIn },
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
  if (wanted("act")) {
    const [at, a] = boundFor(place, RANK.act);
    for (const r of TimelineSql.selectActsOf(
      sql,
      readers.ids,
      q.what,
      [at, a],
      take,
    ))
      keyed.push({ key: [r.at, RANK.act, r.seq, 0], event: actOf(r) });
  }
  if (wanted("session")) {
    const [at, a] = boundFor(place, RANK.session);
    for (const r of TimelineSql.selectSessions(sql, readers.ids, [at, a], take))
      keyed.push({
        key: [r.at, RANK.session, r.seq, 0],
        event: {
          id: "n" + String(r.seq),
          at: r.at,
          agentId: r.accountId,
          kind: "session",
          session: r.session,
          moment: r.moment,
          why: r.why,
          until: r.until,
          detail: r.detail,
          by: r.byId,
        },
      });
  }
  keyed.sort(newerFirst);
  const page = keyed.slice(0, q.limit);
  // One agent's whole read: what it hasn't heard, and where it stands now.
  const whole =
    q.of.kind === "agent" && readers.with === null ? q.of.accountId : null;
  const last = page.at(-1);
  return {
    events: foldVisits(page.map((k) => k.event)),
    next:
      keyed.length > q.limit && last !== undefined ? last.key.join(".") : null,
    retainedSince,
    unheard: whole === null ? null : TimelineSql.countUnheard(sql, whole),
    latest: whole === null ? null : StatusSql.selectNow(sql, whole),
    made: whole === null ? [] : StatusSql.selectMadeNow(sql, whole, MADE_SAID),
  };
}

export { foldVisits, list, parseRecord, record };

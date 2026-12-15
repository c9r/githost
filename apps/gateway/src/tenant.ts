import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { CEILINGS } from "./ceilings";
import { budgetEntryPoints, CountedDurableObject } from "./counted";
import { applyAspectMigrations, type Migration } from "./migrate";
import type { Env } from "./env";
import {
  alarmBy,
  alone,
  backingOff,
  failed,
  prunePrefix,
  pruneByTime,
  retain,
  retainBy,
  succeeded,
} from "./retention";
import { isNamed } from "./crossed";
import { warnIfLarge } from "./storagewatch";
import { DEAD_BATCH, type Lost } from "./events/dead";
import retention0001 from "../migrations/retention/0001-due.sql";
import tenant0001 from "../migrations/tenant/0001-index.sql";
import tenant0002 from "../migrations/tenant/0002-views.sql";
import tenant0003 from "../migrations/tenant/0003-view-names.sql";
import tenant0004 from "../migrations/tenant/0004-principals.sql";
import tenant0005 from "../migrations/tenant/0005-facts.sql";
import tenant0006 from "../migrations/tenant/0006-exact-roles.sql";
import tenant0007 from "../migrations/tenant/0007-forget-private.sql";
import tenant0008 from "../migrations/tenant/0008-agent-last-active.sql";
import tenant0009 from "../migrations/tenant/0009-reach.sql";
import tenant0010 from "../migrations/tenant/0010-reach-sent.sql";
import tenant0011 from "../migrations/tenant/0011-repo-seqs.sql";
import tenant0012 from "../migrations/tenant/0012-access-login-case.sql";
import tenant0013 from "../migrations/tenant/0013-member-left.sql";
import tenant0014 from "../migrations/tenant/0014-applied-prefix.sql";
import tenant0015 from "../migrations/tenant/0015-team-resync.sql";
import tenant0016 from "../migrations/tenant/0016-seq-marks.sql";
import tenant0017 from "../migrations/tenant/0017-feed-agent-nocase.sql";
import tenant0018 from "../migrations/tenant/0018-org-first-seen.sql";
import { repoStub, tenantStub, accountStubByLogin } from "./env";
import kinds0001 from "../migrations/kinds/0001-tenant.sql";
import {
  forgetFacts,
  REACH_PAGE,
  REACH_RESEND_MS,
  setReach,
} from "./directory/facts-d1";
import type { RepoRow as SearchRepoRow, Search } from "./search/meta";
import {
  actorId,
  handleOf,
  isOrgEvent,
  type OrgEvent,
  type QueueBody,
  type RepoEvent,
  type StateMessage,
} from "./events/emit";
import {
  type EventQuery,
  FEED_KEEP_MS,
  FEED_PRUNE_PAGE,
  feedRow,
  legacyRole,
  MAX_TEAMS,
  type OutEvent,
  type Reader,
  type Readers,
  type RepoListItem,
  type RepoSummaryRow,
  slimData,
  TEAM_MEMBERS,
  teamKey,
} from "./events/feed";

/**
 * A tenant's own store (program reads.md, "Tenants: complete isolation"): one Durable Object per
 * root project, an organization or a person's own account, `TENANT.idFromName("t<accountId>")`.
 * It holds the tenant's index (feed, repository list, review index, members, teams, team grants),
 * and every read of those is one call here. Nothing global lives in it, and no request for one
 * tenant can reach another's: a request names the object by the tenant's id, which the directory
 * (the accounts D1) gives.
 *
 * Writer: the `index` consumer (ingest, one call per tenant per batch: src/events/queue.ts). Every
 * write is idempotent and order-free: events by (repository id, seq), state by the repository's
 * state version, membership, grants, and a repository's visibility and name by seq. (v0.1.0 filled each tenant from the Index it replaced; v0.2.0
 * deleted the Index: docs/selfhost/upgrading.md, "Required stops".)
 */

/** This class's schema migrations, in the order they apply. Append only (docs/selfhost/upgrading.md). */
/**
 * Logins one roles() call resolves: every ancestor a collaborators page can ask about (100
 * accounts, each a chain of at most MAX_CHAIN, 8).
 */
export const ROLES_MAX = 800;
export const TENANT_MIGRATIONS: readonly Migration[] = [
  { aspect: "tenant", version: 1, name: "index", sql: tenant0001 },
  // When each retention pass is next due (src/retention.ts).
  { aspect: "retention", version: 1, name: "due", sql: retention0001 },
  // A person's view across tenants: readers and the outbox as a source, views as a home.
  { aspect: "tenant", version: 2, name: "views", sql: tenant0002 },
  // Fed repositories by name, for LIVE_NAME on view_repos.
  { aspect: "tenant", version: 3, name: "view-names", sql: tenant0003 },
  { aspect: "tenant", version: 4, name: "principals", sql: tenant0004 },
  { aspect: "tenant", version: 5, name: "facts", sql: tenant0005 },
  // Each grant's exact role, for the collaborators list (people()).
  { aspect: "tenant", version: 6, name: "exact-roles", sql: tenant0006 },
  // v0.3.0: the directory forgets private repositories\' search facts.
  { aspect: "tenant", version: 7, name: "forget-private", sql: tenant0007 },
  { aspect: "tenant", version: 8, name: "agent-last-active", sql: tenant0008 },
  // Logins whose repository count may have changed, for the directory's account_reach.
  { aspect: "tenant", version: 9, name: "reach", sql: tenant0009 },
  { aspect: "tenant", version: 10, name: "reach-sent", sql: tenant0010 },
  // The seq each repository's visibility and name were last set by, so a late event can't undo them.
  { aspect: "tenant", version: 11, name: "repo-seqs", sql: tenant0011 },
  // Collaborators' logins lowercased, so a removal spelled differently from the grant removes it.
  { aspect: "tenant", version: 12, name: "access-login-case", sql: tenant0012 },
  // Each login's latest removal from the org, which a re-add doesn't overwrite.
  { aspect: "tenant", version: 13, name: "member-left", sql: tenant0013 },
  // How far each repository's events are applied without a gap, for notify's wait (readersOf).
  { aspect: "tenant", version: 14, name: "applied-prefix", sql: tenant0014 },
  // One resync of the org's team memberships from its Account DO (resyncTeams).
  { aspect: "tenant", version: 15, name: "team-resync", sql: tenant0015 },
  // Which seq_early rows are applied events and which are notify's marks of seqs seen (advance).
  { aspect: "tenant", version: 16, name: "seq-marks", sql: tenant0016 },
  // The feed\'s ?agent= under any casing of the login (feed_agent_nocase).
  { aspect: "tenant", version: 17, name: "feed-agent-nocase", sql: tenant0017 },
  // Where org event tracking starts: 0 for a new tenant, the first seen for one from before (orgStart).
  { aspect: "tenant", version: 18, name: "org-first-seen", sql: tenant0018 },
  // users-and-agents: a person's kind is "user" in rows stored as "human".
  { aspect: "kinds", version: 1, name: "user", sql: kinds0001 },
];

type TeamPage = {
  seq: number;
  rows: { tid: number; login: string }[];
  done: boolean;
};

/** Team memberships one resync step asks the org's Account DO for (Account.teamPage). */
export const TEAM_RESYNC_PAGE = 500;
/** Members, collaborators or team grants one resync step asks for (Account.memberPage, Repo.accessPage). */
export const RESYNC_PAGE = 500;
/** The jobs resync() runs, each a call to its source; step() runs the rest. */
const RESYNCS = "('members', 'teams', 'sync')";

/**
 * How long a gap in a repository's applied events is waited for. An event the index never gets
 * (one that went to the dead-letter queue, or from before this tenant knew the repository) would
 * otherwise hold every later notification back: past this, notify stops waiting for it.
 */
export const GAP_MS = 60_000;

/**
 * The quiet-loss check (quietCheck), the backstop to the dead-letter consumer (noteLost): how often
 * a tenant compares each source's last event seq with what it has applied, how many sources one
 * alarm asks (one call each, only in an alarm that took no resync page), and how far apart a
 * sweep's alarms are. A source ahead gets a mark in seq_early, which ages into a resync like any
 * gap. It catches what no dead letter names: a loss that never reached a queue's consumer.
 */
export const CHECK_EVERY_MS = 86_400_000;
export const CHECK_CALLS = 3;
const CHECK_PACE_MS = 500;

/**
 * Feed cursors: each tenant's seqs start at its own base, (1 + id mod 4095) · 2^40, so a cursor
 * from another tenant's feed (or the Index's, all below 2^40) is told apart and answered 410
 * rather than read as this feed's position. 2^40 events per tenant; the largest base is below 2^53.
 */
export const FEED_SLOT = 2 ** 40;
export const feedBase = (t: number) => (1 + (t % 4095)) * FEED_SLOT;
/** The old `review.*` event types (removed, CHANGELOG v0.3.0): older Repo DO rows may still carry them, and a Tenant never stores them, so the feed never serves them. */
const isReviewAlias = (type: string) => type.startsWith("review.");

// feedBase(t) - 1 is the head of an empty feed, so a cursor from before the first event.
const sameSlot = (t: number, cursor: number) =>
  cursor === feedBase(t) - 1 ||
  Math.floor(cursor / FEED_SLOT) === 1 + (t % 4095);

/** A cursor this tenant's feed can't answer: another tenant's, or older than the 90-day window. `through`: where to resume. */
export class CursorGone extends Error {
  constructor(readonly through: number) {
    super("cursor older than the feed's window, or another feed's");
  }
}

/** The tenant id of the built-in acceptance org (the directory's first account): site admins and the admin token administer it. */
export const ACCEPTANCE_TENANT = 1;
/** Pairs one recheck page looks at, pages per alarm, and homes one delivery round calls. */
export const RECHECK_PAGE = 100;
export const RECHECK_PAGES = 4;
export const DELIVER_HOMES = 8;
/** At most this many index seeks for homes past those of the oldest items (homesDue). */
export const HOME_SEEKS = 16;
/** The oldest resync jobs looked at for one whose source isn't backing off (resyncDue). */
export const RESYNC_LOOK = 50;
export const DELIVER_ITEMS = 300;
export const DELIVER_BYTES = 200 * 1024;
/** How long a direct removal's hide holds back older views. */
export const HIDE_MS = 10 * 60_000;

/** A repository's summary as homes keep it (view_repos). */
type RepoRow = {
  rid: number;
  repo: string;
  visibility: string;
  created_at: number | null;
  head: string | null;
  refs: number;
  updated_at: number | null;
  last_push: string | null;
  open_reviews: number;
  state_v: number;
  description?: string | null;
};
/** What a source sends a home. */
export type FanItem =
  | {
      k: "view";
      login: string;
      rid: number;
      role: string;
      at: number;
      repo: RepoRow;
    }
  | { k: "unview"; login: string; rid: number; at: number }
  | { k: "repo"; repo: RepoRow }
  | {
      k: "feed";
      rid: number;
      repo: string;
      repo_seq: number;
      type: string;
      agent: string;
      agent_id: number | null;
      kind: string;
      at: number;
      data: string;
    }
  | {
      k: "review";
      rid: number;
      repo: string;
      kind: string;
      number: number;
      state: string;
      updated_at: number;
      data: string;
      v: number;
    };

const FAN_KINDS: ReadonlySet<string> = new Set([
  "view",
  "unview",
  "repo",
  "feed",
  "review",
] satisfies FanItem["k"][]);

/**
 * An outbox row's item, as written (`satisfies FanItem` at each write), or none for a kind this
 * version doesn't know (a row written by another version during a deploy): it isn't sent.
 */
function fanItemOf(text: string): FanItem[] {
  const v: unknown = JSON.parse(text);
  return typeof v === "object" &&
    v !== null &&
    "k" in v &&
    typeof v.k === "string" &&
    FAN_KINDS.has(v.k)
    ? [v as FanItem]
    : [];
}

/** Legacy role → rank (0: none). */
/** GitHub's five roles, least first, for a collaborator's exact role (people()). */
const EXACT = ["read", "triage", "write", "maintain", "admin"] as const;
export type ExactRole = (typeof EXACT)[number];
/** A grant's exact role as an event names it (GitHub's permission names too), or null. */
const exactRole = (r: unknown): ExactRole | null => {
  const v =
    typeof r === "string"
      ? (({ pull: "read", push: "write" } as Record<string, string>)[r] ?? r)
      : null;
  return (EXACT as readonly string[]).includes(v ?? "")
    ? (v as ExactRole)
    : null;
};
/** The exact role of a three-level one (a grant recorded before v6, a base role). */
const fromLegacy = (r: string | null): ExactRole | null =>
  r === "admin"
    ? "admin"
    : r === "writer"
      ? "write"
      : r === "reader"
        ? "read"
        : null;
/** Sources highest role first (the highest is role_name's), in walk order among equals. */
export const bySourceRole = <T extends { role_name: ExactRole }>(xs: T[]) =>
  [...xs].sort(
    (a, b) => EXACT.indexOf(b.role_name) - EXACT.indexOf(a.role_name),
  );
const maxExact = (a: ExactRole | null, b: ExactRole | null) =>
  a === null
    ? b
    : b === null
      ? a
      : EXACT.indexOf(a) >= EXACT.indexOf(b)
        ? a
        : b;
const RANK = (e: string) =>
  `CASE ${e} WHEN 'admin' THEN 3 WHEN 'writer' THEN 2 WHEN 'reader' THEN 1 ELSE 0 END`;
const roleOf = (rank: number) =>
  rank >= 3 ? "admin" : rank === 2 ? "writer" : rank === 1 ? "reader" : null;
/**
 * The rank (0–3) of the lowercased login `?` on the repository row aliased `r`, from every source
 * this tenant knows: direct, owner, a Bot's User owner, org owner and base role (the repository's
 * owner being this tenant's org), team grants via membership, and site admins (acceptance's
 * tenant only). Six placeholders, all the login.
 */
const RANK_SQL = (r = "r") => `MAX(
  COALESCE((SELECT ${RANK("a.role")} FROM access a WHERE a.rid = ${r}.id AND lower(a.login) = ?), 0),
  CASE WHEN ${r}.owner = ? THEN 3 ELSE 0 END,
  COALESCE((SELECT 3 FROM accounts bo JOIN accounts bu ON bu.login = bo.bot_owner AND bu.type = 'User' WHERE bo.login = ${r}.owner AND bo.bot_owner = ?), 0),
  COALESCE((SELECT CASE m.role WHEN 'admin' THEN 3 ELSE COALESCE((SELECT ${RANK("b.base")} FROM org_base b), 0) END
    FROM org_members m WHERE m.login = ? AND m.role IS NOT NULL AND EXISTS (SELECT 1 FROM accounts o WHERE o.login = ${r}.owner AND o.type = 'Organization')), 0),
  COALESCE((SELECT MAX(${RANK("g.role")}) FROM team_grants g JOIN team_members tm ON tm.tid = g.tid
    WHERE g.rid = ${r}.id AND g.role IS NOT NULL AND tm.login = ? AND tm.present = 1), 0),
  COALESCE((SELECT 3 FROM site_admins s WHERE s.login = ? AND s.admin = 1), 0))`;
const rankArgs = (lc: string) => [lc, lc, lc, lc, lc, lc];
/** The repositories a login reaches here, its own and those fed to it: rankArgs(lc), then lc. */
const REACH_SQL = `(SELECT COUNT(*) FROM repos r WHERE r.deleted = 0 AND r.created_at IS NOT NULL AND ${RANK_SQL()} > 0) + (SELECT COUNT(*) FROM views WHERE login = ?)`;
/** A repository row (alias `r`) that holds its name: no live row with a larger id has the same name (a recreation whose older namesake's rename or deletion hasn't arrived yet). */
const LIVE_NAME = (r: string, table = "repos", id = "id") =>
  `NOT EXISTS (SELECT 1 FROM ${table} n WHERE lower(n.repo) = lower(${r}.repo) AND n.${id} > ${r}.${id}${table === "repos" ? " AND n.deleted = 0" : ""})`;
/** GET /api/agents: candidates looked at per call, and shared repositories listed per principal. */
/** Tenant v5's fill: repositories a run (one D1 query each). */
export const FACTS_PAGE = 200;
export const PRINCIPAL_SCAN = 200;
/** Shared repositories per principal: in a list, and for one (`/api/agents/:name`). */
export const PRINCIPAL_REPOS_LISTED = 10;
export const PRINCIPAL_REPOS = 100;
/** Rows looked at per call, about (each one two ranks): past it the page ends early. */
export const PRINCIPAL_WORK = 5000;
const ROLE_CASE = (rk: string) =>
  `CASE WHEN ${rk} >= 3 THEN 'admin' WHEN ${rk} = 2 THEN 'writer' ELSE 'reader' END`;
const REPO_COLS =
  "r.id AS rid, r.repo, r.visibility, r.created_at, r.head, r.refs, r.updated_at, r.last_push, r.open_reviews, r.state_v, r.description";
/** A repository description as the index keeps it: GitHub's 350 characters at most. */
export const MAX_REPO_DESCRIPTION = 350;
const boundedDescription = (d: string | null): string | null =>
  d === null ? null : d.slice(0, MAX_REPO_DESCRIPTION);

type SummaryRow = {
  repo: string;
  id: number | null;
  description: string | null;
  created_at: number | null;
  head: string | null;
  refs: number;
  updated_at: number | null;
  last_push: string | null;
  open_reviews: number;
};
/** A `last_push` column (JSON, or NULL before any push) as the list shows it. */
const lastPushOf = (col: string | null): RepoSummaryRow["lastPush"] =>
  col !== null ? (JSON.parse(col) as RepoSummaryRow["lastPush"]) : null;
const summary = (r: SummaryRow) => ({
  name: r.repo,
  id: r.id,
  createdAt: r.created_at ?? 0,
  defaultBranch: r.head,
  refs: r.refs,
  openReviews: r.open_reviews,
  updatedAt: r.updated_at,
  lastPush: lastPushOf(r.last_push),
  description: r.description,
});
type EventRow = {
  seq: number;
  repo: string;
  type: string;
  agent: string;
  agent_id: number | null;
  kind: string;
  at: number;
  data: string;
};
const outEvent = (r: EventRow): OutEvent => ({
  ...(JSON.parse(r.data) as Record<string, unknown>),
  id: r.seq,
  cursor: String(r.seq),
  at: r.at,
  repo: r.repo,
  agent: r.agent,
  agent_id: r.agent_id,
  kind: r.kind,
  type: r.type,
});

/** A handle's owner, lowercased (`acceptance` for a bare name). */
const ownerOf = (handle: string) =>
  handle.includes("/")
    ? handle.slice(0, handle.indexOf("/")).toLowerCase()
    : "acceptance";
/** The actor's account id for the feed: null for one with none (the built-in administrator). */
const agentId = (ev: RepoEvent) => actorId(ev.actor);
const kindOf = (ev: RepoEvent) =>
  ev.actor.kind ?? (ev.actor.type === "Bot" ? "agent" : "user");
/** A login from an event's payload, lowercased; null when there isn't one. */
const lc = (v: unknown) =>
  typeof v === "string" && v !== "" ? v.toLowerCase() : null;
/** A payload field that should be an object, or undefined when it isn't one. */
const field = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
/** An org's base role ("none" is none). */
const baseOf = (v: unknown) =>
  typeof v === "string" && v !== "none" ? legacyRole(v) : null;

/** Where a role on a repository comes from (`sources` in GET /repos/:o/:r/collaborators; ours). */
export type PeopleSource = {
  kind: "direct" | "team" | "org" | "owner";
  team?: string;
  role_name: ExactRole;
};
export interface PeopleRow {
  /** Lowercased. */
  login: string;
  /** The highest of its sources' roles. */
  role: ExactRole;
  sources: PeopleSource[];
  /** A direct grant's ref patterns (`outside`), null for every ref. */
  refs: string[] | null;
}

export class Tenant extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.Tenant);
  }

  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    const applied = applyAspectMigrations(ctx.storage, TENANT_MIGRATIONS);
    // A migration that queued rechecks (v12's) runs them now, not at the tenant's next event.
    if (applied.length > 0 && this.busy())
      void ctx.blockConcurrencyWhile(() => alarmBy(ctx.storage, Date.now()));
  }

  private meta(k: string): string | undefined {
    return this.sql
      .exec<{ v: string }>("SELECT v FROM tenant_meta WHERE k = ?", k)
      .toArray()[0]?.v;
  }

  /** Whether the query answers any row. */
  private has(query: string, ...args: unknown[]): boolean {
    return this.sql.exec(query, ...args).toArray().length > 0;
  }

  /** `login`'s (lowercased) role in this tenant's org, or undefined when it isn't a member. */
  private memberRole(login: string): string | undefined {
    return this.sql
      .exec<{ role: string }>(
        "SELECT role FROM org_members WHERE login = ? AND role IS NOT NULL",
        login,
      )
      .toArray()[0]?.role;
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec(
      "INSERT INTO tenant_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      k,
      v,
    );
  }

  /** This object's tenant id: set by its first write, which names it (reads never need it). */
  private tenantId(t: number): number {
    const had = this.meta("tenant");
    if (had !== undefined && Number(had) !== t)
      throw new Error(`tenant ${t} written to t${had}`);
    if (had === undefined) {
      this.setMeta("tenant", String(t));
      // This tenant's feed cursors start at its own base (FEED_SLOT).
      this.sql.exec(
        "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'feed'",
        feedBase(t) - 1,
      );
      this.sql.exec(
        "INSERT INTO sqlite_sequence (name, seq) SELECT 'feed', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'feed')",
        feedBase(t) - 1,
      );
    }
    return t;
  }

  private self(): number {
    return Number(this.meta("tenant") ?? 0);
  }

  override async alarm(): Promise<void> {
    // Each pass stands alone (src/retention.ts alone, retain and failed): one that throws is
    // logged, the rest still run, and it is tried again backing off from a minute to an hour while
    // it keeps failing; a resync source or a home that can't answer backs off on its own, and the
    // others go on. A subrequest budget overrun propagates.
    const st = this.ctx.storage;
    // Who reads what (bounded pages), then their homes' items (bounded rounds).
    await alone(st, "recheck", Date.now(), () => {
      for (let i = 0; i < RECHECK_PAGES && this.step(); i++);
      st.transactionSync(() => this.ageGaps(Date.now()));
    });
    // A resync page or a check of sources, never both: the alarm's calls stay bounded.
    const resyncing = this.has(`SELECT 1 FROM jobs WHERE kind IN ${RESYNCS}`);
    await this.resync();
    if (!resyncing)
      await alone(st, "quiet", Date.now(), () => this.quietCheck(Date.now()));
    await alone(st, "facts", Date.now(), () => this.fillFacts());
    await alone(st, "private", Date.now(), () => this.forgetPrivate());
    await this.deliver();
    await alone(st, "reach", Date.now(), () => this.sendReach());
    const now = Date.now();
    this.sql.exec("DELETE FROM hides WHERE at < ?", now - HIDE_MS);
    if (this.busy(now)) await alarmBy(st, now);
    await this.gapAlarm();
    await this.checkAlarm(now);
    await retain(this.ctx.storage, "feed", now, (n) => this.pruneFeed(n));
    await retain(this.ctx.storage, "reviews", now, (n) =>
      pruneByTime(this.sql, {
        table: "review_index",
        time: "updated_at",
        where: "state IN ('closed', 'merged')",
        cutoff: n - FEED_KEEP_MS,
        keepMs: FEED_KEEP_MS,
        page: FEED_PRUNE_PAGE,
        now: n,
      }),
    );
    await alone(st, "size", now, () => warnIfLarge(st, "a Tenant DO"));
  }

  /**
   * A page of the logins whose count may have changed (reach_due), counted and sent to the
   * directory's account_reach: those homed here and those of no known home (the directory keeps only
   * a home's count). One D1 call, none when nothing is due or no count changed (reach_sent:
   * the same count, sent within REACH_RESEND_MS). The marks it counted go; a login marked again
   * meanwhile stays for the next page. False when the call failed (the alarm retries).
   */
  private async sendReach(): Promise<boolean> {
    const due = this.sql
      .exec<{ login: string; n: number }>(
        "SELECT login, n FROM reach_due ORDER BY login LIMIT ?",
        REACH_PAGE,
      )
      .toArray();
    if (due.length === 0) return true;
    const self = this.self();
    const counts = due
      .filter((d) => {
        const home = this.sql
          .exec<{ tenant: number }>(
            "SELECT tenant FROM homes WHERE login = ?",
            d.login,
          )
          .toArray()[0]?.tenant;
        return home === undefined || home === self;
      })
      .map((d) => ({ login: d.login, repos: this.reach(d.login) }));
    const now = Date.now();
    const changed = counts.filter((c) => {
      const last = this.sql
        .exec<{ repos: number; at: number }>(
          "SELECT repos, at FROM reach_sent WHERE login = ?",
          c.login,
        )
        .toArray()[0];
      return (
        last === undefined ||
        last.repos !== c.repos ||
        now - last.at >= REACH_RESEND_MS
      );
    });
    if (changed.length > 0) {
      // A directory that can't answer: the alarm's pass backs off and sends again (alone).
      await setReach(this.env, self, changed);
      this.sql.exec(
        "INSERT INTO reach_sent (login, repos, at) SELECT value->>0, value->>1, ? FROM json_each(?) WHERE true ON CONFLICT (login) DO UPDATE SET repos = excluded.repos, at = excluded.at",
        now,
        JSON.stringify(changed.map((c) => [c.login, c.repos])),
      );
    }
    this.sql.exec(
      "DELETE FROM reach_due WHERE (login, n) IN (SELECT value->>0, value->>1 FROM json_each(?))",
      JSON.stringify(due.map((d) => [d.login, d.n])),
    );
    return true;
  }

  /** How many repositories `lc` reaches from here: those it ranks on, and those fed to it (views). */
  private reach(lc: string): number {
    return this.sql
      .exec<{ repos: number }>(
        `SELECT ${REACH_SQL} AS repos`,
        ...rankArgs(lc),
        lc,
      )
      .one().repos;
  }

  /** Mark `lc`'s repository count as possibly changed (sendReach counts it). */
  private due(lc: string): void {
    this.sql.exec(
      "INSERT INTO reach_due (login) VALUES (?) ON CONFLICT (login) DO UPDATE SET n = n + 1",
      lc,
    );
  }

  /**
   * Tenant v7's backfill (the facts contract): the directory forgets the search facts of this
   * tenant's private repositories, FACTS_PAGE ids a run, one D1 call. Only after v5's fill,
   * which reads them. Done when `private_after` is gone.
   */
  private async forgetPrivate(): Promise<void> {
    if (this.has("SELECT 1 FROM tenant_meta WHERE k = 'facts_after'")) return;
    const after = this.sql
      .exec<{ v: string }>(
        "SELECT v FROM tenant_meta WHERE k = 'private_after'",
      )
      .toArray()[0]?.v;
    if (after === undefined) return;
    const ids = this.sql
      .exec<{ id: number }>(
        "SELECT id FROM repos WHERE id > ? AND deleted = 0 AND visibility IS NOT 'public' ORDER BY id LIMIT ?",
        Number(after),
        FACTS_PAGE,
      )
      .toArray()
      .map((r) => r.id);
    if (ids.length > 0) await forgetFacts(this.env, ids);
    if (ids.length < FACTS_PAGE)
      this.sql.exec("DELETE FROM tenant_meta WHERE k = 'private_after'");
    else
      this.sql.exec(
        "UPDATE tenant_meta SET v = ? WHERE k = 'private_after'",
        String(ids[ids.length - 1]),
      );
  }

  /**
   * Tenant v5's fill: existing repositories' descriptions from the directory (the accounts D1
   * repo_facts), FACTS_PAGE ids a run, one D1 query, each change fanned to the homes that read it.
   * Done when `facts_after` is gone. New facts arrive with state messages (applyState).
   */
  private async fillFacts(): Promise<void> {
    const after = this.sql
      .exec<{ v: string }>("SELECT v FROM tenant_meta WHERE k = 'facts_after'")
      .toArray()[0]?.v;
    if (after === undefined) return;
    const ids = this.sql
      .exec<{ id: number }>(
        "SELECT id FROM repos WHERE id > ? AND deleted = 0 ORDER BY id LIMIT ?",
        Number(after),
        FACTS_PAGE,
      )
      .toArray()
      .map((r) => r.id);
    const got =
      ids.length > 0
        ? (
            await this.env.accounts
              .prepare(
                "SELECT id, description FROM repo_facts WHERE id IN (SELECT value FROM json_each(?))",
              )
              .bind(JSON.stringify(ids))
              .all<{ id: number; description: string | null }>()
          ).results
        : [];
    this.ctx.storage.transactionSync(() => {
      for (const g of got)
        if (
          g.description !== null &&
          this.sql.exec(
            "UPDATE repos SET description = ? WHERE id = ? AND description IS NULL",
            boundedDescription(g.description),
            g.id,
          ).rowsWritten > 0
        ) {
          const row = this.repoRow(g.id);
          if (row !== undefined) this.fan(g.id, { k: "repo", repo: row });
        }
      if (ids.length < FACTS_PAGE)
        this.sql.exec("DELETE FROM tenant_meta WHERE k = 'facts_after'");
      else
        this.sql.exec(
          "UPDATE tenant_meta SET v = ? WHERE k = 'facts_after'",
          String(ids[ids.length - 1]),
        );
    });
    if (ids.length === FACTS_PAGE) await alarmBy(this.ctx.storage, Date.now());
  }

  /** One page of the feed's rows past FEED_KEEP_MS, and the window's new start (a cursor below it answers 410). */
  private pruneFeed(now: number): number | undefined {
    return prunePrefix(this.sql, {
      table: "feed",
      key: "seq",
      time: "at",
      cutoff: now - FEED_KEEP_MS,
      keepMs: FEED_KEEP_MS,
      page: FEED_PRUNE_PAGE,
      now,
      before: (through) =>
        this.sql.exec(
          "INSERT INTO feed_window (id, through, at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET through = max(through, excluded.through), at = excluded.at",
          through,
          now,
        ),
    }).next;
  }

  /** The retention passes are due by when what was just written can expire. */
  private async schedule(addedFeed: boolean): Promise<void> {
    if (addedFeed)
      await retainBy(this.ctx.storage, "feed", Date.now() + FEED_KEEP_MS);
    await retainBy(this.ctx.storage, "reviews", Date.now() + FEED_KEEP_MS);
  }

  // ---- writes: the `index` consumer, one call per tenant per batch ----

  /**
   * Apply this tenant's messages from one batch (the consumer routed them here by their tenant).
   * Idempotent; order across repositories doesn't matter. Messages without a repository id (from
   * Repo DOs older than ids) belong to no tenant.
   */
  async ingest(
    tenant: number,
    bodies: QueueBody[],
    homes: Record<string, number> = {},
  ): Promise<{ added: number }> {
    let added = 0;
    this.ctx.storage.transactionSync(() => {
      const t = this.tenantId(tenant);
      for (const [login, home] of Object.entries(homes))
        this.sql.exec(
          "INSERT INTO homes (login, tenant) VALUES (?, ?) ON CONFLICT (login) DO UPDATE SET tenant = excluded.tenant",
          login.toLowerCase(),
          home,
        );
      for (const b of bodies) {
        if (b.type === "githost.state") this.applyState(b as StateMessage);
        else if (isOrgEvent(b)) this.applyOrgEvent(b);
        else added += this.applyEvent(t, b as RepoEvent);
      }
    });
    await this.schedule(added > 0);
    await this.gapAlarm();
    await this.checkAlarm(Date.now());
    if (this.busy()) await alarmBy(this.ctx.storage, Date.now());
    return { added };
  }

  // ---- a person's view across tenants, as the source: readers, rechecks, the outbox ----

  /** Rechecks or items waiting. */
  /**
   * Whether the alarm has work it can do now: work backing off after a failure doesn't count, since
   * its own backoff brings the alarm back for it (src/retention.ts failed).
   */
  private busy(now = Date.now()): boolean {
    return (
      this.has(`SELECT 1 FROM jobs WHERE kind NOT IN ${RESYNCS} LIMIT 1`) ||
      this.resyncDue(now) !== undefined ||
      this.homesDue(now).length > 0 ||
      (this.has("SELECT 1 FROM reach_due LIMIT 1") &&
        !backingOff(this.sql, "reach", now)) ||
      (this.has("SELECT 1 FROM tenant_meta WHERE k = 'facts_after'") &&
        !backingOff(this.sql, "facts", now)) ||
      (this.has("SELECT 1 FROM tenant_meta WHERE k = 'private_after'") &&
        !backingOff(this.sql, "private", now))
    );
  }

  /** Queue a recheck (a repeat starts the same one over: the state it rechecks changed again). */
  private job(
    kind: "repo" | "login" | "all" | "copy" | "sync",
    arg: string | number,
  ): void {
    this.sql.exec(
      "INSERT INTO jobs (kind, arg) VALUES (?, ?) ON CONFLICT (kind, arg) DO UPDATE SET after = ''",
      kind,
      String(arg),
    );
  }

  /** An item for every home that reads repository `rid`. */
  private fan(rid: number, item: FanItem): void {
    this.sql.exec(
      "INSERT INTO outbox (home, item) SELECT DISTINCT home, ? FROM readers WHERE rid = ?",
      JSON.stringify(item),
      rid,
    );
  }

  private repoRow(rid: number): RepoRow | undefined {
    return this.sql
      .exec<RepoRow>(
        `SELECT ${REPO_COLS} FROM repos r WHERE r.id = ? AND r.deleted = 0`,
        rid,
      )
      .toArray()[0];
  }

  /**
   * Whether `login` (lowercased) reads repository `rid` here, against what its home was last told:
   * a new or changed role is a `view` for its home (and, for a home that had no reader of the
   * repository, a copy of its recent feed and reviews), a lost one an `unview`. Logins homed here
   * read this tenant directly; logins without a known home aren't fed.
   */
  private check(rid: number, login: string): void {
    const self = this.self();
    const home = this.sql
      .exec<{ tenant: number }>(
        "SELECT tenant FROM homes WHERE login = ?",
        login,
      )
      .toArray()[0]?.tenant;
    if (home === undefined || home === self) this.due(login);
    const cur = this.sql
      .exec<{ role: string; home: number }>(
        "SELECT role, home FROM readers WHERE rid = ? AND login = ?",
        rid,
        login,
      )
      .toArray()[0];
    const rk =
      home === undefined || home === self
        ? 0
        : (this.sql
            .exec<{ rk: number }>(
              `SELECT ${RANK_SQL()} AS rk FROM repos r WHERE r.id = ? AND r.deleted = 0 AND r.created_at IS NOT NULL`,
              ...rankArgs(login),
              rid,
            )
            .toArray()[0]?.rk ?? 0);
    const role = roleOf(rk);
    const now = Date.now();
    if (cur !== undefined && (role === null || cur.home !== home)) {
      this.sql.exec(
        "DELETE FROM readers WHERE rid = ? AND login = ?",
        rid,
        login,
      );
      this.sql.exec(
        "INSERT INTO outbox (home, item) VALUES (?, ?)",
        cur.home,
        JSON.stringify({ k: "unview", login, rid, at: now } satisfies FanItem),
      );
    }
    if (
      role === null ||
      home === undefined ||
      (cur !== undefined && cur.role === role && cur.home === home)
    )
      return;
    const fresh = !this.has(
      "SELECT 1 FROM readers WHERE rid = ? AND home = ? LIMIT 1",
      rid,
      home,
    );
    this.sql.exec(
      "INSERT INTO readers (rid, login, home, role) VALUES (?, ?, ?, ?) ON CONFLICT (rid, login) DO UPDATE SET home = excluded.home, role = excluded.role",
      rid,
      login,
      home,
      role,
    );
    this.sql.exec(
      "INSERT INTO outbox (home, item) VALUES (?, ?)",
      home,
      JSON.stringify({
        k: "view",
        login,
        rid,
        role,
        at: now,
        repo: this.repoRow(rid)!,
      } satisfies FanItem),
    );
    if (fresh) this.job("copy", `${rid}:${home}`);
  }

  /**
   * One page of the oldest resync, one call to its source, which keeps the authoritative record;
   * the tenant's copy is set to it as of the source's last event seq (rows a newer event wrote
   * stay). `members` (an org's members and base role, from its Account DO; then `teams`), `teams`
   * (its team memberships: tenant migration 15, and after `members`), and `sync` (a repository's
   * visibility, name, collaborators and team grants, from its Repo DO). A resync follows an event
   * lost for good (ageGaps). Each page sets the rows in the range it covers, from past the job's
   * cursor to its last key (to the end on the last page), so a resync cut short leaves nothing
   * wrong. False when the call failed (the alarm retries).
   */
  private async resync(): Promise<boolean> {
    const j = this.resyncDue(Date.now());
    if (j === undefined) return true;
    const drop = () =>
      this.sql.exec(
        "DELETE FROM jobs WHERE kind = ? AND arg = ?",
        j.kind,
        j.arg,
      );
    try {
      if (j.kind === "sync") {
        const rid = Number(j.arg);
        const name = this.sql
          .exec<{ repo: string }>(
            "SELECT repo FROM repos WHERE id = ? AND deleted = 0",
            rid,
          )
          .toArray()[0]?.repo;
        if (name === undefined) return (drop(), true);
        const at = (
          j.after === "" ? { k: "c", a: "" } : JSON.parse(j.after)
        ) as { k: "c" | "t"; a: string };
        const page = await repoStub(
          this.env,
          name.includes("/") ? name : `acceptance/${name}`,
        ).accessPage(
          at.k === "c" ? "collaborators" : "teams",
          at.a,
          RESYNC_PAGE,
        );
        // Gone, or this name is another repository's now: nothing here to set.
        if (page === null || page.id !== rid) return (drop(), true);
        this.ctx.storage.transactionSync(() => {
          if (this.jobMoved(j)) return;
          this.applyRepoPage(rid, at, page);
        });
        return true;
      }
      const org = this.orgLogin();
      if (org === undefined) return (drop(), true);
      if (j.kind === "members") {
        const page = await accountStubByLogin(this.env, org).memberPage(
          j.after,
          RESYNC_PAGE,
        );
        this.ctx.storage.transactionSync(() => {
          if (this.jobMoved(j)) return;
          // The org's own row too: its `created` event, lost, would leave its repositories
          // without their org (RANK_SQL's member term).
          if (j.after === "")
            this.setAccount(org, this.self(), "Organization", null, page.seq);
          this.applyMemberPage(j.after, page);
        });
        return true;
      }
      const after =
        j.after === "" ? null : (JSON.parse(j.after) as [number, string]);
      const page = await accountStubByLogin(this.env, org).teamPage(
        after,
        TEAM_RESYNC_PAGE,
      );
      this.ctx.storage.transactionSync(() => {
        if (this.jobMoved(j)) return;
        this.applyTeamPage(after, page);
      });
      return true;
    } catch (e) {
      if (isNamed(e, "SubrequestBudgetExceeded")) throw e;
      // This source backs off; the others' resyncs go on meanwhile (resyncDue).
      await failed(
        this.ctx.storage,
        `resync ${j.kind} ${j.arg}`,
        Date.now(),
        e,
      );
      return false;
    }
  }

  /**
   * Whether a resync's job was started over (a loss noticed meanwhile: ingest, noteLost) or is gone
   * since its page was asked for: the page then applies nothing, and the job's next page starts
   * where the restart put it. Applying it would write the page's cursor over the restart, and a
   * loss in rows the old pass had covered would never be repaired (program
   * issues/do-tenant-resync-restart.md). Inside the page's transaction.
   */
  private jobMoved(j: { kind: string; arg: string; after: string }): boolean {
    return (
      this.sql
        .exec<{ after: string }>(
          "SELECT after FROM jobs WHERE kind = ? AND arg = ?",
          j.kind,
          j.arg,
        )
        .toArray()[0]?.after !== j.after
    );
  }

  /**
   * The oldest resync whose source isn't backing off after a failure, so one source that can't
   * answer holds back no other (program issues/do-alarm-isolation.md). Looks at the oldest
   * RESYNC_LOOK jobs.
   */
  private resyncDue(
    now: number,
  ): { kind: string; arg: string; after: string } | undefined {
    return this.sql
      .exec<{ kind: string; arg: string; after: string }>(
        `SELECT kind, arg, after FROM jobs WHERE kind IN ${RESYNCS} ORDER BY id LIMIT ?`,
        RESYNC_LOOK,
      )
      .toArray()
      .find((j) => !backingOff(this.sql, `resync ${j.kind} ${j.arg}`, now));
  }

  /** A page of the org's members (Account.memberPage): roles set, members it lacks removed. */
  private applyMemberPage(
    after: string,
    page: {
      seq: number;
      base: string;
      rows: { login: string; role: "admin" | "member" }[];
      done: boolean;
    },
  ): void {
    if (after === "") this.setBase(baseOf(page.base), page.seq);
    const last = page.done ? null : (page.rows.at(-1)?.login ?? null);
    const range = "login > ?2 AND (?3 IS NULL OR login <= ?3) AND seq <= ?1";
    const args = [page.seq, after, last];
    const was = new Map(
      this.sql
        .exec<{ login: string; role: string | null }>(
          `SELECT login, role FROM org_members WHERE ${range}`,
          ...args,
        )
        .toArray()
        .map((r) => [r.login, r.role]),
    );
    // Absent from the org's record: removed as of the page, which a later re-add doesn't undo for
    // the teams (left_seq, tenant migration 13).
    this.sql.exec(
      `UPDATE org_members SET role = NULL, seq = ?1, left_seq = MAX(left_seq, ?1) WHERE ${range} AND role IS NOT NULL`,
      ...args,
    );
    for (const m of page.rows)
      this.sql.exec(
        `INSERT INTO org_members (login, role, seq) VALUES (?, ?, ?)
         ON CONFLICT (login) DO UPDATE SET role = excluded.role, seq = excluded.seq WHERE excluded.seq >= org_members.seq`,
        m.login,
        m.role,
        page.seq,
      );
    const listed = new Map(page.rows.map((m) => [m.login, m.role]));
    for (const [login, role] of was)
      if (role !== (listed.get(login) ?? null)) this.job("login", login);
    for (const [login, role] of listed)
      if (!was.has(login) || was.get(login) !== role) this.job("login", login);
    if (last === null) {
      // Members done: their team memberships next (a removed member's go there).
      this.sql.exec("DELETE FROM jobs WHERE kind = 'members'");
      this.sql.exec(
        "INSERT INTO jobs (kind, arg) VALUES ('teams', '') ON CONFLICT (kind, arg) DO UPDATE SET after = ''",
      );
    } else
      this.sql.exec("UPDATE jobs SET after = ? WHERE kind = 'members'", last);
  }

  /** A page of a repository's access (Repo.accessPage): its identity first, then collaborators, then team grants. */
  private applyRepoPage(
    rid: number,
    at: { k: "c" | "t"; a: string },
    page: {
      full_name: string;
      visibility: "private" | "public";
      seq: number;
      rows: { key: string; role: string; refs: string | null }[];
      done: boolean;
    },
  ): void {
    const S = page.seq;
    if (at.k === "c" && at.a === "") {
      const n = this.sql.exec(
        "UPDATE repos SET visibility = ?, vis_seq = ? WHERE id = ? AND vis_seq <= ? AND visibility <> ?",
        page.visibility,
        S,
        rid,
        S,
        page.visibility,
      ).rowsWritten;
      // A corrected name is fanned too: homes show the repository by it.
      const renamed = this.sql.exec(
        "UPDATE repos SET repo = ?1, name_seq = ?2 WHERE id = ?3 AND name_seq <= ?2 AND repo <> ?1",
        handleOf(page.full_name),
        S,
        rid,
      ).rowsWritten;
      this.sql.exec(
        "UPDATE repos SET name_seq = ?1 WHERE id = ?2 AND name_seq < ?1",
        S,
        rid,
      );
      const row = n + renamed > 0 ? this.repoRow(rid) : undefined;
      if (row !== undefined) this.fan(rid, { k: "repo", repo: row });
    }
    const last = page.done ? null : (page.rows.at(-1)?.key ?? null);
    if (at.k === "c") {
      const range =
        "rid = ?4 AND login > ?2 AND (?3 IS NULL OR login <= ?3) AND seq <= ?1";
      const args = [S, at.a, last, rid];
      this.sql.exec(
        `UPDATE access SET role = NULL, exact = NULL, refs = NULL, seq = ?1 WHERE ${range} AND role IS NOT NULL`,
        ...args,
      );
      for (const c of page.rows)
        this.sql.exec(
          `INSERT INTO access (rid, login, role, exact, refs, seq) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (rid, login) DO UPDATE SET role = excluded.role, exact = excluded.exact, refs = excluded.refs, seq = excluded.seq
           WHERE excluded.seq >= access.seq`,
          rid,
          c.key,
          legacyRole(c.role),
          exactRole(c.role),
          c.refs,
          S,
        );
    } else {
      const range =
        "rid = ?4 AND tid > ?2 AND (?3 IS NULL OR tid <= ?3) AND seq <= ?1";
      const args = [
        S,
        at.a === "" ? -1 : Number(at.a),
        last === null ? null : Number(last),
        rid,
      ];
      this.sql.exec(
        `UPDATE team_grants SET role = NULL, exact = NULL, seq = ?1 WHERE ${range} AND role IS NOT NULL`,
        ...args,
      );
      for (const g of page.rows)
        this.sql.exec(
          `INSERT INTO team_grants (rid, tid, role, exact, seq) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (rid, tid) DO UPDATE SET role = excluded.role, exact = excluded.exact, seq = excluded.seq
           WHERE excluded.seq >= team_grants.seq`,
          rid,
          Number(g.key),
          legacyRole(g.role),
          exactRole(g.role),
          S,
        );
    }
    const next =
      last !== null
        ? { k: at.k, a: last }
        : at.k === "c"
          ? { k: "t", a: "" }
          : null;
    if (next === null) {
      this.sql.exec(
        "DELETE FROM jobs WHERE kind = 'sync' AND arg = ?",
        String(rid),
      );
      // Everyone who may read it, against the corrected rows.
      this.job("repo", rid);
    } else
      this.sql.exec(
        "UPDATE jobs SET after = ? WHERE kind = 'sync' AND arg = ?",
        JSON.stringify(next),
        String(rid),
      );
  }

  private applyTeamPage(after: [number, string] | null, page: TeamPage): void {
    const end = page.done ? undefined : page.rows.at(-1);
    const last: [number, string] | null =
      end === undefined ? null : [end.tid, end.login];
    // From past the cursor (the start: team ids are ≥ 0) to the page's last key (the end).
    const range =
      "(tid > ?2 OR (tid = ?2 AND login > ?3)) AND (tid < ?4 OR (tid = ?4 AND login <= ?5)) AND seq <= ?1";
    const args = [
      page.seq,
      after?.[0] ?? -1,
      after?.[1] ?? "",
      last?.[0] ?? Number.MAX_SAFE_INTEGER,
      last?.[1] ?? "",
    ];
    const was = new Map(
      this.sql
        .exec<{ tid: number; login: string; present: number }>(
          `SELECT tid, login, present FROM team_members WHERE ${range}`,
          ...args,
        )
        .toArray()
        .map((r) => [`${r.tid}\n${r.login}`, r.present]),
    );
    this.sql.exec(
      `UPDATE team_members SET present = 0, seq = ?1 WHERE ${range}`,
      ...args,
    );
    for (const { tid, login } of page.rows)
      this.sql.exec(
        `INSERT INTO team_members (tid, login, present, seq) VALUES (?, ?, 1, ?)
         ON CONFLICT (tid, login) DO UPDATE SET present = 1, seq = excluded.seq WHERE excluded.seq >= team_members.seq`,
        tid,
        login,
        page.seq,
      );
    const listed = new Set(page.rows.map((r) => `${r.tid}\n${r.login}`));
    const changed = new Set<number>();
    for (const { tid, login } of page.rows)
      if (was.get(`${tid}\n${login}`) !== 1) changed.add(tid);
    for (const [k, present] of was)
      if (present === 1 && !listed.has(k))
        changed.add(Number(k.split("\n")[0]));
    for (const tid of changed)
      for (const g of this.sql
        .exec<{ rid: number }>(
          "SELECT rid FROM team_grants WHERE tid = ? AND role IS NOT NULL",
          tid,
        )
        .toArray())
        this.job("repo", g.rid);
    if (last === null) this.sql.exec("DELETE FROM jobs WHERE kind = 'teams'");
    else
      this.sql.exec(
        "UPDATE jobs SET after = ? WHERE kind = 'teams'",
        JSON.stringify(last),
      );
  }

  /** One page of the oldest recheck. False when there's none. Local SQL only. */
  private step(): boolean {
    const j = this.sql
      .exec<{ id: number; kind: string; arg: string; after: string }>(
        // A resync calls its source: resync() runs those, a page an alarm.
        `SELECT id, kind, arg, after FROM jobs WHERE kind NOT IN ${RESYNCS} ORDER BY id LIMIT 1`,
      )
      .toArray()[0];
    if (j === undefined) return false;
    this.ctx.storage.transactionSync(() => {
      let next: string | null = null;
      if (j.kind === "repo") {
        const rid = Number(j.arg);
        // Its owner's count changes with it (created, deleted), and no source below names them.
        const owner = this.sql
          .exec<{ owner: string }>("SELECT owner FROM repos WHERE id = ?", rid)
          .toArray()[0]?.owner;
        if (owner !== undefined) this.due(owner.toLowerCase());
        // Everyone who may read it, or was told they do: each source's next page past the
        // cursor (a compound SELECT has few terms here), merged, the first RECHECK_PAGE taken.
        const page = (where: string, ...args: unknown[]) =>
          [where, args] as const;
        const sources = [
          page(
            "SELECT lower(login) AS login FROM access WHERE rid = ? AND lower(login) > ? ORDER BY 1 LIMIT ?",
            rid,
          ),
          page(
            "SELECT login FROM org_members WHERE role IS NOT NULL AND login > ? ORDER BY 1 LIMIT ?",
          ),
          page(
            "SELECT DISTINCT tm.login FROM team_members tm JOIN team_grants g ON g.tid = tm.tid WHERE g.rid = ? AND tm.login > ? ORDER BY 1 LIMIT ?",
            rid,
          ),
          page(
            "SELECT login FROM readers WHERE rid = ? AND login > ? ORDER BY 1 LIMIT ?",
            rid,
          ),
          page(
            "SELECT login FROM site_admins WHERE admin = 1 AND login > ? ORDER BY 1 LIMIT ?",
          ),
          page(
            "SELECT bo.bot_owner AS login FROM accounts bo WHERE bo.login = (SELECT owner FROM repos WHERE id = ?) AND bo.bot_owner > ? LIMIT ?",
            rid,
          ),
        ];
        const all = new Set<string>();
        for (const [q, args] of sources)
          for (const r of this.sql.exec<{ login: string }>(
            q,
            ...args,
            j.after,
            RECHECK_PAGE,
          ))
            all.add(r.login);
        const logins = [...all].sort().slice(0, RECHECK_PAGE);
        for (const l of logins) this.check(rid, l);
        const last = logins.at(-1);
        if (
          last !== undefined &&
          (all.size > RECHECK_PAGE || logins.length === RECHECK_PAGE)
        )
          next = last;
      } else if (j.kind === "login") {
        const after = Number(j.after);
        const rids = this.sql
          .exec<{ id: number }>(
            "SELECT id FROM repos WHERE id > ? ORDER BY id LIMIT ?",
            after,
            RECHECK_PAGE,
          )
          .toArray()
          .map((r) => r.id);
        for (const r of this.sql.exec<{ rid: number }>(
          "SELECT rid FROM readers WHERE login = ? AND rid > ? ORDER BY rid LIMIT ?",
          j.arg,
          after,
          RECHECK_PAGE,
        ))
          rids.push(r.rid);
        const page = [...new Set(rids)]
          .sort((x, y) => x - y)
          .slice(0, RECHECK_PAGE);
        for (const id of page) this.check(id, j.arg);
        const last = page.at(-1);
        if (last !== undefined && page.length === RECHECK_PAGE)
          next = String(last);
      } else if (j.kind === "all") {
        const rids = this.sql
          .exec<{ id: number }>(
            "SELECT id FROM repos WHERE id > ? ORDER BY id LIMIT ?",
            Number(j.after),
            RECHECK_PAGE,
          )
          .toArray();
        for (const r of rids) this.job("repo", r.id);
        const last = rids.at(-1);
        if (last !== undefined && rids.length === RECHECK_PAGE)
          next = String(last.id);
      } else if (j.kind === "copy") {
        next = this.copy(j.arg, j.after);
      }
      if (next === null) this.sql.exec("DELETE FROM jobs WHERE id = ?", j.id);
      else this.sql.exec("UPDATE jobs SET after = ? WHERE id = ?", next, j.id);
    });
    return true;
  }

  /** One page of a repository's recent feed, then its reviews, for a home that just gained a reader of it. */
  private copy(arg: string, after: string): string | null {
    const [rid, home] = arg.split(":").map(Number);
    // job("copy", `${rid}:${home}`) is the only writer of this arg.
    if (rid === undefined || home === undefined)
      throw new Error(`copy job: bad arg ${arg}`);
    if (!after.startsWith("r")) {
      const from = Number(after.slice(1));
      const rows = this.sql
        .exec<EventRow & { repo_seq: number }>(
          "SELECT seq, repo, repo_seq, type, agent, agent_id, kind, at, data FROM feed WHERE rid = ? AND seq > ? ORDER BY seq LIMIT ?",
          rid,
          from,
          RECHECK_PAGE,
        )
        .toArray();
      for (const f of rows)
        this.sql.exec(
          "INSERT INTO outbox (home, item) VALUES (?, ?)",
          home,
          JSON.stringify({
            k: "feed",
            rid,
            repo: f.repo,
            repo_seq: f.repo_seq,
            type: f.type,
            agent: f.agent,
            agent_id: f.agent_id,
            kind: f.kind,
            at: f.at,
            data: f.data,
          } satisfies FanItem),
        );
      const last = rows.at(-1);
      return rows.length === RECHECK_PAGE && last !== undefined
        ? `f${last.seq}`
        : "r";
    }
    const [kind, number] =
      after.length > 1
        ? [
            after.slice(1, after.indexOf("|")),
            Number(after.slice(after.indexOf("|") + 1)),
          ]
        : ["", 0];
    const rows = this.sql
      .exec<{
        repo: string;
        kind: string;
        number: number;
        state: string;
        updated_at: number;
        data: string;
        v: number;
      }>(
        "SELECT repo, kind, number, state, updated_at, data, v FROM review_index WHERE rid = ? AND (kind, number) > (?, ?) ORDER BY kind, number LIMIT ?",
        rid,
        kind,
        number,
        RECHECK_PAGE,
      )
      .toArray();
    for (const r of rows)
      this.sql.exec(
        "INSERT INTO outbox (home, item) VALUES (?, ?)",
        home,
        JSON.stringify({ k: "review", rid, ...r } satisfies FanItem),
      );
    const last = rows.at(-1);
    return rows.length === RECHECK_PAGE && last !== undefined
      ? `r${last.kind}|${last.number}`
      : null;
  }

  /**
   * One round: the oldest items of at most DELIVER_HOMES homes (≤ DELIVER_ITEMS and DELIVER_BYTES
   * each), one receive() per home, in parallel; what was delivered leaves the outbox. False if a
   * call failed (its items stay, for the next alarm). DELIVER_HOMES subrequests of this DO's own.
   */
  private async deliver(): Promise<boolean> {
    const self = this.self();
    const homes = this.homesDue(Date.now());
    if (homes.length === 0) return true;
    const pages = homes.flatMap(({ home }) => {
      const rows = this.sql
        .exec<{ n: number; item: string }>(
          "SELECT n, item FROM outbox WHERE home = ? ORDER BY n LIMIT ?",
          home,
          DELIVER_ITEMS,
        )
        .toArray();
      // The first item always goes, whatever its size; then as many as fit.
      let bytes = 0;
      const take: typeof rows = [];
      for (const r of rows) {
        if (take.length > 0 && bytes + r.item.length > DELIVER_BYTES) break;
        bytes += r.item.length;
        take.push(r);
      }
      const last = take.at(-1);
      // A home listed from the outbox has items there; with none, there's nothing to send it.
      return last !== undefined
        ? [
            {
              home,
              items: take.flatMap((r) => fanItemOf(r.item)),
              last: last.n,
            },
          ]
        : [];
    });
    const done = await Promise.allSettled(
      pages.map((p) =>
        tenantStub(this.env, p.home).receive(p.home, self, p.items),
      ),
    );
    let ok = true;
    for (const [i, d] of done.entries()) {
      const p = pages[i];
      if (p === undefined) throw new Error("allSettled answers each page");
      if (d.status === "fulfilled") {
        this.sql.exec(
          "DELETE FROM outbox WHERE home = ? AND n <= ?",
          p.home,
          p.last,
        );
        succeeded(this.ctx.storage, `deliver ${p.home}`);
      } else {
        if (isNamed(d.reason, "SubrequestBudgetExceeded")) throw d.reason;
        ok = false;
        // This home backs off; the others are delivered meanwhile (homesDue).
        await failed(
          this.ctx.storage,
          `deliver ${p.home}`,
          Date.now(),
          d.reason,
        );
      }
    }
    return ok;
  }

  /**
   * Up to DELIVER_HOMES homes with items waiting and not backing off after a failure: first those
   * of the oldest items, then, past any home that is, the next homes by id (one index seek each,
   * at most HOME_SEEKS), so a home that can't receive holds back no other, however many of the
   * oldest items are its.
   */
  private homesDue(now: number): { home: number }[] {
    const ok = (home: number) => !backingOff(this.sql, `deliver ${home}`, now);
    const homes = this.sql
      .exec<{ home: number }>(
        "SELECT DISTINCT home FROM (SELECT home FROM outbox ORDER BY n LIMIT 2000)",
      )
      .toArray()
      .filter((h) => ok(h.home))
      .slice(0, DELIVER_HOMES);
    if (homes.length === DELIVER_HOMES) return homes;
    const seen = new Set(homes.map((h) => h.home));
    let after = Number.MIN_SAFE_INTEGER;
    for (let i = 0; i < HOME_SEEKS && homes.length < DELIVER_HOMES; i++) {
      const next = this.sql
        .exec<{ home: number }>(
          "SELECT home FROM outbox WHERE home > ? ORDER BY home LIMIT 1",
          after,
        )
        .toArray()[0]?.home;
      if (next === undefined) break;
      after = next;
      if (!seen.has(next) && ok(next)) {
        seen.add(next);
        homes.push({ home: next });
      }
    }
    return homes;
  }

  // ---- as a home: what other tenants feed, and the direct removal's hide ----

  /** Items from tenant `from`'s DO for this tenant's people (deliver()). Idempotent. */
  async receive(to: number, from: number, items: FanItem[]): Promise<void> {
    const gone = new Set<number>();
    this.ctx.storage.transactionSync(() => {
      this.tenantId(to);
      const viewed = (rid: number) =>
        this.has("SELECT 1 FROM views WHERE rid = ? LIMIT 1", rid);
      for (const it of items) {
        if (it.k === "view") {
          const hidden = this.has(
            "SELECT 1 FROM hides WHERE login = ? AND tenant = ? AND rid IN (0, ?) AND at >= ?",
            it.login,
            from,
            it.rid,
            it.at,
          );
          if (hidden) continue;
          this.sql.exec(
            "INSERT INTO views (login, rid, tenant, role, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (login, rid) DO UPDATE SET tenant = excluded.tenant, role = excluded.role, at = excluded.at WHERE excluded.at >= views.at",
            it.login,
            it.rid,
            from,
            it.role,
            it.at,
          );
          this.setViewRepo(from, it.repo);
          this.due(it.login);
          gone.delete(it.rid);
        } else if (it.k === "unview") {
          this.sql.exec(
            "DELETE FROM views WHERE login = ? AND rid = ? AND at <= ?",
            it.login,
            it.rid,
            it.at,
          );
          this.due(it.login);
          if (!viewed(it.rid)) gone.add(it.rid);
        } else if (it.k === "repo") {
          if (viewed(it.repo.rid)) this.setViewRepo(from, it.repo);
        } else if (it.k === "feed") {
          if (viewed(it.rid))
            this.sql.exec(
              "INSERT OR IGNORE INTO feed (tenant, rid, repo, repo_seq, type, agent, agent_id, kind, at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              from,
              it.rid,
              it.repo,
              it.repo_seq,
              it.type,
              it.agent,
              it.agent_id,
              it.kind,
              it.at,
              it.data,
            );
        } else {
          if (viewed(it.rid))
            this.setReview(
              from,
              it.rid,
              it.repo,
              it.kind,
              it.number,
              it.state,
              it.updated_at,
              it.data,
              it.v,
            );
        }
      }
      for (const rid of gone) this.forget(rid);
    });
    await this.schedule(items.some((i) => i.k === "feed"));
    if (this.busy()) await alarmBy(this.ctx.storage, Date.now());
  }

  /**
   * A member or collaborator removed (the removing request calls this, after the org's or the
   * repository's own write): `login`'s views of tenant `tenant`'s repository `rid` (0: all of the
   * tenant's) go at once, and views the source computed before `at` don't come back. A path that
   * still grants access comes back with the source's next recheck. Local SQL only.
   */
  async hide(
    to: number,
    login: string,
    tenant: number,
    rid: number,
    at: number,
  ): Promise<void> {
    const lc = login.toLowerCase();
    this.ctx.storage.transactionSync(() => {
      this.tenantId(to);
      this.sql.exec(
        "INSERT INTO hides (login, tenant, rid, at) VALUES (?, ?, ?, ?) ON CONFLICT (login, tenant, rid) DO UPDATE SET at = MAX(at, excluded.at)",
        lc,
        tenant,
        rid,
        at,
      );
      const rids = this.sql
        .exec<{ rid: number }>(
          rid !== 0
            ? "DELETE FROM views WHERE login = ? AND tenant = ? AND rid = ? RETURNING rid"
            : "DELETE FROM views WHERE login = ? AND tenant = ? RETURNING rid",
          lc,
          tenant,
          ...(rid !== 0 ? [rid] : []),
        )
        .toArray();
      for (const r of rids)
        if (!this.has("SELECT 1 FROM views WHERE rid = ? LIMIT 1", r.rid))
          this.forget(r.rid);
    });
    await alarmBy(this.ctx.storage, Date.now() + HIDE_MS);
  }

  /**
   * Someone was just removed (the removing request calls this, after the org's or the
   * repository's own write): from this tenant's org (`rid` 0), or as a direct collaborator of its
   * repository `rid`. Their membership or grant goes now, at the removing
   * event's own `seq`, so the event's later arrival changes nothing and a re-add (a larger seq)
   * still lands. Local SQL only.
   */
  async revoke(
    to: number,
    rid: number,
    login: string,
    seq: number,
  ): Promise<void> {
    const lc = login.toLowerCase();
    this.ctx.storage.transactionSync(() => {
      this.tenantId(to);
      if (rid === 0) {
        this.setMember(lc, null, seq);
        this.job("login", lc);
      } else {
        this.setAccess(rid, lc, null, null, seq);
        this.check(rid, lc);
      }
    });
    if (this.busy()) await alarmBy(this.ctx.storage, Date.now());
  }

  /** No one here reads repository `rid` any more: its fed rows go (a bounded page; reads hide the rest, and the window ends them). */
  private forget(rid: number): void {
    this.sql.exec("DELETE FROM view_repos WHERE rid = ?", rid);
    this.sql.exec("DELETE FROM review_index WHERE rid = ?", rid);
    this.sql.exec(
      "DELETE FROM feed WHERE seq IN (SELECT seq FROM feed WHERE rid = ? LIMIT 2000)",
      rid,
    );
  }

  private setViewRepo(from: number, r: RepoRow): void {
    this.sql.exec(
      `INSERT INTO view_repos (rid, tenant, repo, visibility, created_at, head, refs, updated_at, last_push, open_reviews, state_v, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (rid) DO UPDATE SET repo = excluded.repo, visibility = excluded.visibility, created_at = COALESCE(excluded.created_at, view_repos.created_at),
         head = CASE WHEN excluded.state_v >= view_repos.state_v THEN excluded.head ELSE view_repos.head END,
         refs = CASE WHEN excluded.state_v >= view_repos.state_v THEN excluded.refs ELSE view_repos.refs END,
         updated_at = CASE WHEN excluded.state_v >= view_repos.state_v THEN excluded.updated_at ELSE view_repos.updated_at END,
         last_push = CASE WHEN excluded.state_v >= view_repos.state_v THEN excluded.last_push ELSE view_repos.last_push END,
         open_reviews = CASE WHEN excluded.state_v >= view_repos.state_v THEN excluded.open_reviews ELSE view_repos.open_reviews END,
         description = CASE WHEN excluded.state_v >= view_repos.state_v THEN excluded.description ELSE view_repos.description END,
         state_v = MAX(view_repos.state_v, excluded.state_v)`,
      r.rid,
      from,
      r.repo,
      r.visibility,
      r.created_at,
      r.head,
      r.refs,
      r.updated_at,
      r.last_push,
      r.open_reviews,
      r.state_v,
      r.description ?? null,
    );
  }

  // ---- reads: each one call, cursor-paginated with a page cap ----

  /**
   * Local repositories `p` reads, as a condition on the repository row `r` (with its rank as
   * `rk`): admins all; `withPublic` adds public ones. A fine-grained token's list narrows it, and
   * an agent's grant (by id, `idCol`).
   */
  private only(
    p: Reader,
    col: string,
    idCol: string,
  ): { sql: string; args: unknown[] } {
    let sql = "";
    const args: unknown[] = [];
    if (p.repos !== "all") {
      sql += ` AND lower(${col}) IN (SELECT value FROM json_each(?))`;
      args.push(JSON.stringify(p.repos));
    }
    // An agent's grant (V2): its repositories by id; nothing outside them is listed (can() answers 404 there).
    if (p.grant !== "all") {
      sql += ` AND ${idCol} IN (SELECT value FROM json_each(?))`;
      args.push(JSON.stringify(p.grant));
    }
    return { sql, args };
  }

  /** `GET /api/repos`, `/user/repos`, readableRepos(): `p`'s repositories here (its home), this tenant's and those fed, by name. */
  repoPage(p: Reader, after: string, limit: number): RepoListItem[] {
    const lc = p.name.toLowerCase();
    const o1 = this.only(p, "r.repo", "r.id");
    const o2 = this.only(p, "v.repo", "v.rid");
    const rows = this.sql
      .exec<SummaryRow & { role: string }>(
        `SELECT * FROM (
           SELECT r.repo, r.id, ${p.admin ? "'admin'" : ROLE_CASE("rk")} AS role, r.created_at, r.head, r.refs, r.updated_at, r.last_push, r.open_reviews, r.description
             FROM (SELECT r.*, ${RANK_SQL()} AS rk FROM repos r WHERE r.deleted = 0 AND r.created_at IS NOT NULL AND ${LIVE_NAME("r")}) r
             WHERE (${p.admin ? 1 : 0} OR rk > 0)${o1.sql}
           UNION ALL
           SELECT v.repo, v.rid, w.role, v.created_at, v.head, v.refs, v.updated_at, v.last_push, v.open_reviews, v.description
             FROM view_repos v JOIN views w ON w.rid = v.rid AND w.login = ? WHERE v.created_at IS NOT NULL AND ${LIVE_NAME("v", "view_repos", "rid")}${o2.sql}
         ) WHERE repo > ? ORDER BY repo LIMIT ?`,
        ...rankArgs(lc),
        ...o1.args,
        lc,
        ...o2.args,
        after,
        Math.min(limit, 1101),
      )
      .toArray();
    return rows.map((r) => ({ ...summary(r), role: r.role }));
  }

  /**
   * `/api/v3/users/:u/repos`, `/orgs/:o/repos`: `owner`'s repositories (this tenant's) that `p`
   * reads: public ones and those `p` reaches here, or with `all` every one. `role` is `p`'s
   * effective role (null without one); `p.name` "" is an anonymous reader.
   */
  ownerRepoPage(
    p: Reader,
    owner: string,
    all: boolean,
    after: string,
    limit: number,
  ): (Omit<RepoListItem, "role"> & {
    visibility: string;
    role: string | null;
  })[] {
    const lc = p.name.toLowerCase();
    const o = this.only(p, "r.repo", "r.id");
    const anon = p.name === "";
    const rows = this.sql
      .exec<SummaryRow & { role: string | null; visibility: string }>(
        `SELECT r.repo, r.id, ${p.admin ? "'admin'" : anon ? "NULL" : "CASE WHEN rk >= 3 THEN 'admin' WHEN rk = 2 THEN 'writer' WHEN rk = 1 THEN 'reader' END"} AS role,
                r.visibility, r.created_at, r.head, r.refs, r.updated_at, r.last_push, r.open_reviews, r.description
           FROM (SELECT r.*, ${anon ? "0" : RANK_SQL()} AS rk FROM repos r WHERE r.owner = ? AND r.deleted = 0 AND r.created_at IS NOT NULL AND r.repo > ? AND ${LIVE_NAME("r")}) r
          WHERE (${all || p.admin ? 1 : 0} OR r.visibility = 'public' OR rk > 0)${o.sql} ORDER BY r.repo LIMIT ?`,
        ...(anon ? [] : rankArgs(lc)),
        owner.toLowerCase(),
        after,
        ...o.args,
        Math.min(limit, 1101),
      )
      .toArray();
    return rows.map((r) => ({
      ...summary(r),
      role: r.role,
      visibility: r.visibility,
    }));
  }

  /** `/api/v3/orgs/:o/teams/:t/repos`: this tenant's facts for named repositories (≤ 101 handles, any case). */
  reposByName(names: string[]) {
    if (names.length === 0) return [];
    return this.sql
      .exec<{
        repo: string;
        id: number;
        visibility: string;
        created_at: number | null;
        head: string | null;
        updated_at: number | null;
        last_push: string | null;
      }>(
        `SELECT repo, id, visibility, created_at, head, updated_at, last_push FROM repos r WHERE lower(repo) IN (SELECT value FROM json_each(?)) AND deleted = 0 AND created_at IS NOT NULL AND ${LIVE_NAME("r")}`,
        JSON.stringify(names.slice(0, 101).map((n) => n.toLowerCase())),
      )
      .toArray()
      .map((r) => ({
        name: r.repo,
        id: r.id,
        visibility: r.visibility,
        createdAt: r.created_at ?? 0,
        defaultBranch: r.head,
        updatedAt: r.updated_at,
        lastPushAt: lastPushOf(r.last_push)?.at ?? null,
      }));
  }

  /**
   * Rows of `table` (aliased `x`, with `rid`) that `p` reads: with `repo` (a handle), that one
   * repository's, if `p` reads it here or it's public; without, this tenant's that `p` reads and
   * those fed for `p`. The SQL condition and its arguments, and each row's role as `role`.
   */
  private visible(
    p: Reader,
    repo: string | undefined,
  ): { where: string; role: string; args: unknown[]; roleArgs: unknown[] } {
    const lc = p.name.toLowerCase();
    const o = this.only(p, "x.repo", "x.rid");
    const local = `(SELECT ${RANK_SQL()} FROM repos r WHERE r.id = x.rid AND r.deleted = 0)`;
    const role = p.admin
      ? "'admin'"
      : `COALESCE((SELECT w.role FROM views w WHERE w.rid = x.rid AND w.login = ?), ${ROLE_CASE(local)})`;
    const roleArgs = p.admin ? [] : [lc, ...rankArgs(lc), ...rankArgs(lc)]; // ROLE_CASE names `local` twice
    if (repo !== undefined) {
      const cur =
        "x.rid = (SELECT id FROM repos WHERE repo = ? AND deleted = 0 ORDER BY id DESC LIMIT 1)";
      if (p.admin)
        return {
          where: `${cur}${o.sql}`,
          role,
          args: [repo, ...o.args],
          roleArgs,
        };
      return {
        where: `${cur} AND ((SELECT visibility FROM repos WHERE id = x.rid) = 'public' OR ${local} > 0)${o.sql}`,
        role,
        args: [repo, ...rankArgs(lc), ...o.args],
        roleArgs,
      };
    }
    const fed = "x.rid IN (SELECT rid FROM views WHERE login = ?)";
    if (p.admin)
      return {
        where: `(x.rid IN (SELECT id FROM repos WHERE deleted = 0) OR x.rid IN (SELECT rid FROM views))${o.sql}`,
        role,
        args: [...o.args],
        roleArgs,
      };
    return {
      where: `(${fed} OR ${local} > 0)${o.sql}`,
      role,
      args: [lc, ...rankArgs(lc), ...o.args],
      roleArgs,
    };
  }

  /** `GET /api/pulls`: one page of the pull requests `p` reads. "recent" newest update first, "waiting" oldest first. */
  reviewPage(
    p: Reader,
    q: {
      /** Undefined: every state. */
      states: string[] | undefined;
      /** Undefined: every repository `p` reads. */
      repo: string | undefined;
      /** Undefined: both kinds. */
      kind: string | undefined;
      order: "recent" | "waiting";
      after: string | undefined;
      limit: number;
    },
  ) {
    const v = this.visible(p, q.repo);
    const where = [v.where];
    const args: unknown[] = [...v.args];
    if (q.states !== undefined) {
      where.push("x.state IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.states));
    }
    if (q.kind !== undefined) {
      where.push("x.kind = ?");
      args.push(q.kind);
    }
    const op = q.order === "waiting" ? ">" : "<";
    if (q.after !== undefined) {
      const m = /^(\d+):(\d+):([a-z_]+):(.*)$/.exec(q.after);
      if (m !== null) {
        where.push(
          `(x.updated_at, x.number, x.kind, x.repo) ${op} (?, ?, ?, ?)`,
        );
        args.push(Number(m[1]), Number(m[2]), m[3], m[4]);
      }
    }
    const dir = q.order === "waiting" ? "ASC" : "DESC";
    const rows = this.sql
      .exec<{
        repo: string;
        kind: string;
        number: number;
        updated_at: number;
        data: string;
        role: string;
      }>(
        `SELECT x.repo, x.kind, x.number, x.updated_at, x.data, ${v.role} AS role FROM review_index x WHERE ${where.join(" AND ")}
         ORDER BY x.updated_at ${dir}, x.number ${dir}, x.kind ${dir}, x.repo ${dir} LIMIT ?`,
        ...v.roleArgs,
        ...args,
        q.limit + 1,
      )
      .toArray();
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      reviews: page.map((r) => {
        const data = JSON.parse(r.data) as Record<string, unknown>;
        return r.kind === "review"
          ? {
              ...data,
              source: `refs/reviews/${r.number}`,
              repo: r.repo,
              role: r.role,
            }
          : { ...data, kind: r.kind, repo: r.repo, role: r.role };
      }),
      cursor:
        more && last !== undefined
          ? `${last.updated_at}:${last.number}:${last.kind}:${last.repo}`
          : null,
    };
  }

  /**
   * One probe of the feed `p` reads here (src/events/tenant-reads.ts long-polls with a few). A
   * cursor from another feed, or older than the window, throws CursorGone with where to resume.
   */
  events(
    t: number,
    p: Reader,
    q: EventQuery,
  ): { events: OutEvent[]; cursor: string } {
    const head = this.sql
      .exec<{ s: number | null; gone: number | null }>(
        "SELECT (SELECT MAX(seq) FROM feed) AS s, (SELECT through FROM feed_window WHERE id = 1) AS gone",
      )
      .one();
    const top = Math.max(head.s ?? 0, feedBase(t) - 1);
    if (
      q.after > 0 &&
      (!sameSlot(t, q.after) || (head.gone !== null && q.after < head.gone))
    )
      throw new CursorGone(top);
    const v = this.visible(p, q.repo);
    const where = ["x.seq > ?", v.where];
    const args: unknown[] = [q.after, ...v.args];
    if (q.agent !== undefined) {
      where.push("x.agent = ? COLLATE NOCASE");
      args.push(q.agent);
    }
    if (q.last !== undefined && q.before !== undefined) {
      where.push("x.seq < ?");
      args.push(q.before);
    }
    if (q.types !== undefined) {
      where.push("x.type IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.types));
    }
    const rows = this.sql
      .exec<EventRow>(
        `SELECT x.seq, x.repo, x.type, x.agent, x.agent_id, x.kind, x.at, x.data FROM feed x WHERE ${where.join(" AND ")} ORDER BY x.seq ${q.last !== undefined ? "DESC" : ""} LIMIT ?`,
        ...args,
        q.last ?? q.limit,
      )
      .toArray();
    if (q.last !== undefined) rows.reverse();
    // With `last`, or no match, the cursor is the head: everything up to it has been considered.
    const last = rows.at(-1);
    const cursor =
      q.last === undefined && last !== undefined
        ? last.seq
        : Math.max(q.after, top);
    return { events: rows.map(outEvent), cursor: String(cursor) };
  }

  /** events(), with a cursor it can't answer as `{gone}` (an error's class doesn't survive the call). */
  eventsOrGone(
    t: number,
    p: Reader,
    q: EventQuery,
  ): { events: OutEvent[]; cursor: string } | { gone: number } {
    try {
      return this.events(t, p, q);
    } catch (e) {
      if (e instanceof CursorGone) return { gone: e.through };
      throw e;
    }
  }

  /**
   * Per agent of this tenant (≤ 100): the repositories it reaches, when it last updated a ref, and
   * when it last did anything in the feed (V2-2 last_active; ms, or null past the 90-day window).
   * Index seeks only: feed_agent_id_at, feed_agent_last (by id), feed_agent (rows from before ids).
   */
  agentStats(
    agents: { login: string; id: number }[],
  ): Record<
    string,
    { repos: number; pushedAt: number | null; activeAt: number | null }
  > {
    const out: Record<
      string,
      { repos: number; pushedAt: number | null; activeAt: number | null }
    > = {};
    for (const a of agents.slice(0, 100)) {
      const lc = a.login.toLowerCase();
      const r = this.sql
        .exec<{ repos: number; t: number | null; active: number | null }>(
          `SELECT ${REACH_SQL} AS repos,
                  (SELECT MAX(t) FROM (SELECT MAX(at) AS t FROM feed WHERE agent_id = ? AND type = 'ref.updated'
                                       UNION ALL SELECT MAX(at) FROM feed WHERE agent = ? AND type = 'ref.updated' AND agent_id IS NULL)) AS t,
                  (SELECT MAX(t) FROM (SELECT MAX(at) AS t FROM feed WHERE agent_id = ?
                                       UNION ALL SELECT at FROM (SELECT at FROM feed WHERE agent = ? AND agent_id IS NULL ORDER BY seq DESC LIMIT 1))) AS active`,
          ...rankArgs(lc),
          lc,
          a.id,
          a.login,
          a.id,
          a.login,
        )
        .one();
      out[a.login] = {
        repos: r.repos,
        pushedAt: r.t ?? null,
        activeAt: r.active ?? null,
      };
    }
    return out;
  }

  /**
   * `GET /search/repositories` (step 4, search facts): `p`'s repositories here, its own and those
   * fed to it, matching `s` (search_fts over name and description; owners; pushed/created ranges;
   * `s.readable`, when given, narrows to those names). One corpus, so best match is exact. The
   * total and one page. Local SQL only (a pending facts fill wakes the alarm).
   */
  async searchRepos(
    p: Reader,
    s: Search,
    privateOnly = false,
  ): Promise<{ total: number; rows: (SearchRepoRow & { score: number })[] }> {
    if (this.has("SELECT 1 FROM tenant_meta WHERE k = 'facts_after'"))
      await alarmBy(this.ctx.storage, Date.now());
    const lc = p.name.toLowerCase();
    const o1 = this.only(p, "r.repo", "r.id");
    const o2 = this.only(p, "v.repo", "v.rid");
    const ownerOfView =
      "CASE WHEN instr(v.repo, '/') > 0 THEN substr(v.repo, 1, instr(v.repo, '/') - 1) ELSE 'acceptance' END";
    const cand = `SELECT r.id AS rid, r.repo, r.owner, r.visibility, r.description, r.head, r.created_at, r.updated_at FROM repos r
        WHERE r.deleted = 0 AND r.created_at IS NOT NULL AND ${LIVE_NAME("r")} AND ${p.admin ? 1 : `${RANK_SQL()} > 0`}${o1.sql}
      UNION ALL
      SELECT v.rid, v.repo, ${ownerOfView}, v.visibility, v.description, v.head, v.created_at, v.updated_at FROM view_repos v JOIN views w ON w.rid = v.rid AND w.login = ?
        WHERE v.created_at IS NOT NULL AND ${LIVE_NAME("v", "view_repos", "rid")}${o2.sql}`;
    const candArgs = [
      ...(p.admin ? [] : rankArgs(lc)),
      ...o1.args,
      lc,
      ...o2.args,
    ];
    const args: unknown[] = [];
    const join =
      s.q.match !== undefined
        ? "JOIN search_fts x ON x.rowid = c.rid AND search_fts MATCH ?"
        : "";
    if (s.q.match !== undefined) args.push(s.q.match);
    const w: string[] = [];
    // A site administrator's own private repositories, beside the directory's public ones.
    if (privateOnly) w.push("c.visibility IS NOT 'public'");
    if (s.readable !== "all") {
      w.push("lower(c.repo) IN (SELECT lower(value) FROM json_each(?))");
      args.push(JSON.stringify(s.readable));
    }
    if (s.q.owners !== undefined) {
      w.push("lower(c.owner) IN (SELECT lower(value) FROM json_each(?))");
      args.push(JSON.stringify(s.q.owners));
    }
    const RANGE: Record<string, string> = {
      pushed_at: "c.updated_at",
      created_at: "c.created_at",
    };
    for (const [col, r] of Object.entries(s.q.ranges)) {
      const c = RANGE[col];
      if (c === undefined) continue;
      if (r.lo !== undefined) {
        w.push(`${c} >= ?`);
        args.push(r.lo);
      }
      if (r.hi !== undefined) {
        w.push(`${c} < ?`);
        args.push(r.hi);
      }
    }
    const from = `FROM (${cand}) c ${join} ${w.length > 0 ? `WHERE ${w.join(" AND ")}` : ""}`;
    const dir = s.order === "asc" ? "ASC" : "DESC";
    const order =
      s.sort === "updated"
        ? `coalesce(c.updated_at, c.created_at) ${dir}`
        : s.q.match !== undefined
          ? `x.rank ${s.order === "asc" ? "DESC" : "ASC"}`
          : `coalesce(c.updated_at, c.created_at) ${dir}`;
    const total = this.sql
      .exec<{ n: number }>(`SELECT count(*) AS n ${from}`, ...candArgs, ...args)
      .one().n;
    const rows = this.sql
      .exec<SearchRepoRow & { score: number }>(
        `SELECT c.rid AS id, c.repo, c.owner, substr(c.repo, instr(c.repo, '/') + 1) AS name, c.description, CASE WHEN c.head LIKE 'refs/heads/%' THEN substr(c.head, 12) ELSE c.head END AS default_branch, c.created_at, c.updated_at AS pushed_at, ${s.q.match !== undefined ? "-x.rank" : "1.0"} AS score
         ${from} ORDER BY ${order}, c.rid LIMIT ? OFFSET ?`,
        ...candArgs,
        ...args,
        s.limit,
        s.offset,
      )
      .toArray();
    return { total, rows };
  }

  /**
   * `GET /api/agents` (step 4b): the principals `p` works with in this tenant, one page by
   * lowercased login. In `p`'s home (`org` null): whoever holds a role, from any source, on a
   * repository here that `p` reads; the owners of the repositories `p` reads elsewhere (its views);
   * `p` itself and its own agents. In an org's tenant (`org`): the org's members and agents always,
   * and anyone sharing a repository here with `p`; null when `p` is neither a member nor one of the
   * org's agents. `repos`: the repositories shared with `p` (≤ PRINCIPAL_REPOS each), with the
   * principal's role. At most PRINCIPAL_SCAN candidates are looked at a call: `next` is where the
   * next page starts (null at the end). Local SQL only.
   */
  principals(
    p: Reader,
    after: string,
    limit: number,
    only: string | null,
    org: string | null,
  ): {
    items: {
      login: string;
      repos: { name: string; role: string }[];
      more: boolean;
    }[];
    next: string | null;
  } | null {
    const lc = p.name.toLowerCase();
    const orgLc = org?.toLowerCase() ?? null;
    if (orgLc !== null && !p.admin) {
      const member =
        this.has(
          "SELECT 1 FROM org_members WHERE login = ? AND role IS NOT NULL",
          lc,
        ) ||
        this.has(
          "SELECT 1 FROM accounts WHERE lower(login) = ? AND lower(bot_owner) = ?",
          lc,
          orgLc,
        );
      if (!member) return null;
    }
    const ownerOfView =
      "lower(CASE WHEN instr(v.repo, '/') > 0 THEN substr(v.repo, 1, instr(v.repo, '/') - 1) ELSE 'acceptance' END)";
    const lim = Math.max(1, Math.min(limit, 100));
    // Every source's next page past the cursor, merged (a compound SELECT allows few terms here).
    const cur = after.toLowerCase();
    const onlyLc = only?.toLowerCase() ?? null;
    const sources: [string, unknown[]][] = [
      ["SELECT lower(login) AS l FROM access WHERE role IS NOT NULL", []],
      ["SELECT lower(login) AS l FROM org_members WHERE role IS NOT NULL", []],
      ["SELECT lower(login) AS l FROM team_members WHERE present = 1", []],
      ["SELECT lower(login) AS l FROM readers", []],
      // Organizations aren't principals: an org's own account and the repositories it owns add none.
      [
        "SELECT lower(login) AS l FROM accounts WHERE type IS NOT 'Organization'",
        [],
      ],
      [
        "SELECT lower(owner) AS l FROM repos WHERE deleted = 0 AND owner NOT IN (SELECT login FROM accounts WHERE type = 'Organization')",
        [],
      ],
      [
        `SELECT ${ownerOfView} AS l FROM view_repos v JOIN views w ON w.rid = v.rid AND w.login = ?`,
        [lc],
      ],
    ];
    const found = new Set<string>(
      lc > cur && (onlyLc === null || onlyLc === lc) ? [lc] : [],
    );
    for (const [q, args] of sources)
      for (const r of this.sql.exec<{ l: string }>(
        `SELECT DISTINCT l FROM (${q}) WHERE l > ?${onlyLc === null ? "" : " AND l = ?"} ORDER BY l LIMIT ?`,
        ...args,
        cur,
        ...(onlyLc === null ? [] : [onlyLc]),
        PRINCIPAL_SCAN + 1,
      ))
        found.add(r.l);
    const cands = [...found].sort().slice(0, PRINCIPAL_SCAN + 1);
    const scan = cands.slice(0, PRINCIPAL_SCAN);
    const items: {
      login: string;
      repos: { name: string; role: string }[];
      more: boolean;
    }[] = [];
    const n = only === null ? PRINCIPAL_REPOS_LISTED : PRINCIPAL_REPOS;
    const callerAll = p.admin || this.readsAll(lc);
    const callerSet = callerAll ? null : this.grantRids(lc);
    let last: string | null = null;
    let work = 0;
    for (const x of scan) {
      if (items.length === lim) break;
      // Bounded by the page: past the work budget, the page ends here and the next one resumes.
      if (work >= PRINCIPAL_WORK && last !== null) break;
      last = x;
      // One past n says the list was cut (`more`); so does a grant set cut at PRINCIPAL_WORK.
      const {
        rows: shared,
        cost,
        cut,
      } = this.sharedRepos(p, lc, callerAll, callerSet, x, n + 1);
      work += cost;
      if (orgLc === null && shared.length <= n) {
        const o2 = this.only(p, "v.repo", "v.rid");
        for (const r of this.sql.exec<{ repo: string }>(
          `SELECT v.repo FROM view_repos v JOIN views w ON w.rid = v.rid AND w.login = ? WHERE v.created_at IS NOT NULL AND ${ownerOfView} = ? AND ${LIVE_NAME("v", "view_repos", "rid")}${o2.sql} ORDER BY v.repo LIMIT ?`,
          lc,
          x,
          ...o2.args,
          n + 1 - shared.length,
        ))
          shared.push({ name: r.repo, role: "admin" });
      }
      const more = cut || shared.length > n;
      shared.splice(n);
      const always =
        x === lc ||
        this.has(
          "SELECT 1 FROM accounts WHERE lower(login) = ? AND lower(bot_owner) = ?",
          x,
          lc,
        ) ||
        (orgLc !== null &&
          (this.has(
            "SELECT 1 FROM org_members WHERE login = ? AND role IS NOT NULL",
            x,
          ) ||
            this.has(
              "SELECT 1 FROM accounts WHERE lower(login) = ? AND lower(bot_owner) = ?",
              x,
              orgLc,
            )));
      if (always || shared.length > 0)
        items.push({ login: x, repos: shared, more });
    }
    // More when a candidate remains past the last one looked at (cands holds one past the scan).
    return {
      items,
      next:
        last !== null && cands.indexOf(last) < cands.length - 1 ? last : null,
    };
  }

  /**
   * Whether `y` (lowercased) reads every repository here, as membership, ownership or site
   * administration gives: the tenant's own person, an org owner, a member when the base role
   * reads, a site administrator. (A walk in name order then finds shared repositories at once.)
   */
  private readsAll(y: string): boolean {
    if (this.has("SELECT 1 FROM site_admins WHERE login = ? AND admin = 1", y))
      return true;
    if (
      this.has(
        "SELECT 1 FROM accounts WHERE lower(login) = ? AND type = 'User' AND bot_owner IS NULL",
        y,
      )
    )
      return true;
    const role = this.memberRole(y);
    if (role === undefined) return false;
    return (
      role === "admin" ||
      (this.sql
        .exec<{ b: number }>(`SELECT ${RANK("base")} AS b FROM org_base`)
        .toArray()[0]?.b ?? 0) > 0
    );
  }

  /** The repositories `y` (lowercased) holds a role on by name: direct, through a team, owned, or its agents' (≤ PRINCIPAL_WORK). */
  private grantRids(y: string): { ids: number[]; cut: boolean } {
    const out = new Set<number>();
    for (const [q, args] of [
      [
        "SELECT rid AS id FROM access WHERE lower(login) = ? AND role IS NOT NULL LIMIT ?",
        [y],
      ],
      [
        "SELECT DISTINCT g.rid AS id FROM team_members tm JOIN team_grants g ON g.tid = tm.tid WHERE tm.login = ? AND tm.present = 1 AND g.role IS NOT NULL LIMIT ?",
        [y],
      ],
      // Owners are the tenant's own accounts (few): walk them, then their repositories by repos_owner.
      [
        "SELECT r.id FROM accounts a CROSS JOIN repos r ON r.owner = a.login WHERE lower(a.login) = ? AND r.deleted = 0 LIMIT ?",
        [y],
      ],
      [
        "SELECT r.id FROM accounts bo CROSS JOIN repos r ON r.owner = bo.login WHERE lower(bo.bot_owner) = ? AND r.deleted = 0 LIMIT ?",
        [y],
      ],
    ] as [string, unknown[]][])
      for (const r of this.sql.exec<{ id: number }>(
        q,
        ...args,
        PRINCIPAL_WORK + 1,
      ))
        out.add(r.id);
    return {
      ids: [...out].slice(0, PRINCIPAL_WORK),
      cut: out.size > PRINCIPAL_WORK,
    };
  }

  /**
   * The repositories here both `lc` (the caller) and `x` read, by name, ≤ n, with `x`'s role, and
   * the rows looked at. Two who read everything walk the repositories in name order and stop at
   * n; otherwise the walk is over the explicit grants of whichever side has them (the smaller).
   */
  private sharedRepos(
    p: Reader,
    lc: string,
    callerAll: boolean,
    callerSet: { ids: number[]; cut: boolean } | null,
    x: string,
    n: number,
  ): { rows: { name: string; role: string }[]; cost: number; cut: boolean } {
    const o = this.only(p, "r.repo", "r.id");
    const both = `r.deleted = 0 AND r.created_at IS NOT NULL AND ${LIVE_NAME("r")} AND ${p.admin ? 1 : `${RANK_SQL()} > 0`} AND ${RANK_SQL()} > 0${o.sql}`;
    const bothArgs = [
      ...(p.admin ? [] : rankArgs(lc)),
      ...rankArgs(x),
      ...o.args,
    ];
    const map = (rs: { repo: string; rk: number }[]) =>
      rs.map((r) => ({ name: r.repo, role: roleOf(r.rk)! }));
    const xAll = this.readsAll(x);
    if (callerAll && xAll) {
      const rs = this.sql
        .exec<{ repo: string; rk: number }>(
          `SELECT r.repo, ${RANK_SQL()} AS rk FROM repos r WHERE ${both} ORDER BY r.repo LIMIT ?`,
          ...rankArgs(x),
          ...bothArgs,
          n,
        )
        .toArray();
      return { rows: map(rs), cost: Math.max(n, rs.length), cut: false };
    }
    const xSet = xAll ? null : this.grantRids(x);
    // The smaller side's grants; were they cut, a repository shared past the cut may be missed.
    const pick =
      callerSet === null
        ? xSet
        : xSet === null || callerSet.ids.length <= xSet.ids.length
          ? callerSet
          : xSet;
    if (pick === null) return { rows: [], cost: 1, cut: false };
    const set = pick.ids;
    if (set.length === 0) return { rows: [], cost: 1, cut: false };
    const rs = this.sql
      .exec<{ repo: string; rk: number }>(
        `SELECT r.repo, ${RANK_SQL()} AS rk FROM repos r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${both} ORDER BY r.repo LIMIT ?`,
        ...rankArgs(x),
        JSON.stringify(set),
        ...bothArgs,
        n,
      )
      .toArray();
    return { rows: map(rs), cost: set.length, cut: pick.cut };
  }

  /**
   * Readers of this tenant's repositories among `logins` (the notify consumer drops the rest):
   * whoever reads it here by any path, site admins (`admins`, from the directory), and everyone for
   * a public repository. With `seq` (the notifying event's), a repository whose earlier events
   * this tenant hasn't applied yet is listed in `behind` instead. `teams` (`org/slug`, from
   * `@org/team` mentions) expand to the present members (≤ TEAM_MEMBERS) who read it, when `actor`
   * can see the team: a member of the org, or a site admin.
   */
  async readersOf(
    items: {
      repo: string;
      logins: string[];
      seq?: number;
      teams?: string[];
      actor?: string;
      /** A page of team members: those from this login on (lowercased), the notify consumer's resume_after. */
      after?: string;
    }[],
    admins: string[] = [],
  ): Promise<Readers> {
    const out: Record<string, string[]> & { behind?: string[] } = {};
    const teams: Record<string, Record<string, string[]>> = {};
    const teamCuts: Record<string, Record<string, string>> = {};
    const isAdmin = new Set(admins.map((a) => a.toLowerCase()));
    let marked = false;
    // A team mention's members, and whether its actor can see the team, come from the org's own
    // events, which the repository's applied seq doesn't cover: the org's newest is asked for.
    const orgWait = items
      .slice(0, 100)
      .some(
        (it) =>
          it.seq !== undefined &&
          it.actor !== undefined &&
          (it.teams?.length ?? 0) > 0,
      )
      ? await this.orgBehind()
      : false;
    if (orgWait) marked = true;
    for (const it of items.slice(0, 100)) {
      const r = this.sql
        .exec<{ id: number; v: string; applied: number; early: number | null }>(
          `SELECT id, visibility AS v, applied_seq AS applied, (SELECT MIN(at) FROM seq_early WHERE rid = repos.id) AS early
             FROM repos WHERE repo = ? AND deleted = 0 ORDER BY id DESC LIMIT 1`,
          it.repo,
        )
        .toArray()[0];
      // An event notify has and the index hasn't applied: noted as seen (a seq_early marker,
      // removed when it's applied), so a loss of the repository's last event ages like any gap
      // and resyncs it (advance), rather than waiting for a next event that may never come.
      if (it.seq !== undefined && r !== undefined && r.applied < it.seq) {
        this.sql.exec(
          "INSERT OR IGNORE INTO seq_early (rid, seq, at, mark) VALUES (?, ?, ?, 1)",
          r.id,
          it.seq,
          Date.now(),
        );
        marked = true;
      }
      // Behind: an event before this one isn't applied yet, and the gap is young enough to wait for.
      if (
        it.seq !== undefined &&
        (r?.applied ?? 0) < it.seq - 1 &&
        !(r !== undefined && r.early !== null && r.early < Date.now() - GAP_MS)
      ) {
        (out.behind ??= []).push(it.repo);
        continue;
      }
      if (
        orgWait &&
        it.seq !== undefined &&
        it.actor !== undefined &&
        (it.teams?.length ?? 0) > 0
      ) {
        (out.behind ??= []).push(it.repo);
        continue;
      }
      const readable = (logins: string[]) =>
        r === undefined
          ? logins.filter((l) => isAdmin.has(l.toLowerCase()))
          : r.v === "public"
            ? logins
            : logins.filter(
                (l) =>
                  isAdmin.has(l.toLowerCase()) ||
                  this.rank(r.id, l.toLowerCase()) > 0,
              );
      // Several events of one repository in a batch: their readers add up (reading is the
      // repository's, not the event's), never the last event's alone.
      out[it.repo] = [
        ...new Set([
          ...(out[it.repo] ?? []),
          ...readable(it.logins.slice(0, 500)),
        ]),
      ];
      const ts = (it.teams ?? []).slice(0, MAX_TEAMS);
      if (ts.length === 0 || it.actor === undefined) continue;
      const actor = it.actor.toLowerCase();
      for (const team of ts) {
        const [org = "", slug = ""] = team.toLowerCase().split("/", 2);
        if (org === "" || slug === "") continue;
        const ours = this.has(
          "SELECT 1 FROM accounts WHERE login = ? AND type = 'Organization'",
          org,
        );
        if (!ours) continue;
        if (!isAdmin.has(actor) && this.memberRole(actor) === undefined)
          continue;
        // One page of members from `after` on, and one more to say the team goes on past it, in
        // lowercased login order (logins are kept as given), as the notify consumer pages them.
        const rows = this.sql
          .exec<{ login: string }>(
            `SELECT tm.login FROM teams t JOIN team_members tm ON tm.tid = t.tid AND tm.present = 1 WHERE lower(t.slug) = ? AND t.deleted = 0 AND lower(tm.login) >= ? ORDER BY lower(tm.login) LIMIT ?`,
            slug,
            it.after ?? "",
            TEAM_MEMBERS + 1,
          )
          .toArray()
          .map((m) => m.login);
        const members = rows.slice(0, TEAM_MEMBERS);
        const k = teamKey(it.repo, it.after);
        if (rows.length > TEAM_MEMBERS)
          (teamCuts[k] ??= {})[team] = (members.at(-1) ?? "").toLowerCase();
        const t = (teams[k] ??= {});
        t[team] = [
          ...new Set([
            ...(t[team] ?? []),
            ...(members.length > 0 ? readable(members) : []),
          ]),
        ];
      }
    }
    if (marked) await this.gapAlarm();
    return Object.keys(teams).length > 0
      ? (Object.assign(
          out,
          { teams },
          Object.keys(teamCuts).length > 0 ? { teamCuts } : {},
        ) as Readers)
      : out;
  }

  /**
   * `GET /repos/:o/:r/collaborators`: who holds a role on repository `rid` here, by lowercased
   * login past `after`, at most `n`, each with the highest role its sources give and the sources.
   * `others`: owner, org and teams (site administrators aren't listed: their reach is the instance's, not the repository's) (the Repo DO has those, exactly; the caller merges
   * them, up to `through`). `outside`: direct grants alone, to people who aren't members of the
   * owning org (a person's repository: every direct grant).
   * Each source's next page past the cursor is its own index-ordered query (DO SQLite refuses a
   * compound SELECT of this many terms), merged up to the first source that filled its page; then
   * each login on the page is probed by key. About (sources + 5) × n rows looked at, whatever the
   * org's size. `through`: the last login this answer is complete to (null: to the end). null: no
   * such repository here (yet).
   */
  people(
    rid: number,
    mode: "others" | "outside",
    after: string,
    n: number,
  ): { rows: PeopleRow[]; through: string | null } | null {
    const repo = this.sql
      .exec<{ owner: string }>(
        "SELECT owner FROM repos WHERE id = ? AND deleted = 0",
        rid,
      )
      .toArray()[0];
    if (repo === undefined) return null;
    const own = this.sql
      .exec<{ type: string | null; bot_owner: string | null }>(
        "SELECT type, bot_owner FROM accounts WHERE login = ?",
        repo.owner,
      )
      .toArray()[0];
    const orgOwned = own?.type === "Organization";
    const baseRole = orgOwned
      ? fromLegacy(
          this.sql
            .exec<{ base: string | null }>("SELECT base FROM org_base")
            .toArray()[0]?.base ?? null,
        )
      : null;
    // The owner, and a Bot owner's person, administer it (RANK_SQL's second and third terms).
    const owners = orgOwned
      ? []
      : [
          repo.owner,
          ...(own?.type === "Bot" && own.bot_owner !== null
            ? [own.bot_owner]
            : []),
        ];
    const L = n + 1;
    const sources: [string, unknown[]][] = [];
    if (mode === "outside") {
      const notMember = orgOwned
        ? " AND lower(login) NOT IN (SELECT login FROM org_members WHERE role IS NOT NULL)"
        : "";
      sources.push([
        `SELECT lower(login) AS login FROM access WHERE rid = ? AND role IS NOT NULL AND lower(login) > ?${notMember} ORDER BY 1 LIMIT ?`,
        [rid],
      ]);
    } else {
      // Members reach it through the base role; with none, only the org's owners do.
      if (orgOwned)
        sources.push([
          `SELECT login FROM org_members WHERE ${baseRole !== null ? "role IS NOT NULL" : "role = 'admin'"} AND login > ? ORDER BY 1 LIMIT ?`,
          [],
        ]);
      sources.push([
        "SELECT DISTINCT tm.login FROM team_members tm JOIN team_grants g ON g.tid = tm.tid JOIN teams t ON t.tid = tm.tid WHERE g.rid = ? AND g.role IS NOT NULL AND tm.present = 1 AND t.deleted = 0 AND tm.login > ? ORDER BY 1 LIMIT ?",
        [rid],
      ]);
    }
    // The owner isn't an outside collaborator (a repository's creation records it as a grant too).
    const all = new Set(
      mode === "others" ? owners.filter((l) => l > after) : [],
    );
    // Past the last login of a source that filled its page, that source may have more: stop there.
    let bound: string | null = null;
    for (const [q, args] of sources) {
      const rows = this.sql
        .exec<{ login: string }>(q, ...args, after, L)
        .toArray();
      for (const r of rows) all.add(r.login);
      const last = rows.at(-1);
      if (
        last !== undefined &&
        rows.length === L &&
        (bound === null || last.login < bound)
      )
        bound = last.login;
    }
    const logins = [...all].filter((l) => bound === null || l <= bound).sort();
    const page = logins.slice(0, n);
    const rows: PeopleRow[] = [];
    for (const login of page) {
      const src: PeopleSource[] = [];
      const add = (s: Omit<PeopleSource, "role_name">, r: ExactRole | null) => {
        if (r !== null) src.push({ ...s, role_name: r });
      };
      // The highest of the sources' roles; null without any.
      const top = () =>
        src.reduce<ExactRole | null>((a, s) => maxExact(a, s.role_name), null);
      if (mode === "outside") {
        if (owners.includes(login)) continue;
        const d = this.sql
          .exec<{ role: string; exact: string | null; refs: string | null }>(
            "SELECT role, exact, refs FROM access WHERE lower(login) = ? AND rid = ? AND role IS NOT NULL",
            login,
            rid,
          )
          .toArray()[0];
        if (d === undefined) continue;
        add({ kind: "direct" }, exactRole(d.exact) ?? fromLegacy(d.role));
        const role = top();
        if (role !== null)
          rows.push({
            login,
            role,
            sources: src,
            refs: d.refs !== null ? (JSON.parse(d.refs) as string[]) : null,
          });
        continue;
      }
      if (owners.includes(login)) add({ kind: "owner" }, "admin");
      if (orgOwned) {
        const m = this.memberRole(login);
        if (m === "admin") add({ kind: "org" }, "admin");
        else if (m !== undefined) add({ kind: "org" }, baseRole);
      }
      for (const t of this.sql.exec<{
        slug: string | null;
        role: string;
        exact: string | null;
      }>(
        "SELECT t.slug, g.role, g.exact FROM team_members tm JOIN team_grants g ON g.tid = tm.tid JOIN teams t ON t.tid = tm.tid WHERE g.rid = ? AND tm.login = ? AND g.role IS NOT NULL AND tm.present = 1 AND t.deleted = 0 ORDER BY t.slug",
        rid,
        login,
      ))
        add(
          { kind: "team", ...(t.slug !== null ? { team: t.slug } : {}) },
          exactRole(t.exact) ?? fromLegacy(t.role),
        );
      const role = top();
      if (role !== null)
        rows.push({ login, role, sources: bySourceRole(src), refs: null });
    }
    // Complete through the page's last login when more remain, else to the end.
    const last = page.at(-1);
    return {
      rows,
      through: logins.length > n && last !== undefined ? last : bound,
    };
  }

  /**
   * V2: each of `logins`' (lower case, ≤ ROLES_MAX: the ancestors of a collaborators page's
   * agents) highest role on repository `rid` here, from every source, direct grants included; null
   * for none. By key: ≤ ROLES_MAX logins of a few local probes each.
   */
  roles(
    rid: number,
    logins: string[],
  ): Record<string, ExactRole | null> | null {
    const repo = this.sql
      .exec<{ owner: string }>(
        "SELECT owner FROM repos WHERE id = ? AND deleted = 0",
        rid,
      )
      .toArray()[0];
    const out: Record<string, ExactRole | null> = {};
    if (repo === undefined) return null;
    const own = this.sql
      .exec<{ type: string | null; bot_owner: string | null }>(
        "SELECT type, bot_owner FROM accounts WHERE login = ?",
        repo.owner,
      )
      .toArray()[0];
    const orgOwned = own?.type === "Organization";
    const baseRole = orgOwned
      ? fromLegacy(
          this.sql
            .exec<{ base: string | null }>("SELECT base FROM org_base")
            .toArray()[0]?.base ?? null,
        )
      : null;
    const owners = orgOwned
      ? []
      : [
          repo.owner,
          ...(own?.type === "Bot" && own.bot_owner !== null
            ? [own.bot_owner]
            : []),
        ].map((l) => l.toLowerCase());
    for (const login of logins
      .slice(0, ROLES_MAX)
      .map((l) => l.toLowerCase())) {
      let role: ExactRole | null = owners.includes(login) ? "admin" : null;
      const d = this.sql
        .exec<{ role: string; exact: string | null }>(
          "SELECT role, exact FROM access WHERE lower(login) = ? AND rid = ? AND role IS NOT NULL",
          login,
          rid,
        )
        .toArray()[0];
      if (d !== undefined)
        role = maxExact(role, exactRole(d.exact) ?? fromLegacy(d.role));
      if (orgOwned) {
        const m = this.memberRole(login);
        role = maxExact(
          role,
          m === "admin" ? "admin" : m !== undefined ? baseRole : null,
        );
      }
      for (const t of this.sql.exec<{ role: string; exact: string | null }>(
        "SELECT g.role, g.exact FROM team_members tm JOIN team_grants g ON g.tid = tm.tid JOIN teams t ON t.tid = tm.tid WHERE g.rid = ? AND tm.login = ? AND g.role IS NOT NULL AND tm.present = 1 AND t.deleted = 0",
        rid,
        login,
      ))
        role = maxExact(role, exactRole(t.exact) ?? fromLegacy(t.role));
      out[login] = role;
    }
    return out;
  }

  private rank(rid: number, lc: string): number {
    return (
      this.sql
        .exec<{ rk: number }>(
          `SELECT ${RANK_SQL()} AS rk FROM repos r WHERE r.id = ?`,
          ...rankArgs(lc),
          rid,
        )
        .toArray()[0]?.rk ?? 0
    );
  }

  // ---- the guarded writes ----

  private setAccount(
    login: string,
    id: number | null,
    type: string | null,
    botOwner: string | null,
    seq: number,
  ): void {
    this.sql.exec(
      `INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (login) DO UPDATE SET id = excluded.id, type = excluded.type, bot_owner = COALESCE(excluded.bot_owner, accounts.bot_owner), seq = excluded.seq
       WHERE excluded.seq > accounts.seq`,
      login,
      id,
      type,
      botOwner,
      seq,
    );
  }

  private setMember(login: string, role: string | null, seq: number): void {
    // A removal is remembered even when a newer re-add is already here: team memberships from
    // before it (setTeamMember) must stay gone.
    if (role === null)
      this.sql.exec(
        `INSERT INTO org_members (login, role, seq, left_seq) VALUES (?1, NULL, ?2, ?2)
         ON CONFLICT (login) DO UPDATE SET left_seq = MAX(org_members.left_seq, excluded.left_seq)`,
        login,
        seq,
      );
    this.sql.exec(
      `INSERT INTO org_members (login, role, seq) VALUES (?, ?, ?)
       ON CONFLICT (login) DO UPDATE SET role = excluded.role, seq = excluded.seq WHERE excluded.seq > org_members.seq`,
      login,
      role,
      seq,
    );
    // Leaving the org leaves its teams (no per-team events are sent for that).
    if (role === null)
      this.sql.exec(
        "UPDATE team_members SET present = 0, seq = ? WHERE login = ? AND seq < ?",
        seq,
        login,
        seq,
      );
  }

  private setBase(base: string | null, seq: number): void {
    const was = this.sql
      .exec<{ base: string | null }>("SELECT base FROM org_base WHERE id = 1")
      .toArray()[0];
    const n = this.sql.exec(
      `INSERT INTO org_base (id, base, seq) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET base = excluded.base, seq = excluded.seq WHERE excluded.seq > org_base.seq`,
      base,
      seq,
    ).rowsWritten;
    // A base role change reaches every member on every repository: rechecked in pages.
    if (
      n > 0 &&
      (was?.base ?? null) !== base &&
      this.has("SELECT 1 FROM org_members WHERE role IS NOT NULL LIMIT 1")
    )
      this.job("all", 0);
  }

  private setTeam(
    tid: number,
    slug: string | null,
    deleted: number,
    seq: number,
  ): void {
    this.sql.exec(
      `INSERT INTO teams (tid, slug, deleted, seq) VALUES (?, ?, ?, ?)
       ON CONFLICT (tid) DO UPDATE SET slug = excluded.slug, deleted = excluded.deleted, seq = excluded.seq WHERE excluded.seq > teams.seq`,
      tid,
      slug,
      deleted,
      seq,
    );
    // A deleted team's members go; its grants then reach no one (a new team of the slug has a new id).
    if (deleted !== 0)
      this.sql.exec(
        "UPDATE team_members SET present = 0, seq = ? WHERE tid = ? AND seq < ?",
        seq,
        tid,
        seq,
      );
  }

  private setTeamMember(
    tid: number,
    login: string,
    present: number,
    seq: number,
  ): void {
    // Nothing from before the team was deleted, or before the member left the org, comes back.
    if (present !== 0) {
      const gone = this.sql
        .exec<{ n: number }>(
          `SELECT (SELECT COUNT(*) FROM teams WHERE tid = ? AND deleted = 1 AND seq > ?)
              + (SELECT COUNT(*) FROM org_members WHERE login = ? AND left_seq > ?) AS n`,
          tid,
          seq,
          login,
          seq,
        )
        .one().n;
      if (gone > 0) return;
    }
    this.sql.exec(
      `INSERT INTO team_members (tid, login, present, seq) VALUES (?, ?, ?, ?)
       ON CONFLICT (tid, login) DO UPDATE SET present = excluded.present, seq = excluded.seq WHERE excluded.seq > team_members.seq`,
      tid,
      login,
      present,
      seq,
    );
  }

  private setTeamGrant(
    rid: number,
    tid: number,
    role: string | null,
    seq: number,
  ): void {
    this.sql.exec(
      `INSERT INTO team_grants (rid, tid, role, exact, seq) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (rid, tid) DO UPDATE SET role = excluded.role, exact = excluded.exact, seq = excluded.seq WHERE excluded.seq > team_grants.seq`,
      rid,
      tid,
      legacyRole(role),
      exactRole(role),
      seq,
    );
  }

  /** Keyed by the lowercased login: an event carries it as its caller spelled it ("alice" removing "Alice"). */
  private setAccess(
    rid: number,
    rawLogin: string,
    rawRole: string | null,
    refs: string | null,
    seq: number,
  ): void {
    const login = rawLogin.toLowerCase();
    this.sql.exec(
      `INSERT INTO access (rid, login, role, exact, refs, seq) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (rid, login) DO UPDATE SET role = excluded.role, exact = excluded.exact, refs = excluded.refs, seq = excluded.seq WHERE excluded.seq > access.seq`,
      rid,
      login,
      legacyRole(rawRole),
      exactRole(rawRole),
      refs,
      seq,
    );
  }

  private setReview(
    t: number,
    rid: number,
    repo: string,
    kind: string,
    number: number,
    state: string,
    updatedAt: number,
    data: string,
    v: number,
  ): number {
    return this.sql.exec(
      `INSERT INTO review_index (rid, tenant, repo, kind, number, state, updated_at, data, v) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (rid, kind, number) DO UPDATE SET repo = excluded.repo, state = excluded.state, updated_at = excluded.updated_at, data = excluded.data, v = excluded.v
       WHERE excluded.v > review_index.v`,
      rid,
      t,
      repo,
      kind,
      number,
      state,
      updatedAt,
      data,
      v,
    ).rowsWritten;
  }

  /** Membership, teams and base role from an organization's Account DO; an account's own `account` events. */
  private applyOrgEvent(ev: OrgEvent): void {
    const p = ev.payload as Record<string, unknown>;
    const seq = ev.seq;
    // An org's own events say it's an org (an envelope from before the type was carried: its own
    // account event does), so the first of them is tracked too.
    if (ev.organization.id === this.self())
      this.orgApplied(seq, Date.now(), {
        login: ev.organization.login,
        type:
          ev.organization.type ??
          (ev.type === "account"
            ? (p.account as { type?: string } | undefined)?.type
            : undefined),
      });
    if (ev.type === "account") {
      const a = (p.account ?? {}) as {
        id?: number;
        login?: string;
        type?: string;
        owner?: string | null;
      };
      const login = lc(a.login) ?? ev.organization.login.toLowerCase();
      this.setAccount(
        login,
        a.id ?? null,
        a.type ?? null,
        a.type === "Bot" ? lc(a.owner) : null,
        seq,
      );
      // An organization starts with the base role it was made with (the Account DO's default: read).
      if (a.type === "Organization")
        this.setBase(
          "default_repository_permission" in p
            ? baseOf(p.default_repository_permission)
            : "reader",
          seq,
        );
      // Site administrators administer the built-in org's repositories (the consumer sends their account events here too).
      if (
        this.self() === ACCEPTANCE_TENANT &&
        "site_admin" in p &&
        a.id !== ACCEPTANCE_TENANT
      ) {
        const was =
          this.sql
            .exec<{ admin: number }>(
              "SELECT admin FROM site_admins WHERE login = ?",
              login,
            )
            .toArray()[0]?.admin ?? 0;
        this.sql.exec(
          "INSERT INTO site_admins (login, admin, seq) VALUES (?, ?, ?) ON CONFLICT (login) DO UPDATE SET admin = excluded.admin, seq = excluded.seq WHERE excluded.seq > site_admins.seq",
          login,
          p.site_admin === true ? 1 : 0,
          seq,
        );
        if (was !== (p.site_admin === true ? 1 : 0)) this.job("login", login);
      }
    } else if (ev.type === "organization") {
      if (ev.action === "edited" && "default_repository_permission" in p)
        this.setBase(baseOf(p.default_repository_permission), seq);
      const m = field(p.membership);
      const login = lc(field(m?.user)?.login);
      if (
        login !== null &&
        (ev.action === "member_added" || ev.action === "member_removed")
      ) {
        this.setMember(
          login,
          ev.action === "member_added"
            ? m?.role === "admin"
              ? "admin"
              : "member"
            : null,
          seq,
        );
        this.job("login", login);
      }
    } else if (ev.type === "team") {
      const t = field(p.team);
      if (typeof t?.id === "number")
        this.setTeam(
          t.id,
          typeof t.slug === "string" ? t.slug : null,
          ev.action === "deleted" ? 1 : 0,
          seq,
        );
      // A deleted team's members may lose what it granted: everyone is rechecked, in pages.
      if (ev.action === "deleted") this.job("all", 0);
    } else if (ev.type === "membership" && p.scope === "team") {
      const t = field(p.team);
      const login = lc(field(p.member)?.login);
      if (typeof t?.id === "number" && login !== null) {
        this.setTeamMember(t.id, login, ev.action === "added" ? 1 : 0, seq);
        this.job("login", login);
      }
    }
  }

  /**
   * The repository's row, made if new. A repository deleted is `stale`: late events for it change
   * nothing (ids are never reused, so a recreated one is another row). Two live rows may share a
   * name for a while (a rename and a recreation arrive in any order): reads by name take the newest
   * (LIVE_NAME), and the older one's own rename or deletion settles it.
   */
  private current(rid: number, repo: string): { stale: boolean } {
    this.sql.exec(
      "INSERT OR IGNORE INTO repos (id, repo, owner) VALUES (?, ?, ?)",
      rid,
      repo,
      ownerOf(repo),
    );
    return {
      stale:
        this.sql
          .exec<{ deleted: number }>(
            "SELECT deleted FROM repos WHERE id = ?",
            rid,
          )
          .one().deleted === 1,
    };
  }

  /** `repository deleted`: the repository's grants and reviews go, its summary empties, and its feed hides (reads skip deleted rows). */
  private applyDeleted(rid: number): void {
    this.sql.exec("DELETE FROM access WHERE rid = ?", rid);
    this.sql.exec("DELETE FROM team_grants WHERE rid = ?", rid);
    this.sql.exec("DELETE FROM review_index WHERE rid = ?", rid);
    this.sql.exec(
      `UPDATE repos SET deleted = 1, created_at = NULL, visibility = 'private', head = NULL, refs = 0, updated_at = NULL, last_push = NULL, open_reviews = 0 WHERE id = ?`,
      rid,
    );
  }

  /**
   * Seq `seq` of source `key` is applied (a repository's id, or 0 for this tenant's own account's
   * events): the source's gap-free prefix `p` moves on, or the seq waits in seq_early until the ones
   * below it come. The prefix moves only over applied rows, never over notify's marks of seqs it has
   * seen (readersOf). A gap older than GAP_MS (`seq` null: only that check) is given up on, `lost`:
   * the prefix moves past every row that old, marks included. Null when the prefix stays.
   */
  private advance(
    key: number,
    p: number,
    seq: number | null,
    now: number,
  ): { p: number; lost: boolean } | null {
    if (seq !== null && seq <= p) return null;
    if (seq !== null && seq !== p + 1)
      // Applied: a mark notify left for this seq becomes the applied row (its age kept).
      this.sql.exec(
        "INSERT INTO seq_early (rid, seq, at, mark) VALUES (?, ?, ?, 0) ON CONFLICT (rid, seq) DO UPDATE SET mark = 0",
        key,
        seq,
        now,
      );
    const early = this.sql
      .exec<{ seq: number; at: number; mark: number }>(
        // The prefix only needs the front: a longer run moves on at the next event.
        "SELECT seq, at, mark FROM seq_early WHERE rid = ? ORDER BY seq LIMIT 500",
        key,
      )
      .toArray();
    let lost = false;
    if (seq !== null && seq === p + 1) p = seq;
    else if (early[0] !== undefined && early[0].at < now - GAP_MS) {
      // Past every row GAP_MS old, applied or marked: a seq below one was sent before it, so it
      // has been on its way at least as long.
      for (const e of early) if (e.at < now - GAP_MS) p = Math.max(p, e.seq);
      lost = true;
    } else return null;
    // On over the applied rows that follow; a mark (a seq seen, not applied) stops it, and ages.
    for (const e of early)
      if (e.seq <= p) continue;
      else if (e.seq === p + 1 && e.mark === 0) p = e.seq;
      else break;
    this.sql.exec("DELETE FROM seq_early WHERE rid = ? AND seq <= ?", key, p);
    return { p, lost };
  }

  /** Repository `rid`'s event `seq` is applied (advance). A lost event resyncs the repository from its Repo DO. */
  private applied(rid: number, seq: number | null, now: number): void {
    const p = this.sql
      .exec<{ p: number }>(
        "SELECT applied_seq AS p FROM repos WHERE id = ?",
        rid,
      )
      .toArray()[0]?.p;
    if (p === undefined) {
      this.sql.exec("DELETE FROM seq_early WHERE rid = ?", rid);
      return;
    }
    const r = this.advance(rid, p, seq, now);
    if (r === null) return;
    this.sql.exec("UPDATE repos SET applied_seq = ? WHERE id = ?", r.p, rid);
    if (r.lost) this.job("sync", rid);
  }

  /**
   * This tenant's own account's event `seq` is applied (advance, source 0). A lost event resyncs
   * the org from its Account DO (members, then teams). Other accounts' events (people's own
   * `account` events) aren't tracked: they set a type, a bot's owner, or make a site
   * administrator, and none of those, lost, gives anyone access.
   */
  private orgApplied(
    seq: number | null,
    now: number,
    org?: { login: string; type: string | undefined },
  ): void {
    const m = this.orgStart(org, seq);
    if (m === undefined) return;
    const r = this.advance(0, m, seq, now);
    if (r === null) return;
    this.setMeta("org_applied", String(r.p));
    if (r.lost)
      this.sql.exec(
        "INSERT INTO jobs (kind, arg) VALUES ('members', '') ON CONFLICT (kind, arg) DO UPDATE SET after = ''",
      );
  }

  /**
   * Whether this org tenant hasn't applied an event its org has made (one Account call): its newest
   * seq is marked seen (seq_early, as readersOf marks a repository's), so a lost one ages into a
   * resync (ageGaps), and a gap older than GAP_MS is no longer waited for. False where the org's
   * events aren't tracked, and when the call fails (said: the mention goes on as applied).
   */
  private async orgBehind(): Promise<boolean> {
    const org =
      this.meta("org_applied") !== undefined ? this.orgLogin() : undefined;
    if (org === undefined) return false;
    let seq: number;
    try {
      seq = (await accountStubByLogin(this.env, org).memberPage("", 1)).seq;
    } catch (e) {
      console.error(
        `tenant ${this.self()}: org ${org}'s last event: ${String(e)}`,
      );
      return false;
    }
    if (seq <= Number(this.meta("org_applied") ?? 0)) return false;
    const now = Date.now();
    this.sql.exec(
      "INSERT OR IGNORE INTO seq_early (rid, seq, at, mark) VALUES (0, ?, ?, 1)",
      seq,
      now,
    );
    const early = this.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(at) AS at FROM seq_early WHERE rid = 0",
      )
      .one().at;
    return !(early !== null && early < now - GAP_MS);
  }

  /**
   * Where this tenant's own org events stand (org_applied), for an event of its own account (`org`,
   * with the type its envelope carries), or undefined when they aren't tracked. Only an org's
   * tenant tracks them: a person's account events carry the person as their organization too, and
   * clear any tracking. A new org tenant starts at 0, so every seq from 1 must come; one from
   * before tracking (org_first_seen, tenant migration 18) starts at the first `seq` it sees.
   */
  private orgStart(
    org: { login: string; type: string | undefined } | undefined,
    seq: number | null,
  ): number | undefined {
    if (org?.type === "Organization") {
      if (this.meta("org_login") !== org.login.toLowerCase())
        this.setMeta("org_login", org.login.toLowerCase());
    } else if (org?.type !== undefined || !this.isOrgTenant()) {
      this.sql.exec(
        "DELETE FROM tenant_meta WHERE k IN ('org_applied', 'org_login')",
      );
      this.sql.exec("DELETE FROM seq_early WHERE rid = 0");
      return undefined;
    }
    const m = this.meta("org_applied");
    if (m !== undefined) return Number(m);
    if (seq === null) return undefined;
    const start = this.meta("org_first_seen") !== undefined ? seq - 1 : 0;
    this.setMeta("org_applied", String(start));
    return start;
  }

  /** This tenant's own org's login: known from its events (org_login), or from its account row. */
  private orgLogin(): string | undefined {
    return (
      this.meta("org_login") ??
      this.sql
        .exec<{ login: string }>(
          "SELECT login FROM accounts WHERE id = ? AND type = 'Organization'",
          this.self(),
        )
        .toArray()[0]?.login
    );
  }

  /** Whether this tenant is an org's. */
  private isOrgTenant(): boolean {
    return this.orgLogin() !== undefined;
  }

  /** Gaps GAP_MS old, given up on even with no event since (a repository gone quiet after a loss). */
  private ageGaps(now: number): void {
    for (const g of this.sql
      .exec<{ rid: number }>(
        "SELECT rid FROM seq_early GROUP BY rid HAVING MIN(at) < ? LIMIT 20",
        now - GAP_MS,
      )
      .toArray())
      if (g.rid === 0) this.orgApplied(null, now);
      else this.applied(g.rid, null, now);
  }

  /**
   * One step of the quiet-loss sweep, when one is due or under way: the next CHECK_CALLS sources
   * (the org first, at a sweep's start, while its events are tracked; then repositories by id) are
   * asked their last event seq, and each one ahead of what this tenant applied gets a mark in
   * seq_early, so the loss ages into a resync (ageGaps). A call that fails is skipped until the next
   * sweep.
   */
  private async quietCheck(now: number): Promise<void> {
    const after = this.meta("check_after");
    const due = Number(this.meta("check_at") ?? Number.POSITIVE_INFINITY);
    if (after === undefined && !(due <= now)) return;
    const org =
      after === undefined && this.meta("org_applied") !== undefined
        ? this.orgLogin()
        : undefined;
    const want = CHECK_CALLS - (org !== undefined ? 1 : 0);
    const repos = this.sql
      .exec<{ id: number; repo: string; applied: number }>(
        "SELECT id, repo, applied_seq AS applied FROM repos WHERE id > ? AND deleted = 0 ORDER BY id LIMIT ?",
        Number(after ?? 0),
        want,
      )
      .toArray();
    const [orgSeq, ...seqs] = await Promise.allSettled([
      org !== undefined
        ? accountStubByLogin(this.env, org)
            .memberPage("", 1)
            .then((p) => p.seq)
        : Promise.resolve(null),
      ...repos.map((r) =>
        repoStub(
          this.env,
          r.repo.includes("/") ? r.repo : `acceptance/${r.repo}`,
        )
          .accessPage("collaborators", "", 1)
          .then((p) => (p !== null && p.id === r.id ? p.seq : null)),
      ),
    ]);
    const mark = (rid: number, seq: number) =>
      this.sql.exec(
        "INSERT OR IGNORE INTO seq_early (rid, seq, at, mark) VALUES (?, ?, ?, 1)",
        rid,
        seq,
        now,
      );
    const applied = Number(this.meta("org_applied") ?? 0);
    // A call that failed is skipped until the next sweep, and said.
    for (const r of [orgSeq, ...seqs])
      if (r.status === "rejected")
        console.error(
          `tenant ${this.self()}: quiet-loss check: ${String(r.reason)}`,
        );
    if (
      orgSeq.status === "fulfilled" &&
      orgSeq.value !== null &&
      orgSeq.value > applied
    )
      mark(0, orgSeq.value);
    for (const [i, r] of repos.entries()) {
      const got = seqs[i];
      if (
        got?.status === "fulfilled" &&
        got.value !== null &&
        got.value > r.applied
      )
        mark(r.id, got.value);
    }
    const last = repos.at(-1);
    if (repos.length < want || last === undefined) {
      this.sql.exec("DELETE FROM tenant_meta WHERE k = 'check_after'");
      this.setMeta("check_at", String(now + CHECK_EVERY_MS));
    } else this.setMeta("check_after", String(last.id));
  }

  /** An alarm for the quiet-loss sweep: its next step soon while one is under way, else when it's due. */
  private async checkAlarm(now: number): Promise<void> {
    let due = this.meta("check_at");
    if (due === undefined) {
      due = String(now + CHECK_EVERY_MS);
      this.setMeta("check_at", due);
    }
    await alarmBy(
      this.ctx.storage,
      this.meta("check_after") !== undefined
        ? now + CHECK_PACE_MS
        : Number(due),
    );
  }

  /**
   * Events a queue gave up on (events/dead.ts): each repository event, or this org's own event,
   * that this tenant hasn't applied gets a mark already GAP_MS old, so the next alarm resyncs its
   * source (ageGaps). One already applied, a repository this tenant doesn't hold, or an org event
   * in a tenant that isn't that org's is skipped.
   */
  async noteLost(lost: Lost[]): Promise<void> {
    const at = Date.now() - GAP_MS - 1;
    let noted = 0;
    for (const l of lost.slice(0, DEAD_BATCH)) {
      let rid: number;
      if (l.org) {
        if (l.id !== this.self()) continue;
        // Even the org's first event, lost: its envelope says it's an org, and the members
        // resync this mark ages into writes the org's own row.
        const m = this.orgStart(
          l.login !== undefined ? { login: l.login, type: l.type } : undefined,
          l.seq,
        );
        if (m === undefined || l.seq <= m) continue;
        rid = 0;
      } else {
        const p = this.sql
          .exec<{ p: number }>(
            "SELECT applied_seq AS p FROM repos WHERE id = ? AND deleted = 0",
            l.id,
          )
          .toArray()[0]?.p;
        if (p === undefined || l.seq <= p) continue;
        rid = l.id;
      }
      // An applied row (mark 0) stays as it is; a mark notify or the check left ages now.
      this.sql.exec(
        "INSERT INTO seq_early (rid, seq, at, mark) VALUES (?, ?, ?, 1) ON CONFLICT (rid, seq) DO UPDATE SET at = MIN(at, excluded.at) WHERE mark = 1",
        rid,
        l.seq,
        at,
      );
      noted++;
    }
    if (noted > 0) await alarmBy(this.ctx.storage, Date.now());
  }

  /** An alarm for when the oldest gap waiting will be GAP_MS old. */
  private async gapAlarm(): Promise<void> {
    const at = this.sql
      .exec<{ at: number | null }>("SELECT MIN(at) AS at FROM seq_early")
      .one().at;
    if (at !== null) await alarmBy(this.ctx.storage, at + GAP_MS + 1000);
  }

  private applyEvent(t: number, ev: RepoEvent): number {
    const rid = ev.repo.id;
    if (rid === undefined) return 0;
    const repo = handleOf(ev.repo.full_name);
    const p = ev.payload as Record<string, unknown>;
    const at = Date.parse(ev.at);
    if (this.current(rid, repo).stale) return 0;
    this.applied(rid, ev.seq, Date.now());
    // The name an event carries is the repository's as of its seq: a late one (queues deliver in
    // any order) doesn't put back an old name.
    this.sql.exec(
      "UPDATE repos SET seen_seq = MAX(seen_seq, ?1), repo = CASE WHEN ?1 >= name_seq THEN ?2 ELSE repo END, name_seq = MAX(name_seq, ?1) WHERE id = ?3",
      ev.seq,
      repo,
      rid,
    );
    if (ev.type === "repository") {
      if (ev.action === "created") {
        this.sql.exec(
          "UPDATE repos SET created_at = COALESCE(created_at, ?1), visibility = CASE WHEN ?3 > vis_seq THEN ?2 ELSE visibility END, vis_seq = MAX(vis_seq, ?3) WHERE id = ?4",
          at,
          ev.repo.visibility,
          ev.seq,
          rid,
        );
        for (const c of (p.collaborators ?? []) as {
          login: string;
          role: string;
          refs: string[] | null;
        }[])
          this.setAccess(
            rid,
            c.login,
            c.role,
            c.refs !== null ? JSON.stringify(c.refs) : null,
            ev.seq,
          );
        this.job("repo", rid);
      } else if (ev.action === "deleted") {
        this.applyDeleted(rid);
        this.job("repo", rid);
        return 0;
      } else if (ev.action === "publicized" || ev.action === "privatized") {
        // Only a newer change than the one applied: a late `publicized` can't undo a `privatized`.
        const n = this.sql.exec(
          "UPDATE repos SET visibility = ?, vis_seq = ? WHERE id = ? AND vis_seq < ?",
          ev.action === "publicized" ? "public" : "private",
          ev.seq,
          rid,
          ev.seq,
        ).rowsWritten;
        const row = n > 0 ? this.repoRow(rid) : undefined;
        if (row !== undefined) this.fan(rid, { k: "repo", repo: row });
      }
    } else if (ev.type === "team" || ev.type === "team_add") {
      const tm = field(p.team);
      if (typeof tm?.id === "number") {
        this.setTeamGrant(
          rid,
          tm.id,
          ev.action === "removed_from_repository"
            ? null
            : typeof p.permission === "string"
              ? p.permission
              : typeof tm.permission === "string"
                ? tm.permission
                : "read",
          ev.seq,
        );
        this.job("repo", rid);
      }
    } else if (ev.type === "member") {
      const login = field(p.member)?.login;
      const refs = Array.isArray(p.refs) ? (p.refs as string[]) : null;
      if (typeof login === "string" && login !== "") {
        this.setAccess(
          rid,
          login,
          ev.action === "removed"
            ? null
            : typeof p.role === "string"
              ? p.role
              : "reader",
          refs !== null ? JSON.stringify(refs) : null,
          ev.seq,
        );
        this.check(rid, login.toLowerCase());
      }
    }
    const row = feedRow(ev);
    // Old review.* rows aren't kept: each act's pull_request twin is (docs/API.md, Events).
    if (row === null || isReviewAlias(row.type)) return 0;
    const data = JSON.stringify(slimData(row.data));
    const n = this.sql.exec(
      "INSERT OR IGNORE INTO feed (tenant, rid, repo, repo_seq, type, agent, agent_id, kind, at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      t,
      rid,
      repo,
      ev.seq,
      row.type,
      ev.actor.login,
      agentId(ev),
      kindOf(ev),
      at,
      data,
    ).rowsWritten;
    // Every home that reads the repository gets the slim row too.
    if (n > 0)
      this.fan(rid, {
        k: "feed",
        rid,
        repo,
        repo_seq: ev.seq,
        type: row.type,
        agent: ev.actor.login,
        agent_id: agentId(ev),
        kind: kindOf(ev),
        at,
        data,
      });
    return n;
  }

  private applyState(m: StateMessage): void {
    const rid = m.repo.id;
    if (rid === undefined) return;
    const repo = handleOf(m.repo.full_name);
    if (this.current(rid, repo).stale) return;
    const t = Number(this.meta("tenant"));
    const s = m.summary as RepoSummaryRow | null;
    if (s !== null) {
      const n = this.sql.exec(
        `UPDATE repos SET head = ?, refs = ?, updated_at = ?, last_push = ?, open_reviews = ?, state_v = ? WHERE id = ? AND state_v < ?`,
        s.head,
        s.refs,
        s.updatedAt,
        s.lastPush !== null ? JSON.stringify(s.lastPush) : null,
        s.openReviews,
        m.v,
        rid,
        m.v,
      ).rowsWritten;
      const row = n > 0 ? this.repoRow(rid) : undefined;
      if (row !== undefined) this.fan(rid, { k: "repo", repo: row });
    }
    // Search's facts (present when they changed): the description; head and updated_at are kept above.
    const f = m.registry;
    if (
      f !== undefined &&
      this.sql.exec(
        "UPDATE repos SET description = ? WHERE id = ? AND state_v <= ? AND description IS NOT ?",
        boundedDescription(f.description),
        rid,
        m.v,
        boundedDescription(f.description),
      ).rowsWritten > 0
    ) {
      const row = this.repoRow(rid);
      if (row !== undefined) this.fan(rid, { k: "repo", repo: row });
    }
    for (const r of m.reviews) {
      const data = JSON.stringify(r.data);
      if (
        this.setReview(
          t,
          rid,
          repo,
          r.kind,
          r.id,
          r.state,
          r.updated_at,
          data,
          m.v,
        ) > 0
      )
        this.fan(rid, {
          k: "review",
          rid,
          repo,
          kind: r.kind,
          number: r.id,
          state: r.state,
          updated_at: r.updated_at,
          data,
          v: m.v,
        });
    }
  }
}

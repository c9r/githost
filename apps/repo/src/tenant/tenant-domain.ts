// The Tenant Domain's Durable Object (backend-domain): an owner's hub, `t<accountId>`. Program
// design: design/tenant.md; its routes are tenant-routes.ts, and that table drives the edge.
//
// The edge, in order: read the claims once (addressed to this object); match the route in
// TENANT_ROUTES and check the claims against its `accepts`; a Tenant not constructed answers 404 to
// everything but `POST /` and `DELETE /`; dispatch by the row's aspect and path; errors become
// responses; an unread body is drained.
//
// Interleaving
// - await getAuthClaims (crypto.subtle.verify): not storage, so the input gate opens and other
//   requests may run. After it, initContext re-reads the entity row.
// - await requireFreshGrant: for an agent homed elsewhere, one read of its grant version at its
//   home. After it, initContext re-reads the entity.
// - await ReachOps.role: one read of an agent's grant version at its home Tenant, after every
//   local read; the answer is assembled from rows read before the await and the version after.
// - Every write runs in one transactionSync, so nothing interleaves inside a write.
import { DurableObject } from "cloudflare:workers";
import { isAgentId } from "@githost/directory/read";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { whileStopped } from "../while-stopped.ts";
import { ALARM_BUDGETS } from "../routes.ts";
import type { Env } from "../cloudflare.ts";
import {
  checkGrantVersion,
  getAuthClaims,
  importIssuerKeys,
  type OpenedClaims,
} from "@githost/lib/claims";
import { codeVersionOf } from "@githost/lib/code-version";
import { HttpError } from "@githost/lib/http-error";
import { MAX_MERGED_SKIP, skipParam } from "@githost/lib/page-skip";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as QueueOps from "@githost/lib/queue-ops";
import * as Queue from "@githost/lib/queue";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "./audit-acts.ts";
import * as AuditCopies from "./audit-copies.ts";
import * as AuditRead from "./audit-read.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  actingAgent,
  isService,
  matchRoute,
  requireAccepted,
} from "../route-guard.ts";
import * as DirectoryNarrow from "./directory/directory-narrow.ts";
import * as DirectoryOps from "./directory/directory-ops.ts";
import * as DirectorySql from "./directory/directory-sql.ts";
import { MAX_LIST_REPOS } from "./directory/directory.ts";
import * as FeedSql from "./feed/feed-sql.ts";
import * as IngestOps from "./ingest/ingest-ops.ts";
import * as FeedOps from "./feed/feed-ops.ts";
import * as Feed from "./feed/feed.ts";
import * as IngestSql from "./ingest/ingest-sql.ts";
import * as ReachAskersOps from "./reach/reach-askers-ops.ts";
import * as OwnersOps from "./reach/owners-ops.ts";
import * as OwnersSql from "./reach/owners-sql.ts";
import * as ReachKeysOps from "./reach/reach-keys-ops.ts";
import * as ReachOps from "./reach/reach-ops.ts";
import * as RoleCompareOps from "./reach/role-compare-ops.ts";
import type * as Reach from "./reach/reach.ts";
import * as ReachSql from "./reach/reach-sql.ts";
import {
  MAX_CHAIN,
  MAX_ROLES_ACCOUNTS,
  isRole,
  isTeamRole,
  type AgentGrant,
  type BulkAccessBody,
  type GrantPut,
  type InvitationAsk,
  type InvitationsAnswer,
  type MemberRole,
  type MembersAnswer,
  type RepoTeamsAnswer,
  type TeamReposAnswer,
  type TeamNamedAnswer,
  type TeamsAnswer,
  type Role,
  type PeopleAnswer,
  type PeopleByRoleAnswer,
} from "./reach/reach.ts";
import * as RetentionSql from "./retention/retention-sql.ts";
import * as ReachLoginsOps from "./reach/reach-logins-ops.ts";
import { parsePaths } from "../repo/paths.ts";
import { normalizePattern, validPattern } from "../repo/patterns.ts";
import * as ReviewsNarrow from "./reviews/reviews-narrow.ts";
import * as ReviewsOps from "./reviews/reviews-ops.ts";
import * as ReviewsSql from "./reviews/reviews-sql.ts";
import * as StatusAroundOps from "./status/status-around-ops.ts";
import * as StatusOps from "./status/status-ops.ts";
import * as ListingOps from "./listing/listing-ops.ts";
import * as ListingFillOps from "./listing/listing-fill-ops.ts";
import * as ListingSql from "./listing/listing-sql.ts";
import * as RefusedReplayOps from "./ingest/refused-replay-ops.ts";
import * as RefusedReplaySql from "./ingest/refused-replay-sql.ts";
import * as SpendOps from "./listing/spend-ops.ts";
import * as StatusSql from "./status/status-sql.ts";
import * as Status from "./status/status.ts";
import * as TenantAuth from "./tenant-auth.ts";
import {
  contract,
  idSegment,
  intParam,
  isIds,
  isInt,
  isIntOrNull,
  isObject,
  isStr,
  isStrs,
  limitParam,
  readObject,
  readOptionalObject,
  requiredIntParam,
  type Json,
} from "./tenant-parse.ts";
import * as Messages from "./tenant-messages.ts";
import { TENANT_ROUTES } from "./tenant-routes.ts";
import * as TenantSql from "./tenant-sql.ts";
import * as Tenant from "./tenant.ts";
import * as IssueTypes from "./issue-types/issue-types.ts";
import * as TenantProjectsOps from "./projects/tenant-projects-ops.ts";
import * as IssueTypesOps from "./issue-types/issue-types-ops.ts";
import * as IssueTypesSql from "./issue-types/issue-types-sql.ts";
import * as PlacesOps from "./places/places-ops.ts";
import * as PlacesSql from "./places/places-sql.ts";
import type * as Places from "./places/places.ts";
import * as UsageOps from "./usage/usage-ops.ts";
import * as UsageSql from "./usage/usage-sql.ts";
import * as DirectoryArchivedOps from "./directory/directory-archived-ops.ts";
import * as FactsOps from "./facts/facts-ops.ts";
import * as AgentReachOps from "./views/agent-reach-ops.ts";
import * as FactsSql from "./facts/facts-sql.ts";
import * as StopsOps from "./stops/stops-ops.ts";
import * as TimelineOps from "./timeline/timeline-ops.ts";
import * as TimelineSql from "./timeline/timeline-sql.ts";
import * as Timeline from "./timeline/timeline.ts";
import * as ViewsOps from "./views/views-ops.ts";
import * as ViewsSql from "./views/views-sql.ts";
import type * as Views from "./views/views.ts";
import * as WaitingOps from "./waiting/waiting-ops.ts";
import * as WaitingSql from "./waiting/waiting-sql.ts";
import type * as Usage from "./usage/usage.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";

/** Every aspect's migrations, in the order they apply. A new aspect adds its spread here. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  ...TenantSql.migrations,
  ...DirectorySql.migrations,
  ...AuditSql.migrations,
  ...ReachSql.migrations,
  // After reach's own: its triggers are on `members`.
  ...OwnersSql.migrations,
  ...IngestSql.migrations,
  ...FeedSql.migrations,
  ...ReviewsSql.migrations,
  ...UsageSql.migrations,
  ...RetentionSql.migrations,
  ...ViewsSql.migrations,
  ...FactsSql.migrations,
  ...PlacesSql.migrations,
  ...IssueTypesSql.migrations,
  ...StatusSql.migrations,
  ...WaitingSql.migrations,
  ...TimelineSql.migrations,
  ...TimelineSql.causesMigrations,
  ...ListingSql.migrations,
  ...RefusedReplaySql.migrations,
];

/** One page of a principal's list: 100, as every Tenant page. */
const PAGE = 100;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (): Response => new Response(null, { status: 204 });

/** `POST /reach/access/:repoId`'s grants, read without casts; undefined when any doesn't fit. */
function bulkGrantsOf(v: unknown): BulkAccessBody["grants"] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: { id: number; role: "admin" | "write" | "read" }[] = [];
  for (const g of v) {
    if (!isObject(g) || !isInt(g.id) || g.id < 1) return undefined;
    if (g.role !== "admin" && g.role !== "write" && g.role !== "read")
      return undefined;
    out.push({ id: g.id, role: g.role });
  }
  return out;
}

const keyQueryOf = (url: URL): Reach.KeyQuery => ({
  repoId: requiredIntParam(url, "repoId"),
  accountId: requiredIntParam(url, "accountId"),
  homeId: requiredIntParam(url, "homeId"),
});

/** A page of the feed or reviews: at most this many. */
const PAGE_LIMIT = 100;

/** A query value among `values`; the first when absent; 400 otherwise. */
function oneOf<T extends string>(
  url: URL,
  name: string,
  values: readonly [T, ...T[]],
): T {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return values[0];
  const found = values.find((x) => x === v);
  return found ?? contract(name + " must be one of " + values.join(", "));
}

/** A page cursor from the query; null when absent or empty. */
function cursorParam(url: URL): string | null {
  const v = url.searchParams.get("cursor");
  return v === null || v === "" ? null : v;
}

/** An optional review kind in the query (`issue` or `pull`); null when absent. */
function optionalKind(url: URL, name: string): "issue" | "pull" | null {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  return v === "issue" || v === "pull"
    ? v
    : contract(name + " must be issue or pull");
}

/** An optional seq in the query (0 or more); null when absent. */
function optionalSeq(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0
    ? n
    : contract(name + " must be a seq, 0 or more");
}

/** `ids`: a comma-separated page of agent ids (≤ MAX_AGENTS); null when absent. */
function agentIdsOf(url: URL): number[] | null {
  const v = url.searchParams.get("ids");
  if (v === null) return null;
  const ids = v === "" ? [] : v.split(",").map(Number);
  if (ids.length > FeedOps.MAX_AGENTS)
    contract("At most " + String(FeedOps.MAX_AGENTS) + " ids");
  if (!ids.every((n) => Number.isSafeInteger(n) && n > 0))
    contract("ids must be account ids");
  return ids;
}

/** A members-by-login cursor, `<accountId>:<lowered login>`; null from the start. */
function loginCursorOf(
  v: string | null,
): { readonly login: string; readonly accountId: number } | null {
  if (v === null || v === "") return null;
  const colon = v.indexOf(":");
  const accountId = Number(v.slice(0, colon));
  return colon > 0 && Number.isSafeInteger(accountId)
    ? { accountId, login: v.slice(colon + 1) }
    : contract("cursor is not one this list gave");
}

/** A search's words (`q`, at most MAX_QUERY characters); null when absent. */
function optionalQuery(url: URL): string | null {
  const q = url.searchParams.get("q");
  if (q === null) return null;
  return q.length <= MAX_QUERY
    ? q
    : contract("q is at most " + String(MAX_QUERY) + " characters");
}

/** The longest search a list takes. */
const MAX_QUERY = 256;

/** An optional id in the query; null when absent. */
function optionalId(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  return v === null || v === "" ? null : requiredIntParam(url, name);
}

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** A route this piece doesn't serve yet: the feed, reviews and views reads land with the event path. */
const notYet = (): never => {
  throw new HttpError({
    status: 501,
    type: "not-implemented",
    message: "This Tenant route isn't served yet",
  });
};

// ---- bodies ----

const MEMBER_ROLES: readonly MemberRole[] = ["owner", "member"];
const isMemberRole = (v: unknown): v is MemberRole =>
  typeof v === "string" && (MEMBER_ROLES as readonly string[]).includes(v);
const isUse = (v: unknown): v is Usage.Use =>
  typeof v === "string" && (UsageOps.USES as readonly string[]).includes(v);

/** A grant's or invitation's ref patterns (main's `ref_patterns`): normalized, or null for every ref. */
function refsOf(v: unknown): readonly string[] | null {
  if (v === undefined || v === null) return null;
  return Array.isArray(v) && v.length > 0 && v.every(validPattern)
    ? v.map(normalizePattern)
    : contract("refs must be a non-empty list of ref patterns, or null");
}

/** A limit a change may leave out, to stay as it is: undefined when it does. */
function ifGiven<T>(v: unknown, read: (v: unknown) => T): T | undefined {
  return v === undefined ? undefined : read(v);
}

/**
 * A restored grant's giver (Reach.RestorePut.giverRoot): an agent's id, or null for a person. api has
 * checked it's the grantee or above it (admin-grants.ts).
 */
function giverRootOf(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  return typeof v === "number" && Number.isSafeInteger(v) && isAgentId(v)
    ? v
    : contract("giverRoot must be an agent's id, or null");
}

/** A restored grant's limits, each said: one left out could only be lost. */
function bothLimits(body: Json): Pick<GrantPut, "refs" | "paths"> {
  if (body.refs === undefined || body.paths === undefined)
    return contract(
      "refs and paths must each be a list, or null for every one",
    );
  return { refs: refsOf(body.refs), paths: pathsOf(body.paths) };
}

/** The grant a change was made from, whole, or null for none. */
function grantSeen(v: unknown): GrantPut | null {
  if (v === null) return null;
  return isObject(v)
    ? { role: roleOf(v.role), ...bothLimits(v) }
    : contract("was must be a grant, or null for none");
}

/** A grant's or invitation's folders and files: normalized, or null for every path. */
function pathsOf(v: unknown): readonly string[] | null {
  if (v === undefined || v === null) return null;
  const paths = parsePaths(v, "paths");
  return typeof paths === "string" ? contract(paths) : paths;
}

function idsOf(body: Json): readonly number[] {
  return isIds(body.ids) ? body.ids : contract("ids must be a list of ids");
}

/** POST /reach/roles' `chains`, by account: each at most MAX_CHAIN links, for at most its accounts. */
function chainsOf(v: unknown): ReadonlyMap<number, readonly number[]> {
  const chains = new Map<number, readonly number[]>();
  if (v === undefined) return chains;
  if (!Array.isArray(v) || v.length > MAX_ROLES_ACCOUNTS)
    return contract("chains must be a list, at most one for each account");
  for (const c of v) {
    if (
      !isObject(c) ||
      !isInt(c.accountId) ||
      !isIds(c.chain) ||
      c.chain.length > MAX_CHAIN
    )
      return contract(
        "a chain names its accountId, and at most " +
          String(MAX_CHAIN) +
          " ids",
      );
    chains.set(c.accountId, c.chain);
  }
  return chains;
}

function teamOf(body: Json): { readonly slug: string; readonly name: string } {
  if (!isStr(body.slug) || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(body.slug))
    return contract("slug must be lowercase letters, digits and dashes");
  if (!isStr(body.name) || body.name.trim() === "" || body.name.length > 100)
    return contract("name must be 1–100 characters");
  return { slug: body.slug, name: body.name };
}

/** A `views/receive` body: its items checked one by one (a bad one refuses the batch). */
function receiveOf(body: Json): Views.ReceiveBody {
  if (!isInt(body.from) || !isInt(body.first) || body.first < 1)
    return contract("from and first must be ids");
  if (!Array.isArray(body.items)) return contract("items must be a list");
  const items = body.items.map(
    (v: unknown): Views.Item =>
      ViewsOps.parseItem(v) ??
      contract("an item isn't one a Tenant's outbox sends"),
  );
  return { from: body.from, first: body.first, items };
}

function roleOf(v: unknown): Role {
  return isRole(v) ? v : contract("role must be a repository role");
}

function invitationOf(body: Json): InvitationAsk {
  if (!isInt(body.inviteeId)) return contract("inviteeId must be an id");
  if (body.kind === "org") {
    if (!isMemberRole(body.role))
      return contract("role must be owner or member");
    return {
      kind: "org",
      repoId: null,
      inviteeId: body.inviteeId,
      role: body.role,
      refs: null,
      paths: null,
    };
  }
  if (body.kind === "repo") {
    if (!isInt(body.repoId)) return contract("repoId must be an id");
    return {
      kind: "repo",
      repoId: body.repoId,
      inviteeId: body.inviteeId,
      role: roleOf(body.role),
      refs: ifGiven(body.refs, refsOf),
      paths: ifGiven(body.paths, pathsOf),
    };
  }
  return contract("kind must be org or repo");
}

function reserveOf(body: Json): Usage.ReserveBody {
  if (!isInt(body.repoId) || !isInt(body.bytes) || !isUse(body.use))
    return contract("reserve takes {repoId, bytes, use, repo?, deletes?}");
  if (body.repo !== undefined && typeof body.repo !== "boolean")
    return contract("repo must be a boolean");
  if (body.deletes !== undefined && typeof body.deletes !== "boolean")
    return contract("deletes must be a boolean");
  if (body.creator !== undefined && !isInt(body.creator))
    return contract("creator must be an id");
  return {
    repoId: body.repoId,
    bytes: body.bytes,
    use: body.use,
    repo: body.repo,
    deletes: body.deletes,
    creator: body.creator,
    agent: body.agent === undefined ? undefined : makingAgentOf(body.agent),
  };
}

const isPlaceKind = (v: unknown): v is Places.Kind =>
  typeof v === "string" && (PlacesOps.KINDS as readonly string[]).includes(v);

function placesAskOf(body: Json): Places.Ask {
  const isName = (v: unknown): v is string =>
    isStr(v) && v !== "" && v.length <= PlacesOps.MAX_NAME;
  const { kind, holder, holds, wants } = body;
  if (!isPlaceKind(kind) || !isName(holder))
    return contract("places takes {kind, holder, holds, wants}");
  if (
    !Array.isArray(holds) ||
    !Array.isArray(wants) ||
    !holds.every(isName) ||
    !wants.every(isName) ||
    holds.length + wants.length > PlacesOps.MAX_NAMES
  )
    return contract(
      "holds and wants are names, at most " +
        String(PlacesOps.MAX_NAMES) +
        " together",
    );
  return { kind, holder, holds, wants };
}

/** POST /projects/standing's body: {repos}, repository ids. */
function standingReposOf(body: Json): readonly number[] {
  const { repos } = body;
  if (
    !Array.isArray(repos) ||
    !repos.every(
      (r): r is number => typeof r === "number" && Number.isSafeInteger(r),
    )
  )
    return contract("repos must be repository ids");
  return repos;
}

/** POST /projects's body: {title, ownerLogin}. */
function projectMakeOf(body: Json): TenantProjectsOps.ProjectMake {
  const { title, ownerLogin, template } = body;
  if (typeof title !== "string") return contract("title must be a string");
  if (typeof ownerLogin !== "string")
    return contract("ownerLogin must be a string");
  // A copy's template, passed on as it came: the new Project reads and checks it.
  return { title, ownerLogin, template: template ?? null };
}

/** An issue type's body, GitHub's: {name, is_enabled, description?, color?}. */
function issueTypeOf(body: Json): IssueTypes.Save {
  const save = IssueTypes.saveOf(body);
  return "wrong" in save ? contract(save.wrong) : save;
}

function placesSetOf(body: Json): Places.Set {
  const { kind, places } = body;
  if (!isPlaceKind(kind)) return contract("kind must be job or session");
  if (
    places !== null &&
    (!isInt(places) || places < 0 || places > PlacesOps.MAX_PLACES)
  )
    return contract(
      "places must be 0 to " + String(PlacesOps.MAX_PLACES) + ", or null",
    );
  return { kind, places };
}

function makingAgentOf(v: unknown): Usage.MakingAgent {
  if (
    !isObject(v) ||
    !isInt(v.id) ||
    (v.grantVersion !== null && !isInt(v.grantVersion)) ||
    !Array.isArray(v.chain) ||
    !v.chain.every(isInt)
  )
    return contract("agent must be {id, grantVersion, chain}");
  return { id: v.id, grantVersion: v.grantVersion, chain: v.chain };
}

function settleOf(body: Json): Usage.SettleBody {
  if (!isInt(body.repoId) || !isStr(body.id) || !isInt(body.bytes))
    return contract(
      "settle takes {repoId, id, reservationId?, bytes, repos?, gone?}",
    );
  if (body.reservationId !== undefined && !isStr(body.reservationId))
    return contract("reservationId must be a string");
  const repos = body.repos;
  if (repos !== undefined && repos !== -1 && repos !== 0 && repos !== 1)
    return contract("repos must be -1, 0 or 1");
  if (body.gone !== undefined && body.gone !== true)
    return contract("gone must be true, or left out");
  return {
    repoId: body.repoId,
    id: body.id,
    reservationId: body.reservationId,
    bytes: body.bytes,
    repos,
    gone: body.gone,
  };
}

function ciChargeOf(body: Json): Usage.CiChargeBody {
  if (!isStr(body.chargeKey) || !isStr(body.period) || !isInt(body.seconds))
    return contract("charge takes {chargeKey, period, seconds}");
  return {
    chargeKey: body.chargeKey,
    period: body.period,
    seconds: body.seconds,
  };
}

function engineOf(body: Json): Usage.EngineBody {
  if (!isStr(body.id) || !isInt(body.seconds))
    return contract("engine takes {id, seconds}");
  return { id: body.id, seconds: body.seconds };
}

/** `?chain=1,2,3`: the ids, in order; empty for a person. */
function chainParam(url: URL): readonly number[] {
  const raw = url.searchParams.get("chain");
  if (raw === null || raw === "") return [];
  const ids = raw.split(",").map(Number);
  return ids.every((n) => Number.isSafeInteger(n) && n > 0)
    ? ids
    : contract("chain must be comma-separated ids");
}

/** `kinds`: comma-separated feed kinds (absent or empty: every kind). */
function kindsParam(url: URL): readonly string[] {
  const raw = url.searchParams.get("kinds");
  if (raw === null || raw === "") return [];
  const kinds = raw.split(",");
  return kinds.every((k) => /^[A-Za-z0-9_.-]{1,64}$/.test(k))
    ? kinds
    : contract("kinds must be comma-separated feed kinds");
}

/** A path parameter the matched route names. */
function param(params: Readonly<Record<string, string>>, name: string): number {
  return idSegment(params[name] ?? "");
}

class TenantDomain extends DurableObject<Env> {
  context: Tenant.Context | undefined;
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Tenant", ctx.id);
    this.context = undefined;
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === 500)
        console.error(error);
      return toHttpErrorResponse(error);
    } finally {
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      // Arm the alarm from the queue (backend-actor): what a request queued runs after it, the
      // directory's copy of its agents' counts too when its grants changed.
      if (this.context !== undefined) {
        AgentReachOps.queueIfMarked(this.context, Date.now());
        await QueueOps.scheduleNextAlarm(this.context, Date.now());
      }
    }
  }

  /** The alarm: the actor queue's drain, one message at a time. */
  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    try {
      await QueueOps.drain<Tenant.Context, Messages.Message>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "tenant:t" + String(context.entity.tenantId),
        ...QueueOps.drainBudget<Tenant.Context, Messages.Message>(
          ALARM_BUDGETS.TenantDomain,
          Messages.policies,
          Messages.receive,
        ),
        policies: Messages.policies,
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      // A delivery's received grants mark agents too.
      AgentReachOps.queueIfMarked(context, Date.now());
      await QueueOps.scheduleNextAlarm(context, Date.now());
    }
  }

  /** The Domain's context if constructed, else undefined. */
  initContext(): Tenant.Context | undefined {
    // Never constructed (or wiped): nothing to read, and nothing written; the schema is checked
    // once per wake (lib/migrate.ts Schema).
    if (!this.schema.built()) return undefined;
    const entity = TenantSql.select(this.ctx.storage.sql);
    if (entity === undefined) return undefined;
    if (this.context !== undefined) {
      this.context.entity = entity;
      return this.context;
    }
    this.context = {
      env: this.env,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      entity,
      activeStream: undefined,
      askers: new Map(),
    };
    // Once an instance wakes: what its migrations left pending (search's backfill, and the
    // listing's, whose first page goes in now).
    FactsOps.resume(this.context, Date.now());
    DirectoryArchivedOps.resume(this.context, Date.now());
    ListingFillOps.resume(this.context);
    // On new code, what ingest refused is taken again (a deploy may have fixed why).
    RefusedReplayOps.woke(this.context, RefusedReplayOps.codeOf(this.context));
    OwnersOps.queueAt(this.context, Date.now());
    return this.context;
  }

  async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, {
      keys,
      self: "repo",
      whileStopped,
    });
    const { route, params } = matchRoute(
      TENANT_ROUTES,
      request.method,
      url.pathname,
    );
    requireAccepted(route, opened);
    const key = route.method + " " + route.path;
    // Which code answers (serving.ts), before anything is read or migrated.
    if (key === "GET /version")
      return json(codeVersionOf(this.env.VERSION, this.env.GITHOST_COMMIT));
    if (key === "POST /") return this.construct(request);
    if (key === "DELETE /") {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      if (this.context !== undefined) QueueOps.forget(this.context);
      this.context = undefined;
      this.schema.forget();
      return noContent();
    }
    if (this.initContext() === undefined) return notFound();
    const grant = await this.requireFreshGrant(opened);
    // Re-read the entity after the await: another request may have changed it meanwhile.
    const context = this.initContext();
    if (context === undefined) return notFound();
    const access: Tenant.ContextAccess = { context, opened, grant };
    switch (route.aspect) {
      case "tenant": {
        // An org's base role is its members' to know (main's default_repository_permission).
        const outsider =
          TenantAuth.isPrincipal(access) &&
          !TenantAuth.isInside(access, TenantAuth.principalOf(access));
        const answer: Tenant.Answer = {
          ...TenantSql.val(context.entity),
          base: outsider ? null : ReachSql.selectBase(context.sql),
        };
        return json(answer);
      }
      case "ingest":
        if (key === "GET /ingest/refused")
          return json(IngestOps.refused(context, url));
        return key === "POST /ingest/replay"
          ? json(IngestOps.replay(context, await readObject(request)))
          : json(IngestOps.deliver(context, await readObject(request)));
      case "audit":
        if (request.method === "GET")
          return json(await AuditRead.list(access, url));
        AuditCopies.keep(access, await readObject(request), Date.now());
        return noContent();
      case "directory":
        return this.directory(access, key, url, params, request);
      case "reach": {
        const { epoch } = context.entity;
        const answer = await this.reach(access, key, url, params, request);
        // A change here holds on the next read of the repositories told, before this answers; the
        // queue tells any more of them (reach-askers-ops.ts).
        if (request.method !== "GET" && context.entity.epoch !== epoch)
          await ReachAskersOps.tell(
            context,
            params["repoId"] === undefined ? null : param(params, "repoId"),
          );
        return answer;
      }
      case "usage":
        return this.usage(access, key, request);
      case "places":
        return this.places(access, key, request);
      case "issue-types":
        return this.issueTypes(access, key, params, request);
      case "projects":
        if (key === "POST /projects/standing")
          return json(
            TenantProjectsOps.standingWith(
              access,
              standingReposOf(await readObject(request)),
            ),
          );
        return key === "GET /projects/standing"
          ? json({ standing: TenantProjectsOps.standing(access) })
          : json(
              await TenantProjectsOps.create(
                access,
                projectMakeOf(await readObject(request)),
              ),
              201,
            );
      case "feed":
        return this.feed(access, key, url);
      case "listing":
        return key === "GET /agents/listing/rows"
          ? json(ListingOps.rows(access, ListingOps.idsOf(url.searchParams)))
          : key === "GET /agents/home"
            ? json(
                SpendOps.home(
                  access,
                  SpendOps.boundsOf(url.searchParams, Date.now()),
                  Date.now(),
                ),
              )
            : key === "GET /agents/incidents"
              ? json(ListingOps.incidents(access))
              : key === "GET /agents/spend"
                ? json(
                    SpendOps.spend(
                      access,
                      SpendOps.boundsOf(url.searchParams, Date.now()),
                      Date.now(),
                    ),
                  )
                : json(
                    ListingOps.list(
                      access,
                      ListingOps.queryOf(url.searchParams),
                    ),
                  );
      case "stops":
        return json(await StopsOps.left(access, param(params, "accountId")));
      case "views":
        return this.views(access, key, params, request);
      case "status":
        return this.status(access, key, url, params, request);
      case "waiting":
        return json(WaitingOps.waiting(access, Date.now()));
      case "timeline":
        return this.timeline(access, key, url, request);
      case "reviews":
        return json(
          ReviewsOps.list(
            context,
            TenantAuth.readerOf(access),
            {
              filter: oneOf(url, "filter", ["all", "involved", "authored"]),
              state: oneOf(url, "state", ["open", "closed", "all"]),
              repoId: optionalId(url, "repoId"),
              kind: optionalKind(url, "kind"),
              q: optionalQuery(url),
              sort: oneOf(url, "sort", ["updated", "waiting"]),
              narrow: ReviewsNarrow.narrowOf(url.searchParams),
              cursor: cursorParam(url),
              limit: limitParam(url, PAGE_LIMIT),
            },
            Date.now(),
          ),
        );
      default:
        return notYet();
    }
  }

  /**
   * An agent's seal names the grant version auth sealed; its home Tenant (its owner's) holds the
   * grant and its version. An older one, or none where the home holds a version past 0, is 401
   * `grant-stale`, and the front fetches a fresh seal once (system-design.md, claims). An agent whose
   * home holds no grant is 403 `no-grant` (fail closed). This is the +1 subrequest every principal
   * route counts, and no subrequest when the agent's home is this Tenant.
   */
  /** The acting agent's grant, after refusing a seal older than it (null: no agent acts). */
  async requireFreshGrant(
    opened: OpenedClaims | undefined,
  ): Promise<AgentGrant | null> {
    const context = this.context;
    const c = actingAgent(opened);
    if (opened === undefined || context === undefined || c === undefined)
      return null;
    if (c.owner === null) return null;
    const home = await TenantAuth.homeGrant(context, c.id, c.owner);
    checkGrantVersion(opened.claims, home.version);
    return home.grant;
  }

  /**
   * `POST /`: the body must name this object (400 `wrong-tenant`). An organization's first owner,
   * a person, is its owner from the same transaction (422 `first-owner` without one, or for a
   * person's Tenant with one), unless the body says `ownerless: true` for an organization with
   * no first owner (the instance's own org). 409 `constructed` once it exists.
   */
  async construct(request: Request): Promise<Response> {
    const body = await readObject(request);
    if (
      !isInt(body.tenantId) ||
      !Tenant.isKind(body.kind) ||
      !isIntOrNull(body.firstOwner) ||
      (body.ownerless !== undefined && typeof body.ownerless !== "boolean")
    )
      return contract(
        "construct takes {tenantId, kind, firstOwner, ownerless?}",
      );
    const def: Tenant.Def = { tenantId: body.tenantId, kind: body.kind };
    const firstOwner = body.firstOwner;
    const ownerless = body.ownerless === true;
    if (!isNamed(this.env.TenantDomain, this.ctx.id, Tenant.objectName(def)))
      throw new HttpError({
        status: 400,
        type: "wrong-tenant",
        message: "The body names another tenant.",
      });
    const org = def.kind === "Organization";
    if (ownerless ? !org || firstOwner !== null : org !== (firstOwner !== null))
      throw new HttpError({
        status: 422,
        type: "first-owner",
        message: ownerless
          ? "Only an organization, with no first owner, is created ownerless."
          : "An organization is created with its first owner, and only an organization.",
      });
    this.schema.build();
    const storage = this.ctx.storage;
    const made = storage.transactionSync(() => {
      if (TenantSql.select(storage.sql) !== undefined)
        throw new HttpError({
          status: 409,
          type: "constructed",
          message: "This tenant is already constructed.",
        });
      const entity = TenantSql.insert(storage.sql, def, Date.now());
      // A founded organization's members read its repositories until an owner says otherwise,
      // as on GitHub (and main); the built-in ownerless org grants nothing by membership.
      // (Only an organization has a first owner.)
      if (firstOwner !== null) {
        const by: Audit.By = {
          kind: "user",
          id: firstOwner,
          owner: null,
          chain: [],
        };
        AuditActs.following(
          { storage },
          Date.now(),
          "organization-made",
          () => {
            ReachSql.putMember(storage.sql, firstOwner, "owner");
            ReachSql.putBase(storage.sql, "read");
          },
          AuditActs.causeBy(by),
        );
      }
      return entity;
    });
    const context = this.initContext();
    if (firstOwner !== null && context !== undefined) {
      const now = Date.now();
      // The first owner's login, for the people list's order.
      ReachLoginsOps.joined(context, now);
      // Their home learns the membership as any member's does (reach-ops putMember): until it
      // does, their own lists and the repositories they read through it don't include this org.
      // Delivered now (1); a failed delivery stays queued for the alarm.
      const home = storage.transactionSync(() =>
        ViewsOps.standingChanged(context, firstOwner, now),
      );
      if (home !== null) await ViewsOps.deliver(context, home);
    }
    return json(TenantSql.val(made), 201);
  }

  async directory(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const context = access.context;
    const reader = TenantAuth.readerOf(access);
    const now = Date.now();
    switch (key) {
      case "GET /directory/repos": {
        const sort = url.searchParams.get("sort") ?? "name";
        const direction = url.searchParams.get("direction");
        const owner = url.searchParams.get("ownerId");
        if (
          sort !== "name" &&
          sort !== "created" &&
          sort !== "updated" &&
          sort !== "pushed"
        )
          return contract("sort must be name, created, updated or pushed");
        if (direction !== null && direction !== "asc" && direction !== "desc")
          return contract("direction must be asc or desc");
        const privacy = url.searchParams.get("privacy");
        if (privacy !== null && privacy !== "public" && privacy !== "private")
          return contract("privacy must be public or private");
        const fork = url.searchParams.get("fork");
        if (fork !== null && fork !== "true" && fork !== "false")
          return contract("fork must be true or false");
        return json(
          await DirectoryOps.listRepos(
            context,
            reader,
            {
              ownerId:
                owner === null || owner === ""
                  ? null
                  : requiredIntParam(url, "ownerId"),
              sort,
              direction,
              cursor: url.searchParams.get("cursor"),
              limit: limitParam(url, MAX_LIST_REPOS),
              skip: skipParam(url),
              ...(privacy === null ? {} : { privacy }),
              ...(fork === null ? {} : { fork: fork === "true" }),
            },
            now,
          ),
        );
      }
      case "POST /directory/repos/by-name": {
        const body = await readObject(request);
        if (!isStrs(body.names))
          return contract("names must be a list of names");
        return json(DirectoryOps.byName(context, reader, body.names, now));
      }
      case "GET /directory/repos/shown":
        return json(DirectoryOps.shownRepos(context, url.searchParams));
      case "GET /directory/repos/:repoId/agents":
        return json(
          DirectoryOps.agentsWithRole(
            context,
            param(params, "repoId"),
            url.searchParams,
          ),
        );
      case "GET /directory/search":
        return json(
          DirectoryOps.search(
            context,
            reader,
            url.searchParams.get("q") ?? "",
            DirectoryNarrow.searchNarrowOf(url.searchParams),
            url.searchParams.get("cursor"),
            limitParam(url, MAX_LIST_REPOS),
            now,
          ),
        );
      case "DELETE /directory/repos/:repoId":
        DirectoryOps.unlist(
          context,
          param(params, "repoId"),
          Audit.parseCause((await readObject(request))["cause"]),
        );
        return noContent();
      case "POST /directory/accounts/which":
        return json(
          DirectoryOps.accounts(context, idsOf(await readObject(request))),
        );
      default:
        return notFound();
    }
  }

  async reach(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const context = access.context;
    const now = Date.now();
    switch (key) {
      case "GET /reach/role": {
        const homeId = url.searchParams.get("homeId");
        const chain = chainParam(url);
        if (chain.length > MAX_CHAIN)
          throw new HttpError({
            status: 400,
            type: "chain-too-long",
            message: "At most " + String(MAX_CHAIN) + " links",
          });
        const accountId = requiredIntParam(url, "accountId");
        // auth's wake check asks only about its agent.
        if (access.opened?.iss === "auth")
          ReachOps.requireOwnRole(access, accountId);
        return json(
          await ReachOps.role(context, {
            repoId: requiredIntParam(url, "repoId"),
            accountId,
            chain,
            homeId:
              homeId === null || homeId === ""
                ? null
                : requiredIntParam(url, "homeId"),
            ...(url.searchParams.get("asker") === null
              ? {}
              : { asker: requiredIntParam(url, "asker") }),
          }),
        );
      }
      case "GET /reach/mentioned": {
        const chain = chainParam(url);
        if (chain.length > MAX_CHAIN)
          throw new HttpError({
            status: 400,
            type: "chain-too-long",
            message: "At most " + String(MAX_CHAIN) + " links",
          });
        return json(
          ReachOps.mentioned(access, TenantAuth.principalOf(access), {
            repoId: requiredIntParam(url, "repoId"),
            agentId: requiredIntParam(url, "agentId"),
            chain,
          }),
        );
      }
      case "GET /reach/grants/:accountId":
        return json(ReachOps.grantOf(context, param(params, "accountId")));
      case "GET /reach/key-standing":
        return json(await ReachKeysOps.keyStanding(context, keyQueryOf(url)));
      case "GET /reach/key-saver":
        return json(
          ReachKeysOps.keySaver(context, {
            accountId: requiredIntParam(url, "accountId"),
            above: requiredIntParam(url, "above"),
          }),
        );
      case "GET /reach/key-grant": {
        const q = keyQueryOf(url);
        return json(
          ReachKeysOps.keyGrant(context, q.accountId, q.repoId, Date.now()),
        );
      }
      case "PUT /reach/agent-keys/:accountId": {
        const { repoId } = await readObject(request);
        ReachKeysOps.noteAgentKeys(
          context,
          param(params, "accountId"),
          isInt(repoId) && repoId > 0
            ? repoId
            : contract("repoId must be an id"),
        );
        return new Response(null, { status: 204 });
      }
      case "GET /reach/agent-keys/:accountId/uses":
        return json(
          await ReachKeysOps.agentKeyUses(
            access,
            param(params, "accountId"),
            intParam(url, "after", 0),
          ),
        );
      case "GET /reach/agent-keys/:accountId":
        return json(
          ReachKeysOps.agentKeys(context, param(params, "accountId")),
        );
      case "GET /reach/compare": {
        const place = (name: string): number => {
          const n = Number(url.searchParams.get(name) ?? 0);
          return Number.isSafeInteger(n) && n >= 0
            ? n
            : contract(name + " must be an id, or 0");
        };
        return json(
          RoleCompareOps.comparePage(context, {
            agentId: place("agentId"),
            repoId: place("repoId"),
          }),
        );
      }
      case "POST /reach/members/which": {
        const caller = isService(access.opened)
          ? null
          : TenantAuth.standingOf(access, TenantAuth.requireInside(access));
        return json(
          ReachOps.which(context, idsOf(await readObject(request)), caller),
        );
      }
      case "GET /reach/members": {
        // auth's `members` pages an org's owners to deliver its account notices.
        if (!isService(access.opened)) TenantAuth.requireInside(access);
        const limit = limitParam(url, PAGE);
        const role = url.searchParams.get("role");
        if (role !== null && role !== "" && !isMemberRole(role))
          return contract("role must be owner or member");
        const asked = role === null || role === "" ? null : role;
        const byLogin = oneOf(url, "sort", ["id", "login"]) === "login";
        // One past the page, so the last page names no next.
        const read = byLogin
          ? ReachSql.listMembersByLogin(
              context.sql,
              loginCursorOf(url.searchParams.get("cursor")),
              limit + 1,
              asked,
            )
          : ReachSql.listMembers(
              context.sql,
              intParam(url, "after", 0),
              limit + 1,
              asked,
              skipParam(url),
            );
        const rows = read.slice(0, limit);
        const last = rows.at(-1);
        const more = read.length > limit && last !== undefined;
        const counts = ReachSql.selectCounts(context.sql);
        const answer: MembersAnswer = {
          members: rows.map((r) => ({
            accountId: r.accountId,
            role: r.role,
            state: "active",
          })),
          next: more && !byLogin ? last.accountId : null,
          cursor:
            more && byLogin && "loginLc" in last
              ? String(last.accountId) + ":" + last.loginLc
              : null,
          total:
            role === "owner"
              ? counts.owner
              : role === "member"
                ? counts.member
                : counts.owner + counts.member,
        };
        return json(answer);
      }
      case "PUT /reach/members/:accountId": {
        const body = await readObject(request);
        if (!isMemberRole(body.role))
          return contract("role must be owner or member");
        const put = await ReachOps.putMember(
          access,
          param(params, "accountId"),
          body.role,
          now,
        );
        // A role change reaches the member's home before this answers, as a removal does.
        if (put.home !== null) await ViewsOps.deliver(access.context, put.home);
        return json(put.member);
      }
      case "PUT /reach/members/:accountId/restore": {
        const body = await readObject(request);
        if (!isMemberRole(body.role))
          return contract("role must be owner or member");
        const put = await ReachOps.restoreMember(
          access,
          param(params, "accountId"),
          body.role,
          now,
        );
        if (put.home !== null) await ViewsOps.deliver(access.context, put.home);
        return json(put.member);
      }
      case "PUT /reach/owners/:accountId": {
        const put = await ReachOps.nameOwner(
          access,
          param(params, "accountId"),
          now,
        );
        if (put.home !== null) await ViewsOps.deliver(access.context, put.home);
        return json(put.member);
      }
      case "POST /reach/owners/tell":
        await OwnersOps.tell(context, now);
        return noContent();
      case "DELETE /reach/members/:accountId": {
        const home = await ReachOps.removeMember(
          access,
          param(params, "accountId"),
          now,
        );
        // The removed account's home hears it before this answers (one call; the queue retries a
        // failure), so a cached page can't outlive the membership.
        if (home !== null) await ViewsOps.deliver(access.context, home);
        return noContent();
      }
      case "PUT /reach/base": {
        const body = await readObject(request);
        if (body.base !== null && !isRole(body.base))
          return contract("base must be a repository role or null");
        ReachOps.putBase(access, body.base);
        return noContent();
      }
      case "POST /reach/roles": {
        const body = await readObject(request);
        if (!isIds(body.repos) || !isIds(body.accounts))
          return contract("repos and accounts must be lists of ids");
        for (const flag of [
          "assignable",
          "people",
          "granted",
          "limits",
          "judged",
        ] as const)
          if (body[flag] !== undefined && typeof body[flag] !== "boolean")
            return contract(flag + " must be a boolean");
        const viewer =
          access.opened?.iss === "api" ? TenantAuth.principalOf(access) : null;
        const chains = new Map(chainsOf(body.chains));
        if (viewer !== null) chains.set(viewer.id, viewer.chain);
        const answer = ReachOps.roles(context, body.repos, body.accounts, {
          assignable: body.assignable === true,
          people: body.people === true,
          granted: body.granted === true,
          limits: body.limits === true,
          judged: body.judged === true,
          chains,
        });
        // A front's reach read sees only what its viewer may (repo's authorize sees all).
        return json(
          viewer === null ? answer : ReachOps.rolesSeen(access, answer, viewer),
        );
      }
      case "POST /reach/teams/which": {
        // A principal (api's org routes by slug) must be inside, as for the teams list.
        if (TenantAuth.isPrincipal(access)) TenantAuth.requireInside(access);
        const body = await readObject(request);
        if (isIds(body.ids))
          return json(ReachOps.teamsWhich(context, { ids: body.ids }));
        if (!isStrs(body.slugs))
          return contract("slugs must be a list of slugs, or ids of ids");
        return json(ReachOps.teamsWhich(context, { slugs: body.slugs }));
      }
      case "POST /reach/teams/expand": {
        const body = await readObject(request);
        if (!isStrs(body.slugs))
          return contract("slugs must be a list of slugs");
        if (
          typeof body.actorId !== "number" ||
          !Number.isSafeInteger(body.actorId)
        )
          return contract("actorId must be an account id");
        const after = body.after ?? 0;
        if (
          typeof after !== "number" ||
          !Number.isSafeInteger(after) ||
          after < 0
        )
          return contract("after must be an answer's next");
        return json(
          ReachOps.expandTeams(context, body.slugs, body.actorId, after),
        );
      }
      case "GET /reach/teams": {
        TenantAuth.requireInsideOrAdmin(access);
        const limit = limitParam(url, PAGE);
        const teams = ReachSql.listTeams(
          context.sql,
          intParam(url, "after", 0),
          limit,
          skipParam(url),
        );
        const last = teams.at(-1);
        const answer: TeamsAnswer = {
          teams,
          next:
            teams.length === limit && last !== undefined ? last.teamId : null,
          total: ReachSql.selectCounts(context.sql).teams,
        };
        return json(answer);
      }
      case "POST /reach/teams": {
        const t = teamOf(await readObject(request));
        return json(await ReachOps.createTeam(access, t.slug, t.name), 201);
      }
      case "PUT /reach/teams/:teamId": {
        const t = teamOf(await readObject(request));
        return json(
          await ReachOps.putTeam(
            access,
            param(params, "teamId"),
            t.slug,
            t.name,
          ),
        );
      }
      case "DELETE /reach/teams/:teamId":
        ReachOps.removeTeam(access, param(params, "teamId"));
        return noContent();
      case "PUT /reach/teams/:teamId/members/:accountId": {
        // No body, or one without a role: a member, or the role it has.
        const body = await readOptionalObject(request);
        if (body.role !== undefined && !isTeamRole(body.role))
          return contract("role must be member or maintainer");
        const role = ReachOps.putTeamMember(
          access,
          param(params, "teamId"),
          param(params, "accountId"),
          body.role ?? null,
        );
        const answer: Reach.TeamMemberPut = { role };
        return json(answer);
      }
      case "DELETE /reach/teams/:teamId/members/:accountId":
        ReachOps.removeTeamMember(
          access,
          param(params, "teamId"),
          param(params, "accountId"),
        );
        return noContent();
      case "GET /reach/teams/:teamId/members": {
        TenantAuth.requireInsideOrAdmin(access);
        const teamId = param(params, "teamId");
        if (ReachSql.selectTeam(context.sql, teamId) === undefined)
          return notFound();
        const limit = limitParam(url, PAGE);
        // GitHub's ?role=: all (the default), member or maintainer.
        const role = oneOf(url, "role", ["all", "member", "maintainer"]);
        const members = ReachSql.listTeamMembers(
          context.sql,
          teamId,
          intParam(url, "after", 0),
          limit,
          skipParam(url),
          role === "all" ? null : role,
        );
        const last = members.at(-1)?.accountId;
        const answer: Reach.TeamMembersAnswer = {
          accountIds: members.map((m) => m.accountId),
          members,
          next: members.length === limit && last !== undefined ? last : null,
        };
        return json(answer);
      }
      case "GET /reach/teams/by-slug/:slug": {
        // Members only: anyone else gets the 404 an unknown slug gets.
        TenantAuth.requireInside(access);
        const team = ReachSql.selectTeamBySlug(context.sql, params.slug ?? "");
        if (team === undefined) return notFound();
        const account = url.searchParams.has("account")
          ? requiredIntParam(url, "account")
          : null;
        const role =
          account === null
            ? undefined
            : ReachSql.selectTeamMemberRole(context.sql, team.teamId, account);
        const answer: TeamNamedAnswer = {
          team,
          onTeam: account === null ? null : role !== undefined,
          role: role ?? null,
        };
        return json(answer);
      }
      case "PUT /reach/teams/:teamId/grants/:repoId": {
        const body = await readObject(request);
        ReachOps.putTeamGrant(
          access,
          param(params, "teamId"),
          param(params, "repoId"),
          roleOf(body.role),
        );
        return noContent();
      }
      case "DELETE /reach/teams/:teamId/grants/:repoId":
        ReachOps.removeTeamGrant(
          access,
          param(params, "teamId"),
          param(params, "repoId"),
        );
        return noContent();
      // GitHub's paths name a team by slug: the same grant, the team found by it.
      case "GET /reach/team-slugs/:slug/grants/:repoId":
        return json(
          ReachOps.teamGrantBySlug(
            access,
            params["slug"] ?? "",
            param(params, "repoId"),
          ),
        );
      case "PUT /reach/team-slugs/:slug/grants/:repoId": {
        const body = await readObject(request);
        const team = ReachOps.teamBySlug(context, params["slug"] ?? "");
        ReachOps.putTeamGrant(
          access,
          team.teamId,
          param(params, "repoId"),
          roleOf(body.role),
        );
        return noContent();
      }
      case "DELETE /reach/team-slugs/:slug/grants/:repoId": {
        const team = ReachOps.teamBySlug(context, params["slug"] ?? "");
        ReachOps.removeTeamGrant(access, team.teamId, param(params, "repoId"));
        return noContent();
      }
      case "GET /reach/team-slugs/:slug/repos": {
        // Members only: anyone else gets the 404 an unknown slug gets.
        TenantAuth.requireInside(access);
        const team = ReachSql.selectTeamBySlug(context.sql, params.slug ?? "");
        if (team === undefined) return notFound();
        const limit = limitParam(url, PAGE);
        const repos = ReachSql.teamRepos(
          context.sql,
          team.teamId,
          intParam(url, "after", 0),
          limit,
          skipParam(url),
        );
        const last = repos.at(-1);
        const answer: TeamReposAnswer = {
          repos,
          next:
            repos.length === limit && last !== undefined ? last.repoId : null,
        };
        return json(answer);
      }
      case "GET /reach/repos/:repoId/teams": {
        const repoId = param(params, "repoId");
        if (DirectorySql.selectRepo(context.sql, repoId) === undefined)
          return notFound();
        // Its maintainers read which teams it has (they manage its people's page), as admins do; and
        // a site administrator's backup.
        if (!TenantAuth.isSiteAdmin(access))
          TenantAuth.requireRepoMaintainer(access, repoId);
        const limit = limitParam(url, PAGE);
        const teams = ReachSql.repoTeams(
          context.sql,
          repoId,
          intParam(url, "after", 0),
          limit,
          skipParam(url),
        );
        const last = teams.at(-1);
        const answer: RepoTeamsAnswer = {
          teams,
          next:
            teams.length === limit && last !== undefined ? last.teamId : null,
        };
        return json(answer);
      }
      case "GET /reach/repos/:repoId/grants":
        return json(
          ReachOps.grants(
            access,
            param(params, "repoId"),
            intParam(url, "after", 0),
            limitParam(url, PAGE),
          ),
        );
      case "GET /reach/repos/:repoId/shut-out":
        return json(
          ReachOps.shutOutOf(
            access,
            param(params, "repoId"),
            intParam(url, "after", 0),
            limitParam(url, PAGE),
          ),
        );
      case "POST /reach/access/:repoId": {
        const repoId = param(params, "repoId");
        const body = await readObject(request);
        const grants = bulkGrantsOf(body.grants);
        if (grants === undefined)
          return contract("grants must be a list of {id, role: write or read}");
        await ReachOps.bulkAccess(access, repoId, grants);
        return noContent();
      }
      case "PUT /reach/access/:repoId/:accountId": {
        const body = await readObject(request);
        const grant: GrantPut = await ReachOps.putAccess(
          access,
          param(params, "repoId"),
          param(params, "accountId"),
          {
            role: roleOf(body.role),
            refs: ifGiven(body.refs, refsOf),
            paths: ifGiven(body.paths, pathsOf),
            was: ifGiven(body.was, grantSeen),
          },
        );
        return json(grant);
      }
      case "PUT /reach/restore/base": {
        const body = await readObject(request);
        if (body.base !== null && !isRole(body.base))
          return contract("base must be a repository role or null");
        ReachOps.restoreBase(access, body.base);
        return noContent();
      }
      case "PUT /reach/restore/:repoId/:accountId": {
        const body = await readObject(request);
        if (body.role === null) {
          ReachOps.restoreShutOut(
            access,
            param(params, "repoId"),
            param(params, "accountId"),
            now,
          );
          return noContent();
        }
        await ReachOps.restoreAccess(
          access,
          param(params, "repoId"),
          param(params, "accountId"),
          {
            role: roleOf(body.role),
            ...bothLimits(body),
          },
          giverRootOf(body.giverRoot),
        );
        return noContent();
      }
      case "DELETE /reach/access/:repoId/:accountId": {
        const home = ReachOps.removeAccess(
          access,
          param(params, "repoId"),
          param(params, "accountId"),
        );
        // The grantee's home hears it before this answers (one call; the queue retries a failure).
        if (home !== null) await ViewsOps.deliver(access.context, home);
        return noContent();
      }
      case "GET /reach/approvers":
        return json(
          ReachOps.approvers(
            context,
            requiredIntParam(url, "repoId"),
            url.searchParams.has("except")
              ? requiredIntParam(url, "except")
              : null,
          ),
        );
      case "GET /reach/assignable":
        return json(
          ReachOps.assignable(access, requiredIntParam(url, "repoId")),
        );
      case "GET /reach/people": {
        const answer: PeopleAnswer = await ReachOps.people(access, {
          repoId: requiredIntParam(url, "repoId"),
          affiliation: oneOf(url, "affiliation", ["all", "direct", "outside"]),
          after: url.searchParams.get("after"),
          limit: limitParam(url, PAGE),
          skip: skipParam(url),
        });
        return json(answer);
      }
      case "GET /reach/people/by-role": {
        const role = url.searchParams.get("role");
        const answer: PeopleByRoleAnswer = await ReachOps.peopleByRole(access, {
          repoId: requiredIntParam(url, "repoId"),
          role:
            role === null
              ? undefined
              : role === "none"
                ? null
                : oneOf<Role>(url, "role", [
                    "admin",
                    "maintain",
                    "write",
                    "triage",
                    "read",
                  ]),
          after: url.searchParams.get("after"),
          limit: limitParam(url, PAGE),
        });
        return json(answer);
      }
      case "GET /reach/users":
        return json(
          ReachOps.users(access, {
            after: url.searchParams.get("after"),
            limit: limitParam(url, PAGE),
          }),
        );
      case "GET /reach/invitations":
        // Absent: every kind.
        const kind = url.searchParams.has("kind")
          ? oneOf(url, "kind", ["org", "repo"])
          : null;
        const repoId = intParam(url, "repoId", 0);
        const answer: InvitationsAnswer = await ReachOps.invitations(
          access,
          {
            ...(kind === null ? {} : { kind }),
            ...(repoId === 0 ? {} : { repoId }),
          },
          now,
        );
        return json(answer);
      case "POST /reach/invitations":
        return json(
          await ReachOps.invite(
            access,
            invitationOf(await readObject(request)),
            now,
          ),
          201,
        );
      case "DELETE /reach/invitations/:inviteId":
        await ReachOps.removeInvitation(access, param(params, "inviteId"));
        return noContent();
      case "POST /reach/invitations/:inviteId/accept": {
        const member = await ReachOps.accept(
          access,
          param(params, "inviteId"),
          now,
        );
        return member === null ? noContent() : json(member);
      }
      default:
        return notFound();
    }
  }

  /** A home's sources, and what other Tenants send it. */
  async views(
    access: Tenant.ContextAccess,
    key: string,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const context = access.context;
    switch (key) {
      case "POST /views/receive":
        return json(
          ViewsOps.receive(context, receiveOf(await readObject(request))),
        );
      case "GET /views/invitations": {
        // The principal's own, or with ?accountId= an agent's homed here, to whoever answers for
        // it (its person, an owner of its organization); anyone else gets the 404 of no such list.
        // A person's own, at their home, holds their agents' too: they answer for them, as
        // GitHub's list holds what its reader may accept.
        const url = new URL(request.url);
        const p = TenantAuth.principalOf(access);
        const asked = url.searchParams.has("accountId")
          ? requiredIntParam(url, "accountId")
          : p.id;
        if (asked !== p.id && !(await ReachOps.answersFor(access, p, asked)))
          return notFound();
        const theirHome =
          asked === p.id &&
          p.kind === "user" &&
          context.entity.kind === "User" &&
          context.entity.tenantId === p.id;
        return json(
          ViewsOps.received(
            context,
            theirHome ? null : asked,
            url.searchParams.get("cursor"),
            Date.now(),
          ),
        );
      }
      case "GET /views/repos": {
        const url = new URL(request.url);
        return json(
          ViewsOps.agentRepos(access, {
            accountId: requiredIntParam(url, "accountId"),
            after: url.searchParams.get("after"),
            limit: limitParam(url, PAGE),
          }),
        );
      }
      case "GET /views/activity": {
        const url = new URL(request.url);
        return json(
          ViewsOps.activity(
            access,
            {
              accountId: requiredIntParam(url, "accountId"),
              kinds: kindsParam(url),
              cursor: url.searchParams.get("cursor"),
              limit: limitParam(url, PAGE),
            },
            Date.now(),
          ),
        );
      }
      case "GET /views/sources":
        return json(
          ViewsOps.sources(context, TenantAuth.principalOf(access).id),
        );
      case "PUT /views/sources/:sourceId": {
        const body = await readObject(request);
        if (!isStr(body.sig) || !isInt(body.epoch) || body.epoch < 0)
          return contract("sig must be a string and epoch an integer");
        const done = ViewsSql.setSignature(
          context.sql,
          TenantAuth.principalOf(access).id,
          param(params, "sourceId"),
          { sig: body.sig, epoch: body.epoch },
        );
        return done ? noContent() : notFound();
      }
      default:
        return notYet();
    }
  }

  /** What an agent said, was told and pushed, one list (timeline-ops.ts). */
  async timeline(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
    request: Request,
  ): Promise<Response> {
    if (key === "POST /timeline/messages")
      return json(
        TimelineOps.record(
          access.context,
          TimelineOps.parseRecord(await readObject(request)),
        ),
      );
    const id = (name: string): number | null =>
      url.searchParams.has(name) ? requiredIntParam(url, name) : null;
    const agentId = id("accountId");
    const creatorId = id("creatorId");
    const all = url.searchParams.get("all") === "1";
    const set = url.searchParams.get("agentIds");
    const agentIds =
      set === null
        ? null
        : set.split(",").map((v) => {
            const n = Number(v);
            return Number.isSafeInteger(n) && n > 0
              ? n
              : contract("agentIds are ids");
          });
    if (
      [agentId !== null, creatorId !== null, all, agentIds !== null].filter(
        Boolean,
      ).length !== 1
    )
      return contract("accountId, creatorId, agentIds or all=1, one of them");
    const kinds = (url.searchParams.get("kinds") ?? "")
      .split(",")
      .filter((k) => k !== "");
    const known = kinds.filter((k): k is Timeline.Kind =>
      Timeline.KINDS.some((t) => t === k),
    );
    if (known.length !== kinds.length)
      return contract("kinds are " + Timeline.KINDS.join(", "));
    const what = (url.searchParams.get("what") ?? "")
      .split(",")
      .filter((w) => w !== "");
    if (what.length > 8 || what.some((w) => !/^[a-z][a-z-]{0,31}$/.test(w)))
      return contract("what is up to 8 comma-separated act kinds");
    const told = url.searchParams.get("told");
    if (told !== null && told !== "steering")
      return contract("told is steering, or not given");
    return json(
      TimelineOps.list(
        access,
        {
          of:
            agentId !== null
              ? { kind: "agent", accountId: agentId }
              : creatorId !== null
                ? { kind: "creator", accountId: creatorId }
                : agentIds !== null
                  ? { kind: "agents", accountIds: agentIds }
                  : { kind: "all" },
          with: id("with"),
          kinds: known,
          what,
          steering: told === "steering",
          before: url.searchParams.get("before"),
          limit: limitParam(url, Timeline.MAX_PAGE),
        },
        Date.now(),
      ),
    );
  }

  /** What the agents homed here say they're on. */
  async status(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const idParam = (name: string): number | null =>
      url.searchParams.has(name) ? requiredIntParam(url, name) : null;
    switch (key) {
      case "POST /statuses": {
        const def = StatusOps.parseBody(await readObject(request));
        return json(StatusOps.say(access, def, Date.now()), 201);
      }
      case "GET /statuses": {
        const agentId = idParam("accountId");
        const creatorId = idParam("creatorId");
        if (agentId !== null && creatorId !== null)
          return contract("accountId or creatorId, not both");
        const of: Status.Of =
          agentId !== null
            ? { kind: "agent", accountId: agentId }
            : creatorId !== null
              ? { kind: "creator", accountId: creatorId }
              : { kind: "all" };
        return json(
          StatusOps.list(access, {
            of,
            before: idParam("before"),
            limit: limitParam(url, Status.MAX_PAGE),
          }),
        );
      }
      case "GET /statuses/:id":
        return json(StatusOps.get(access, param(params, "id")));
      case "DELETE /statuses/:id": {
        const id = param(params, "id");
        if (access.opened?.iss === "repo")
          await StatusOps.removeFrom(access.context, id, {
            repoId: requiredIntParam(url, "repoId"),
            by: requiredIntParam(url, "by"),
            at: requiredIntParam(url, "at"),
          });
        else await StatusOps.remove(access, id, Date.now());
        return noContent();
      }
      case "GET /statuses/around":
        return json(StatusAroundOps.around(access));
      case "GET /statuses/since":
        return json(StatusAroundOps.since(access, Date.now()));
      case "GET /statuses/beside":
        return json(
          StatusAroundOps.beside(
            access,
            idParam("before"),
            limitParam(url, Status.MAX_PAGE),
          ),
        );
      case "GET /statuses/latest":
        return json(
          StatusOps.latest(
            access,
            {
              creatorId: idParam("creatorId"),
              repoId: idParam("repoId"),
              after: url.searchParams.get("after"),
              limit: limitParam(url, Status.MAX_PAGE),
            },
            Date.now(),
          ),
        );
      case "GET /statuses/newest":
        return json(
          StatusOps.newest(access, requiredIntParam(url, "accountId")),
        );
      default:
        return notFound();
    }
  }

  /** The feed's reads, and the fed-views pull. */
  async feed(
    access: Tenant.ContextAccess,
    key: string,
    url: URL,
  ): Promise<Response> {
    const context = access.context;
    switch (key) {
      case "GET /feed/pull": {
        const kind = oneOf(url, "kind", [
          "events",
          "repos",
          "recent",
          "pushed",
          "reviews",
          "waiting",
          "search",
        ]);
        const reviews = kind === "reviews" || kind === "waiting";
        const filter = oneOf(url, "filter", ["all", "involved", "authored"]);
        const state = oneOf(url, "state", ["open", "closed", "all"]);
        return json(
          await FeedOps.pull(
            context,
            TenantAuth.readerOf(access),
            {
              kind,
              cursor: cursorParam(url),
              limit: limitParam(
                url,
                kind === "repos" || kind === "recent" || kind === "pushed"
                  ? PAGE_LIMIT + MAX_MERGED_SKIP
                  : kind === "events"
                    ? Feed.EVENTS_PAGE_DEEP
                    : PAGE_LIMIT,
              ),
              filter: reviews ? filter : null,
              state: reviews ? state : null,
              after: kind === "events" ? optionalSeq(url, "after") : null,
              q:
                kind === "search"
                  ? (optionalQuery(url) ?? "")
                  : reviews
                    ? optionalQuery(url)
                    : null,
              reviewKind: reviews ? optionalKind(url, "reviewKind") : null,
              repoId:
                kind === "events" || reviews ? optionalId(url, "repoId") : null,
              actorId: kind === "events" ? optionalId(url, "actorId") : null,
              narrow: reviews ? ReviewsNarrow.narrowOf(url.searchParams) : null,
              ...(kind === "search"
                ? { search: DirectoryNarrow.searchNarrowOf(url.searchParams) }
                : {}),
            },
            Date.now(),
          ),
        );
      }
      case "GET /feed/events":
        return json(
          FeedOps.events(
            context,
            TenantAuth.readerOf(access),
            {
              cursor: cursorParam(url),
              limit: limitParam(url, PAGE_LIMIT),
              actorId: optionalId(url, "actorId"),
              repoId: optionalId(url, "repoId"),
            },
            Date.now(),
          ),
        );
      case "GET /feed/head":
        // When the Tenant last acted: repo's merge, or someone inside it, never a stranger.
        if (TenantAuth.isPrincipal(access)) TenantAuth.requireInside(access);
        return json(FeedOps.head(context));
      case "GET /feed/agents/now": {
        // Not the whole feed (counts, repositories): only where each stands, as its statuses say.
        const ids = agentIdsOf(url);
        if (ids === null) contract("ids is required");
        const agents: { agentId: number; now: Status.AgentNow | null }[] = [];
        const refused: number[] = [];
        for (const agentId of ids) {
          try {
            StatusOps.requireAgent(access, agentId);
          } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 404)
              throw error;
            refused.push(agentId);
            continue;
          }
          agents.push({
            agentId,
            now: TimelineSql.selectAgentNow(context.sql, agentId),
          });
        }
        return json({ agents, refused } satisfies Feed.AgentsNowAnswer);
      }
      case "GET /feed/agents":
        // Read-only, so whoever reads the Tenant's people reads it: an org's members too.
        TenantAuth.requireInside(access);
        return json(
          FeedOps.agents(
            context,
            TenantAuth.readerOf(access),
            agentIdsOf(url),
            Date.now(),
          ),
        );
      default:
        return notYet();
    }
  }

  async issueTypes(
    access: Tenant.ContextAccess,
    key: string,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    switch (key) {
      case "GET /issue-types":
        return json(IssueTypesOps.list(access.context));
      case "POST /issue-types":
        return json(
          IssueTypesOps.create(access, issueTypeOf(await readObject(request))),
          201,
        );
      case "PUT /issue-types/:typeId":
        return json(
          IssueTypesOps.replace(
            access,
            param(params, "typeId"),
            issueTypeOf(await readObject(request)),
          ),
        );
      case "DELETE /issue-types/:typeId":
        IssueTypesOps.remove(access, param(params, "typeId"));
        return noContent();
      default:
        return notFound();
    }
  }

  async places(
    access: Tenant.ContextAccess,
    key: string,
    request: Request,
  ): Promise<Response> {
    const { sql, storage } = access.context;
    const now = Date.now();
    /** Tell the repositories waiting; a session asks by itself every minute. */
    const tell = (kind: Places.Kind, holders: readonly string[]): void => {
      if (kind !== "job") return;
      for (const holder of holders)
        QueueSql.enqueue(
          sql,
          { type: "places/free", repoId: Number(holder) },
          { priority: Queue.PRIORITY_BACKGROUND },
        );
    };
    switch (key) {
      case "POST /places": {
        const body = placesAskOf(await readObject(request));
        if (body.kind === "job" && !/^[1-9]\d{0,15}$/.test(body.holder))
          return contract("a job's holder is its repository's id");
        return json(
          storage.transactionSync(() => {
            const r = PlacesOps.ask(sql, body, now);
            tell(body.kind, r.tell);
            return r.answer;
          }),
        );
      }
      case "PUT /places": {
        const body = placesSetOf(await readObject(request));
        return json(
          storage.transactionSync(() => {
            tell(body.kind, PlacesOps.set(sql, body, now));
            return PlacesOps.state(sql, now);
          }),
        );
      }
      case "GET /places":
        if (!isService(access.opened)) TenantAuth.requireOwner(access, "read");
        return json(storage.transactionSync(() => PlacesOps.state(sql, now)));
      default:
        return notFound();
    }
  }

  async usage(
    access: Tenant.ContextAccess,
    key: string,
    request: Request,
  ): Promise<Response> {
    const sql = access.context.sql;
    const storage = access.context.storage;
    const now = Date.now();
    switch (key) {
      case "POST /usage/reserve": {
        const body = reserveOf(await readObject(request));
        if (
          body.creator !== undefined &&
          !ReachOps.mayCreate(access.context, body.creator)
        )
          throw new HttpError({
            status: 403,
            type: "forbidden",
            message: "You can't create repositories under this account",
          });
        if (body.agent !== undefined)
          ReachOps.requireMayMake(access.context, body.agent, now);
        return json(
          storage.transactionSync(() => {
            UsageOps.prune(sql, now);
            // The largest repositories, named, for an over-limit refusal's advice. One deleted and
            // not yet gone has left the listing, and goes for good by its id.
            const largest = UsageOps.largestRepos(sql).map((r) => ({
              name:
                DirectorySql.selectRepo(sql, r.repoId)?.name ??
                "deleted repository " + String(r.repoId),
              bytes: r.bytes,
            }));
            return UsageOps.reserve(sql, body, largest, now);
          }),
        );
      }
      case "POST /usage/settle": {
        const body = settleOf(await readObject(request));
        // A crossing of 80% or 100% of the plan's storage is queued with the change that made it.
        storage.transactionSync(() => {
          const crossed = UsageOps.settle(sql, body, now);
          if (crossed === null) return;
          QueueSql.enqueue(
            sql,
            {
              type: "usage/notice",
              metric: "storage",
              period: UsageOps.periodOf(now),
              ...crossed,
              at: now,
            },
            { priority: Queue.PRIORITY_BACKGROUND },
          );
        });
        return noContent();
      }
      case "POST /usage/ci/admit": {
        const body = await readObject(request);
        if (!isInt(body.repoId)) return contract("admit takes {repoId}");
        return json(UsageOps.ciAdmit(sql, { repoId: body.repoId }, now));
      }
      case "POST /usage/minutes/admit":
        return json(UsageOps.containerAdmit(sql, now));
      case "POST /usage/ci/charge": {
        const body = ciChargeOf(await readObject(request));
        // The 80% and 100% notices are recorded once a period (ci_notices); one crossed is queued
        // in the same transaction for auth, which tells the payer's people (usage-actor.ts).
        storage.transactionSync(() => {
          const { notice } = UsageOps.ciCharge(sql, body, now);
          if (notice === null) return;
          const { limits, usage } = UsageOps.usage(sql, now);
          if (limits.unlimited) return;
          QueueSql.enqueue(
            sql,
            {
              type: "usage/notice",
              metric: "ci",
              period: notice.period,
              level: notice.level,
              used: Math.ceil(usage.ciSeconds / 60),
              included: Math.ceil(limits.ciSeconds / 60),
              plan: limits.label,
              at: now,
            },
            { priority: Queue.PRIORITY_BACKGROUND },
          );
        });
        return noContent();
      }
      case "POST /usage/engine": {
        const body = engineOf(await readObject(request));
        storage.transactionSync(() => UsageOps.recordEngine(sql, body, now));
        return noContent();
      }
      case "GET /usage":
        if (!isService(access.opened)) TenantAuth.requireOwner(access, "read");
        return json(UsageOps.usage(sql, now));
      default:
        return notFound();
    }
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(TenantDomain);

export { MIGRATIONS, TenantDomain };

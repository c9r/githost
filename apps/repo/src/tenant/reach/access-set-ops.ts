// The access set's acts in the repository owner's Tenant (MECHANISMS.md §2): an agent's path on what
// it's given, "all of <owner>'s repositories", and a withdrawal that cascades in the same act: the
// agent's own row goes and one mark refuses the repository to everything below its path from that
// moment (reach-sql.ts agentRank), then the queue deletes the subtree's rows a page at a time and
// clears the mark.
import { agentLineage, isAgentId } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import * as AuditSql from "@githost/lib/audit-sql";
import { creatorPath, MAX_PATH_DEPTH } from "@githost/lib/creator-path";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as AuditActs from "../audit-acts.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsOps from "../views/views-ops.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantClient from "../tenant-client.ts";
import * as AccessSetSql from "./access-set-sql.ts";
import type * as Reach from "./reach.ts";
import { storedGrant } from "./reach-grant.ts";
import * as ReachSql from "./reach-sql.ts";

/** Rows one cascade step looks at: each agent below has a row or two here, so about a page of agents. */
const CASCADE_PAGE = 50;

/** The queued cascade step: one page of the oldest mark's subtree. Coalesced: one is queued while marks live. */
interface WithdrawnMessage {
  readonly type: "reach/withdrawn";
  /** Looking for paths, from this agent id on (learnPaths); null once they've been looked at. */
  readonly learned: number | null;
}

/**
 * An agent's creator path, from this Tenant's copy of its tree, else the directory's (one read);
 * null for a person, or for an agent whose makers neither knows (its next request here fills it).
 */
async function pathOf(
  context: Tenant.Context,
  accountId: number,
): Promise<string | null> {
  if (!isAgentId(accountId)) return null;
  const held =
    AccessSetSql.selectLineage(context.sql, accountId) ??
    (await agentLineage(
      reads(context.env.directory),
      accountId,
      MAX_PATH_DEPTH,
    ));
  return held === undefined
    ? null
    : creatorPath(held.ownerId, held.chain, accountId, isAgentId);
}

/**
 * On an agent's request here, its path onto rows that don't carry one yet, from what its seal says
 * (its owner and chain): two point reads, and a write only the first time.
 */
function fillPathOnUse(
  context: Tenant.Context,
  repoId: number,
  accountId: number,
  ownerId: number | null,
  chain: readonly number[],
): void {
  if (!isAgentId(accountId) || ownerId === null) return;
  if (!AccessSetSql.lacksPath(context.sql, repoId, accountId)) return;
  AccessSetSql.fillPath(
    context.sql,
    repoId,
    accountId,
    creatorPath(ownerId, chain, accountId, isAgentId),
  );
}

/**
 * Queue the cascade's next step, unless marks were live already (one is queued then). Behind
 * `reach/forget`: the mark refuses already, so telling the repositories that hold an older answer is
 * what a withdrawal waits for, and the rows going is tidying.
 */
function arm(context: Tenant.Context, wasLive: boolean, now: number): void {
  if (wasLive) return;
  QueueSql.enqueue(
    context.sql,
    { type: "reach/withdrawn", learned: 0 } satisfies WithdrawnMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * In an act in force: `repoId` (0: every repository here) withdrawn from everything below `path`,
 * or capped at `role`. One mark, and the cascade queued. The agent's own row is the caller's.
 */
function withdrawBelow(
  context: Tenant.Context,
  repoId: number,
  path: string,
  role: Reach.Role | null,
  now: number,
  excepts = false,
): void {
  const { sql } = context;
  const wasLive = AccessSetSql.withdrawalsLive(sql) > 0;
  AccessSetSql.insertWithdrawal(
    sql,
    repoId,
    path,
    role,
    now,
    AuditSql.currentCause(sql),
    excepts,
  );
  arm(context, wasLive, now);
}

/**
 * After an agent's collaborator row on `repoId` was removed or lowered to `role` (null: removed), in
 * the same act: what it held there is taken from every agent below it too. Its path is its row's,
 * else found (pathOf, before the act). Nothing below: no mark.
 */
function cascadeFrom(
  context: Tenant.Context,
  repoId: number,
  path: string | null,
  role: Reach.Role | null,
  now: number,
  excepts = false,
): void {
  if (path === null) return;
  withdrawBelow(context, repoId, path, role, now, excepts);
}

/** Agents whose paths one step asks the directory for, one read each: at most the Tenant's alarm's budget. */
const PATHS_PAGE = 4;

/**
 * Before a cascade's page: the paths of agents' rows here that don't carry one yet (the migration knew
 * only this owner's agents'), so a mark reaches them too. One page an alarm, by the agent's id; one
 * the directory doesn't know stays as it is, and its next request says its makers. The id to go on
 * from, or null when every one has been looked at.
 */
async function learnPaths(
  context: Tenant.Context,
  after: number,
): Promise<number | null> {
  const ids = AccessSetSql.pathless(context.sql, after, PATHS_PAGE);
  const paths = await Promise.all(
    ids.map(async (id) => [id, await pathOf(context, id)] as const),
  );
  for (const [id, path] of paths)
    if (path !== null) AccessSetSql.fillPaths(context.sql, id, path);
  return ids.length === PATHS_PAGE ? (ids.at(-1) ?? null) : null;
}

/**
 * `reach/withdrawn`: the next of the cascade: paths still to learn, then one page (step).
 */
async function withdrawn(
  context: Tenant.Context,
  m: WithdrawnMessage,
  now: number,
): Promise<StepDone> {
  if (m.learned !== null) {
    const after = await learnPaths(context, m.learned);
    if (after !== null) {
      QueueSql.enqueue(
        context.sql,
        { type: "reach/withdrawn", learned: after } satisfies WithdrawnMessage,
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
      return { changed: 0, more: true };
    }
  }
  return step(context, now);
}

/** What one step did: rows taken or lowered, and whether marks are left. */
interface StepDone {
  readonly changed: number;
  readonly more: boolean;
}

/**
 * `reach/withdrawn`: one page of the oldest mark's subtree. A row below it given before the mark is
 * deleted (or lowered to its cap), audited as following from the withdrawal's act, and its holder's
 * home told; then the cursor moves past the page. A short page of collaborator rows moves on to the
 * "all of" rows for a mark on every repository; a short page there, or of a repository's, clears the
 * mark. The next step is queued while any mark is left.
 */
function step(context: Tenant.Context, now: number): StepDone {
  const { sql } = context;
  const mark = AccessSetSql.oldestWithdrawal(sql);
  if (mark === undefined) return { changed: 0, more: false };
  const cap = mark.role;
  const takes = (role: Reach.Role, givenAt: number): boolean =>
    givenAt <= mark.at && AccessSetSql.rankOf(role) > AccessSetSql.rankOf(cap);
  const changed = AuditActs.following(
    context,
    now,
    "withdrawn-above",
    () => {
      let n = 0;
      const told = new Set<number>();
      if (mark.cursorRepo !== -1) {
        const rows = AccessSetSql.accessBelow(
          sql,
          mark.path,
          mark.cursorPath,
          mark.cursorRepo,
          CASCADE_PAGE,
        );
        for (const row of rows) {
          if (mark.repoId !== 0 && row.repoId !== mark.repoId) continue;
          if (!takes(row.role, row.givenAt)) continue;
          if (cap === null) {
            ReachSql.removeAccess(sql, row.repoId, row.accountId);
            // Its own row decided alone: with it gone, "all of" mustn't give more than it did.
            if (AccessSetSql.selectAgentAll(sql, row.accountId) !== undefined)
              ReachSql.shutOut(sql, row.repoId, row.accountId);
          } else AccessSetSql.lowerAccess(sql, row.repoId, row.accountId, cap);
          ViewsOps.grantChanged(context, row.repoId, row.accountId, cap, now);
          told.add(row.accountId);
          n++;
        }
        const last = rows.at(-1);
        if (rows.length === CASCADE_PAGE && last !== undefined)
          AccessSetSql.setCursor(sql, mark, last.creatorPath, last.repoId);
        else if (mark.repoId === 0 || mark.excepts)
          AccessSetSql.setCursor(sql, mark, mark.path, -1);
        else AccessSetSql.deleteWithdrawal(sql, mark);
      } else if (mark.repoId !== 0) {
        // One repository, for "all of" rows below: each holder is kept out of it, or given the
        // lower role there, unless a row of its own there decides already (lowered above).
        const rows = AccessSetSql.allBelow(
          sql,
          mark.path,
          mark.cursorPath,
          CASCADE_PAGE,
        );
        for (const row of rows) {
          if (row.givenAt > mark.at) continue;
          if (
            ReachSql.selectAccess(sql, mark.repoId, row.accountId) !== undefined
          )
            continue;
          if (cap !== null) {
            if (!takes(row.role, row.givenAt)) continue;
            if (ReachSql.isShutOut(sql, mark.repoId, row.accountId)) continue;
            giveRow(
              context,
              mark.repoId,
              row.accountId,
              cap,
              row.creatorPath ?? mark.path,
              now,
              row,
            );
            told.add(row.accountId);
            n++;
          } else if (ReachSql.shutOut(sql, mark.repoId, row.accountId)) {
            told.add(row.accountId);
            n++;
          }
        }
        const last = rows.at(-1);
        if (rows.length === CASCADE_PAGE && last?.creatorPath != null)
          AccessSetSql.setCursor(sql, mark, last.creatorPath, -1);
        else AccessSetSql.deleteWithdrawal(sql, mark);
      } else {
        const rows = AccessSetSql.allBelow(
          sql,
          mark.path,
          mark.cursorPath,
          CASCADE_PAGE,
        );
        for (const row of rows) {
          if (!takes(row.role, row.givenAt)) continue;
          if (cap === null) AccessSetSql.deleteAgentAll(sql, row.accountId);
          else AccessSetSql.lowerAgentAll(sql, row.accountId, cap);
          told.add(row.accountId);
          n++;
        }
        const last = rows.at(-1);
        if (rows.length === CASCADE_PAGE && last?.creatorPath != null)
          AccessSetSql.setCursor(sql, mark, last.creatorPath, -1);
        else AccessSetSql.deleteWithdrawal(sql, mark);
      }
      for (const accountId of told)
        ViewsOps.standingChanged(context, accountId, now);
      return n;
    },
    mark.cause,
  );
  const more = AccessSetSql.withdrawalsLive(sql) > 0;
  if (more)
    QueueSql.enqueue(
      sql,
      { type: "reach/withdrawn", learned: null } satisfies WithdrawnMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
  return { changed, more };
}

/** Rows one copy step writes at most: about 4 W each (the row, two indexes, its audit entry). */
const COPY_PAGE = 25;
/** Steps a copy waits for its agent's chain and grant to arrive here before it gives up. */
const COPY_WAITS = 30;
const COPY_WAIT_MS = 60_000;

/**
 * Give an agent another agent made its maker's rows (MECHANISMS.md §2: "never more than it has",
 * and what today's agents had by inheritance): at its home (`tenantId` null) a page of its maker's
 * collaborator rows from `after`, then its "all of" row, then one message per other owner's Tenant
 * the maker holds a role at (its home's received_grants); there (`tenantId`), one call a page.
 */
interface MadeCopyMessage {
  readonly type: "reach/made-copy";
  readonly agentId: number;
  readonly makerId: number;
  readonly tenantId: number | null;
  readonly after: number;
  readonly waits: number;
}

/** What a copy gives at most: its grant's repositories, or every one (null). */
type CopyRepos = readonly number[] | null;

const ROLE_AT: readonly Reach.Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];
const roleAt = (rank: number): Reach.Role | null =>
  rank <= 0 ? null : (ROLE_AT[Math.min(rank, 5) - 1] ?? null);

/** The role a grant's permissions come to: admin with administration, write with any write, else read. */
function grantRank(grant: Reach.AgentGrant): number {
  if (grant.scopes["administration"] === "write") return 5;
  return Object.values(grant.scopes).includes("write") ? 3 : 1;
}

/**
 * The role an agent of this account's own takes on a repository it just made: admin, as its maker;
 * an organization's own agent, at most what its grant gives (grantCap), as `regranted` holds its
 * rows (today's GRANT_RANK): none where that comes to nothing, as for a grant not yet heard or one
 * unreadable.
 */
function madeRole(
  context: Tenant.Context,
  agentId: number,
): "read" | "write" | "admin" | null {
  if (context.entity.kind !== "Organization") return "admin";
  const row = ReachSql.selectGrant(context.sql, agentId);
  const limits = row === undefined ? undefined : storedGrant(row.limits);
  if (limits === undefined) return null;
  // grantCap comes to 1, 3 or 5, or to 0 or 1 from the base.
  const rank = grantCap(context, limits);
  return rank >= 5 ? "admin" : rank >= 3 ? "write" : rank >= 1 ? "read" : null;
}

/** The most an agent's grant lets its rows give here: an organization's agent with none, what members read. */
function grantCap(
  context: Tenant.Context,
  limits: Reach.AgentGrant | null,
): number {
  if (limits !== null) return grantRank(limits);
  if (context.entity.kind !== "Organization") return ReachSql.rankOf("admin");
  return Math.min(1, ReachSql.rankOf(ReachSql.selectBase(context.sql)));
}

/**
 * On an agent's chain first arriving at its home (account/chain): one an agent made is queued its
 * maker's rows, and an organization's own agent the rows its grant names. A chain arriving again (a
 * reassign) gives nothing more, so the caller says whether it's the `first`.
 */
function chained(
  context: Tenant.Context,
  accountId: number,
  chain: readonly number[] | null,
  first: boolean,
  now: number,
): void {
  const maker = chain?.[0];
  if (!first || maker === undefined || !isAgentId(accountId)) return;
  if (!isAgentId(maker) && context.entity.kind !== "Organization") return;
  const { sql } = context;
  if (
    DirectorySql.selectAccount(sql, accountId)?.ownerId !==
    context.entity.tenantId
  )
    return;
  QueueSql.enqueue(
    sql,
    {
      type: "reach/made-copy",
      agentId: accountId,
      makerId: maker,
      tenantId: null,
      after: 0,
      waits: 0,
    } satisfies MadeCopyMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * Give `accountId` one collaborator row here at `role`, with its path, in an act in force; its home's
 * lists told. `as`: the row it stands in for, whose giver and time it keeps, so what withdraws that one
 * withdraws this; else it's given now, from its own tree.
 */
function giveRow(
  context: Tenant.Context,
  repoId: number,
  accountId: number,
  role: Reach.Role,
  path: string,
  now: number,
  as?: { readonly giverRoot: number | null; readonly givenAt: number },
): void {
  ReachSql.putAccess(
    context.sql,
    repoId,
    accountId,
    { role, refs: null, paths: null },
    as === undefined ? AccessSetSql.treeRoot(path) : as.giverRoot,
  );
  AccessSetSql.stampAccess(
    context.sql,
    repoId,
    accountId,
    path,
    as?.givenAt ?? AccessSetSql.timeAfterMarks(context.sql, now),
  );
  ViewsOps.grantChanged(context, repoId, accountId, role, now);
}

/**
 * An organization's agent's grant replaced, at its home: its rows here follow it, as its role
 * followed its grant before rows did. Repositories the new one names are given at its role, and
 * ones only the old one named are withdrawn, each reaching the agents below (a mark). A grant that
 * allows nothing (revoked, retired) leaves the rows: the agent is refused by the grant itself, and
 * has them again when it's restored. At most MAX_GRANT_REPOS repositories a grant.
 */
function regranted(
  context: Tenant.Context,
  accountId: number,
  was: Reach.AgentGrant | null,
  is: Reach.AgentGrant | null,
  now: number,
): void {
  const { sql } = context;
  if (context.entity.kind !== "Organization") return;
  const lineage = AccessSetSql.selectLineage(sql, accountId);
  if (lineage?.ownerId !== context.entity.tenantId) return;
  const path = creatorPath(
    lineage.ownerId,
    lineage.chain,
    accountId,
    isAgentId,
  );
  const maker = lineage.chain[0];
  const cap = grantCap(context, is);
  /** What it may hold on `repoId` (null: every one here): its grant's, at most its maker's. */
  const at = (repoId: number | null): Reach.Role | null => {
    if (maker === undefined || !isAgentId(maker)) return roleAt(cap);
    const held =
      repoId === null
        ? ReachSql.heldAll(sql, maker)
        : ReachSql.rankOn(sql, repoId, maker, { public: false, direct: true });
    return roleAt(Math.min(cap, held));
  };
  const names = (g: Reach.AgentGrant | null): CopyRepos =>
    g === null || g.repos === "all" ? null : g.repos;
  const before = names(was);
  const after = names(is);
  AuditActs.following(context, now, "granted", () => {
    const all = AccessSetSql.selectAgentAll(sql, accountId);
    const allRole = after === null ? at(null) : null;
    if (allRole !== null) {
      // Its maker's exceptions come with "all of"; a grant is replaced whole, so every one at once.
      if (maker !== undefined && isAgentId(maker))
        while (
          keepExceptions(context, accountId, maker, allRole, path, now) ===
          COPY_PAGE
        );
      if (all?.role !== allRole)
        AccessSetSql.putAgentAll(
          sql,
          accountId,
          allRole,
          path,
          now,
          AccessSetSql.treeRoot(path),
        );
    } else if (all !== undefined) AccessSetSql.deleteAgentAll(sql, accountId);
    if (
      all !== undefined &&
      ReachSql.rankOf(allRole) < ReachSql.rankOf(all.role)
    )
      withdrawBelow(context, 0, path, allRole, now);
    for (const repoId of new Set([...(before ?? []), ...(after ?? [])])) {
      if (!ReachSql.repoHere(sql, repoId)) continue;
      const role = after?.includes(repoId) === true ? at(repoId) : null;
      const held = ReachSql.selectAccess(sql, repoId, accountId)?.role ?? null;
      if (role === held) continue;
      if (role !== null) giveRow(context, repoId, accountId, role, path, now);
      else {
        ReachSql.removeAccess(sql, repoId, accountId);
        ViewsOps.grantChanged(context, repoId, accountId, null, now);
      }
      if (ReachSql.rankOf(role) < ReachSql.rankOf(held))
        withdrawBelow(context, repoId, path, role, now);
    }
    ViewsOps.standingChanged(context, accountId, now);
  });
}

/**
 * Before `agentId` holds "all of" here at `all`, a page of where its maker holds less is given to it
 * too: kept out, or the lower role. How many there were (a full page: there may be more).
 */
function keepExceptions(
  context: Tenant.Context,
  agentId: number,
  makerId: number,
  all: Reach.Role,
  path: string,
  now: number,
): number {
  const { sql } = context;
  const missing = ReachSql.exceptionsMissing(
    sql,
    makerId,
    agentId,
    ReachSql.rankOf(all),
    COPY_PAGE,
  );
  for (const { repoId, rank } of missing) {
    const role = roleAt(rank);
    if (role === null) ReachSql.shutOut(sql, repoId, agentId);
    else giveRow(context, repoId, agentId, role, path, now);
  }
  return missing.length;
}

/**
 * Copy a page of `makerId`'s rows here to `agentId` at `path`, within `repos`: each at the rank its
 * maker holds now and at most `cap` (its grant's), never over a row the agent holds already. The repository after the last one
 * looked at, or null when there are no more.
 */
function copyPage(
  context: Tenant.Context,
  agentId: number,
  makerId: number,
  path: string,
  repos: CopyRepos,
  cap: number,
  after: number,
  now: number,
): number | null {
  const { sql } = context;
  const rows = ReachSql.heldRows(sql, makerId, after, COPY_PAGE);
  AuditActs.following(context, now, "made-by-agent", () => {
    let n = 0;
    for (const row of rows) {
      const role = roleAt(Math.min(row.rank, cap));
      if (role === null || (repos !== null && !repos.includes(row.repoId)))
        continue;
      if (ReachSql.selectAccess(sql, row.repoId, agentId) !== undefined)
        continue;
      giveRow(context, row.repoId, agentId, role, path, now);
      n++;
    }
    if (n > 0) ViewsOps.standingChanged(context, agentId, now);
  });
  const last = rows.at(-1);
  return rows.length === COPY_PAGE && last !== undefined ? last.repoId : null;
}

/** The rows an organization's agent's grant names here, written as it's made (≤ MAX_GRANT_REPOS). */
function grantRows(
  context: Tenant.Context,
  m: MadeCopyMessage,
  path: string,
  repos: CopyRepos,
  role: Reach.Role | null,
  now: number,
): void {
  const { sql } = context;
  if (role === null) return;
  AuditActs.following(context, now, "granted", () => {
    if (repos === null) {
      if (AccessSetSql.selectAgentAll(sql, m.agentId) === undefined)
        AccessSetSql.putAgentAll(
          sql,
          m.agentId,
          role,
          path,
          now,
          AccessSetSql.treeRoot(path),
        );
    } else
      for (const repoId of repos)
        if (
          ReachSql.repoHere(sql, repoId) &&
          ReachSql.selectAccess(sql, repoId, m.agentId) === undefined
        )
          giveRow(context, repoId, m.agentId, role, path, now);
    ViewsOps.standingChanged(context, m.agentId, now);
  });
}

/** `reach/made-copy`: one step of an agent's copy of its maker's rows (MadeCopyMessage). */
async function copyStep(
  context: Tenant.Context,
  m: MadeCopyMessage,
  now: number,
): Promise<void> {
  const { sql } = context;
  const next = (
    after: number,
    tenantId: number | null,
    waits = 0,
    at = now,
  ): void => {
    QueueSql.enqueue(
      sql,
      { ...m, tenantId, after, waits } satisfies MadeCopyMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
    );
  };
  const lineage = AccessSetSql.selectLineage(sql, m.agentId);
  const grant = ReachSql.selectGrant(sql, m.agentId);
  if (lineage === undefined || grant === undefined) {
    // Its chain or grant hasn't arrived here yet: wait for them, a while.
    if (m.waits < COPY_WAITS)
      next(m.after, m.tenantId, m.waits + 1, now + COPY_WAIT_MS);
    else
      console.error(
        "made-copy: agent " +
          String(m.agentId) +
          "'s chain or grant never arrived",
      );
    return;
  }
  const limits = storedGrant(grant.limits);
  // No grant, or one that names no repositories, copies nothing; a readable one narrows it.
  if (limits === undefined) return;
  const repos: CopyRepos =
    limits === null || limits.repos === "all" ? null : limits.repos;
  const path = creatorPath(
    lineage.ownerId,
    lineage.chain,
    m.agentId,
    isAgentId,
  );
  const cap = grantCap(context, limits);
  if (m.tenantId !== null) {
    const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "made-copy", anonymous: true },
      rid: crypto.randomUUID(),
    });
    const { next: after } = await TenantClient.copyLike(
      { TenantDomain: context.env.TenantDomain, token },
      { tenantId: m.tenantId },
      m.agentId,
      { makerId: m.makerId, path, repos, cap, after: m.after },
    );
    if (after !== null) next(after, m.tenantId);
    return;
  }
  if (!isAgentId(m.makerId)) {
    // An organization's agent a person made: what its grant names is what it was given.
    grantRows(context, m, path, repos, roleAt(cap), now);
    return;
  }
  const after = copyPage(
    context,
    m.agentId,
    m.makerId,
    path,
    repos,
    cap,
    m.after,
    now,
  );
  if (after !== null) {
    next(after, null);
    return;
  }
  // Its maker's "all of" row, where its grant names every repository.
  const all = roleAt(Math.min(ReachSql.heldAll(sql, m.makerId), cap));
  if (
    all !== null &&
    repos === null &&
    AccessSetSql.selectAgentAll(sql, m.agentId) === undefined
  ) {
    // Where its maker has less than "all of" gives, so does it: a page of those at a time first, and
    // the last of them (and any made since the copy began) in the act that gives "all of".
    const short = AuditActs.following(context, now, "made-by-agent", () => {
      const missing = keepExceptions(
        context,
        m.agentId,
        m.makerId,
        all,
        path,
        now,
      );
      if (missing < COPY_PAGE)
        AccessSetSql.putAgentAll(
          sql,
          m.agentId,
          all,
          path,
          now,
          AccessSetSql.treeRoot(path),
        );
      ViewsOps.standingChanged(context, m.agentId, now);
      return missing < COPY_PAGE;
    });
    if (!short) {
      next(Number.MAX_SAFE_INTEGER, null);
      return;
    }
  }
  for (const tenantId of AccessSetSql.grantTenantsOf(sql, m.makerId))
    if (tenantId !== context.entity.tenantId) next(0, tenantId);
}

/**
 * `POST /reach/agents/:agentId/like` (repo `made-copy`, from the agent's home): a page of its maker's
 * rows here given to it. Only below its maker: the path it names must run through the maker.
 */
function copyLike(
  context: Tenant.Context,
  agentId: number,
  body: {
    readonly makerId: number;
    readonly path: string;
    readonly repos: CopyRepos;
    readonly cap: number;
    readonly after: number;
  },
  now: number,
): { readonly next: number | null } {
  const segments = AccessSetSql.pathIds(body.path);
  if (
    segments.at(-1) !== agentId ||
    !segments.slice(1, -1).includes(body.makerId)
  )
    throw new Error(
      "made-copy: the path doesn't run from the maker to the agent",
    );
  return {
    next: copyPage(
      context,
      agentId,
      body.makerId,
      body.path,
      body.repos,
      body.cap,
      body.after,
      now,
    ),
  };
}

/**
 * An agent retired at its home: its rows here go (MECHANISMS.md §1, a deleted agent's rows leave),
 * audited as the retirement. What it made keeps its own rows; they answer to its creator now.
 */
function retired(context: Tenant.Context, accountId: number, at: number): void {
  const { sql } = context;
  AuditActs.following(context, at, "agent-retired", () => {
    sql.exec("DELETE FROM access WHERE account_id = ?", accountId);
    AccessSetSql.deleteAgentAll(sql, accountId);
  });
}

export type { MadeCopyMessage, WithdrawnMessage };
export {
  PATHS_PAGE,
  cascadeFrom,
  chained,
  copyLike,
  copyStep,
  fillPathOnUse,
  madeRole,
  pathOf,
  regranted,
  retired,
  step,
  withdrawBelow,
  withdrawn,
};

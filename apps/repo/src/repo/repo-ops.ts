// The repo aspect's operations: construction, the repository's view and edits, the request part of
// the delete saga, and transfer. Each write runs in one transactionSync that re-reads the row it
// changes (re-validate after await), appends its event and, for a saga, inserts its job row and
// enqueues its message in the same transaction.
//
// Interleaving
// - await can() (view, edit, remove, transfer): one Tenant call; requests and the alarm may run
//   meanwhile. After: the transaction re-reads the row and refuses a deleting repository.
// - await tenant.reserve (transfer): the same; the transaction re-checks owner and generation.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as AuditActor from "../audit/audit-actor.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import type * as Forks from "../forks/forks.ts";
import * as CiDefaultOps from "../ci/ci-default-ops.ts";
import * as DefaultChecksOps from "../default-checks/default-checks-ops.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import * as OverlapsSql from "../overlaps/overlaps-sql.ts";
import * as RecordEvent from "../events/record.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as IssuesDepsAway from "../issues/issues-deps-away.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as RecordOps from "../record/record-ops.ts";
import * as RecordSql from "../record/record-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as WatchesOps from "../watches/watches-ops.ts";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as Can from "./can.ts";
import { can } from "./can.ts";
import type * as Repo from "./repo.ts";
import * as RepoSql from "./repo-sql.ts";
import { overLimit } from "./over-limit.ts";

/** A repository's name: no leading dot (so not `.` or `..`) and no `.git` suffix, which git URLs strip. */
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const invalid = (field: string, message: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: field + ": " + message,
  });
};

/** The row as this transaction sees it, live; not-found otherwise. */
function liveRow(context: Repo.Context): Repo.Val {
  const row = RepoSql.select(context.sql);
  if (row === undefined || row.state !== "live") return notFound();
  context.entity = row;
  return row;
}

/** What construction runs with: the object's storage, before there's an entity to load. */
interface ConstructContext {
  readonly storage: Repo.Context["storage"];
  readonly sql: Repo.Context["sql"];
}

/** A fork's part of construction: what its parent lent, and who forked it. */
interface ForkPart {
  readonly init: Forks.Init;
  readonly act: Acts.Def;
}

/**
 * Whether `name` may name a repository: what construction and an edit check, and create before its
 * claim. `.wiki` is a wiki's (wiki/wiki.ts), as on GitHub: a repository is never named so itself.
 */
const validName = (name: string): boolean =>
  NAME.test(name) &&
  !name.toLowerCase().endsWith(".git") &&
  !name.toLowerCase().endsWith(".wiki");

/**
 * POST /: construct. The caller (RepoService's create) has reserved the slot and claimed the name;
 * the slot's settle (`reservationId`) is queued in the same transaction, so it's counted once the
 * repository exists, however late the Tenant answers. `restorer`, a site administrator making it for a backup
 * under someone else's name, is recorded, so its owner can see who did. `cause` is who made it, and how,
 * for the audit log, which begins with whose it was and who could see it.
 */
function constructRepo(
  context: ConstructContext,
  def: RepoSql.Insert,
  reservationId: string | null,
  now: number,
  fork: ForkPart | null = null,
  makers: readonly number[] = [],
  cause: Audit.Cause | null = null,
  restorer: number | null = null,
): Repo.Val {
  if (
    def.wikiOf === undefined || def.wikiOf === null
      ? !validName(def.name)
      : !def.name.endsWith(".wiki") || !validName(def.name.slice(0, -5))
  )
    return invalid("name", "Invalid repository name");
  const act: AuditSql.ActParams = {
    actor: {
      by: cause?.by ?? null,
      through: cause?.through ?? null,
      login: null,
    },
    admin: cause?.admin,
    act: cause?.act,
    now,
    homes: [def.tenantId],
  };
  return AuditSql.act(context.storage, act, () => {
    if (RepoSql.select(context.sql) !== undefined)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: "Already constructed",
      });
    const made = RepoSql.insert(context.sql, def, now);
    // Made since overlaps kept rows: nothing was open before.
    OverlapsSql.setBackfilled(context.sql, now);
    AuditSql.entry(context.sql, {
      what: "repository",
      who: null,
      on: { kind: "repository", id: made.repoId },
      before: null,
      after: {
        state: made.state,
        visibility: made.visibility,
        ownerId: made.ownerId,
      },
    });
    AuditActor.queue(context.sql, now);
    RecordEvent.event(
      context,
      {
        type: "repo.created",
        actor:
          restorer === null ? null : { accountId: restorer, ownerId: null },
        subject: { kind: "repo", id: String(def.repoId) },
        payload: {
          name: def.name,
          visibility: def.visibility,
          parentId: def.parentId ?? null,
          ...(restorer === null ? {} : { restore: true }),
        },
      },
      now,
      { act: Acts.NOBODY },
    );
    // Its makers' role, in the same batch as its listing: no moment when it's there and they aren't.
    ReplicationOps.recordMakers(context, made, makers, now);
    // A fork's network, borrowed packs and first refs, in the same transaction (forks-ops.ts).
    if (fork !== null) {
      ForksOps.initFork(context.sql, fork.init, fork.act, now);
      CiDefaultOps.forked(context.sql, now);
    }
    if (reservationId !== null)
      PacksActor.enqueueSettleOf(
        context.sql,
        "create:" + String(def.repoId),
        reservationId,
        0,
        1,
      );
    return made;
  });
}

/**
 * GET /: the repository and the caller's permission. At most 2 subrequests: can() (the payer's
 * Tenant for a role, none for the owner) and, for an administrator, the payer's usage for the
 * header's plan warnings. The rest are this object's own rows, each bounded.
 */
async function viewRepo(access: Repo.ContextAccess): Promise<Repo.View> {
  const answer = await can(access, "metadata:read");
  const { sql, entity } = access.context;
  const usage =
    answer.role === "admin" ? await usageOf(access, entity.tenantId) : null;
  const viewer = Can.subjectOf(access).accountId;
  return {
    repo: entity,
    permission: answer.role,
    empty: !RefsSql.hasRefs(sql),
    // Bounded: at most Protection.MAX_RULES rows.
    protectedRefs: ProtectionSql.list(sql).map((r) => r.pattern),
    openPulls: IssuesSql.countOpenPulls(sql),
    // The forks this reader's list shows: the public ones, and their own private ones (≤ 100, by index).
    forksCount:
      ForksSql.selectForkCount(sql) +
      (viewer === null ? 0 : ForksSql.selectOwnForkCount(sql, viewer)),
    inside: answer.inside,
    ...(answer.visitor === true ? { visitor: true } : {}),
    record: RecordSql.hasRecord(sql),
    issueFiles: RecordOps.keepsIssueFiles(sql),
    usage,
    ...sourceOf(sql, entity.parentId),
  };
}

/** A fork's `sourceId`: its network's, or its parent where it has none recorded. */
function sourceOf(
  sql: SqlStorage,
  parentId: number | null,
): { readonly sourceId?: number } {
  if (parentId === null) return {};
  return { sourceId: ForksSql.selectNetwork(sql) ?? parentId };
}

/** The payer's usage, or null when its Tenant fails: a header line isn't worth failing the page. */
async function usageOf(
  access: Repo.ContextAccess,
  tenantId: Repo.AccountId,
): Promise<Usage.UsageAnswer | null> {
  try {
    return await access.context.ports.tenant.usage(tenantId);
  } catch (error) {
    console.warn("repo view: the payer's usage", error);
    return null;
  }
}

/** The built-in org that owns the acceptance battery's repositories (directory id 1). */
const ACCEPTANCE_ORG_ID = 1;

/**
 * PATCH /: an edit. A rename claims the new name in D1's directory first (repo is its one writer),
 * so a name the owner already uses is refused before anything here changes; if the row's own write
 * then fails, the directory holds the new name and a repeated rename settles it. A new
 * default branch's register.ts is registered as a push of it would be. At most 4 subrequests: can(),
 * the directory, and for a new default branch the engine and the hooks leaf.
 */
async function editRepo(
  access: Repo.ContextAccess,
  edit: Repo.Edit,
  now: number,
): Promise<Repo.Val> {
  const { subject, act } = await can(access, "members:admin");
  notAWiki(access.context);
  if (edit.name !== undefined && !validName(edit.name))
    return invalid("name", "Invalid repository name");
  if (edit.defaultBranch !== undefined && edit.defaultBranch.length === 0)
    return invalid("default_branch", "Empty default branch");
  const { context } = access;
  // The default branch is a branch that exists, by its short name (main's v3 PATCH), whoever edits:
  // the web front checks it too, but api's and mcp's callers reach here directly.
  if (
    edit.defaultBranch !== undefined &&
    edit.defaultBranch !== context.entity.defaultBranch &&
    (edit.defaultBranch.startsWith("refs/") ||
      RefsSql.select(context.sql, "refs/heads/" + edit.defaultBranch) ===
        undefined)
  )
    return invalid(
      "default_branch",
      `${edit.defaultBranch} is not a branch of this repository`,
    );
  // A fork reads its parent's packs, so it shows them to whoever can read it: it keeps the
  // visibility it was made with, its parent's, as on GitHub (forks.md, "Visibility").
  if (
    edit.visibility !== undefined &&
    edit.visibility !== context.entity.visibility &&
    context.entity.parentId !== null
  )
    return invalid("visibility", "a fork's visibility can't be changed");
  // It would do nothing until the repository was made public, and then publish what was said meanwhile.
  if (
    edit.settings?.publicStatuses === true &&
    (edit.visibility ?? context.entity.visibility) === "private"
  )
    return invalid(
      "public_agent_statuses",
      "a private repository's statuses are for those with a role in it: make it public first",
    );
  // The acceptance battery's repositories stay private, as on main: the battery writes there.
  if (
    edit.visibility !== undefined &&
    edit.visibility !== "private" &&
    context.entity.ownerId === ACCEPTANCE_ORG_ID
  )
    return invalid("visibility", "acceptance repositories are always private");
  const hooks =
    edit.defaultBranch !== undefined &&
    edit.defaultBranch !== context.entity.defaultBranch
      ? await PushHooksWrite.judgeSwitch(access, edit.defaultBranch, now)
      : null;
  if (hooks !== null && "refused" in hooks)
    return invalid("default_branch", hooks.refused);
  if (edit.name !== undefined && edit.name !== context.entity.name) {
    const renamed = await context.ports.directory.rename(
      context.entity.repoId,
      edit.name,
    );
    if (renamed === "taken")
      return invalid(
        "name",
        "the owner already has a repository named " + edit.name,
      );
  }
  return AuditActs.byCaller(access, { now }, () => {
    const current = liveRow(context);
    if (hooks !== null) PushHooksWrite.commitSwitch(access, hooks, act, now);
    const after = RepoSql.update(context.sql, current, edit, now);
    RecordEvent.event(
      context,
      {
        type: "repo.edited",
        actor:
          subject.accountId === null
            ? null
            : { accountId: subject.accountId, ownerId: subject.ownerId },
        subject: { kind: "repo", id: String(after.repoId) },
        payload: {
          name: after.name,
          visibility: after.visibility,
          defaultBranch: after.defaultBranch,
          defaultBranchFrom:
            current.defaultBranch !== after.defaultBranch
              ? current.defaultBranch
              : null,
          renamedFrom: current.name !== after.name ? current.name : null,
          visibilityFrom:
            current.visibility !== after.visibility ? current.visibility : null,
        },
      },
      now,
      { act: ActsSql.put(context.sql, act) },
    );
    // Public no longer: the beacon's kept "public" purged once this commits (repo-actor.ts), its
    // wiki's too. A public one's wiki turned off: the wiki's alone.
    if (current.visibility === "public") {
      if (after.visibility !== "public") {
        enqueueBeaconPurge(context, now);
        // Its issues' dependencies with other owners' issues go (access-set, issues-deps-away.ts).
        IssuesDepsAway.turnedPrivate(context, now);
      } else if (current.settings.hasWiki && !after.settings.hasWiki)
        enqueueWikiBeaconPurge(context, now);
    }
    context.entity = after;
    if (current.defaultBranch !== after.defaultBranch)
      DefaultChecksOps.tipMoved(context, now);
    return after;
  });
}

/**
 * DELETE /: part 1 of the delete saga (program notebooks/repo-domain-sagas.md; the window, undo.md).
 * In one transaction: the tombstone (`deleted`, restorable for RESTORE_WINDOW_DAYS), the job row,
 * the `deleted` event, `repo/delete` for the window's parts now, and `repo/purge` at the window's end.
 * Then the request answers 204, and the rest drains from the queue.
 */
async function removeRepo(
  access: Repo.ContextAccess,
  now: number,
): Promise<void> {
  const { subject, act } = await can(access, "members:admin");
  const { context } = access;
  notAWiki(context);
  // The acceptance battery's repositories stay, as on main: the battery writes there.
  if (context.entity.ownerId === ACCEPTANCE_ORG_ID)
    return invalid("repository", "acceptance repositories can't be deleted");
  AuditActs.byCaller(access, { now }, () => {
    const current = liveRow(context);
    const lastSeq = RecordEvent.event(
      context,
      {
        type: "repo.deleted",
        actor: actorOf(subject),
        subject: { kind: "repo", id: String(current.repoId) },
        payload: { name: current.name },
      },
      now,
      { act: ActsSql.put(context.sql, act) },
    );
    if (current.visibility === "public") enqueueBeaconPurge(context, now);
    const restorableUntil = now + RESTORE_WINDOW_MS;
    RepoSql.setState(context.sql, "deleted", now);
    RepoSql.insertDeletion(
      context.sql,
      {
        repoId: current.repoId,
        byId: subject.accountId,
        lastSeq,
        restorableUntil,
      },
      now,
    );
    // Its pulls into other repositories show their head as deleted (forks/head-gone).
    ForksOps.tellBases(context, actorOf(subject), lastSeq, false);
    QueueSql.enqueue(
      context.sql,
      { type: "repo/delete" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
    QueueSql.enqueue(
      context.sql,
      { type: "repo/purge" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: restorableUntil },
    );
    const after = RepoSql.select(context.sql);
    if (after !== undefined) context.entity = after;
  });
}

const actorOf = (subject: Can.Subject): Repo.Actor | null =>
  subject.accountId === null
    ? null
    : { accountId: subject.accountId, ownerId: subject.ownerId };

const conflict = (message: string): never => {
  throw new HttpError({ status: 409, type: "conflict", message });
};

/** When a deleted repository is restorable: its window's parts done, its purge not begun. */
function restorable(context: Repo.Context): RepoSql.Deletion {
  if (context.entity.state === "live")
    return conflict("the repository isn't deleted");
  const job = RepoSql.selectDeletion(context.sql);
  if (
    context.entity.state === "deleting" ||
    job === undefined ||
    job.purgedAt !== null
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "the repository was purged: it can't be restored",
    });
  if (!(job.marked && job.drained && job.uncounted))
    return conflict(
      "the repository is still being deleted: try again in a minute",
    );
  return job;
}

/**
 * POST /restore: a deleted repository back, within its window, by its owner or an owner of its
 * organization (for an agent's repository, the agent's owner: can.ts factsOf). The payer
 * reserves its slot first (a refusal is 403 over-limit, and nothing changes); then one transaction
 * makes it live with a `restored` event (the Tenant lists it again as itself), ends the deletion, and
 * queues `repo/restore`: the directory row back to ready, and the reservation settled.
 */
async function restoreRepo(
  access: Repo.ContextAccess,
  now: number,
): Promise<Repo.Val> {
  const { subject, act } = await can(access, "members:admin", {
    deleted: true,
  });
  const { context } = access;
  restorable(context);
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: 0,
    use: "push",
    repo: true,
  });
  if (!held.ok) throw overLimit(held);
  return AuditActs.byCaller(access, { now }, () => {
    // Re-read after the await: a purge or another restore may have run. An unused reservation
    // lapses at the Tenant.
    const current = RepoSql.select(context.sql);
    if (current === undefined) return notFoundRow();
    context.entity = current;
    restorable(context);
    RepoSql.setState(context.sql, "live", now);
    RepoSql.deleteDeletion(context.sql);
    RepoSql.insertRestore(context.sql, held.reservationId, now);
    const seq = RecordEvent.event(
      context,
      {
        type: "repo.restored",
        actor: actorOf(subject),
        subject: { kind: "repo", id: String(current.repoId) },
        payload: { name: current.name },
      },
      now,
      { act: ActsSql.put(context.sql, act) },
    );
    // And its pulls elsewhere have their head again.
    ForksOps.tellBases(context, actorOf(subject), seq, true);
    QueueSql.enqueue(
      context.sql,
      { type: "repo/restore" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
    const after = RepoSql.select(context.sql) ?? notFoundRow();
    context.entity = after;
    return after;
  });
}

const notFoundRow = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * Begin the purge, in the caller's act (audit/audit-acts.ts): the deletion's job row marked, `deleting`, the
 * `purged` event (the last the stream sends), and `repo/delete` for the purge's parts. Whether it
 * began (false: already purging, or nothing deleted).
 */
function beginPurge(
  context: Repo.Context,
  by: Repo.Actor | null,
  now: number,
): boolean {
  const job = RepoSql.selectDeletion(context.sql);
  if (job === undefined || job.purgedAt !== null) return false;
  const current = RepoSql.select(context.sql);
  if (current?.state !== "deleted") return false;
  RepoSql.startPurge(context.sql, by?.accountId ?? null, now);
  RepoSql.setState(context.sql, "deleting", now);
  // Its watchers' Inbox copies go before the purge's drain, so Watching lists none of them.
  WatchesOps.forgetAll(context, now);
  RecordEvent.event(
    context,
    {
      type: "repo.purged",
      actor: by,
      subject: { kind: "repo", id: String(current.repoId) },
      payload: { name: current.name },
    },
    now,
    { act: Acts.NOBODY },
  );
  QueueSql.enqueue(
    context.sql,
    { type: "repo/delete" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  const after = RepoSql.select(context.sql);
  if (after !== undefined) context.entity = after;
  return true;
}

/**
 * Who may delete for good: the repository's owner or an owner of its organization, signed in. It
 * can't be undone, so it isn't every admin's, as deleting and restoring are, and never an agent's, a
 * token's or a connected app's, however wide. 403 otherwise.
 */
async function requireSignedInOwner(access: Repo.ContextAccess): Promise<void> {
  const c = Can.decidingClaims(access.claims);
  if (c?.kind !== "user" || c.credential.kind !== "signed-in")
    throw new HttpError({
      status: 403,
      type: "sign-in-required",
      message:
        "Deleting a repository for good can't be undone, so a person does it, signed in: never an agent or a token",
    });
  const { entity, ports } = access.context;
  if (c.id === entity.ownerId || c.id === entity.tenantId) return;
  if (!(await ports.tenant.owns(entity.tenantId, c.id)))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Only the repository's owner, or an owner of its organization, may delete it for good",
    });
}

/**
 * POST /purge: a deleted repository gone before its window ends, by its owner signed in
 * (requireSignedInOwner). Recorded as `repo.purged`, who and when on the job row. 202: the purge's
 * parts drain from the queue. A repeat while purging is 202 too. 404 for someone with no reach here,
 * before anything else is said; 409 for one that's live, a restore meanwhile included.
 */
async function purgeRepo(
  access: Repo.ContextAccess,
  now: number,
  /** The name its caller confirmed, if any: 409 when this repository has another. */
  named?: string,
): Promise<void> {
  const { context } = access;
  const { subject } = await can(access, "members:admin", { deleted: true });
  await requireSignedInOwner(access);
  AuditActs.byCaller(access, { now }, () => {
    const name = RepoSql.select(context.sql)?.name;
    if (
      named !== undefined &&
      name !== undefined &&
      name.toLowerCase() !== named.toLowerCase()
    )
      conflict(`this repository is named ${name}, not ${named}`);
    if (
      !beginPurge(context, actorOf(subject), now) &&
      RepoSql.select(context.sql)?.state === "live"
    )
      conflict("the repository isn't deleted: delete it first");
  });
}

/**
 * POST /transfer. When the payer changes, the new payer reserves first (a refusal changes nothing).
 * Then the directory moves the row (its name under the new owner; "taken" or "stale" changes nothing
 * here, and a held reservation lapses at its TTL), and one transaction moves the owner. `repo/transfer`
 * then settles both payers when the payer changed, and lists the row at the owner this object holds,
 * so the directory agrees with it even when two transfers raced.
 */
async function transferRepo(
  access: Repo.ContextAccess,
  t: Repo.Transfer,
  bytes: number,
  now: number,
): Promise<Repo.Val> {
  const { context } = access;
  notAWiki(context);
  const before = liveRow(context);
  // A stale or repeated transfer is a no-op, answered with the row as it stands.
  if (before.ownerId !== t.from || t.generation <= before.generation)
    return before;
  let reservationId: string | null = null;
  if (t.toTenant !== before.tenantId) {
    const held = await context.ports.tenant.reserve(t.toTenant, {
      repoId: before.repoId,
      bytes,
      // A transfer in brings the repository's stored bytes: counted as a push's are.
      use: "push",
      repo: true,
    });
    if (!held.ok) throw overLimit(held);
    reservationId = held.reservationId;
  }
  let moved = await context.ports.directory.move(
    before.repoId,
    t.to,
    t.toTenant,
  );
  // A retire hand-back whose name the owner has: Repo names it, so nothing stays with the agent.
  let renamed: string | null = null;
  if (moved === "taken" && t.reason === "retire") {
    renamed = await retireName(context, before, t);
    if (renamed !== null)
      moved = await context.ports.directory.move(
        before.repoId,
        t.to,
        t.toTenant,
      );
  }
  if (moved !== "moved" && renamed !== null) {
    // Renamed under the agent but not moved: the row keeps the name the directory now has.
    const name = renamed;
    context.storage.transactionSync(() => {
      context.entity = RepoSql.update(
        context.sql,
        liveRow(context),
        { name },
        now,
      );
    });
  }
  if (moved !== "moved")
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        moved === "taken"
          ? "the new owner already has a repository named " + before.name
          : "the new owner isn't a live account",
    });
  return AuditActs.byCaller(access, { now, toTenant: t.toTenant }, () => {
    const current = liveRow(context);
    if (current.ownerId !== t.from || t.generation <= current.generation) {
      // Another transfer won while the directory moved: list the row at the owner that holds.
      enqueueTransfer(context, {
        generation: t.generation,
        fromId: current.ownerId,
        fromTenant: current.tenantId,
        toId: current.ownerId,
        toTenant: current.tenantId,
        reservationId: null,
        bytes: 0,
        now,
      });
      return current;
    }
    if (renamed !== null)
      RepoSql.update(context.sql, current, { name: renamed }, now);
    const after = RepoSql.updateOwner(context.sql, t, now);
    RecordEvent.event(
      context,
      {
        type: "repo.transferred",
        actor: null,
        subject: { kind: "repo", id: String(after.repoId) },
        payload: {
          from: t.from,
          to: t.to,
          reason: t.reason,
          generation: t.generation,
          name: after.name,
          renamedFrom: renamed === null ? null : current.name,
        },
      },
      now,
      { act: Acts.NOBODY },
    );
    enqueueTransfer(context, {
      generation: t.generation,
      fromId: t.from,
      fromTenant: current.tenantId,
      toId: t.to,
      toTenant: t.toTenant,
      reservationId,
      bytes,
      now,
    });
    context.entity = after;
    return after;
  });
}

/** The names a retire hand-back tries: `<name>-<agent>`, then `-2` to `-10`. */
const RETIRE_NAMES = 10;

/**
 * A free name for a retire hand-back that collides: `<name>-<agent>`, then with `-2` up to `-10`,
 * the first neither owner has, claimed by renaming under the agent first (a redirect from the old
 * name). Null when all are taken, or the rename lost a race. Three directory calls.
 */
async function retireName(
  context: Repo.Context,
  before: Repo.Val,
  t: Repo.Transfer,
): Promise<string | null> {
  const { directory } = context.ports;
  const login = (await directory.logins([t.from])).get(t.from);
  // An agent's login is `owner/name`; its name part, kept to a repository name's characters.
  const agent = (login ?? String(t.from))
    .slice((login ?? "").lastIndexOf("/") + 1)
    .replace(/[^A-Za-z0-9._-]/g, "-");
  const candidates = Array.from({ length: RETIRE_NAMES }, (_, i) => {
    const suffix = i === 0 ? "" : "-" + String(i + 1);
    return (before.name + "-" + agent).slice(0, 100 - suffix.length) + suffix;
  });
  const taken = await directory.takenNames([t.from, t.to], candidates);
  const free = candidates.find((c) => !taken.has(c.toLowerCase()));
  if (free === undefined) return null;
  return (await directory.rename(before.repoId, free)) === "renamed"
    ? free
    : null;
}

/** A transfer's saga row: what it settles (only when the payer changed) and the relist. */
interface TransferJob {
  readonly generation: number;
  readonly fromId: number;
  readonly fromTenant: number;
  readonly toId: number;
  readonly toTenant: number;
  /** The new payer's reservation, or null within one payer: nothing to settle. */
  readonly reservationId: string | null;
  readonly bytes: number;
  readonly now: number;
}

/**
 * In the transaction that stops strangers reading a public repository (made not public, deleted):
 * `repo/beacon-purge`, run after it commits. A rename or a transfer needs none: the old name only
 * redirects to the same public repository, which no cache keeps (a redirect is never stored).
 */
function enqueueBeaconPurge(context: Repo.Context, now: number): void {
  QueueSql.enqueue(
    context.sql,
    { type: "repo/beacon-purge", since: now, attempt: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  enqueueWikiBeaconPurge(context, now);
}

/** The same for its wiki alone, if it has one: who reads a wiki is the repository's to change. */
function enqueueWikiBeaconPurge(context: Repo.Context, now: number): void {
  const { wikiId } = context.entity;
  if (wikiId === null) return;
  QueueSql.enqueue(
    context.sql,
    { type: "repo/beacon-purge", since: now, attempt: 0, repoId: wikiId },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * A wiki's name, owner, visibility, settings and deletion are its repository's (wiki/wiki-ops.ts
 * follow), so they're changed there: 422 in the wiki. Asked after can(), so it tells a stranger nothing.
 */
function notAWiki(context: Repo.Context): void {
  if (context.entity.wikiOf !== null)
    return invalid(
      "repository",
      "a wiki changes with its repository: change that",
    );
}

/** In the transfer's transaction: its saga row and `repo/transfer`. A repeated generation is kept. */
function enqueueTransfer(context: Repo.Context, j: TransferJob): void {
  const settles = j.reservationId === null ? 1 : 0;
  context.sql.exec(
    "INSERT INTO repo_transfer (generation, from_id, from_tenant, to_id, to_tenant, reservation_id, bytes, " +
      "uncounted, settled, started_at, cause) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (generation) DO NOTHING",
    j.generation,
    j.fromId,
    j.fromTenant,
    j.toId,
    j.toTenant,
    j.reservationId ?? "",
    j.bytes,
    settles,
    settles,
    j.now,
    RepoSql.causeNow(context.sql),
  );
  QueueSql.enqueue(
    context.sql,
    { type: "repo/transfer", generation: j.generation },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

export type { ConstructContext };
export {
  ACCEPTANCE_ORG_ID,
  constructRepo,
  validName,
  viewRepo,
  editRepo,
  removeRepo,
  restoreRepo,
  purgeRepo,
  beginPurge,
  transferRepo,
  liveRow,
};

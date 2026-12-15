// The repo aspect's operations: construction, the repository's view and edits, the request part of
// the delete saga, and transfer. Each write runs in one transactionSync that re-reads the row it
// changes (re-validate after await), appends its event and, for a saga, inserts its job row and
// enqueues its message in the same transaction.
//
// Interleaving
// - await can() (view, edit, remove, transfer): one Tenant call; requests and the alarm may run
//   meanwhile. After: the transaction re-reads the row and refuses a deleting repository.
// - await tenant.reserve (transfer): the same; the transaction re-checks owner and generation.
import * as RecordEvent from "../events/record.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { can } from "./can.ts";
import type * as Repo from "./repo.ts";
import * as RepoSql from "./repo-sql.ts";

const NAME = /^[A-Za-z0-9._-]{1,100}$/;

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

/** Whether `name` may name a repository: what construction and an edit check, and create before its claim. */
const validName = (name: string): boolean => NAME.test(name);

/**
 * POST /: construct. The caller (RepoService's create) has reserved the slot and claimed the name;
 * the slot's settle (`reservationId`) is queued in the same transaction, so it's counted once the
 * repository exists, however late the Tenant answers.
 */
function constructRepo(
  context: ConstructContext,
  def: RepoSql.Insert,
  reservationId: string | null,
  now: number,
): Repo.Val {
  if (!NAME.test(def.name)) return invalid("name", "Invalid repository name");
  return context.storage.transactionSync(() => {
    if (RepoSql.select(context.sql) !== undefined)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: "Already constructed",
      });
    const made = RepoSql.insert(context.sql, def, now);
    RecordEvent.event(
      context,
      {
        type: "repo.created",
        actor: null,
        subject: { kind: "repo", id: String(def.repoId) },
        payload: {
          name: def.name,
          visibility: def.visibility,
          parentId: def.parentId ?? null,
        },
      },
      now,
      { act: Acts.NOBODY },
    );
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

/** GET /: the repository and the caller's permission. */
async function viewRepo(access: Repo.ContextAccess): Promise<Repo.View> {
  const answer = await can(access, "metadata:read");
  const { sql } = access.context;
  return {
    repo: access.context.entity,
    permission: answer.role,
    empty: !RefsSql.hasRefs(sql),
    // Bounded: at most Protection.MAX_RULES rows.
    protectedRefs: ProtectionSql.list(sql).map((r) => r.pattern),
    openPulls: IssuesSql.countOpenPulls(sql),
  };
}

/** PATCH /: an edit. A rename's directory row is the caller's (RepoService) once this answers. */
async function editRepo(
  access: Repo.ContextAccess,
  edit: Repo.Edit,
  now: number,
): Promise<Repo.Val> {
  const { subject, act } = await can(access, "members:admin");
  if (edit.name !== undefined && !NAME.test(edit.name))
    return invalid("name", "Invalid repository name");
  if (edit.defaultBranch !== undefined && edit.defaultBranch.length === 0)
    return invalid("default_branch", "Empty default branch");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const current = liveRow(context);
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
          renamedFrom: current.name !== after.name ? current.name : null,
          visibilityFrom:
            current.visibility !== after.visibility ? current.visibility : null,
        },
      },
      now,
    );
    context.entity = after;
    return after;
  });
}

/**
 * DELETE /: part 1 of the delete saga (program notebooks/repo-domain-sagas.md). In one transaction:
 * the tombstone, the job row, the `deleted` event (the last the stream sends), and `repo/delete`.
 * Then the request answers 204, and the rest drains from the queue.
 */
async function removeRepo(
  access: Repo.ContextAccess,
  now: number,
): Promise<void> {
  const { subject, act } = await can(access, "members:admin");
  const { context } = access;
  context.storage.transactionSync(() => {
    const current = liveRow(context);
    const lastSeq = RecordEvent.event(
      context,
      {
        type: "repo.deleted",
        actor:
          subject.accountId === null
            ? null
            : { accountId: subject.accountId, ownerId: subject.ownerId },
        subject: { kind: "repo", id: String(current.repoId) },
        payload: { name: current.name },
      },
      now,
    );
    RepoSql.markDeleting(context.sql, now);
    RepoSql.insertDeletion(
      context.sql,
      { repoId: current.repoId, byId: subject.accountId, lastSeq },
      now,
    );
    QueueSql.enqueue(
      context.sql,
      { type: "repo/delete" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
    const after = RepoSql.select(context.sql);
    if (after !== undefined) context.entity = after;
  });
}

/**
 * POST /transfer. Within one payer (an agent's hand-back to its owner) it's one transaction. When
 * the payer changes, the new payer reserves first (a refusal changes nothing), then one transaction
 * moves the owner, and `repo/transfer` settles the old payer afterward.
 */
async function transferRepo(
  access: Repo.ContextAccess,
  t: Repo.Transfer,
  bytes: number,
  now: number,
): Promise<Repo.Val> {
  const { context } = access;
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
    if (!held.ok)
      throw new HttpError({
        status: 403,
        type: "over-limit",
        message: held.message,
      });
    reservationId = held.reservationId;
  }
  return context.storage.transactionSync(() => {
    const current = liveRow(context);
    if (current.ownerId !== t.from || t.generation <= current.generation)
      return current;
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
        },
      },
      now,
      { act: Acts.NOBODY },
    );
    if (reservationId !== null) {
      context.sql.exec(
        "INSERT INTO repo_transfer (generation, from_id, from_tenant, to_id, to_tenant, reservation_id, bytes, started_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        t.generation,
        t.from,
        current.tenantId,
        t.to,
        t.toTenant,
        reservationId,
        bytes,
        now,
      );
      QueueSql.enqueue(
        context.sql,
        { type: "repo/transfer", generation: t.generation },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    }
    context.entity = after;
    return after;
  });
}

export type { ConstructContext };
export {
  constructRepo,
  validName,
  viewRepo,
  editRepo,
  removeRepo,
  transferRepo,
  liveRow,
};

// A Project's audit log (@githost/lib/audit): who holds a role on it, written by the collaborators
// table's triggers (migrations/projects/0005-audit.sql), so no role is given, changed or taken away
// without an entry. Each entry is copied to the owner's Tenant, where the organization's audit log
// reads it, since deleting the Project empties this object: a page for one Tenant each time the
// object's alarm goes off, as the keys' copier sends (keys/keys-audit.ts). The alarm is all a
// Project schedules, so it needs no queue of its own.
//
// Bounded: one call to a Tenant an alarm, and a page of at most AuditSql.MAX_COPIES.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/project-audit/0001-collaborators.sql";
import migration0003 from "../../migrations/project-audit/0003-base-role.sql";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as Projects from "./projects.ts";
import * as ProjectsSql from "./projects-sql.ts";

const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 3_600_000;
/** A Tenant still 404 after this many tries (about a day) is taken as gone, as Repo's copier takes it. */
const GIVE_UP_ATTEMPTS = 34;

/** Failed sends of the copies in a row. */
function selectSendFailed(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly failed: number }>(
        "SELECT failed FROM audit_send WHERE id = 1",
      )
      .toArray()[0]?.failed ?? 0
  );
}

function putSendFailed(sql: SqlStorage, failed: number): void {
  sql.exec(
    "INSERT INTO audit_send (id, failed) VALUES (1, ?) " +
      "ON CONFLICT (id) DO UPDATE SET failed = excluded.failed",
    failed,
  );
}

/** Run `change` in one transaction as `actor`'s act, its entries copied to the owner's Tenant. */
function act<T>(
  storage: DurableObjectStorage,
  params: {
    readonly actor: Audit.Actor;
    readonly ownerId: number;
    readonly now: number;
    readonly from?: Audit.From | undefined;
  },
  change: () => T,
): T {
  return AuditSql.act(
    storage,
    {
      actor: params.actor,
      now: params.now,
      from: params.from,
      homes: [params.ownerId],
    },
    change,
  );
}

/**
 * The creator as the Project's admin (GitHub's rule, githost#133): a collaborator row like any
 * admin's, so it can be changed or taken away like one, and what it gives an agent is still capped
 * by its grant (projects-ops.ts roleOf). An organization has no row: its owners are admins already.
 * In the caller's act.
 */
function creatorAdmin(sql: SqlStorage, project: Projects.ProjectVal): void {
  const c = project.creator;
  if (c.type === "Organization") return;
  if (ProjectsSql.selectCollaboratorRole(sql, c.id) === "admin") return;
  ProjectsSql.setCollaborators(
    sql,
    [{ person: { id: c.id, login: c.login, type: c.type }, role: "admin" }],
    project.createdAt,
  );
}

/**
 * Migration project-audit/2: a Project made before githost#133 gets its creator as admin, as one act by
 * nobody, its entry saying why. Bounded: one row.
 */
function creatorAdminMigration(storage: DurableObjectStorage): void {
  const project = ProjectsSql.selectProject(storage.sql);
  if (project === undefined) return;
  act(
    storage,
    {
      actor: { by: null, through: null, login: null },
      ownerId: project.ownerId,
      now: Date.now(),
      from: { act: null, why: "project-creator" },
    },
    () => {
      creatorAdmin(storage.sql, project);
    },
  );
}

/**
 * After a request: an alarm now, when a copy is waiting. One already set stays only while a failed
 * send waits out its retry; any other is for later (auto-archive's, projects-domain.ts schedule, or
 * an export's hold, projects-export.ts), which a copy doesn't wait for.
 */
async function ensureSending(storage: DurableObjectStorage): Promise<void> {
  if (AuditSql.drained(storage.sql)) return;
  const now = Date.now();
  const set = await storage.getAlarm();
  if (set === null || (set > now && selectSendFailed(storage.sql) === 0))
    await storage.setAlarm(now);
}

/**
 * Send the oldest page of copies: true once every copy has arrived. A failure leaves them waiting,
 * with the next try set by the alarm.
 */
async function sendCopies(
  env: Env,
  storage: DurableObjectStorage,
): Promise<boolean> {
  const { sql } = storage;
  const copies = AuditSql.selectOut(sql, AuditSql.MAX_COPIES);
  const last = copies.at(-1);
  const project = ProjectsSql.selectProject(sql);
  if (last === undefined || project === undefined) return true;
  const { home } = last;
  const origin = "p" + String(project.id);
  try {
    await TenantClient.audit(
      {
        TenantDomain: env.TenantDomain,
        token: await mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "audit", anonymous: true },
          rid: crypto.randomUUID(),
        }),
      },
      { tenantId: home },
      {
        origin,
        copies: copies.map(({ seq, entry, names }) => ({ seq, entry, names })),
      },
    );
  } catch (error) {
    const failed = selectSendFailed(sql);
    const gone =
      error instanceof HttpError &&
      error.status === 404 &&
      failed >= GIVE_UP_ATTEMPTS;
    console.error(
      `project audit ${origin}: t${String(home)} ` +
        (gone ? "is gone; its copies are dropped:" : "didn't take its copies:"),
      error,
    );
    if (!gone) {
      putSendFailed(sql, failed + 1);
      await storage.setAlarm(
        Date.now() +
          Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.min(failed, 20)),
      );
      return false;
    }
  }
  storage.transactionSync(() => {
    AuditSql.ackOut(sql, home, last.seq);
    putSendFailed(sql, 0);
  });
  if (AuditSql.drained(sql)) return true;
  await storage.setAlarm(Date.now());
  return false;
}

/**
 * The audit aspect's migrations, after the audit log's own and the Project's (projects-sql.ts): the
 * collaborators' triggers, then the creator made admin where it wasn't.
 */
const projectAuditMigrations: readonly Migration[] = [
  {
    aspect: "project-audit",
    version: 1,
    name: "collaborators",
    sql: migration0001,
  },
  {
    aspect: "project-audit",
    version: 2,
    name: "creator-admin",
    run: creatorAdminMigration,
  },
  {
    aspect: "project-audit",
    version: 3,
    name: "base-role",
    sql: migration0003,
  },
];

export {
  projectAuditMigrations as migrations,
  act,
  creatorAdmin,
  ensureSending,
  sendCopies,
};

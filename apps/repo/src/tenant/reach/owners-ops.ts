// Whether an organization has an owner who can act. Whose account is revoked is auth's to know, and it
// marks the directory before a revoke answers, so this asks there when the answer decides something
// and keeps no copy. The other way round, the directory holds a copy of each organization's owners
// (org_owners), told from here whenever they change, so a revoke can say which organizations it
// leaves without one, and an administrator can list them.
import { reads } from "@githost/directory/d1";
import { ownersWhoAct, setOrgOwners } from "@githost/directory/org-owners";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Tenant from "../tenant.ts";
import * as OwnersSql from "./owners-sql.ts";

/** A failed telling's next try. */
const RETRY_MS = 60_000;

/** The owners but `except` who can act, for lastOwner: the directory's primary (1; 0 when there are none). */
async function othersWhoAct(
  context: Tenant.Context,
  except: number,
): Promise<ReadonlySet<number>> {
  return await ownersWhoAct(
    reads(context.env.directory),
    OwnersSql.selectOwnerIds(context.sql).filter((id) => id !== except),
  );
}

/**
 * In the transaction that takes an owner's role: 409 unless one of `acting` (othersWhoAct, read just
 * before it) is an owner still. So two owners who each remove the other can't both succeed.
 */
function requireAnother(
  context: Tenant.Context,
  except: number,
  acting: ReadonlySet<number>,
): void {
  const others = OwnersSql.selectOwnerIds(context.sql).filter(
    (id) => id !== except,
  );
  if (others.some((id) => acting.has(id))) return;
  throw new HttpError({
    status: 409,
    type: "last-owner",
    message:
      others.length === 0
        ? "An organization needs an owner"
        : "An organization needs an owner who can act, and its other owners' accounts are revoked",
  });
}

/** Queue telling the directory, when the owners have changed since it was told. */
function queueAt(context: Tenant.Context, at: number): void {
  if (context.entity.kind !== "Organization") return;
  const { changed, told } = OwnersSql.selectTold(context.sql);
  if (changed === told) return;
  QueueSql.ensure(
    context.sql,
    { type: "reach/owners" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * The directory's copy made as `members` is (the directory 1), from the queue or asked for
 * (POST /reach/owners/tell). An owner changed while it's being written is told after.
 */
async function tell(context: Tenant.Context, now: number): Promise<void> {
  const { sql, env, entity } = context;
  if (entity.kind !== "Organization") return;
  const { changed, at } = OwnersSql.startTelling(sql, now);
  await setOrgOwners(
    {
      reads: reads(env.directory),
      expected: DIRECTORY_MIGRATIONS.length,
    },
    entity.tenantId,
    OwnersSql.selectOwnerIds(sql),
    at,
  );
  OwnersSql.setTold(sql, changed);
  queueAt(context, now);
}

/** `reach/owners`: never throws. A failed write is tried again a minute on. */
async function tellQueued(context: Tenant.Context, now: number): Promise<void> {
  const { changed, told } = OwnersSql.selectTold(context.sql);
  if (changed === told) return;
  try {
    await tell(context, now);
  } catch (error) {
    console.error("reach/owners: the directory write failed", error);
    queueAt(context, now + RETRY_MS);
  }
}

export { othersWhoAct, queueAt, requireAnother, tell, tellQueued };

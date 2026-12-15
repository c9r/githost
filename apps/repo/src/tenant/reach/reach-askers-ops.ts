// A role changed: the repositories holding this Tenant's older answers forget them, so a removal or
// a lowered role holds on the next request, reads too (repo/can.ts reachOf holds an answer for
// ROLE_HELD_MS, so that a member's reads don't each come here).
//
// Every answer notes the repository and the epoch it was given at (asked). Every change moves the
// epoch and queues a telling (changed); the route that made the change tells the first few before
// it answers, the repository it names first, and the queue tells the rest, TOLD_AT_ONCE a message.
// A repository leaves the table only once it has been told, or once its answers have lapsed, so a
// failed call is made again and an ended object loses nothing.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import * as RepoClient from "../../repo/repo-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import type * as Tenant from "../tenant.ts";
import * as TenantSql from "../tenant-sql.ts";
import { ROLE_HELD_MS, TOLD_AT_ONCE } from "./reach-askers.ts";
import * as ReachSql from "./reach-sql.ts";

/** `repoId` is being answered a role it may hold. At most about one write a minute for each. */
function asked(context: Tenant.Context, repoId: number, now: number): void {
  const { epoch } = context.entity;
  const row = ReachSql.selectAsker(context.sql, repoId);
  if (
    row !== undefined &&
    row.epoch === epoch &&
    row.until >= now + ROLE_HELD_MS
  )
    return;
  ReachSql.putAsker(context.sql, repoId, epoch, now + 2 * ROLE_HELD_MS);
}

/** Who may do what here changed, in the caller's transaction: the epoch moves, and its askers are told. */
function changed(context: Tenant.Context): void {
  const now = Date.now();
  context.entity = {
    ...context.entity,
    epoch: TenantSql.bumpEpoch(context.sql),
  };
  if (untold(context, null, now).length > 0) queue(context, now);
}

function untold(
  context: Tenant.Context,
  first: number | null,
  now: number,
): readonly number[] {
  return ReachSql.selectUntold(
    context.sql,
    context.entity.epoch,
    now,
    first,
    TOLD_AT_ONCE,
  );
}

function queue(context: Tenant.Context, now: number): void {
  QueueSql.enqueue(
    context.sql,
    { type: "reach/forget" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/**
 * Tell up to TOLD_AT_ONCE repositories, `first` before the others; whether every call was taken. A
 * repository that's gone (404) holds nothing.
 */
async function tell(
  context: Tenant.Context,
  first: number | null,
): Promise<boolean> {
  const now = Date.now();
  const { epoch } = context.entity;
  const repoIds = untold(context, first, now);
  if (repoIds.length === 0) return true;
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "roles", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const access = { RepoDomain: context.env.RepoDomain, token };
  const told = await Promise.all(
    repoIds.map(async (repoId) => {
      try {
        await RepoClient.forgetRoles(access, repoId);
        return repoId;
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return repoId;
        console.error("reach: r" + String(repoId) + " wasn't told", error);
        return null;
      }
    }),
  );
  const done = told.filter((id): id is number => id !== null);
  ReachSql.dropAskers(context.sql, done, epoch, now);
  return done.length === repoIds.length;
}

/** The queued telling: one page, then another message while there are more. A failed call throws, and is tried again. */
async function tellQueued(context: Tenant.Context): Promise<void> {
  const all = await tell(context, null);
  if (!all) throw new Error("reach: a repository wasn't told of a role change");
  const now = Date.now();
  if (untold(context, null, now).length > 0) queue(context, now);
}

export { asked, changed, tell, tellQueued };

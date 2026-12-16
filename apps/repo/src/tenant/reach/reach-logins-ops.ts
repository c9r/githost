// People's logins (reach 0005, 0006): what an org's people list and a repository's collaborators
// order by. A person's account facts come home to its own Tenant only, so the Tenant copies its
// members' and direct grantees' logins from the directory, in steps
// of at most LOGINS_STEP ids (one D1 read each), queued behind member_logins_state's mark. A step
// fills new members first (refreshed_at 0), then the sweep refreshes each login a day after its
// last read, which is how a rename reaches the order. Display always reads the directory live.
import { reads } from "@githost/directory/d1";
import { accountsByIds } from "@githost/directory/read";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Tenant from "../tenant.ts";
import * as ReachSql from "./reach-sql.ts";

/** How long a login is taken as current. */
const REFRESH_MS = 24 * 3600_000;
/** The most members one step reads: the directory's cap on one read by ids. */
const LOGINS_STEP = 100;
/** How long a failed step waits before the next. */
const RETRY_MS = 60_000;

/**
 * Queue a step for `at`, unless one is due by then. A mark older than a refresh is taken as lost
 * (its message never ran), so it never blocks the sweep for good.
 */
function arm(context: Tenant.Context, at: number, now: number): void {
  const due = ReachSql.selectLoginsDue(context.sql);
  if (due !== null && due <= at && due > now - REFRESH_MS) return;
  ReachSql.setLoginsDue(context.sql, at);
  QueueSql.enqueue(
    context.sql,
    { type: "reach/logins" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** A member joined, or someone was granted a repository: fill its login now. */
function joined(context: Tenant.Context, now: number): void {
  arm(context, now, now);
}

/** `reach/logins`, one step: read the stalest logins from the directory, and queue the next. */
async function step(context: Tenant.Context, now: number): Promise<void> {
  const { sql } = context;
  ReachSql.setLoginsDue(sql, null);
  const ids = ReachSql.staleMemberLogins(sql, now - REFRESH_MS, LOGINS_STEP);
  if (ids.length > 0) {
    let found;
    try {
      found = await accountsByIds(reads(context.env.directory), ids);
    } catch (e) {
      console.error("reach/logins: the directory read failed", e);
      arm(context, now + RETRY_MS, now);
      return;
    }
    context.storage.transactionSync(() => {
      for (const id of ids) {
        const login = found.get(id)?.login ?? null;
        // Gone from the directory, and not only too new for the copy of it that was read: a name
        // removed from the audit log never comes back.
        if (!found.has(id) && ReachSql.loginAsked(sql, id))
          AuditSql.removeNames(sql, "account", id, "account-deleted", now);
        ReachSql.setMemberLogin(sql, id, login, now);
        // The audit log's names: a rename is heard here, up to a day late.
        if (login !== null) AuditSql.noteName(sql, "account", id, login, now);
      }
    });
    if (ids.length === LOGINS_STEP) {
      arm(context, now, now);
      return;
    }
  }
  const oldest = ReachSql.oldestMemberLogin(sql);
  if (oldest !== null) arm(context, oldest + REFRESH_MS, now);
}

export { LOGINS_STEP, REFRESH_MS, joined, step };

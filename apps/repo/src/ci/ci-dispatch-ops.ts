// CI dispatch (design/repo.md, ci): an event that can start workflows becomes a pending dispatch, in
// the transaction that records the event, and `ci/dispatch` hands what's due to the engine's Runner,
// at most DISPATCH_BATCH a step. Each is admitted at the payer's Tenant first, so a payer over its CI
// minutes is refused before a runner starts. A dispatch no runner takes is tried again with backoff,
// and fails at DISPATCH_HORIZON_MS. The runner reads the workflow files at the commit and decides
// which run: Repo never reads trees here.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Events from "../events/events.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";

/** Dispatches sent per step: each is a Tenant admission and a Runner call (2), with one logins read. */
const DISPATCH_BATCH = 4;
/** A dispatch no runner has taken for this long fails. */
const DISPATCH_HORIZON_MS = 6 * 3600_000;
const ZERO_OID = "0".repeat(40);
const OID = /^[0-9a-f]{40}$/;

/** The wait before try `tries` (1-based): 15 s, 30 s, 1 min, 2 min, 4 min, then every 5 min. */
function retryDelay(tries: number): number {
  return Math.min(15_000 * 2 ** Math.max(0, tries - 1), 5 * 60_000);
}

/** The dispatch an event asks for, or undefined when it can't start a workflow. Pure. */
function dispatchFor(event: Events.Def): Dispatch.Body | undefined {
  if (event.type !== "refs.pushed") return undefined;
  const p = event.payload;
  const ref = typeof p.ref === "string" ? p.ref : "";
  const after = typeof p.new === "string" ? p.new : "";
  // Branches and tags only (not refs/pull, refs/for, the merge queue's own refs); deletions run nothing.
  if (!/^refs\/(heads|tags)\//.test(ref)) return undefined;
  if (ref.startsWith("refs/heads/gh-readonly-queue/")) return undefined;
  if (!OID.test(after) || after === ZERO_OID) return undefined;
  // A new ref has no `before`, as the runner reads it (github.event.before is then the zero oid).
  return typeof p.old === "string" && OID.test(p.old) && p.old !== ZERO_OID
    ? { event: "push", sha: after, ref, before: p.old }
    : { event: "push", sha: after, ref };
}

/**
 * Record the dispatch `event` asks for, if any, and arm ci/dispatch for now. Inside the transaction
 * that records the event (events/record.ts): local and synchronous. An event made for no one starts
 * nothing (no one to run it as).
 */
function recordDispatch(
  context: Pick<Repo.Context, "sql">,
  event: Events.Def & { readonly seq: number },
  now: number,
): void {
  if (event.actor === null) return;
  const body = dispatchFor(event);
  if (body === undefined) return;
  const made = CiDispatchSql.insert(
    context.sql,
    {
      dispatchId: crypto.randomUUID(),
      eventId: "e" + String(event.seq),
      body,
      actorId: event.actor.accountId,
    },
    now,
    now,
  );
  if (made) armDispatch(context.sql, now);
}

/** Queue ci/dispatch for `due` unless one is queued for no later. */
function armDispatch(sql: Repo.Context["sql"], due: number): void {
  if (CiDispatchSql.arm(sql, due))
    QueueSql.enqueue(
      sql,
      { type: "ci/dispatch" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

/**
 * One ci/dispatch step: send what's due, at most DISPATCH_BATCH, and arm the next. Subrequests: one
 * directory read for the logins, then per dispatch the Tenant's admission and the Runner's call.
 */
async function sendDue(context: Repo.Context, now: number): Promise<void> {
  const { sql, ports } = context;
  const due = context.storage.transactionSync(() => {
    CiDispatchSql.disarm(sql);
    return CiDispatchSql.selectDue(sql, now, DISPATCH_BATCH);
  });
  const live: Dispatch.Val[] = [];
  for (const d of due) {
    if (d.createdAt <= now - DISPATCH_HORIZON_MS)
      CiDispatchSql.markEnded(
        sql,
        d,
        "failed",
        "No runner took this run in 6 hours" +
          (d.error !== null ? " (last: " + d.error + ")" : ""),
      );
    else if (d.actorId === null)
      CiDispatchSql.markEnded(sql, d, "failed", "No one to run it as");
    else live.push(d);
  }
  if (live.length > 0) {
    const repo = context.entity;
    const ids = new Set([repo.ownerId]);
    for (const d of live) if (d.actorId !== null) ids.add(d.actorId);
    let logins: ReadonlyMap<number, string>;
    try {
      logins = await ports.directory.logins([...ids]);
    } catch (error) {
      logins = new Map();
      for (const d of live) retry(sql, d, now, "logins: " + messageOf(error));
      live.length = 0;
    }
    const owner = logins.get(repo.ownerId);
    for (const d of live) {
      const actor = d.actorId === null ? undefined : logins.get(d.actorId);
      if (owner === undefined || actor === undefined) {
        retry(
          sql,
          d,
          now,
          "the repository's owner or the run's actor has no login",
        );
        continue;
      }
      try {
        const admitted = await ports.tenant.admitCi(repo.tenantId, {
          repoId: repo.repoId,
        });
        if (!admitted.ok) {
          CiDispatchSql.markEnded(sql, d, "refused", admitted.message);
          continue;
        }
      } catch (error) {
        retry(sql, d, now, "admission: " + messageOf(error));
        continue;
      }
      const sent = await ports.runner.dispatch(
        {
          dispatchId: d.dispatchId,
          repo: owner + "/" + repo.name,
          actor,
          ...d.body,
        },
        null,
      );
      if (sent.kind === "taken") CiDispatchSql.markSent(sql, d, Date.now());
      else retry(sql, d, now, sent.error);
    }
  }
  context.storage.transactionSync(() => {
    const next = CiDispatchSql.selectNextDue(sql);
    if (next !== null) armDispatch(sql, Math.max(next, now));
  });
}

function retry(
  sql: Repo.Context["sql"],
  d: Dispatch.Val,
  now: number,
  error: string,
): void {
  CiDispatchSql.markRetry(sql, d, now + retryDelay(d.tries + 1), error);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export {
  DISPATCH_BATCH,
  DISPATCH_HORIZON_MS,
  retryDelay,
  dispatchFor,
  recordDispatch as record,
  armDispatch as arm,
  sendDue,
};

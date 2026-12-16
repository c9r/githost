// audit/deliver: the audit log's copies, to the Tenant each was written for (AuditSql.selectOut), a
// page for one Tenant a step.
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";

interface AuditDeliverMessage {
  readonly type: "audit/deliver";
  /** The failures before it, which set the wait after another. */
  readonly attempt: number;
}

type AuditMessage = AuditDeliverMessage;

const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 3_600_000;
/** A Tenant still 404 after this many retries (about a day) is taken as gone, as replication takes it. */
const GIVE_UP_ATTEMPTS = 34;

/** Queue a delivery when a copy is waiting, unless one is queued. In the caller's transaction. */
function queue(sql: SqlStorage, at: number, attempt = 0): void {
  if (!AuditSql.drained(sql))
    QueueSql.ensure(
      sql,
      { type: "audit/deliver", attempt },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
    );
}

async function receiveAuditMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: AuditMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const copies = AuditSql.selectOut(sql, AuditSql.MAX_COPIES);
  const last = copies.at(-1);
  if (last === undefined) return;
  const { home } = last;
  try {
    await context.ports.tenant.audit(home, {
      origin: "r" + String(context.entity.repoId),
      copies: copies.map(({ seq, entry, names, words }) => ({
        seq,
        entry,
        names,
        words,
      })),
    });
  } catch (error) {
    const gone =
      error instanceof HttpError &&
      error.status === 404 &&
      message.attempt >= GIVE_UP_ATTEMPTS;
    console.error(
      `audit/deliver r${String(context.entity.repoId)}: t${String(home)} ` +
        (gone ? "is gone; its copies are dropped:" : "didn't take its copies:"),
      error,
    );
    if (!gone) {
      const wait = Math.min(
        RETRY_CAP_MS,
        RETRY_BASE_MS * 2 ** Math.min(message.attempt, 20),
      );
      queue(sql, Date.now() + wait, message.attempt + 1);
      return;
    }
  }
  context.storage.transactionSync(() => {
    AuditSql.ackOut(sql, home, last.seq);
    queue(sql, Date.now());
  });
}

const auditPolicies: Queue.Policies<AuditMessage> = {
  "audit/deliver": {
    kind: "must-not-be-lost",
    why: "The copies wait in audit_out until the Tenant has them, the purge waits for that, and nothing else sends them. The receiver never throws: a failed call queues its own successor with backoff. Sent twice, the Tenant keeps one.",
    // The Tenant's one call.
    cost: 1,
  },
};

export type { AuditMessage as Message };
export { auditPolicies as policies, queue, receiveAuditMessage as receive };

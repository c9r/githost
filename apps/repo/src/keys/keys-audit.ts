// The keys' audit log, copied to the Tenant each entry was written for (AuditSql.selectOut), so it outlives a
// purge: a page for one Tenant each time the object's alarm goes off, as Repo's own copier sends (audit/
// audit-actor.ts). The alarm is all this object schedules, so it needs no queue of its own.
//
// Bounded: one call to a Tenant an alarm, and a page of at most AuditSql.MAX_COPIES.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as KeysSql from "./keys-sql.ts";

const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 3_600_000;
/** A Tenant still 404 after this many tries (about a day) is taken as gone, as Repo's copier takes it. */
const GIVE_UP_ATTEMPTS = 34;

/** After a write: an alarm, when a copy is waiting and none is set. */
async function ensureSending(storage: DurableObjectStorage): Promise<void> {
  if (AuditSql.drained(storage.sql)) return;
  if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now());
}

/** The alarm: send the oldest page, and set the next alarm while copies are waiting. */
async function sendCopies(
  env: Env,
  storage: DurableObjectStorage,
): Promise<void> {
  const { sql } = storage;
  const copies = AuditSql.selectOut(sql, AuditSql.MAX_COPIES);
  const last = copies.at(-1);
  // A copy is written only under an owner, so there's a scope with it.
  const scope = KeysSql.selectScope(sql);
  if (last === undefined || scope === undefined) return;
  const { home } = last;
  // Named apart from the repository's own log (r7), whose entry numbers are its own.
  const origin = "k" + scope.slice(1);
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
        copies: copies.map(({ seq, entry, names, words }) => ({
          seq,
          entry,
          names,
          words,
        })),
      },
    );
  } catch (error) {
    const failed = KeysSql.selectSendFailed(sql);
    const gone =
      error instanceof HttpError &&
      error.status === 404 &&
      failed >= GIVE_UP_ATTEMPTS;
    console.error(
      `keys audit ${origin}: t${String(home)} ` +
        (gone ? "is gone; its copies are dropped:" : "didn't take its copies:"),
      error,
    );
    if (!gone) {
      KeysSql.putSendFailed(sql, failed + 1);
      await storage.setAlarm(
        Date.now() +
          Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.min(failed, 20)),
      );
      return;
    }
  }
  storage.transactionSync(() => {
    AuditSql.ackOut(sql, home, last.seq);
    KeysSql.putSendFailed(sql, 0);
  });
  if (!AuditSql.drained(sql)) await storage.setAlarm(Date.now());
}

export { ensureSending, sendCopies };

// Mutes (the gateway's events/mutes.ts): the principal stops hearing about a subject, a thread or a
// whole repository, for good or until a time. Muting drops what was already on its way: the slot
// (slots) and the pushes queued for every device (push), in the same transaction. Settle and the push
// drain check `isMuted` again, so a mute set by any path holds.
import { HttpError } from "@githost/lib/http-error";
import { isInt, isStr, type Json } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import * as PushSql from "../push/push-sql.ts";
import * as AsksSql from "../asks/asks-sql.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as ThreadsSql from "../threads/threads-sql.ts";
import * as MutesSql from "./mutes-sql.ts";

const KINDS: readonly Inbox.MuteKind[] = ["repo", "thread", "subject"];

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** A path's mute kind, or 404 (a kind that isn't one names nothing). */
function kindOf(v: string): Inbox.MuteKind {
  return KINDS.find((k) => k === v) ?? notFound();
}

/** `PUT /mutes/:kind/:key`'s body. */
function mutePutOf(body: Json): Inbox.MutePut {
  if (!isStr(body.label) || body.label.length > 300)
    return contract("label must be a string of at most 300 characters");
  if (body.until !== null && !isInt(body.until))
    return contract("until must be a time or null");
  return { label: body.label, until: body.until };
}

/** What a mute matches, by kind: the repository's id, a thread's slot key, or the subject key. */
function targetOf(
  context: Ctx.Context,
  kind: Inbox.MuteKind,
  key: string,
): { readonly target: string; readonly repoId: number | null } {
  switch (kind) {
    case "repo": {
      const id = Number(key);
      if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== key)
        return notFound();
      return { target: key, repoId: id };
    }
    case "thread": {
      const id = Number(key);
      const t = Number.isSafeInteger(id)
        ? ThreadsSql.selectById(context.sql, id)
        : undefined;
      if (t === undefined) return notFound();
      return { target: t.key, repoId: t.repoId };
    }
    case "subject": {
      // `<repoId>|<Type>|<id>`: its repository is the first part (0, or account, has none).
      const first = Number(key.split("|")[0]);
      return {
        target: key,
        repoId: Number.isSafeInteger(first) && first > 0 ? first : null,
      };
    }
  }
}

/** Mutes in force an Inbox holds at most: one more is refused until some end or are lifted. */
const MAX_MUTES = 1_000;

function putMute(
  context: Ctx.Context,
  kind: Inbox.MuteKind,
  key: string,
  put: Inbox.MutePut,
  now: number,
): Inbox.Mute {
  const sql = context.sql;
  return context.storage.transactionSync(() => {
    const { target, repoId } = targetOf(context, kind, key);
    if (MutesSql.countOthers(sql, now, kind, key) >= MAX_MUTES)
      throw new HttpError({
        status: 422,
        type: "too-many-mutes",
        message:
          "At most " + String(MAX_MUTES) + " mutes at once; lift some first",
      });
    const mute = MutesSql.put(
      sql,
      { kind, key, target, repoId, label: put.label, until: put.until },
      now,
    );
    if (kind === "repo" && repoId !== null) {
      SlotsSql.dropRepo(sql, repoId);
      AsksSql.sweep(sql);
      PushSql.dropRepo(sql, repoId);
    } else {
      SlotsSql.drop(sql, target);
      PushSql.dropKey(sql, target);
    }
    return mute;
  });
}

export { MAX_MUTES, kindOf, mutePutOf, putMute };

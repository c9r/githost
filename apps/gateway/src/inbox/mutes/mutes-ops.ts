// The Inbox's mutes (backend-ops): muting, unmuting, listing.
//
// A new mute also drops what was already on its way: the subject's waiting slot (or every slot in
// the repository) and the pushes queued for every device. Those are the slots and push aspects'
// rows, so the mute calls their ops; both join this Domain in later pieces, and the calls join with
// them (inbox-domain.md, "Aspects").
import type * as Inbox from "../inbox";
import type * as Mute from "./mutes";
import { PAGE } from "./mutes";
import * as MutesSql from "./mutes-sql";

/** A mute's target as stored: a repository's name lowercased, a thread's key as it is. */
function muteTarget(kind: Mute.Kind, target: string): string {
  return kind === "repo" ? target.toLowerCase() : target;
}

/** Mute (muting again keeps the first): the mute as it stands. */
function putMute(access: Inbox.ContextAccess, def: Mute.Def): Mute.Val {
  return MutesSql.insert(access.context.sql, {
    ...def,
    target: muteTarget(def.kind, def.target),
  });
}

/** One mute, or undefined. */
function getMute(
  access: Inbox.ContextAccess,
  ref: Mute.Ref,
): Mute.Val | undefined {
  return MutesSql.select(access.context.sql, {
    ...ref,
    target: muteTarget(ref.kind, ref.target),
  });
}

/** Unmute: the mute removed, or undefined when there was none. */
function deleteMute(
  access: Inbox.ContextAccess,
  ref: Mute.Ref,
): Mute.Val | undefined {
  return MutesSql.delete(access.context.sql, {
    ...ref,
    target: muteTarget(ref.kind, ref.target),
  });
}

/** A page of this principal's mutes, newest first, and where the next starts. */
function listMutes(
  access: Inbox.ContextAccess,
  after: Mute.Cursor | undefined,
): Mute.Page {
  // One more than a page tells whether there's a next.
  const rows = MutesSql.list(
    access.context.sql,
    access.context.entity.accountId,
    after,
    PAGE + 1,
  );
  const mutes = rows.slice(0, PAGE);
  const last = mutes[mutes.length - 1];
  return {
    mutes,
    next:
      rows.length > PAGE && last !== undefined
        ? { createdAt: last.createdAt, kind: last.kind, target: last.target }
        : undefined,
  };
}

export {
  putMute as put,
  getMute as get,
  deleteMute as delete,
  listMutes as list,
  muteTarget as target,
};

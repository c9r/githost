// A file uploaded from a repository's page before its commit (githost/githost#286), in the object's
// half: RepoService streams the bytes, and no byte passes through here.
//
// - stage: can()'s contents:write on the branch, the file's pack's bytes reserved at the Tenant, and a
//   receive opened for it (its row and its expiry, in one transaction), with a push grant for the
//   engine's put. ≤ 2 subrequests: can() and the reservation.
// - stored: the blob's id set on the receive once its pack is stored. None.
//
// Its commit (commits-ops.ts, an edit's `staged`) takes the receive and records the pack in the
// commit's own transaction, and settles its bytes. One never committed expires as a push's receive
// does (packs-actor.ts receiveExpire): its pack garbage and its reservation released.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import type { CodeGranted } from "@githost/engine/contract";
import { codeGrant } from "../code/code-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { overLimit } from "../repo/over-limit.ts";
import * as Leaked from "../repo/leaked.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import type * as Repo from "../repo/repo.ts";
import { blobPackBytes } from "./blob-pack.ts";

/** A file staged from a page: at most this many bytes, as GitHub takes from its web upload. */
const MAX_STAGED_BYTES = 25 * 2 ** 20;

/** How long a staged file waits for its commit: a page left open over lunch still commits. */
const STAGE_MS = 24 * 60 * 60_000;

const OID = /^[0-9a-f]{40}$/;

/** What stage answers RepoService: where to put the pack, under what grant, and its length. */
interface Staged {
  readonly id: string;
  readonly key: string;
  readonly bytes: number;
  readonly grant: CodeGranted;
}

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

/** The account a staged file is kept for: a bot's token has none, and stages nothing. */
function stagerOf(answer: CanAnswer): number {
  return (
    answer.subject.accountId ??
    invalid("a file is staged for an account: commit it with its content")
  );
}

/** Open a receive for a `size`-byte file's pack. */
async function stage(
  context: Repo.Context,
  answer: CanAnswer,
  size: number,
): Promise<Staged> {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_STAGED_BYTES)
    invalid("a file is 0 to 25 MiB");
  const by = stagerOf(answer);
  const repo = context.entity;
  const bytes = blobPackBytes(size);
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes,
    use: "push",
  });
  if (!held.ok) throw overLimit(held);
  const now = Date.now();
  const receive: PacksSql.Receive = {
    id: crypto.randomUUID(),
    packKey:
      storageKey(repo.repoId) +
      "/" +
      String(now) +
      "-" +
      crypto.randomUUID() +
      ".pack",
    reservation: held.reservationId,
    exp: now + STAGE_MS,
    sealHash: null,
    startedAt: now,
    reserved: bytes,
    stagedBy: by,
  };
  context.storage.transactionSync(() => {
    PacksSql.insertReceive(context.sql, receive);
    QueueSql.enqueue<PacksActor.ReceiveExpireMessage>(
      context.sql,
      { type: "packs/receive-expire", id: receive.id },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: receive.exp },
    );
  });
  return {
    id: receive.id,
    key: receive.packKey,
    bytes,
    grant: await codeGrant(context, by, "push"),
  };
}

/** Name the blob staged receive `id` holds, once its pack is stored. */
function stored(
  context: Repo.Context,
  answer: CanAnswer,
  id: string,
  blob: string,
): void {
  if (!OID.test(blob)) invalid("blob must be a 40-hex object id");
  if (
    !PacksSql.setStagedBlob(context.sql, id, stagerOf(answer), blob, Date.now())
  )
    throw new HttpError({
      status: 409,
      type: "gone",
      message: "that upload has expired or isn't yours: upload the file again",
    });
}

/**
 * An upload in which RepoService found githost's tokens: the caller's receive ended (its pack garbage,
 * its bytes released) and each holder's account told (repo/leaked.ts), as a commit holding them is.
 * The refusal, to throw.
 */
async function refuseLeaked(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  id: string,
  listed: readonly unknown[],
  more: boolean,
): Promise<HttpError> {
  const { context } = access;
  const by = stagerOf(answer);
  const tokens = listed.flatMap((t: unknown) => {
    const o = (typeof t === "object" && t !== null ? t : {}) as Record<
      string,
      unknown
    >;
    const account = o["account"];
    const hash = o["hash"];
    return typeof account === "number" &&
      Number.isSafeInteger(account) &&
      account > 0 &&
      typeof hash === "string" &&
      /^[0-9a-f]{64}$/.test(hash)
      ? // Not yet an object, a commit or a path: the refusal says "in the uploaded file".
        [{ account, hash, object: "", path: "the uploaded file" }]
      : [];
  });
  context.storage.transactionSync(() => {
    const mine = PacksSql.selectStagedOpen(context.sql, id, by);
    if (!mine) return;
    const taken = PacksSql.takeReceive(context.sql, id);
    if (taken !== undefined)
      PacksActor.expireReceive(
        context,
        taken,
        "upload held a token",
        Date.now(),
      );
  });
  return await Leaked.refusal(access, { tokens, more }, "an upload");
}

export type { Staged };
export { MAX_STAGED_BYTES, STAGE_MS, refuseLeaked, stage, stored };

// Point-in-time recovery of one Durable Object, the routes each recoverable Domain serves to api's
// S(api, admin) (docs/selfhost/backup.md, "On a bad day"; main's gateway pitr.ts). Cloudflare keeps
// 30 days of every SQLite-backed object's history. Recovery is two calls on the object:
// - `POST /pitr {at} | {bookmark}` → 200 {bookmark, undo}: the next session starts at that moment
//   (a time in ms, or a bookmark such as an earlier recovery's `undo`); nothing changes yet. A
//   moment the storage refuses (local development keeps no history; Cloudflare, nothing past 30
//   days) answers 422 with its reason;
// - `POST /pitr/restart`: the object ends this session, so the next request opens the recovered
//   one. The call itself always fails, as the session it ran in is gone.
// Both run before the Domain reads its own state, so an object whose state is what went wrong can
// still be recovered.
import type { DurableObjectState } from "@cloudflare/workers-types";
import { HttpError } from "./http-error.ts";

/** Where to recover to: a time (ms since the epoch) or a bookmark. */
type PitrTarget = { readonly at: number } | { readonly bookmark: string };

interface PitrAnswer {
  /** The bookmark recovered to. */
  readonly bookmark: string;
  /** The bookmark of the state just before recovery: recover to it to undo this one. */
  readonly undo: string;
}

/** The longest bookmark taken (Cloudflare's are well under). */
const MAX_BOOKMARK = 1_000;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `{at}` (a whole number of ms) or `{bookmark}` (non-empty): 400 for anything else. */
function pitrTargetOf(v: unknown): PitrTarget {
  if (!isRecord(v)) return contract("body must be a JSON object");
  const bookmark = v["bookmark"];
  if (
    typeof bookmark === "string" &&
    bookmark !== "" &&
    bookmark.length <= MAX_BOOKMARK
  )
    return { bookmark };
  const at = v["at"];
  if (typeof at === "number" && Number.isSafeInteger(at) && at >= 0)
    return { at };
  return contract("give at (ms since the epoch) or bookmark");
}

/** `POST /pitr`: the next session starts at the moment asked. */
async function postPitr(
  ctx: DurableObjectState,
  request: Request,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return contract("body must be a JSON object");
  }
  const to = pitrTargetOf(body);
  let answer: PitrAnswer;
  try {
    const bookmark =
      "bookmark" in to
        ? to.bookmark
        : await ctx.storage.getBookmarkForTime(to.at);
    const undo = await ctx.storage.onNextSessionRestoreBookmark(bookmark);
    answer = { bookmark, undo };
  } catch (error) {
    throw new HttpError({
      status: 422,
      type: "pitr-refused",
      message:
        "point-in-time recovery refused: " +
        (error instanceof Error ? error.message : String(error)),
    });
  }
  return Response.json(answer);
}

/** `POST /pitr/restart`: end this session, so the next request opens the recovered one. */
function postPitrRestart(ctx: DurableObjectState): never {
  ctx.abort("point-in-time recovery");
  throw new Error("the object didn't end its session");
}

export type { PitrAnswer, PitrTarget };
export { pitrTargetOf, postPitr, postPitrRestart };

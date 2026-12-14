// The Inbox's mutes routes (backend-routing): the dispatch under /mutes and its endpoint handlers.
// No awaits but the body's read: every handler is DO SQL in one turn.
import { HttpError } from "../../util/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "../../util/routing";
import type * as Inbox from "../inbox";
import { readJson, requireOwnerOrService } from "../inbox-access";
import type * as Mute from "./mutes";
import { TEXT_MAX } from "./mutes";
import * as MutesOps from "./mutes-ops";

/** Routing past /mutes/:kind/:target. */
interface MuteRouting extends Routing {
  readonly kind: Mute.Kind;
  readonly target: string;
}

/**
 * @route /mutes
 */
async function routeMutes(
  access: Inbox.ContextAccess,
  routing: Routing,
): Promise<Response> {
  const [kind, path] = nextPathSegment(routing.path);
  if (kind === undefined) return await routeMutesList(access, routing);
  if (kind !== "thread" && kind !== "repo")
    throw new HttpError({ status: 404, message: "Not found" });
  const [target, rest] = nextPathSegment(path);
  if (target === undefined)
    throw new HttpError({ status: 404, message: "Not found" });
  return await routeMute(access, { ...routing, path: rest, kind, target });
}

/**
 * @route /mutes
 */
async function routeMutesList(
  access: Inbox.ContextAccess,
  routing: Routing,
): Promise<Response> {
  if (!isPathEnd(routing.path))
    throw new HttpError({ status: 404, message: "Not found" });
  switch (routing.request.method) {
    case "GET":
      return getMutes(access, routing);
    default:
      throw new HttpError({ status: 405, message: "Method not allowed" });
  }
}

/**
 * @route /mutes/:kind/:target
 */
async function routeMute(
  access: Inbox.ContextAccess,
  routing: MuteRouting,
): Promise<Response> {
  if (!isPathEnd(routing.path))
    throw new HttpError({ status: 404, message: "Not found" });
  switch (routing.request.method) {
    case "GET":
      return getMute(access, routing);
    case "PUT":
      return await putMute(access, routing);
    case "DELETE":
      return deleteMute(access, routing);
    default:
      throw new HttpError({ status: 405, message: "Method not allowed" });
  }
}

/**
 * A page of mutes, newest first. `afterAt`, `afterKind` and `afterTarget` together name where
 * the page starts (the previous page's `next`).
 *
 * @route GET /mutes
 */
function getMutes(access: Inbox.ContextAccess, routing: Routing): Response {
  requireOwnerOrService(access);
  const page = MutesOps.list(access, parseCursor(routing.url));
  return json(page);
}

/**
 * One mute: 404 when the subject or repository isn't muted.
 *
 * @route GET /mutes/:kind/:target
 */
function getMute(access: Inbox.ContextAccess, routing: MuteRouting): Response {
  requireOwnerOrService(access);
  const mute = MutesOps.get(access, refOf(access, routing));
  if (mute === undefined)
    throw new HttpError({ status: 404, message: "Not muted" });
  return json(mute);
}

/**
 * Mute: the mute as it stands (muting again keeps the first).
 *
 * @route PUT /mutes/:kind/:target
 */
async function putMute(
  access: Inbox.ContextAccess,
  routing: MuteRouting,
): Promise<Response> {
  requireOwnerOrService(access);
  checkText("target", routing.target);
  const body = parsePutBody(await readJson(routing.request));
  const mute = MutesOps.put(access, { ...refOf(access, routing), ...body });
  return json(mute);
}

/**
 * Unmute: 204, or 404 when it wasn't muted.
 *
 * @route DELETE /mutes/:kind/:target
 */
function deleteMute(
  access: Inbox.ContextAccess,
  routing: MuteRouting,
): Response {
  requireOwnerOrService(access);
  const gone = MutesOps.delete(access, refOf(access, routing));
  if (gone === undefined)
    throw new HttpError({ status: 404, message: "Not muted" });
  return new Response(null, { status: 204 });
}

/** The mute a route names, in this Inbox. */
function refOf(access: Inbox.ContextAccess, routing: MuteRouting): Mute.Ref {
  return {
    accountId: access.context.entity.accountId,
    kind: routing.kind,
    target: routing.target,
  };
}

/** A PUT's body, checked: a 400 for anything else, with the reason. */
function parsePutBody(v: unknown): Mute.PutBody {
  if (
    typeof v === "object" &&
    v !== null &&
    "repo" in v &&
    typeof v.repo === "string" &&
    v.repo !== "" &&
    "label" in v &&
    typeof v.label === "string"
  ) {
    checkText("repo", v.repo);
    checkText("label", v.label);
    return { repo: v.repo, label: v.label };
  }
  throw new HttpError({
    status: 400,
    type: "bad-body",
    message: "A mute is { repo, label }",
  });
}

/** Refuse a text past what a mute keeps, saying which and how long it may be. */
function checkText(name: string, value: string): void {
  if (value.length > TEXT_MAX)
    throw new HttpError({
      status: 400,
      type: "too-long",
      message:
        "A mute's " + name + " is at most " + String(TEXT_MAX) + " characters",
    });
}

/** The page's start from the query, or undefined; a 400 for a cursor that's partly there or malformed. */
function parseCursor(url: URL): Mute.Cursor | undefined {
  const at = url.searchParams.get("afterAt");
  const kind = url.searchParams.get("afterKind");
  const target = url.searchParams.get("afterTarget");
  if (at === null && kind === null && target === null) return undefined;
  const createdAt = Number(at);
  if (
    at !== null &&
    Number.isSafeInteger(createdAt) &&
    (kind === "thread" || kind === "repo") &&
    target !== null
  )
    return { createdAt, kind, target };
  throw new HttpError({
    status: 400,
    type: "bad-cursor",
    message:
      "A page starts after { afterAt, afterKind, afterTarget }, all three",
  });
}

/** A JSON answer. */
function json(value: Mute.Val | Mute.Page): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
  });
}

export { routeMutes as route };

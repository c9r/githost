// What a wiki follows of its repository (Wiki.Sync), read from JSON: told by the repository, or
// answered by it when the wiki asks.
import { HttpError } from "@githost/lib/http-error";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Wiki from "./wiki.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

const isVisibility = (v: unknown): v is Repo.Visibility =>
  v === "public" || v === "private" || v === "internal";

const isState = (v: unknown): v is Repo.State =>
  v === "live" || v === "deleted" || v === "deleting";

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** `POST /wiki/sync`'s body, and `GET /wiki/state`'s answer; or 422. */
function parseSync(body: unknown): Wiki.Sync {
  const b = Parse.record(body);
  const {
    parentId,
    version,
    name,
    ownerId,
    tenantId,
    visibility,
    state,
    archived,
    hasWiki,
  } = b;
  if (
    !isId(parentId) ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    typeof name !== "string" ||
    !isId(ownerId) ||
    !isId(tenantId) ||
    !isVisibility(visibility) ||
    !isState(state) ||
    typeof archived !== "boolean" ||
    typeof hasWiki !== "boolean"
  )
    return invalid(
      "a sync is {parentId, version, name, ownerId, tenantId, visibility, state, archived, hasWiki}",
    );
  return {
    parentId,
    version,
    name,
    ownerId,
    tenantId,
    visibility,
    state,
    archived,
    hasWiki,
  };
}

/** `POST /wiki/purge`'s body: the repository's id; or 422. */
function parsePurge(body: unknown): number {
  const { parentId } = Parse.record(body);
  return isId(parentId) ? parentId : invalid("a purge is {parentId}");
}

export { parsePurge, parseSync };

// A site administrator makes the repository a backup is restored into (scripts/backup.ts restore-all):
//
//   POST /api/admin/repos {owner, name} → 201 {name, full_name, id}
//
// On a new instance an administrator owns none of the organizations a backup names, and nobody makes
// a repository in another person's namespace, so the ordinary creates refuse them. This makes it
// under its owner, private and empty; the administrator gets no role on it. The restore that follows
// goes through the export's own door (rest/export-ops.ts) and sets its visibility.
//
// With `wiki: true`, `<repository>.wiki` is made as that repository's wiki: in the repository of that name
// there, which is restored first, and takes its owner and who may see it from it. No such repository:
// 404. The caller says it's a wiki, since the name doesn't: a backup may hold an ordinary repository
// named so before wikis were, and its content mustn't go to the other one's readers. Without it, 422.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the owner on the directory's
// primary (1), as backup.ts restores accounts just before, and RepoService's create (1). For a wiki the last
// two are the repository on the directory's primary and its own object's make.
import {
  accountsByLoginsQuery,
  primary,
  reads,
  repoByNameQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { createRepo } from "@githost/repo/repo-service-client";
import * as WikiClient from "@githost/repo/wiki-client";
import { unknownFields } from "@githost/rest/body";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** The longest login asked for. */
const MAX_LOGIN = 100;

/** A wiki's name ends so, and no repository made now may (repo's validName). */
const WIKI = /\.wiki$/i;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

async function readBody(request: Request): Promise<{
  readonly owner: string;
  readonly name: string;
  readonly wiki: boolean;
}> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return badRequest("body must be a JSON object");
  const body: Readonly<Record<string, unknown>> = { ...v };
  const unknown = unknownFields(body, ["owner", "name", "wiki"]);
  if (unknown !== undefined) return badRequest(unknown);
  const { owner, name, wiki } = body;
  if (typeof owner !== "string" || owner === "" || owner.length > MAX_LOGIN)
    return badRequest("owner must be a person's or an organization's login");
  if (typeof name !== "string") return badRequest("name must be a string");
  if (wiki !== undefined && typeof wiki !== "boolean")
    return badRequest("wiki must be true or false");
  if (wiki === true && !WIKI.test(name))
    return badRequest("a wiki's name is its repository's and .wiki");
  if (wiki !== true && WIKI.test(name))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "names ending .wiki are kept for repositories' wikis",
    });
  return { owner, name, wiki: wiki === true };
}

/**
 * The wiki of `owner`'s repository `parent`, made empty or as it already is. By its name now, never one
 * it had: a wiki tied to the wrong repository would be read by the wrong people.
 */
async function restoredWiki(
  call: AdminCall,
  token: string,
  owner: string,
  parent: string,
): Promise<Response> {
  const [repos] = await primary(reads(call.env.directory), [
    repoByNameQuery(owner, parent),
  ] as const);
  const repo = repos[0];
  if (repo === undefined || repo.redirected === 1)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no repository ${parent} there for this wiki: restore it first`,
    });
  const made = await WikiClient.make(
    { RepoDomain: call.env.RepoDomain, token },
    repo.id,
  );
  return Response.json(
    {
      name: made.name,
      full_name: repo.owner + "/" + made.name,
      id: made.wikiId,
    },
    { status: made.created ? 201 : 200 },
  );
}

/** @route POST /api/admin/repos */
async function postRestoredRepo(call: AdminCall): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const { owner, name, wiki } = await readBody(call.request);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "admin",
      acting: { kind: "for", id: caller.principal.id },
      rid: req.rid,
    },
    req.now,
  );
  if (wiki)
    return await restoredWiki(call, token, owner, name.replace(WIKI, ""));
  const [accounts] = await primary(reads(call.env.directory), [
    accountsByLoginsQuery([owner]),
  ] as const);
  const account = accounts[0];
  if (account === undefined || account.retired_at !== null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such user or organization",
    });
  const made = await createRepo(
    { RepoService: call.env.RepoService, token },
    { owner: { id: account.id }, name, visibility: "private" },
  );
  return Response.json(
    {
      name: made.name,
      full_name: account.login + "/" + made.name,
      id: made.repoId,
    },
    { status: 201 },
  );
}

export { postRestoredRepo };

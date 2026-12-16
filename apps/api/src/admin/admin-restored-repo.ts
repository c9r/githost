// A site administrator makes the repository a backup is restored into (scripts/backup.ts restore-all):
//
//   POST /api/admin/repos {owner, name} → 201 {name, full_name, id}
//
// On a new instance an administrator owns none of the organizations a backup names, and nobody makes
// a repository in another person's namespace, so the ordinary creates refuse them. This makes it
// under its owner, private and empty; the administrator gets no role on it. The restore that follows
// goes through the export's own door (rest/export-ops.ts) and sets its visibility.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the owner on the directory's
// primary (1), as backup.ts restores accounts just before, and RepoService's create (1).
import { accountsByLoginsQuery, primary, reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { createRepo } from "@githost/repo/repo-service-client";
import { unknownFields } from "@githost/rest/body";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** The longest login asked for. */
const MAX_LOGIN = 100;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

async function readBody(
  request: Request,
): Promise<{ readonly owner: string; readonly name: string }> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return badRequest("body must be a JSON object");
  const body: Readonly<Record<string, unknown>> = { ...v };
  const unknown = unknownFields(body, ["owner", "name"]);
  if (unknown !== undefined) return badRequest(unknown);
  const { owner, name } = body;
  if (typeof owner !== "string" || owner === "" || owner.length > MAX_LOGIN)
    return badRequest("owner must be a person's or an organization's login");
  if (typeof name !== "string") return badRequest("name must be a string");
  return { owner, name };
}

/** @route POST /api/admin/repos */
async function postRestoredRepo(call: AdminCall): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const { owner, name } = await readBody(call.request);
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
    {
      RepoService: call.env.RepoService,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: "admin",
          acting: { kind: "for", id: caller.principal.id },
          rid: req.rid,
        },
        req.now,
      ),
    },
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

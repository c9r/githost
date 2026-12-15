// REST v3's Actions secrets and variables (GitHub's actions/secrets and actions/variables), each the
// Repo object's /ci/secrets or /ci/variables on the caller's seal: the Repo decides who may
// (secrets:write for every secret route; variables:read and a role here to read a variable,
// variables:write to change one), checks GitHub's names and caps, and keeps a secret sealed. api adds GitHub's shapes, paging
// and status codes. A secret's value is never answered.
//
// Subrequests: the caller (CALLER_CALLS), the directory's row (1), the Repo (1).
import { iso } from "@githost/github-shapes/time";
import { paging, linkHeader, PagingError } from "@githost/github-shapes/paging";
import { HttpError } from "@githost/lib/http-error";
import {
  deleteSecret,
  deleteVariable,
  getSecret,
  getVariable,
  listSecrets,
  listVariables,
  putSecret,
  secretsKey,
  writeVariable,
} from "@githost/repo/ci-client";
import type * as Ci from "@githost/repo/ci";
import type { Deps } from "@githost/rest/deps";
import { repoByName } from "@githost/directory/read";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** The repository `owner/name`, or 404. */
async function repoIdOf(
  deps: Deps,
  owner: string,
  name: string,
): Promise<number> {
  const repo = await repoByName(deps.directory, owner, name);
  return repo?.id ?? notFound();
}

/** GitHub's `page` and `per_page` (422 when malformed), as the Repo's limit and offset. */
function pageOf(call: RestCall): { page: number; perPage: number } {
  try {
    return paging(call.url);
  } catch (e) {
    if (e instanceof PagingError)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: e.message,
      });
    throw e;
  }
}

/**
 * The deps of a route for signed-in callers: 401 for a stranger, before the repository is looked up,
 * so it says nothing of a private one.
 */
async function signedIn(
  call: RestCall,
  meter: Parameters<typeof depsOf>[1] = WRITE_METER,
): Promise<Deps> {
  const deps = await depsOf(call, meter);
  if (deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return deps;
}

const secretShape = (s: Ci.SecretVal) => ({
  name: s.name,
  created_at: iso(s.createdAt),
  updated_at: iso(s.updatedAt),
});

const variableShape = (v: Ci.VariableVal) => ({
  name: v.name,
  value: v.value,
  created_at: iso(v.createdAt),
  updated_at: iso(v.updatedAt),
});

/** A page's answer with GitHub's Link header. */
function paged(
  deps: Deps,
  call: RestCall,
  p: { page: number; perPage: number },
  total: number,
  body: unknown,
): Response {
  const link = linkHeader(call.url, deps.origin, p, false, total);
  return json(body, 200, link === undefined ? {} : { Link: link });
}

/** @route GET /api/v3/repos/:owner/:repo/actions/secrets */
async function getSecrets(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await signedIn(call);
  const p = pageOf(call);
  const id = await repoIdOf(deps, owner, name);
  const r = await listSecrets(
    deps.collab,
    id,
    p.perPage,
    (p.page - 1) * p.perPage,
  );
  return paged(deps, call, p, r.totalCount, {
    total_count: r.totalCount,
    secrets: r.secrets.map(secretShape),
  });
}

/** @route GET /api/v3/repos/:owner/:repo/actions/secrets/public-key */
async function getSecretsKey(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await signedIn(call);
  const k = await secretsKey(deps.collab, await repoIdOf(deps, owner, name));
  return json({ key_id: k.keyId, key: k.key });
}

/** @route GET /api/v3/repos/:owner/:repo/actions/secrets/:secret_name */
async function getOneSecret(
  call: RestCall,
  owner: string,
  name: string,
  secret: string,
): Promise<Response> {
  const deps = await signedIn(call);
  return json(
    secretShape(
      await getSecret(deps.collab, await repoIdOf(deps, owner, name), secret),
    ),
  );
}

/** @route PUT /api/v3/repos/:owner/:repo/actions/secrets/:secret_name */
async function putOneSecret(
  call: RestCall,
  owner: string,
  name: string,
  secret: string,
): Promise<Response> {
  const deps = await signedIn(call);
  const body = await bodyOf(call.request);
  const made = await putSecret(
    deps.collab,
    await repoIdOf(deps, owner, name),
    secret,
    body,
  );
  return made ? json({}, 201) : new Response(null, { status: 204 });
}

/** @route DELETE /api/v3/repos/:owner/:repo/actions/secrets/:secret_name */
async function deleteOneSecret(
  call: RestCall,
  owner: string,
  name: string,
  secret: string,
): Promise<Response> {
  const deps = await signedIn(call);
  await deleteSecret(deps.collab, await repoIdOf(deps, owner, name), secret);
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/actions/variables */
async function getVariables(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await signedIn(call, READ_METER);
  const p = pageOf(call);
  const id = await repoIdOf(deps, owner, name);
  const r = await listVariables(
    deps.collab,
    id,
    p.perPage,
    (p.page - 1) * p.perPage,
  );
  return paged(deps, call, p, r.totalCount, {
    total_count: r.totalCount,
    variables: r.variables.map(variableShape),
  });
}

/** @route POST /api/v3/repos/:owner/:repo/actions/variables */
async function postVariable(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await signedIn(call);
  const body = await bodyOf(call.request);
  await writeVariable(
    deps.collab,
    await repoIdOf(deps, owner, name),
    undefined,
    body,
  );
  return json({}, 201);
}

/** @route GET /api/v3/repos/:owner/:repo/actions/variables/:name */
async function getOneVariable(
  call: RestCall,
  owner: string,
  name: string,
  variable: string,
): Promise<Response> {
  const deps = await signedIn(call, READ_METER);
  return json(
    variableShape(
      await getVariable(
        deps.collab,
        await repoIdOf(deps, owner, name),
        variable,
      ),
    ),
  );
}

/** @route PATCH /api/v3/repos/:owner/:repo/actions/variables/:name */
async function patchVariable(
  call: RestCall,
  owner: string,
  name: string,
  variable: string,
): Promise<Response> {
  const deps = await signedIn(call);
  const body = await bodyOf(call.request);
  await writeVariable(
    deps.collab,
    await repoIdOf(deps, owner, name),
    variable,
    body,
  );
  return new Response(null, { status: 204 });
}

/** @route DELETE /api/v3/repos/:owner/:repo/actions/variables/:name */
async function deleteOneVariable(
  call: RestCall,
  owner: string,
  name: string,
  variable: string,
): Promise<Response> {
  const deps = await signedIn(call);
  await deleteVariable(
    deps.collab,
    await repoIdOf(deps, owner, name),
    variable,
  );
  return new Response(null, { status: 204 });
}

export {
  deleteOneSecret,
  deleteOneVariable,
  getOneSecret,
  getOneVariable,
  getSecrets,
  getSecretsKey,
  getVariables,
  patchVariable,
  postVariable,
  putOneSecret,
};

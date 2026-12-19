// A site administrator restores a repository's direct grant from a backup (the gateway's
// `PUT /api/admin/repos/:r/grants/:login`; scripts/backup.ts's regrant; program tests/parity/engine.ts
// E-9..E-12):
//
//   PUT /api/admin/repos/<owner%2Fname>/grants/<login> {role, refs?, paths?}
//     → 200 {name, role, permission, refs, paths, restore: true}
//   PUT … {role: null}: an agent the backup says was shut out is again → 200 {name, role: null, restore: true}
//   PUT … {role, giverRoot: "owner/name"}: an agent's grant an agent of its own tree gave, so it still
//     counts as its maker in a required review (access.giver_root); 422 for a giver that isn't the
//     agent or an agent above it, since the agent would then count as someone it isn't
//
// The grant is written as the backup holds it, with no invitation: a person restored to a
// repository they were a collaborator of, or another owner's agent, gets the grant back at once.
// That is the whole difference from a repository admin's own PUT, so only a site administrator
// may ask (siteAdmin: a person on their own full credential whom auth says is one), and only api's
// S(api, admin) opens the Tenant's restore route.
//
// Checked as main checked, in an order that refuses before any read it needn't make: the caller
// (401, 403), the repository's name (404), the body (400: role, ref patterns, paths), then the
// repository and the grantee from the directory's primary, as backup.ts restores accounts just
// before (404 for no such repository; 404 "no such user or agent" for none, an organization or a
// retired account). An agent is named `owner/name`.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the directory's primary twice
// (the repository and grantee; then its Tenant), the Tenant's restore (1). The Tenant reads an
// agent's home from the directory itself when it doesn't know it.
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  inOwnTreeQuery,
  primary,
  reads,
  repoByNameQuery,
  repoTenantQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { parsePaths } from "@githost/repo/paths";
import { normalizePattern, validPattern } from "@githost/repo/patterns";
import * as TenantClient from "@githost/repo/tenant";
import { unknownFields } from "@githost/rest/body";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

type Role = TenantClient.Reach.Role;

/** The longest login asked for (the gateway's), an agent's `owner/name` included. */
const MAX_LOGIN = 201;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const unprocessable = (message: string): never => {
  throw new HttpError({ status: 422, type: "contract", message });
};

const notFound = (message: string): never => {
  throw new HttpError({ status: 404, type: "not-found", message });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Old role names (`reader`, `writer`) and the five roles, as main's parseRole took them. */
function roleOf(v: unknown): Role {
  if (v === "reader") return "read";
  if (v === "writer") return "write";
  return TenantClient.Reach.isRole(v)
    ? v
    : badRequest(
        "role must be one of read, triage, write, maintain, admin (or reader, writer)",
      );
}

/** Today's roles as the old `/api/*` fields show them (main's legacyRole). */
function legacyRole(r: Role): "reader" | "writer" | "admin" {
  if (r === "admin") return "admin";
  return r === "read" || r === "triage" ? "reader" : "writer";
}

/** Ref patterns, normalized; null (every ref) when absent; 400 when malformed. */
function refsOf(v: unknown): readonly string[] | null {
  if (v === undefined || v === null) return null;
  return Array.isArray(v) && v.length > 0 && v.every(validPattern)
    ? v.map(normalizePattern)
    : badRequest("refs must be a non-empty list of ref patterns, or null");
}

/** Folders and files, normalized; null (every path) when absent; 400 when malformed. */
function pathsOf(v: unknown): readonly string[] | null {
  if (v === undefined || v === null) return null;
  const p = parsePaths(v, "paths");
  return typeof p === "string" ? badRequest(p) : p;
}

/** A restored grant as asked, its giver still a login. */
type AskedGrant =
  | (TenantClient.Reach.GrantPut & { readonly giverRoot: string | null })
  | { readonly role: null };

/** The giver's login, `owner/name`, or null for a person; 400 for anything else. */
function giverLoginOf(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return typeof v === "string" &&
    v.length > 0 &&
    v.length <= MAX_LOGIN &&
    repoNameOf(v) !== undefined
    ? v
    : badRequest("giverRoot must be an agent's owner/name, or null");
}

async function readGrant(request: Request): Promise<AskedGrant> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(v)) return badRequest("body must be a JSON object");
  const unknown = unknownFields(v, ["role", "refs", "paths", "giverRoot"]);
  if (unknown !== undefined) return badRequest(unknown);
  if (v["role"] === null) {
    if (
      v["refs"] !== undefined ||
      v["paths"] !== undefined ||
      v["giverRoot"] !== undefined
    )
      return badRequest(
        "role null shuts an agent out: it takes no refs, paths or giverRoot",
      );
    return { role: null };
  }
  return {
    role: roleOf(v["role"]),
    refs: refsOf(v["refs"]),
    paths: pathsOf(v["paths"]),
    giverRoot: giverLoginOf(v["giverRoot"]),
  };
}

/** `owner/name`, or undefined when it isn't one. */
function repoNameOf(
  full: string,
): { readonly owner: string; readonly name: string } | undefined {
  const slash = full.indexOf("/");
  if (
    slash <= 0 ||
    slash !== full.lastIndexOf("/") ||
    slash === full.length - 1
  )
    return undefined;
  return { owner: full.slice(0, slash), name: full.slice(slash + 1) };
}

/**
 * @route PUT /api/admin/repos/:repo/grants/:login
 */
async function putRestoredGrant(
  call: AdminCall,
  full: string,
  login: string,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const named = repoNameOf(full);
  if (named === undefined) return notFound("Not Found");
  const grant = await readGrant(call.request);
  if (login === "" || login.length > MAX_LOGIN)
    return notFound("no such user or agent");

  const directory = reads(call.env.directory);
  const isAgent = login.includes("/");
  const giverLogin = grant.role === null ? null : grant.giverRoot;
  if (giverLogin !== null && !isAgent)
    return unprocessable("only an agent's grant has an agent as its giver");
  const [repos, accounts, agents] = await primary(directory, [
    repoByNameQuery(named.owner, named.name),
    accountsByLoginsQuery(isAgent ? [] : [login]),
    agentsByLoginsQuery(
      isAgent ? (giverLogin !== null ? [login, giverLogin] : [login]) : [],
    ),
  ] as const);
  const repo = repos[0];
  if (repo === undefined) return notFound("Not Found");
  const person = accounts[0];
  const agent = agents.find(
    (g) => g.asked.toLowerCase() === login.toLowerCase(),
  );
  const giver =
    giverLogin === null
      ? undefined
      : agents.find((g) => g.asked.toLowerCase() === giverLogin.toLowerCase());
  if (giverLogin !== null && giver === undefined)
    return unprocessable("giverRoot names no agent here");
  const grantee =
    person !== undefined
      ? person.type === "Organization" || person.retired_at !== null
        ? undefined
        : { id: person.id, login: person.login }
      : agent !== undefined
        ? { id: agent.id, login: agent.owner + "/" + agent.name }
        : undefined;
  if (grantee === undefined) return notFound("no such user or agent");
  if (grant.role === null && !isAgent)
    return badRequest("only an agent is shut out: role can't be null");

  const [tenants, inTree] = await primary(directory, [
    repoTenantQuery(repo.id),
    inOwnTreeQuery(giver === undefined ? [] : [[grantee.id, giver.id]]),
  ] as const);
  if (giver !== undefined && inTree.length === 0)
    return unprocessable(
      "giverRoot must be the agent or an agent above it, by who made each",
    );
  await TenantClient.restoreAccess(
    {
      TenantDomain: call.env.TenantDomain,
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
    { tenantId: tenants[0]?.tenant ?? repo.owner_id },
    repo.id,
    grantee.id,
    grant.role === null
      ? grant
      : {
          role: grant.role,
          refs: grant.refs,
          paths: grant.paths,
          ...(giver !== undefined ? { giverRoot: giver.id } : {}),
        },
  );
  if (grant.role === null)
    return Response.json({ name: grantee.login, role: null, restore: true });
  return Response.json({
    name: grantee.login,
    role: legacyRole(grant.role),
    permission: grant.role,
    refs: grant.refs,
    paths: grant.paths,
    restore: true,
  });
}

export { putRestoredGrant };

// A repository's export (docs/selfhost/backup.md; design/export-restore.md), at main's paths so
// scripts/backup.ts calls the system as it called main. Each route is the caller (CALLER_CALLS)
// and one RepoService call on S(api, export) acting on the caller's seal
// (@githost/repo/export-client); RepoService and the Repo object do the rest, and an object's
// bytes stream through without api holding them. The repository's admins only (B-1).
//
//   POST   /api/repos/:r/export                              → 201 manifest
//   GET    /api/repos/:r/export/:id                          → manifest
//   GET    /api/repos/:r/export/:id/tables/:table?after=n    → {columns, rows, next}
//   GET    /api/repos/:r/export/:id/keys/:part?after=        → the keys, their givings or their use, by login
//   GET    /api/repos/:r/export/:id/objects?prefix=i&cursor= → {objects: [{path, size}], cursor}
//   GET    /api/repos/:r/export/:id/object?path=             → the bytes
//   GET    /api/repos/:r/export/:id/collaborators?after=n    → {collaborators, unnamed, next}
//   GET    /api/repos/:r/export/:id/teams?after=n            → {teams, next}
//   GET    /api/repos/:r/export/:id/shut-out?after=n         → {agents, unnamed, next}
//   DELETE /api/repos/:r/export/:id                          → 204
//
// Each JSON answer carries `Content-Digest: sha-256=:…:` (RFC 9530) and `Cache-Control: no-transform`,
// so the edge sends the very bytes digested. backup.ts checks it before it parses a page and fetches
// again once on a mismatch: what a backup stores rests on what arrived, not on every hop between
// (r112's commit_pushes page arrived its full length and not JSON, 2026-12-17).
// An object's bytes stream through unbuffered, as before.
//
// The last three reads are the owner's Tenant's, not the snapshot's: who has access lives there, so
// they answer it as it stands now (grantsPage), and a restore gives it back by login and slug.
//
// A restore into an empty repository, the same way (restoreRoute):
//
//   POST   /api/repos/:r/restore {manifest}                          → 201 {id}
//   POST   /api/repos/:r/restore/:id/tables/:table {columns, rows}   → {staged}
//   PUT    /api/repos/:r/restore/:id/object?path=                    → {path, size}
//   POST   /api/repos/:r/restore/:id/uploads?path=                   → 201 {upload, partSize}
//   PUT    /api/repos/:r/restore/:id/uploads/:u/parts/:n?path=       → {partNumber, etag}
//   POST   /api/repos/:r/restore/:id/uploads/:u/complete?path=       → {path, size}
//   POST   /api/repos/:r/restore/:id/keys/:part {rows}             → {restored, skipped, dropped}
//   POST   /api/repos/:r/restore/:id/commit                          → {rows}
//   DELETE /api/repos/:r/restore/:id                                 → 204
//
// `:r` is `owner%2Fname`, as backup.ts names it, or `:owner/:repo`. A site administrator goes on
// S(api, admin) instead (access, below): the operator's whole-instance backup. So does the
// instance's scheduled backup, acting for its administrator (admin/instance-export.ts), on the
// export routes alone: never a restore.
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import {
  batch,
  inOwnTreeQuery,
  namedByIds,
  reads,
  repoByName,
} from "@githost/directory/read";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import * as ExportClient from "@githost/repo/export-client";
import * as TenantClient from "@githost/repo/tenant";
import { recordBackupExport } from "../admin/export-token.ts";
import { isRestoreCaller } from "../admin/instance-restore.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import { isSiteAdmin } from "./org-people-ops.ts";
import { json } from "./rest-http.ts";
import {
  callerOf,
  READ_METER,
  WRITE_METER,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

/** Grants on a page: the most the Tenant gives at once. */
const GRANTS_PAGE = 100;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const notAllowed = (): HttpError =>
  new HttpError({ status: 405, type: "method", message: "Method Not Allowed" });

/**
 * The caller's access to RepoService's export: 401 for a stranger. A start or an end is a write.
 * A site administrator (auth's word, asked for a person on their own full credential: 1 call)
 * exports and restores any repository on S(api, admin), as main's administrator did: the operator's
 * backup (`pnpm backup backup`). A site administrator holds no role on a repository they aren't
 * in, and this door opens export and restore only. Anyone else goes on their own seal, and the
 * Repo asks for the repository's admins (members:admin).
 */
async function access(call: RestCall): Promise<ExportClient.ExportAccess> {
  return (await accessOf(call)).access;
}

/** access(), and the caller it was made for: a backup token's export is recorded once it starts. */
async function accessOf(call: RestCall): Promise<{
  readonly access: ExportClient.ExportAccess;
  readonly caller: RestCaller;
}> {
  const caller = await callerOf(
    call,
    call.request.method === "GET" ? READ_METER : WRITE_METER,
  );
  return {
    access: {
      RepoService: call.env.RepoService,
      token: await claimFor(call, caller, "export"),
    },
    caller,
  };
}

/** access()'s token: S(api, admin) for a site administrator, else S(api, `purpose`) on the caller's seal. */
async function claimFor(
  call: RestCall,
  caller: RestCaller,
  purpose: "export" | "reach",
): Promise<string> {
  // The scheduled backup (admin/instance-export.ts): as its site administrator, confirmed already.
  if (caller.instanceExport !== undefined)
    return await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "admin",
        acting: { kind: "for", id: caller.instanceExport.adminId },
        rid: caller.rid,
      },
      caller.now,
    );
  const p = caller.principal;
  if (caller.seal === undefined || p === undefined)
    throw new HttpError({
      status: 401,
      type: "requires_authentication",
      message: "Requires authentication",
    });
  const admin = await isSiteAdmin(call, caller, p);
  return await serviceClaim(
    call.env.SERVICE_KEYS,
    admin
      ? {
          callee: "repo",
          purpose: "admin",
          acting: { kind: "for", id: p.id },
          rid: caller.rid,
        }
      : {
          callee: "repo",
          purpose,
          acting: { kind: "on", seal: caller.seal },
          rid: caller.rid,
        },
    caller.now,
  );
}

/**
 * A page of who has access, for a restore to give back: the direct grants by login, or the teams' by
 * slug, with the roles and limits as they're written; or the agents shut out, by login, so a restore
 * doesn't let them back in through the agent that made them. A retired account's grant is left out, since
 * it can't be given back. One the directory has no name for is in `unnamed`, so a backup can say what it
 * lacks. The repository (1), its owner's Tenant (1), the grantees' names (1).
 */
async function grantsPage(
  call: RestCall,
  owner: string,
  name: string,
  what: "collaborators" | "teams" | "shut-out",
): Promise<Response> {
  const after = Number(call.url.searchParams.get("after") ?? "0");
  if (!Number.isSafeInteger(after) || after < 0)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "after must be a whole number: the last page's next",
    });
  const tenant = {
    TenantDomain: call.env.TenantDomain,
    token: await claimFor(
      call,
      await callerOf(
        call,
        call.request.method === "GET" ? READ_METER : WRITE_METER,
      ),
      "reach",
    ),
  };
  const directory = reads(call.env.directory);
  const repo = await repoByName(directory, owner, name);
  if (repo === undefined) throw notFound();
  const ref = { tenantId: repo.ownerId };
  if (what === "teams") {
    const page = await TenantClient.repoTeams(tenant, ref, repo.id, {
      after,
      limit: GRANTS_PAGE,
    });
    return json({
      teams: page.teams.map((t) => ({ slug: t.slug, role: t.role })),
      next: page.next,
    });
  }
  if (what === "shut-out") {
    const page = await TenantClient.shutOut(tenant, ref, repo.id, {
      after,
      limit: GRANTS_PAGE,
    });
    const named = await namedByIds(directory, page.accountIds);
    const agents: string[] = [];
    const unnamed: number[] = [];
    for (const id of page.accountIds) {
      const who = named.agents.get(id);
      if (who === undefined) unnamed.push(id);
      else if (who.retiredAt === undefined) agents.push(who.login);
    }
    return json({ agents, unnamed, next: page.next });
  }
  const page = await TenantClient.grants(tenant, ref, repo.id, {
    after,
    limit: GRANTS_PAGE,
  });
  // Who gave each agent's row, where an agent of its own tree did (access.giver_root): only those
  // matter to a required review, and a restore takes no other.
  const given = page.grants.flatMap((g): [number, number][] =>
    g.giverRoot === null ? [] : [[g.accountId, g.giverRoot]],
  );
  const [named, [ownTree]] = await Promise.all([
    namedByIds(directory, [
      ...page.grants.map((g) => g.accountId),
      ...given.map(([, root]) => root),
    ]),
    given.length === 0
      ? Promise.resolve([[]] as const)
      : batch(directory, [inOwnTreeQuery(given)] as const),
  ]);
  const own = new Set(
    ownTree.map((t) => `${String(t.agent)}:${String(t.root)}`),
  );
  const collaborators: (TenantClient.Reach.GrantPut & {
    readonly login: string;
    readonly giverRoot: string | null;
  })[] = [];
  const unnamed: number[] = [];
  for (const { accountId, role, refs, paths, giverRoot } of page.grants) {
    const who = named.accounts.get(accountId) ?? named.agents.get(accountId);
    const fromOwnTree =
      giverRoot !== null &&
      own.has(`${String(accountId)}:${String(giverRoot)}`);
    const root = fromOwnTree ? named.agents.get(giverRoot) : undefined;
    // One whose giver has no name can't be given back as it was, and given as a person's it would
    // count as itself: left out, and said, as one with no name of its own is. A retired giver keeps its
    // name, and the restore refuses that grant (none is restored), so it's listed there, not widened.
    if (who === undefined || (fromOwnTree && root === undefined))
      unnamed.push(accountId);
    else if (who.retiredAt === undefined)
      collaborators.push({
        login: who.login,
        role,
        refs,
        paths,
        giverRoot: root?.login ?? null,
      });
  }
  return json({ collaborators, unnamed, next: page.next });
}

/** `res` with its RFC 9530 `Content-Digest`, if it's JSON: its body is a page api built whole. */
async function digested(res: Response): Promise<Response> {
  if (
    res.body === null ||
    !(res.headers.get("Content-Type") ?? "").startsWith("application/json")
  )
    return res;
  const bytes = await res.arrayBuffer();
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const headers = new Headers(res.headers);
  // RFC 9530 digests the content as sent, after any content coding: so the edge mustn't recode it.
  const cc = headers.get("Cache-Control");
  headers.set(
    "Cache-Control",
    cc === null ? "no-transform" : cc + ", no-transform",
  );
  headers.set(
    "Content-Digest",
    "sha-256=:" + btoa(String.fromCharCode(...sum)) + ":",
  );
  return new Response(bytes, { status: res.status, headers });
}

/** `rest`: the segments after `export`. */
async function exportRoute(
  call: RestCall,
  owner: string,
  name: string,
  rest: readonly string[],
): Promise<Response> {
  return digested(await answerExport(call, owner, name, rest));
}

async function answerExport(
  call: RestCall,
  owner: string,
  name: string,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const query = call.url.searchParams;
  const [id, what, table] = rest;
  if (id === undefined) {
    if (method !== "POST") throw notAllowed();
    const { access: started, caller } = await accessOf(call);
    const manifest = await ExportClient.start(started, owner, name);
    // A backup token's export (program#375), in its administrator's audit log through that token (1).
    const backup = caller.instanceExport;
    if (backup?.token !== undefined)
      await recordBackupExport(
        call.env,
        { adminId: backup.adminId, token: backup.token },
        { repository: manifest.repo.id },
        caller,
      );
    return json(manifest, 201);
  }
  if (what === undefined) {
    if (method === "GET")
      return json(
        await ExportClient.manifest(await access(call), owner, name, id),
      );
    if (method === "DELETE") {
      await ExportClient.drop(await access(call), owner, name, id);
      return new Response(null, { status: 204 });
    }
    throw notAllowed();
  }
  if (method !== "GET") throw notAllowed();
  if (what === "tables" && table !== undefined && rest.length === 3)
    return json(
      await ExportClient.page(
        await access(call),
        owner,
        name,
        id,
        table,
        query.get("after") ?? "0",
      ),
    );
  if (what === "keys" && table !== undefined && rest.length === 3)
    return json(
      await ExportClient.keys(
        await access(call),
        owner,
        name,
        id,
        table,
        query.get("after"),
      ),
    );
  if (rest.length !== 2) throw notFound();
  if (what === "collaborators" || what === "teams" || what === "shut-out")
    return await grantsPage(call, owner, name, what);
  if (what === "objects")
    return json(
      await ExportClient.objects(
        await access(call),
        owner,
        name,
        id,
        query.get("prefix") ?? "0",
        query.get("cursor") ?? "",
      ),
    );
  if (what === "object") {
    const res = await ExportClient.object(
      await access(call),
      owner,
      name,
      id,
      query.get("path") ?? "",
    );
    return new Response(res.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": res.headers.get("Content-Length") ?? "",
      },
    });
  }
  throw notFound();
}

/**
 * A restore's access to RepoService: only the instance's restore (admin/instance-restore.ts), on
 * S(api, instance-restore), which repo's restore routes take and nothing else does. A person's own
 * token, a site administrator's included, is refused: a restore never runs from outside the instance.
 * Making a restored repository public again (`publish`) is the administrator's, on access().
 */
async function restoreAccess(
  call: RestCall,
): Promise<ExportClient.ExportAccess> {
  const caller = await callerOf(call, WRITE_METER);
  const p = caller.principal;
  if (p === undefined || !isRestoreCaller(caller))
    throw new HttpError({
      status: 403,
      type: "restore-only",
      message:
        "Only the instance's own restore writes a backup into a repository: POST /api/admin/restore",
    });
  return {
    RepoService: call.env.RepoService,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: INSTANCE_RESTORE,
        acting: { kind: "for", id: p.id },
        rid: caller.rid,
      },
      caller.now,
    ),
  };
}

/**
 * `rest`: the segments after `restore`. Carried to RepoService as it came, the body streamed with
 * its length (an object's bytes don't stop here); RepoService checks each route's shape and bound.
 */
async function restoreRoute(
  call: RestCall,
  owner: string,
  name: string,
  rest: readonly string[],
): Promise<Response> {
  const res = await ExportClient.restore(
    rest[0] === "publish" ? await access(call) : await restoreAccess(call),
    owner,
    name,
    rest,
    call.url.search,
    {
      method: call.request.method,
      body: call.request.body,
      length: call.request.headers.get("Content-Length"),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  if (res.status === 204) return new Response(null, { status: 204 });
  return json(await res.json(), res.status);
}

export { digested, exportRoute, restoreRoute };

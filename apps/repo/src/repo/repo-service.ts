// The repo aspect's service route (RepoService, no Domain entered until the repository exists):
// `POST /repos`, a new repository. A create spans D1 and the Repo DO, so the directory row says how
// far it got (packages/directory repos.ts): the claim makes it `pending`, invisible to reads, and
// settling makes it `ready` once the DO is constructed. The payer's slot is reserved between the
// two and settled by construction's own queued message (packs/settle), so neither the count nor the
// row is lost if this request dies: the reservation expires, and the sweep finishes the row.
//
// Bound: 4 subrequests (D1 claim, Tenant reserve, RepoDomain construct, D1 settle). A refusal makes
// fewer: a taken name reads what holds it (2); a refused reservation releases the claim (3).
import {
  getAuthClaims,
  importIssuerKeys,
  type OpenedClaims,
  requireService,
} from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, type Routing } from "@githost/lib/routing";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import { Conflict, reads, type Writer } from "@githost/directory/d1";
import {
  claimRepo,
  releaseRepo,
  settleRepo,
  takenRepo,
} from "@githost/directory/repos";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type { Env } from "../cloudflare.ts";
import { routeReleasesService } from "../releases/releases-service.ts";
import { storageKey } from "../git/git-fetch.ts";
import { mintRepoSeal } from "./mint.ts";
import { parseCreate } from "./repo-messages.ts";
import { validName } from "./repo-ops.ts";
import type * as Repo from "./repo.ts";
import type * as Tenant from "./tenant-port.ts";

/** A front creating for its caller, on the caller's seal: under the caller's own account. */
const CREATE = { iss: ["api", "mcp", "web"], purpose: "create" } as const;
/** The acceptance battery's administrator, through api: under any owner (the built-in org, id 1). */
const ACCEPTANCE = { iss: ["api"], purpose: "acceptance" } as const;

/** `POST /repos`'s body (parseCreate reads it). */
interface CreateBody {
  readonly owner: { readonly id: number };
  readonly name: string;
  readonly visibility?: Repo.Visibility | undefined;
  readonly description?: string | null | undefined;
}

/** What a create answers: 201. */
interface Created {
  readonly repoId: number;
  readonly name: string;
  readonly owner: { readonly id: number };
}

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** `/repos` in repo's service scope; `/repos/:repoId/releases/…` is the releases aspect's. */
async function routeReposService(
  routing: Routing<Env>,
  tenant: Tenant.Port,
): Promise<Response> {
  if (!isPathEnd(routing.path)) return await routeReleasesService(routing);
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  return await postRepos(routing, tenant);
}

/**
 * Who creates under `ownerId`: undefined for the acceptance administrator (anyone) and for a caller
 * under its own account; otherwise the caller, whom the owner's Tenant checks as it reserves the
 * slot (an org's member creating in it), in the same call.
 */
function creatorOf(
  opened: OpenedClaims | undefined,
  ownerId: number,
): number | undefined {
  if (
    opened?.claims.kind === "service" &&
    opened.claims.purpose === ACCEPTANCE.purpose
  ) {
    requireService(opened, ACCEPTANCE);
    return undefined;
  }
  const claims = requireService(opened, CREATE);
  const acting = claims.acting;
  if (
    acting.kind !== "on" ||
    (acting.claims.kind !== "user" && acting.claims.kind !== "agent")
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A repository is created by a person or an agent",
    });
  return acting.claims.id === ownerId ? undefined : acting.claims.id;
}

async function postRepos(
  routing: Routing<Env>,
  tenant: Tenant.Port,
): Promise<Response> {
  const { env, request } = routing;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  const body: unknown = await readJson(request);
  const create = parseCreate(body);
  const creator = creatorOf(opened, create.ownerId);
  if (!validName(create.name))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "name: a repository's name is 1 to 100 letters, digits, '.', '-' or '_'",
    });

  const r = reads(env.directory);
  const w: Writer = { reads: r, expected: DIRECTORY_MIGRATIONS.length };
  let claimed: Awaited<ReturnType<typeof claimRepo>>;
  try {
    claimed = await claimRepo(w, {
      ownerId: create.ownerId,
      name: create.name,
    });
  } catch (error) {
    if (!(error instanceof Conflict)) throw error;
    return await nameTaken(r, create.ownerId, create.name);
  }
  if ("error" in claimed)
    throw claimed.error === "no owner"
      ? new HttpError({
          status: 404,
          type: "not-found",
          message: "No such owner",
        })
      : new HttpError({
          status: 403,
          type: "over-limit",
          message: "The owner has as many repositories as its plan allows",
        });

  const { id: repoId, tenant: tenantId } = claimed;
  let reserved: Tenant.Reserved;
  try {
    reserved = await tenant.reserve(tenantId, {
      repoId,
      bytes: 0,
      use: "push",
      repo: true,
      creator,
    });
  } catch (error) {
    await releaseRepo(w, repoId);
    throw error;
  }
  if (!reserved.ok) {
    await releaseRepo(w, repoId);
    throw new HttpError({
      status: 403,
      type: "over-limit",
      message: reserved.message,
    });
  }

  // From here the claim stands: a construct that fails leaves the row pending for the sweep, and
  // the reservation expires by itself.
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "construct", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const made = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo/",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        repoId,
        ownerId: create.ownerId,
        tenantId,
        name: create.name,
        visibility: create.visibility,
        description: create.description,
        reservationId: reserved.reservationId,
      }),
    },
  );
  if (!made.ok) throw await fromHttpErrorResponse(made);
  await settleRepo(w, repoId);
  const created: Created = {
    repoId,
    name: create.name,
    owner: { id: create.ownerId },
  };
  return json(created, 201);
}

/**
 * The claim found the name taken: 409 with when it can be restored if a deleted repository holds
 * it, else 422 as GitHub answers. One subrequest.
 */
async function nameTaken(
  r: ReturnType<typeof reads>,
  ownerId: number,
  name: string,
): Promise<Response> {
  const taken = await takenRepo(r, ownerId, name);
  if (taken?.state === "deleted")
    return json(
      {
        type: "restorable",
        message:
          "A deleted repository holds this name: restore or purge it first",
        restorable_until: new Date(taken.at + RESTORE_WINDOW_MS).toISOString(),
      },
      409,
    );
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "name already exists on this account",
  });
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

export type { Created, CreateBody };
export { routeReposService };

// The forks aspect's service route (RepoService): `POST /forks`, a new repository forked from
// another (forks.md, "Creation"). It is a create (repo-service.ts) with the parent between the
// claim and the construction: the parent snapshots on the caller's own seal, so the parent's can()
// decides whether the caller may read it, and the network's ledger records the borrow before the
// fork lists the packs, so no purge deletes a pack the fork lists.
//
// Bound: 6 subrequests (D1 claim, Tenant reserve, the parent's snapshot, the ledger's borrow, the
// fork's construct, D1 settle). A refusal makes fewer: a refused snapshot releases the claim (4).
import { actOfMaker } from "../repo/can.ts";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, type Routing } from "@githost/lib/routing";
import type { Writer } from "@githost/directory/write";
import { releaseRepo, settleRepo } from "@githost/directory/repos";
import type { Env } from "../cloudflare.ts";
import { storageKey } from "../git/git-fetch.ts";
import { validName } from "../repo/repo-ops.ts";
import {
  claimAndReserve,
  constructRepo,
  readJson,
} from "../repo/repo-service.ts";
import type * as Tenant from "../repo/tenant-port.ts";
import type * as Forks from "./forks.ts";
import type * as ForksPort from "./forks-port.ts";
import { makingUnder, requireCreateRepository } from "../repo/creator.ts";

const CREATE = { iss: ["api", "mcp", "web"], purpose: "create" } as const;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const idOf = (v: unknown): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, "id") : undefined;

/** `POST /forks`'s body as read, its defaults filled in. */
interface ForkRequest {
  readonly parent: { readonly id: number };
  readonly owner: { readonly id: number };
  readonly name: string;
  readonly defaultBranchOnly: boolean;
}

/** `POST /forks`'s body (Forks.CreateBody), or 400. The fork's visibility is its parent's. */
function parseFork(body: unknown): ForkRequest {
  if (typeof body !== "object" || body === null)
    return contract("Body must be an object");
  const b = body as Record<string, unknown>;
  const parent = idOf(b["parent"]);
  const owner = idOf(b["owner"]);
  if (!isId(parent)) return contract("parent must be {id}");
  if (!isId(owner)) return contract("owner must be {id}");
  if (typeof b["name"] !== "string") return contract("name must be a string");
  const only = b["defaultBranchOnly"] ?? false;
  if (typeof only !== "boolean")
    return contract("defaultBranchOnly must be a boolean");
  return {
    parent: { id: parent },
    owner: { id: owner },
    name: b["name"],
    defaultBranchOnly: only,
  };
}

/** The caller's bearer token, which the parent's snapshot is asked with. */
function bearerOf(request: Request): string {
  const h = request.headers.get("Authorization");
  return h?.startsWith("Bearer ") === true ? h.slice("Bearer ".length) : "";
}

/** The ports the fork's create reaches beside its own bindings. */
interface ForksServicePorts {
  readonly tenant: Tenant.Port;
  readonly forks: ForksPort.Port;
}

async function postForks(
  routing: Routing<Env>,
  ports: ForksServicePorts,
): Promise<Response> {
  const { env, request } = routing;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  const claims = requireService(opened, CREATE);
  const acting = claims.acting;
  if (
    acting.kind !== "on" ||
    (acting.claims.kind !== "user" && acting.claims.kind !== "agent")
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A repository is forked by a person or an agent",
    });
  // A fork is a new repository: main's rule for fine-grained tokens holds (repo/creator.ts).
  requireCreateRepository(acting.claims.token);
  const fork = parseFork(await readJson(request));
  if (!validName(fork.name))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "name: a repository's name is 1 to 100 letters, digits, '.', '-' or '_'",
    });

  const making = makingUnder(acting.claims, fork.owner.id);
  const claim = await claimAndReserve(env, ports.tenant, {
    ownerId: fork.owner.id,
    name: fork.name,
    making,
  });
  if (claim instanceof Response) return claim;
  const { repoId, tenantId, reservationId } = claim;
  const w: Writer = claim.writer;

  // The parent, on the caller's own seal: a refusal (can't read it, not live) gives the name back
  // at once; the reservation expires by itself. The fork takes the parent's visibility.
  const answered = await env.RepoDomain.getByName(
    storageKey(fork.parent.id),
  ).fetch("https://repo/forks/snapshot", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + bearerOf(request),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      fork: {
        repoId,
        ownerId: fork.owner.id,
        name: fork.name,
      },
      defaultBranchOnly: fork.defaultBranchOnly,
    } satisfies Forks.SnapshotRequest),
  });
  if (!answered.ok) {
    const error = await fromHttpErrorResponse(answered);
    await releaseRepo(w, repoId);
    throw error;
  }
  const snapshot = await answered.json<Forks.Snapshot>();

  // From here the claim stands, as a create's: a failure leaves the row pending for the sweep.
  if (snapshot.packs.length > 0)
    await ports.forks.borrow(
      snapshot.networkId,
      repoId,
      snapshot.packs.map((p) => p.key),
    );
  const init: Forks.Init = {
    networkId: snapshot.networkId,
    refs: snapshot.refs,
    after: snapshot.after,
    packs: snapshot.packs,
  };
  await constructRepo(env, repoId, {
    repoId,
    ownerId: fork.owner.id,
    tenantId,
    name: fork.name,
    visibility: snapshot.visibility,
    description: snapshot.description,
    defaultBranch: snapshot.defaultBranch,
    parentId: snapshot.parentId,
    reservationId,
    makers: making.makers,
    cause: making.cause,
    fork: init,
    act: actOfMaker(acting.claims),
  });
  await settleRepo(w, repoId);
  const created: Forks.Created = {
    repoId,
    name: fork.name,
    owner: { id: fork.owner.id },
    parentId: snapshot.parentId,
    networkId: snapshot.networkId,
  };
  return new Response(JSON.stringify(created), {
    status: 202,
    headers: { "Content-Type": "application/json" },
  });
}

/** `/forks` in repo's service scope. */
async function routeForksService(
  routing: Routing<Env>,
  ports: ForksServicePorts,
): Promise<Response> {
  if (!isPathEnd(routing.path))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  return await postForks(routing, ports);
}

export type { ForksServicePorts as ServicePorts };
export { routeForksService };

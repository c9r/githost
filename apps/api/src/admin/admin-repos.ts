// An administrator's routes on one repository (the gateway's /api/admin/repos/{r}/…, program
// tests/parity/engine.ts E-19/E-20):
// - `POST /api/admin/repos/{r}/kept/expire {before?}` → 202 `{before, kept}`: the repository's kept
//   tips kept at or before `before` (ISO 8601, at most now; now when absent) expire on repo's next
//   pass, at once, and reclaim's scan is due then, so packs only they reached are released. It ends
//   the restore window the kept tips promised, so administrators only.
// - `GET /api/admin/repos/{r}/reclaim` → 200 reclaim's state (Packs.ReclaimState): what the
//   repository stores against what it holds, and what reclaim does next or why it does nothing.
//   For measurements and operators, administrators only (repo takes api's `reclaim-state` seal).
// - `POST /api/admin/repos/{r}/reclaim` → 202 reclaim's state: reclaim's next step due now, and
//   nothing else changed. A scan then looks at every pack, and a rewrite follows where one is due:
//   how an operator has a repository looked at again after a fix to the scan (repo takes api's
//   `reclaim-due` seal).
// - `POST /api/admin/repos/{r}/reclaim/guard {action, pack?}` → 200 reclaim's state: an
//   administrator's word to the roots log's update guard (Packs.ReclaimGuardAction): `release`
//   lets a held rewrite go (one pack's, or every one), `put-back` lists a kept pack again and stops
//   clean-up in the repository, `restart` starts it again. 409 with why not (repo takes api's
//   `reclaim-guard` seal).
// - `GET /api/admin/repos/{r}/check[?id=]`: the read-only connectivity check, every object the
//   repository's roots reach that no stored pack holds, named with the root it hangs from. Without
//   `id` it starts one (202 `{id, running}`; 200 `{id: null, empty}` for a repository storing
//   nothing; 409 while another pack job runs); with `id` it reads it (202 while it runs, then 200
//   with the engine's answer or `{id, error}`). `id` is a check's (^[A-Za-z0-9-]{1,64}$, else 400).
//   As the gateway's, a GET: what it starts writes nothing and runs one at a time. Repo takes api's
//   `check` seal.
// `{r}` is one segment, as the gateway's: `x` (the acceptance org's) or `owner/x` encoded.
// Administrators only: a person on their own full credential whom auth says is one (siteAdmin);
// repo takes api's `kept-expire` seal on that check's strength.
//
// Subrequests: the caller's (≤ 2), auth's site-admin (1), the directory's repository (1), repo (1).
import { reads, repoByName } from "@githost/directory/read";
import { statusOf } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import { checkState, startCheck } from "@githost/repo/check-client";
import {
  guardActionOf,
  reclaimDue,
  reclaimGuard,
  reclaimState,
} from "@githost/repo/reclaim-client";
import { expireKept } from "@githost/repo/refs-client";
import { ACCEPTANCE_OWNER } from "../acceptance/acceptance.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

const notFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "repository not found",
  });
};

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** `{before?}`: an ISO 8601 time, at most now; now when absent or null. 400 for anything else. */
async function beforeOf(request: Request, now: number): Promise<number> {
  const text = await request.text();
  if (text.trim() === "") return now;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return badRequest("body must be a JSON object");
  const before: unknown = Reflect.get(v, "before");
  if (before === undefined || before === null) return now;
  const at = typeof before === "string" ? Date.parse(before) : Number.NaN;
  if (Number.isNaN(at)) return badRequest("before must be an ISO 8601 time");
  return Math.min(at, now);
}

/** The repository `{r}` names (one segment: `x` for the acceptance org's, or `owner/x`), or 404. */
async function repoNamed(
  call: AdminCall,
  repo: string,
): Promise<{ id: number }> {
  const slash = repo.indexOf("/");
  const owner = slash < 0 ? ACCEPTANCE_OWNER : repo.slice(0, slash);
  const name = slash < 0 ? repo : repo.slice(slash + 1);
  if (owner === "" || name === "" || name.includes("/")) return notFound();
  return (
    (await repoByName(reads(call.env.directory), owner, name)) ?? notFound()
  );
}

/** repo's access for the site administrator `who`, under api's seal for `purpose`. */
async function adminAccess(
  call: AdminCall,
  who: Awaited<ReturnType<typeof siteAdmin>>,
  purpose:
    | "kept-expire"
    | "reclaim-state"
    | "reclaim-due"
    | "reclaim-guard"
    | "check",
): Promise<{ RepoDomain: AdminCall["env"]["RepoDomain"]; token: string }> {
  return {
    RepoDomain: call.env.RepoDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose,
        acting: { kind: "for", id: who.caller.principal.id },
        rid: who.req.rid,
      },
      who.req.now,
    ),
  };
}

/** A repository deleted (or purged) since the directory read: as not found. */
function goneAsNotFound(error: unknown): never {
  if (statusOf(error) === 404) return notFound();
  throw error;
}

/**
 * @route POST /api/admin/repos/:repo/kept/expire
 */
async function postKeptExpire(
  call: AdminCall,
  repo: string,
): Promise<Response> {
  const who = await siteAdmin(call);
  const before = await beforeOf(call.request, who.req.now);
  const found = await repoNamed(call, repo);
  try {
    const out = await expireKept(
      await adminAccess(call, who, "kept-expire"),
      found.id,
      before,
    );
    return Response.json(out, { status: 202 });
  } catch (error) {
    return goneAsNotFound(error);
  }
}

/**
 * @route GET /api/admin/repos/:repo/reclaim
 */
async function getReclaimState(
  call: AdminCall,
  repo: string,
): Promise<Response> {
  const who = await siteAdmin(call);
  const found = await repoNamed(call, repo);
  try {
    return Response.json(
      await reclaimState(
        await adminAccess(call, who, "reclaim-state"),
        found.id,
      ),
    );
  } catch (error) {
    return goneAsNotFound(error);
  }
}

/**
 * @route POST /api/admin/repos/:repo/reclaim
 */
async function postReclaim(call: AdminCall, repo: string): Promise<Response> {
  const who = await siteAdmin(call);
  const found = await repoNamed(call, repo);
  try {
    return Response.json(
      await reclaimDue(await adminAccess(call, who, "reclaim-due"), found.id),
      { status: 202 },
    );
  } catch (error) {
    return goneAsNotFound(error);
  }
}

/**
 * @route POST /api/admin/repos/:repo/reclaim/guard
 */
async function postReclaimGuard(
  call: AdminCall,
  repo: string,
): Promise<Response> {
  const who = await siteAdmin(call);
  let body: unknown;
  try {
    body = await call.request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  const word = guardActionOf(body);
  const found = await repoNamed(call, repo);
  try {
    return Response.json(
      await reclaimGuard(
        await adminAccess(call, who, "reclaim-guard"),
        found.id,
        word,
      ),
    );
  } catch (error) {
    return goneAsNotFound(error);
  }
}

/** A check's id, as the engine names its job (the gateway's ^[A-Za-z0-9-]{1,64}$). */
const CHECK_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * @route GET /api/admin/repos/:repo/check
 */
async function getCheck(call: AdminCall, repo: string): Promise<Response> {
  const who = await siteAdmin(call);
  const asked = new URL(call.request.url).searchParams.get("id");
  if (asked !== null && !CHECK_ID.test(asked))
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "id is a check's id",
    });
  const found = await repoNamed(call, repo);
  try {
    const access = await adminAccess(call, who, "check");
    const out =
      asked === null
        ? await startCheck(access, found.id)
        : await checkState(access, found.id, asked);
    return Response.json(out, { status: "running" in out ? 202 : 200 });
  } catch (error) {
    return goneAsNotFound(error);
  }
}

export {
  getCheck,
  getReclaimState,
  postKeptExpire,
  postReclaim,
  postReclaimGuard,
};

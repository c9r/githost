// A site administrator's restore of the instance from a backup, writing as that administrator without
// any credential in the Container that does it (docs/selfhost/backup.md, "Restoring"; githost#300).
//
// Why: the restore runs scripts/restore-run.ts in a Container beside the instance, and a Container holds
// no credential (the selfhost rule: no site administrator's token in a container). The engine's egress
// for it (apps/engine/src/restore-egress.ts) puts its own claim on each request instead:
//
//   { iss: "engine", sub: { kind: "service", purpose: "instance-restore/<run id>", for: <admin id> },
//     aud: ["api"], exp: now + CLAIMS_MS }
//
// What it allows: exactly the requests a restore makes (RESTORE_CALLS), decided here before any route
// runs (service.ts calls restoreWriter first), so no route needs to know of it to refuse it. For each,
// api asks the engine whether that run is going and was started by that administrator (RestoreDomain,
// EngineService GET /restore/running), so a claim that outlives its run, or names someone else, is
// worth nothing; then auth's POST /service/restore-seal, acting for them, which checks they're still a
// site administrator and answers a principal seal of theirs whose credential is
// `{kind: "instance-restore", restore: <run id>}`. That seal is the caller's, and every write route
// uses it unchanged; it never leaves api's call. So each write is recorded as that administrator's,
// through a credential that names the restore: in their audit and on what the restore made.
//
// The one call outside an administrator's routes: a message to the administrator who started it, from
// themselves (their own login, as a handover), when it ends.
//
// Subrequests: the CredentialLimiter under one fixed key (1), the engine (1), auth (1): CALLER_CALLS,
// as a credential's own; and the route's own site-admin check is skipped (siteAdmin), as auth made it.
import { restoreSeal } from "@githost/auth/service-client";
import { unb64url } from "@githost/lib/bytes";
import {
  importIssuerKeys,
  isSeal,
  openClaims,
  type Principal,
} from "@githost/lib/claims";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { HttpError, fromHttpErrorResponse } from "@githost/lib/http-error";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import { CREDENTIAL_PERIOD_S, chargeCredential } from "@githost/lib/shed";
import type { Caller } from "../caller/caller.ts";
import type { CallerRequest } from "../caller/caller-ops.ts";
import { principalOf } from "../caller/caller-ops.ts";
import { bearerOf } from "../caller/caller.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";

/** The claim's purpose, naming the run: `instance-restore/<uuid>`. */
const PURPOSE = new RegExp("^" + INSTANCE_RESTORE + "/([0-9a-f-]{36})$");

/** The CredentialLimiter's key for every restore request: one bucket for the instance's. */
const LIMIT_KEY = "instance-restore";

/** A segment: anything but a slash. */
const NAME = "[^/]+";
/** A repository as the restore names it, `owner%2Fname`. */
const REPO = "[A-Za-z0-9_-][A-Za-z0-9._-]*%2[Ff][A-Za-z0-9_-][A-Za-z0-9._-]*";
/** A restore's id, an upload's, a table's name, a part's number. */
const ID = "[A-Za-z0-9_-][A-Za-z0-9._-]*";
const RESTORE = "/api/repos/" + REPO + "/restore";

/**
 * The requests a restore makes (scripts/backup.ts restoreAll, restoreAccounts, restoreRepo, regrant,
 * regrantAgents, nameRetired; scripts/restore-run.ts), by method and whole path; any query. Nothing
 * else: not an export, not publishing (an administrator's own step, by name), and never one that makes
 * a token. The one token call is its revocation: an account the backup has revoked comes back revoked,
 * and restoreAccounts sends it only for an account this run made.
 */
const RESTORE_CALLS: readonly (readonly [string, RegExp])[] = [
  // Accounts: people and agents (placeholders for retired ones too), organizations, members, teams.
  ["POST", /^\/api\/principals$/],
  // Revoking, never making: an account revoked in the backup, made by this run (restoreAccounts).
  ["DELETE", new RegExp("^/api/principals/" + NAME + "/token$")],
  ["POST", /^\/api\/orgs$/],
  ["PUT", new RegExp("^/api/admin/orgs/" + NAME + "/members/" + NAME + "$")],
  ["POST", new RegExp("^/api/orgs/" + NAME + "/teams$")],
  [
    "PUT",
    new RegExp(
      "^/api/orgs/" + NAME + "/teams/" + NAME + "/members/" + NAME + "$",
    ),
  ],
  ["PUT", new RegExp("^/api/v3/admin/accounts/" + NAME + "/plan$")],
  ["PATCH", new RegExp("^/api/v3/admin/users/" + NAME + "/rate_limit$")],
  ["POST", new RegExp("^/api/admin/accounts/" + NAME + "/identities$")],
  ["PUT", new RegExp("^/api/admin/accounts/" + NAME + "/grant$")],
  // The instance's name, its join policy and invitations.
  ["PUT", /^\/api\/admin\/instance$/],
  ["PUT", /^\/api\/admin\/signin$/],
  ["POST", /^\/api\/admin\/signin\/invites$/],
  // Repositories: made empty, then restored into, or abandoned and begun again.
  ["GET", new RegExp("^/api/v3/repos/" + NAME + "/" + NAME + "$")],
  ["POST", /^\/api\/admin\/repos$/],
  ["POST", new RegExp("^" + RESTORE + "$")],
  ["DELETE", new RegExp("^" + RESTORE + "/" + ID + "$")],
  ["PUT", new RegExp("^" + RESTORE + "/" + ID + "/object$")],
  ["POST", new RegExp("^" + RESTORE + "/" + ID + "/uploads$")],
  [
    "PUT",
    new RegExp(
      "^" + RESTORE + "/" + ID + "/uploads/" + ID + "/parts/" + ID + "$",
    ),
  ],
  [
    "POST",
    new RegExp("^" + RESTORE + "/" + ID + "/uploads/" + ID + "/complete$"),
  ],
  ["POST", new RegExp("^" + RESTORE + "/" + ID + "/tables/" + ID + "$")],
  [
    "POST",
    new RegExp("^" + RESTORE + "/" + ID + "/keys/(keys|users|used|secrets)$"),
  ],
  ["POST", new RegExp("^" + RESTORE + "/" + ID + "/commit$")],
  // Its grants and teams.
  ["PUT", new RegExp("^/api/admin/repos/" + REPO + "/grants/" + NAME + "$")],
  ["PUT", new RegExp("^/api/repos/" + REPO + "/teams/" + NAME + "$")],
  // Projects, after the repositories their items are issues of (scripts/backup-projects.ts).
  ["POST", /^\/api\/admin\/projects\/restore$/],
  [
    "POST",
    new RegExp(
      "^/api/admin/projects/" + ID + "/restore/" + ID + "/tables/" + ID + "$",
    ),
  ],
  [
    "POST",
    new RegExp("^/api/admin/projects/" + ID + "/restore/" + ID + "/commit$"),
  ],
  [
    "POST",
    new RegExp(
      "^/api/admin/projects/" +
        ID +
        "/restore/" +
        ID +
        "/repositories/" +
        ID +
        "$",
    ),
  ],
  ["DELETE", new RegExp("^/api/admin/projects/" + ID + "/restore/" + ID + "$")],
  // The end, told to whoever started it: checked against their login below.
  ["POST", new RegExp("^/api/v3/users/(" + NAME + ")/messages$")],
];

/** Whether `method` and `path` (the URL's pathname, as sent) are a request a restore makes. */
function isRestoreCall(method: string, path: string): boolean {
  return RESTORE_CALLS.some(([m, p]) => m === method && p.test(path));
}

/** The login a message goes to, when `path` is one. */
function messagedLogin(path: string): string | undefined {
  const m = /^\/api\/v3\/users\/([^/]+)\/messages$/.exec(path);
  if (m === null) return undefined;
  try {
    return decodeURIComponent(m[1] ?? "");
  } catch {
    return "";
  }
}

/** The restore's caller: the administrator who started it, on the seal auth made for this run. */
interface RestoreWriter {
  readonly caller: Caller;
  readonly req: CallerRequest;
  /** The run, for the record. */
  readonly restore: string;
}

interface RestoreCall {
  readonly env: Bindings;
  readonly request: Request;
}

/** Whether `token`'s payload, unverified, names a restore's purpose: only what decides whether to open it here. */
function namesInstanceRestore(token: string): boolean {
  const body = unb64url(token.split(".")[1] ?? "");
  if (body === undefined) return false;
  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(body));
    const purpose: unknown = Reflect.get(
      Object(Reflect.get(Object(payload), "sub")),
      "purpose",
    );
    return typeof purpose === "string" && PURPOSE.test(purpose);
  } catch {
    return false;
  }
}

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** Whether run `id` is going and was started by `by`: the engine's RestoreDomain (1). */
async function isRunning(
  env: Bindings,
  req: CallerRequest,
  id: string,
  by: number,
): Promise<boolean> {
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "engine",
      purpose: INSTANCE_RESTORE,
      acting: { kind: "for", id: by },
      rid: req.rid,
    },
    req.now,
  );
  const res = await fetchDomain(
    env.EngineService,
    `https://engine.local/restore/running?id=${encodeURIComponent(id)}&by=${String(by)}`,
    { method: "GET", headers: formatAuthorization(token) },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return (await res.json<{ running: boolean }>()).running;
}

async function writerOf(
  call: RestoreCall,
  credential: string,
): Promise<RestoreWriter> {
  const { env, request } = call;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  // 401 for one that doesn't open (forged, expired).
  const opened = await openClaims(credential, {
    keys,
    self: "api",
    now: Date.now(),
  });
  const { claims } = opened;
  const run =
    opened.iss === "engine" && claims.kind === "service"
      ? PURPOSE.exec(claims.purpose)?.[1]
      : undefined;
  if (run === undefined || claims.kind !== "service")
    throw forbidden("A restore's claim is the engine's");
  if (claims.acting.kind !== "for")
    throw forbidden(
      "A restore's claim acts for the administrator who started it",
    );
  const by = claims.acting.id;
  const path = new URL(request.url).pathname;
  if (!isRestoreCall(request.method, path))
    throw forbidden("outside a restore's requests");
  const req: CallerRequest = {
    ip: request.headers.get("cf-connecting-ip"),
    rid: request.headers.get("cf-ray") ?? crypto.randomUUID(),
    meter: null,
    now: Date.now(),
  };
  if (!(await chargeCredential(env.CredentialLimiter, LIMIT_KEY)))
    throw new HttpError({
      status: 429,
      type: "rate-limited",
      message: "API rate limit exceeded",
      retryAfter: CREDENTIAL_PERIOD_S,
    });
  if (!(await isRunning(env, req, run, by)))
    throw forbidden("That restore has ended, or isn't this administrator's");
  // auth checks they're a site administrator still (403), and signs their seal for this run.
  const seal = await restoreSeal(
    {
      AuthService: env.AuthService,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: INSTANCE_RESTORE,
          acting: { kind: "for", id: by },
          rid: req.rid,
        },
        req.now,
      ),
    },
    { restore: run },
  );
  const principal: Principal | undefined = await principalOf(
    env,
    seal,
    req.now,
  );
  if (
    principal === undefined ||
    principal.id !== by ||
    principal.credential.kind !== "instance-restore" ||
    principal.credential.restore !== run
  )
    throw new HttpError({
      status: 502,
      type: "restore-seal",
      message:
        "auth's seal for the restore isn't the administrator's for this run",
    });
  // A message only to the administrator who started it: the end, told.
  const to = messagedLogin(path);
  if (to !== undefined && to.toLowerCase() !== principal.login.toLowerCase())
    throw forbidden("A restore messages only the administrator who started it");
  return {
    caller: { sealKey: "", seal, principal, rate: null },
    req,
    restore: run,
  };
}

const writers = new WeakMap<Request, Promise<RestoreWriter>>();

/**
 * The restore's writer for `call`, or undefined for any request whose bearer isn't the engine's claim
 * for a restore (a credential's, a job's, the backup's, none: each goes its own way). For one that is:
 * 401 when it doesn't open, 403 when it isn't the engine's, doesn't act for someone, asks for anything
 * outside RESTORE_CALLS, or names a run that isn't going or isn't theirs; 429 over the limit; 403 from
 * auth when they're no longer a site administrator. Once per request: a second call answers the first's.
 */
async function restoreWriter(
  call: RestoreCall,
): Promise<RestoreWriter | undefined> {
  const credential = bearerOf(call.request.headers.get("authorization"));
  if (
    credential === undefined ||
    !isSeal(credential) ||
    !namesInstanceRestore(credential)
  )
    return undefined;
  let writer = writers.get(call.request);
  if (writer === undefined) {
    writer = writerOf(call, credential);
    writers.set(call.request, writer);
  }
  return await writer;
}

/** Whether `caller` is a restore's, whose administrator auth confirmed as it made the seal. */
function isRestoreCaller(caller: {
  readonly principal?: Principal | { readonly id: number } | undefined;
}): boolean {
  const p = caller.principal;
  return (
    p !== undefined &&
    "credential" in p &&
    p.credential.kind === "instance-restore"
  );
}

export type { RestoreWriter };
export { RESTORE_CALLS, isRestoreCall, isRestoreCaller, restoreWriter };

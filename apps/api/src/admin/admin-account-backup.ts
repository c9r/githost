// An administrator's reads and writes of one account, at main's paths, as scripts/backup.ts exports
// and restores accounts (B-17..B-20):
// - `GET /api/admin/accounts/:name` → the account as a backup carries it: its profile, a person's
//   rate caps and sign-in identities, an agent's owner, creator and grant (repositories by
//   owner/name, so a restore resolves them on another instance);
// - `GET /api/v3/admin/accounts/:login/plan` → {account, plan, assignment}: the plan set for it;
// - `PUT /api/v3/admin/accounts/:login/plan {plan, reason?, changed_at?}` → {account, plan};
// - `PATCH /api/v3/admin/users/:login/rate_limit {rate_limit}` → {login, rate_limit}, the caps by
//   main's names (writes_per_minute…); the backup's camelCase is taken too.
// Each is a site administrator's (admin-ops.ts siteAdmin: the caller, then auth's word, 403), then
// the account's Account object on the caller's own seal (whole to an administrator), by its id from
// the directory. The plan routes answer 404 to anyone else, as main's and GitHub's admin routes do.
import { getAccount } from "@githost/auth/account-client";
import { getGrant, getTree } from "@githost/auth/agents-client";
import { getPlanUsage, setPlan } from "@githost/auth/plan-client";
import { getRate, setRateCaps } from "@githost/auth/ratelimit-client";
import { listIdentitiesOf } from "@githost/auth/service-client";
import { reads } from "@githost/directory/read";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  accountsByIdsQuery,
  agentsByIdsQuery,
  batch,
  isAgentId,
  reposByIdsQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Caps } from "@githost/lib/ratelimit";
import type { Caller } from "../caller/caller.ts";
import type { CallerRequest } from "../caller/caller-ops.ts";
import { adminAccess, siteAdmin, type AdminCall } from "./admin-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function bodyOf(
  request: Request,
): Promise<Readonly<Record<string, unknown>>> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return invalid("body must be a JSON object");
  }
  return isRecord(v) ? v : invalid("body must be a JSON object");
}

/** The account named `name` (a login, or an agent's `owner/name`): its id, or 404. One batch. */
async function idOf(call: AdminCall, name: string): Promise<number> {
  const agent = name.includes("/");
  const [rows] = await batch(reads(call.env.directory), [
    agent ? agentsByLoginsQuery([name]) : accountsByLoginsQuery([name]),
  ]);
  return rows[0]?.id ?? notFound();
}

/** The account's object, on the administrator's own seal. */
const accountAccess = (call: AdminCall, caller: Caller) => ({
  AccountDomain: call.env.AccountDomain,
  token: caller.seal,
});

/** A site administrator's call: 404 for anyone else, as the plan routes answer (B-18, B-19). */
async function siteAdminOr404(
  call: AdminCall,
): Promise<{ readonly caller: Caller; readonly req: CallerRequest }> {
  try {
    return await siteAdmin(call);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return notFound();
    throw error;
  }
}

/** @route GET /api/admin/accounts/:name */
async function getAdminAccount(
  call: AdminCall,
  name: string,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const accountId = await idOf(call, name);
  const access = accountAccess(call, caller);
  const ref = { accountId };
  const a = await getAccount(access, ref);
  // An administrator sees the whole account; the public view would be a refusal in disguise.
  if (!("siteAdmin" in a)) return notFound();
  const base = {
    login: a.login,
    id: a.accountId,
    type: a.type,
    name: a.name,
    bio: a.bio,
    siteAdmin: a.siteAdmin,
    revoked: a.revokedAt !== null,
    createdAt: a.createdAt,
    // An organization's base role is its Tenant's, which answers a non-member administrator null.
    baseRole: null,
  };
  if (a.type === "User") {
    const [rate, identities] = await Promise.all([
      getRate(access, ref),
      // A person who can't sign in any more (revoked) has none to carry.
      listIdentitiesOf(await adminAccess(call.env, caller, req), a.login).then(
        (l) => l.identities,
        (error: unknown) => {
          if (error instanceof HttpError && error.status === 404) return [];
          throw error;
        },
      ),
    ]);
    return json({ ...base, owner: null, rateLimit: rate.caps, identities });
  }
  if (a.type === "Organization")
    return json({ ...base, owner: null, rateLimit: null, identities: [] });
  const [tree, grant, rate] = await Promise.all([
    getTree(access, ref),
    getGrant(access, ref),
    getRate(access, ref),
  ]);
  const ids = [
    tree.ownerId,
    ...(tree.creatorId === null ? [] : [tree.creatorId]),
  ];
  const repoIds =
    grant.grant === null || grant.grant.repos === "all"
      ? []
      : [...new Set(grant.grant.repos)];
  // Its owner, creator and granted repositories by name: one directory batch.
  const [accounts, agents, repoRows] = await batch(reads(call.env.directory), [
    accountsByIdsQuery(ids.filter((id) => !isAgentId(id))),
    agentsByIdsQuery(ids.filter(isAgentId)),
    reposByIdsQuery(repoIds),
  ] as const);
  const logins = new Map<number, string>([
    ...accounts.map((x): [number, string] => [x.id, x.login]),
    ...agents.map((x): [number, string] => [x.id, x.owner + "/" + x.name]),
  ]);
  const loginOf = (id: number): string | null => logins.get(id) ?? null;
  const repos = new Map(repoRows.map((x) => [x.id, x]));
  return json({
    ...base,
    owner: loginOf(tree.ownerId),
    rateLimit: rate.caps,
    creator: tree.creatorId === null ? null : loginOf(tree.creatorId),
    grant:
      grant.grant === null
        ? null
        : {
            // In the names its restore reads back (PUT /api/admin/accounts/:login/grant).
            permissions: grant.grant.scopes,
            // By name; one gone since is left out (its id would name nothing on another instance).
            repositories:
              grant.grant.repos === "all"
                ? "all"
                : grant.grant.repos.flatMap((id) => {
                    const repo = repos.get(id);
                    return repo === undefined
                      ? []
                      : [repo.owner + "/" + repo.name];
                  }),
            refs: grant.grant.refs,
            paths: grant.grant.paths,
            expires_at:
              grant.grant.expiresAt === null
                ? null
                : new Date(grant.grant.expiresAt).toISOString(),
          },
    identities: [],
  });
}

/** @route GET /api/v3/admin/accounts/:login/plan */
async function getAdminPlan(call: AdminCall, login: string): Promise<Response> {
  const { caller } = await siteAdminOr404(call);
  const accountId = await idOf(call, login);
  const usage = await getPlanUsage(accountAccess(call, caller), { accountId });
  const a = usage.assignment;
  return json({
    account: login,
    plan: usage.plan.name,
    assignment:
      a === null
        ? null
        : {
            plan: a.plan,
            source: a.source,
            reason: a.reason,
            changed_at:
              a.changedAt === null ? null : new Date(a.changedAt).toISOString(),
          },
  });
}

/**
 * @route PUT /api/v3/admin/accounts/:login/plan
 * A restore gives the assignment as it was (backup.ts): its reason and changed_at are kept. It's
 * set as an administrator's, whatever its source was: a plan bought through Stripe there isn't a
 * subscription here.
 */
async function putAdminPlan(call: AdminCall, login: string): Promise<Response> {
  const { caller } = await siteAdminOr404(call);
  const b = await bodyOf(call.request);
  const plan =
    typeof b.plan === "string" && b.plan !== ""
      ? b.plan
      : invalid("plan must be the name of a configured plan");
  const reason =
    b.reason === undefined || b.reason === null
      ? null
      : typeof b.reason === "string"
        ? b.reason.slice(0, 500)
        : invalid("reason must be a string");
  const changed = b.changed_at;
  const at =
    changed === undefined || changed === null
      ? Date.now()
      : typeof changed === "string" && !Number.isNaN(Date.parse(changed))
        ? Date.parse(changed)
        : invalid("changed_at must be an ISO 8601 time");
  const accountId = await idOf(call, login);
  const set = await setPlan(
    accountAccess(call, caller),
    { accountId },
    { plan, source: "admin", reason, at },
  );
  return json({ account: login, plan: set.plan });
}

/** The cap fields PATCH .../rate_limit takes: main's, and the backup's camelCase. */
const CAP_NAMES = {
  core: true,
  graphql: true,
  writes_per_minute: true,
  writes_per_hour: true,
  writesPerMinute: true,
  writesPerHour: true,
} as const;

/** A cap: a positive whole number, or null for the default. */
function capOf(v: unknown, name: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
  return invalid(`rate_limit.${name} must be a positive whole number`);
}

/** @route PATCH /api/v3/admin/users/:login/rate_limit */
async function patchRateLimit(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller } = await siteAdmin(call);
  const b = await bodyOf(call.request);
  if (!("rate_limit" in b))
    return invalid("rate_limit is required: an object or null");
  const raw = b.rate_limit;
  let caps: Caps | null = null;
  if (raw !== null) {
    if (!isRecord(raw)) return invalid("rate_limit must be an object or null");
    // Main's names (docs/api/rate-limits.md), and the backup's (GET /admin/accounts/:login's
    // rateLimit, sent back as it was read). Any other field is refused, as main did, so a cap
    // misspelled is never silently the default.
    for (const name of Object.keys(raw))
      if (!Object.hasOwn(CAP_NAMES, name))
        return invalid(
          `rate_limit has no field ${name}; use core, graphql, writes_per_minute, writes_per_hour`,
        );
    const cap = (snake: string, camel: string): number | null =>
      capOf(raw[snake] ?? raw[camel], snake);
    caps = {
      core: cap("core", "core"),
      graphql: cap("graphql", "graphql"),
      writesPerMinute: cap("writes_per_minute", "writesPerMinute"),
      writesPerHour: cap("writes_per_hour", "writesPerHour"),
    };
  }
  const accountId = await idOf(call, login);
  const view = await setRateCaps(
    accountAccess(call, caller),
    { accountId },
    { caps },
  );
  const set = view.caps;
  return json({
    login,
    rate_limit:
      set === null
        ? null
        : {
            core: set.core,
            graphql: set.graphql,
            writes_per_minute: set.writesPerMinute,
            writes_per_hour: set.writesPerHour,
          },
  });
}

export {
  bodyOf,
  getAdminAccount,
  getAdminPlan,
  idOf,
  patchRateLimit,
  putAdminPlan,
  siteAdminOr404,
};

// An administrator's reads and writes of one account, at main's paths, as scripts/backup.ts exports
// and restores accounts (B-17..B-20):
// - `GET /api/admin/accounts/:name` → the account as a backup carries it: its profile, a person's
//   rate caps and sign-in identities, an agent's owner, creator, grant and the ceiling a person
//   chose for it (repositories by owner/name, so a restore resolves them on another instance);
// - `GET /api/v3/admin/accounts/:login/plan` → its plan and usage as it sees them, and `assignment`, the plan set for it;
// - `PUT /api/v3/admin/accounts/:login/plan {plan, reason?, changed_at?}` → {account, plan};
// - `PATCH /api/v3/admin/users/:login/rate_limit {rate_limit}` → {login, rate_limit}, the caps by
//   main's names (writes_per_minute…); the backup's camelCase is taken too.
// Each is a site administrator's (admin-ops.ts siteAdmin: the caller, then auth's word, 403), then
// the account's Account object on the caller's own seal (whole to an administrator), by its id from
// the directory. The plan routes answer 404 to anyone else, as main's and GitHub's admin routes do.
// The two reads are the scheduled backup's too (instance-export.ts), which has no seal: its Account
// calls go on S(api, instance-export) acting for the administrator it reads as (S(api, tree) for an agent's
// tree), which the Account checks is one, as it checks a seal's.
import { getAccount } from "@githost/auth/account-client";
import type * as Agents from "@githost/auth/agents";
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
import { serviceClaim } from "../claims/service-claims.ts";
import {
  adminAccess,
  siteAdmin,
  type AdminCall,
  type AdminWho,
} from "./admin-ops.ts";
import { isExportCaller, ownSeal } from "./instance-export.ts";
import { adminPlanShape } from "@githost/rest/plans";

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

/** The account's object, on the administrator's own seal: for a write, or a read only a seal opens. */
const accountAccess = (call: AdminCall, caller: AdminWho["caller"]) => ({
  AccountDomain: call.env.AccountDomain,
  token: ownSeal(caller),
});

/**
 * The account's object for a backup's read: the administrator's own seal, or, for the scheduled
 * backup, S(api, `purpose`) acting for the administrator it reads as: `instance-export` for GET /, /rate,
 * /grant and /plan/usage, `tree` for an agent's GET /tree.
 */
async function accountReads(
  call: AdminCall,
  who: AdminWho,
  purpose: "instance-export" | "tree" = "instance-export",
): Promise<{
  readonly AccountDomain: AdminCall["env"]["AccountDomain"];
  readonly token: string;
}> {
  const { caller, req } = who;
  if (!isExportCaller(caller))
    return { AccountDomain: call.env.AccountDomain, token: caller.seal };
  return {
    AccountDomain: call.env.AccountDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "auth",
        purpose,
        acting: { kind: "for", id: caller.principal.id },
        rid: req.rid,
      },
      req.now,
    ),
  };
}

/** A site administrator's call: 404 for anyone else, as the plan routes answer (B-18, B-19). */
async function siteAdminOr404(call: AdminCall): Promise<AdminWho> {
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
  const who = await siteAdmin(call);
  const { caller, req } = who;
  const accountId = await idOf(call, name);
  const access = await accountReads(call, who);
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
    getTree(await accountReads(call, who, "tree"), ref),
    getGrant(access, ref),
    getRate(access, ref),
  ]);
  const chosen = grant.chosen;
  const ids = [
    tree.ownerId,
    ...(tree.creatorId === null ? [] : [tree.creatorId]),
    ...(chosen === null ? [] : [chosen.by]),
  ];
  const reposOf = (g: Agents.Grant): readonly number[] =>
    g.repos === "all" ? [] : g.repos;
  const repoIds = [
    ...new Set([
      ...(grant.grant === null ? [] : reposOf(grant.grant)),
      ...(chosen === null ? [] : reposOf(chosen.grant)),
    ]),
  ];
  // Its owner, creator, chooser and granted repositories by name: one directory batch.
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
  /** A grant in the names its restore reads back (PUT /api/admin/accounts/:login/grant). */
  const named = (g: Agents.Grant) => ({
    permissions: g.scopes,
    // By name; one gone since is left out (its id would name nothing on another instance).
    repositories:
      g.repos === "all"
        ? ("all" as const)
        : g.repos.flatMap((id) => {
            const repo = repos.get(id);
            return repo === undefined ? [] : [repo.owner + "/" + repo.name];
          }),
    refs: g.refs,
    paths: g.paths,
    expires_at:
      g.expiresAt === null ? null : new Date(g.expiresAt).toISOString(),
    make_repositories: g.makesRepos,
    models: g.models ?? null,
    max_effort: g.effort ?? null,
  });
  return json({
    ...base,
    owner: loginOf(tree.ownerId),
    rateLimit: rate.caps,
    creator: tree.creatorId === null ? null : loginOf(tree.creatorId),
    grant: grant.grant === null ? null : named(grant.grant),
    // The ceiling a person chose for it (#105), which its restore sets again as it was: who chose
    // it, when, and the grant. A chooser gone since is null, never the ceiling dropped: dropping it
    // would let a restore widen what a person narrowed (rev-auth).
    chosen:
      chosen === null
        ? null
        : {
            by: loginOf(chosen.by),
            at: new Date(chosen.at).toISOString(),
            grant: named(chosen.grant),
          },
    identities: [],
  });
}

/** @route GET /api/v3/admin/accounts/:login/plan */
async function getAdminPlan(call: AdminCall, login: string): Promise<Response> {
  const who = await siteAdminOr404(call);
  const accountId = await idOf(call, login);
  const usage = await getPlanUsage(await accountReads(call, who), {
    accountId,
  });
  return json(adminPlanShape(login, usage));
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
  accountAccess,
  bodyOf,
  getAdminAccount,
  getAdminPlan,
  idOf,
  patchRateLimit,
  putAdminPlan,
  siteAdminOr404,
};

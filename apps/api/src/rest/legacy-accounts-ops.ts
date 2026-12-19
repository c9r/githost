// main's account-making routes at main's paths, as scripts/backup.ts's restore calls them (program
// tests/parity/backup.ts B-23, B-25). GitHub Enterprise's own (POST /api/v3/admin/organizations, principals-ops.ts)
// stay; these keep a backup made on main restorable as it was written.
//
//   POST /api/orgs {login | name, fullName?, bio?, baseRole?, owners?}
//     → 201 {login, id, type: "Organization", baseRole, owners, invited: []}
//
// As main (apps/gateway/src/api/orgs.ts): only a person or a site administrator makes one (403);
// the login is checked (400) and a taken one is 409. A person's organization is theirs: they are its
// first owner, whatever `owners` says. A site administrator's is theirs too unless they say
// otherwise: the owners it names, who must be existing people (422), or none for `owners: []`, which
// is a restore's, whose owners come back after it (main left one with no owner whenever none was
// named, which an administrator who only wanted an organization never noticed).
// Different from main: an administrator may name only themselves as an owner (422 for anyone else),
// where main invited the others; an organization's other owners are added after it's made. And the
// caller is on a full-access token (auth refuses a fine-grained one or a session, 403).
//
// Calls: the caller (CALLER_CALLS); auth's site-admin, asked once whatever the answer (1); for an
// administrator naming owners, the directory's primary (1); auth's POST /service/accounts on the
// caller's seal (1), which itself checks an ownerless organization is an administrator's and gives
// the bio from the start; the base role, when it isn't the Tenant's own: the Tenant's PUT /reach/base
// on the owner's seal, or for an ownerless one PUT /reach/restore/base with S(api, admin) (1).
//
//   POST /api/principals {name | login, kind?, admin?, owner?, fullName?, bio?, token?, restore?, placeholder?}
//     → 201 {name, kind, admin, id, type, owner, token, restore?, message?}
//
// A site administrator's only (siteAdmin, as main: 403 for anyone else). kind is agent (the default)
// or user (400 otherwise); the name within 100 characters (400).
// - A person: auth's POST /service/accounts on the caller's seal, then, when `admin`, their Account's
//   PUT /site-admin. `token` is null whatever was asked, and `message` says how they get in: a
//   one-time sign-in link (POST /api/admin/signin/links). Different from main, which answered the
//   person's first token: only the person makes a full token of theirs (auth refuses anyone else,
//   403), so an administrator never holds one.
// - An agent: `owner/name`, under `owner` (a person or an organization here, 422 otherwise), made
//   at the owner's Account by POST /agents/restore with S(api, admin): main's `restore {creator,
//   grant}` rebuilds it no wider than it was, its creator by login and its grant to come empty until
//   PUT /api/admin/accounts/:login/grant (B-22) sets it. Different from main: an agent is always
//   `owner/name` (main also made the acceptance interface's unscoped ones, which POST
//   /acceptance/agents makes now). Its first token is answered once, unless `token: false`.
// - With `placeholder: true`, a retired agent of an organization that a backup's history names and its
//   accounts don't carry: made already retired, with no token, grant or budget, so the restored rows
//   still say who acted (its Account's POST /agents/placeholders with S(api, admin)). 200 when it's
//   there already; 409 when a real agent has or had the name, which names them already.
//
// Calls: the caller (CALLER_CALLS) and auth's site-admin (1); then a person's create (1) and
// site-admin flag (≤1), or an agent's owner on the directory's primary (1) and its Account's
// restore (1).
import { setSiteAdmin } from "@githost/auth/account-client";
import {
  makePlaceholder,
  restoreOwnedAgent,
} from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { validAgentName } from "@githost/auth/names";
import { checkSiteAdmin, registerAccount } from "@githost/auth/service-client";
import { invalidLogin, validLogin } from "@githost/auth/names";
import { accountsByLoginsQuery, primary, reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { adminAccess, siteAdmin } from "../admin/admin-ops.ts";
import { ownSeal } from "../admin/instance-export.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import { json } from "./rest-http.ts";
import { WRITE_METER, callerOf, type RestCall } from "./rest-ops.ts";

type Role = TenantClient.Reach.Role;

/** At most this many owners named (main's MAX_OWNERS). */
const MAX_OWNERS = 2;
/** main's limits on a login, a display name and a bio. */
const MAX_LOGIN = 100;
const MAX_FULL_NAME = 200;
const MAX_BIO = 160;
/** The base roles main allowed an organization; "none" is null. */
const BASE_ROLES = ["read", "write", "admin"] as const;
/** The base role a new organization has unless it says otherwise (main's, and the Tenant's). */
const DEFAULT_BASE: Role = "read";

const fail = (status: number, message: string): never => {
  throw new HttpError({
    status,
    type:
      status === 400 ? "contract" : status === 403 ? "forbidden" : "invalid",
    message,
  });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A string within `max`, never empty (main's `str`). */
function text(v: unknown, what: string, max: number): string {
  return typeof v === "string" && v !== "" && v.length <= max
    ? v
    : fail(400, what + " must be a string of at most " + String(max));
}

/** An optional string within `max` (main's `optStr`); undefined when absent. */
function optText(v: unknown, what: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" && v.length <= max
    ? v
    : fail(400, what + " must be a string of at most " + String(max));
}

/** main's baseRole: none (null), read, write or admin. */
function baseRoleOf(v: unknown): Role | null {
  if (v === "none" || v === null) return null;
  const role = BASE_ROLES.find((r) => r === v);
  return role ?? fail(400, "baseRole must be none, read, write or admin");
}

async function readBody(
  request: Request,
): Promise<Readonly<Record<string, unknown>>> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return fail(400, "body must be a JSON object");
  }
  return isRecord(v) ? v : fail(400, "body must be a JSON object");
}

/** Whether auth says the caller is a site administrator (its 403 is no). One call. */
async function isSiteAdmin(
  call: RestCall,
  callerId: number,
  rid: string,
  now: number,
): Promise<boolean> {
  try {
    await checkSiteAdmin({
      AuthService: call.env.AuthService,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "admin",
          acting: { kind: "for", id: callerId },
          rid,
        },
        now,
      ),
    });
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return false;
    throw error;
  }
}

/**
 * @route POST /api/orgs
 */
async function postOrg(call: RestCall): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const me = caller.principal;
  if (caller.seal === undefined || me === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  if (me.kind !== "user")
    return fail(403, "only people and administrators create organizations");
  const v = await readBody(call.request);
  const login = text(v["login"] ?? v["name"], "login", MAX_LOGIN);
  if (!validLogin(login))
    return fail(400, invalidLogin("invalid login", login));
  const fullName = optText(v["fullName"], "fullName", MAX_FULL_NAME) ?? "";
  const bio = optText(v["bio"], "bio", MAX_BIO);
  const base =
    v["baseRole"] === undefined ? DEFAULT_BASE : baseRoleOf(v["baseRole"]);
  const asked = v["owners"] ?? [];
  if (
    !Array.isArray(asked) ||
    asked.length > MAX_OWNERS ||
    !asked.every((o): o is string => typeof o === "string")
  )
    return fail(400, `owners must be a list of at most ${MAX_OWNERS} logins`);
  // A backup's restore says so, so the organization's audit log tells a restore from a hand-made one.
  const restore = v["restore"] ?? false;
  if (typeof restore !== "boolean")
    return fail(400, "restore must be true or false");

  const admin = await isSiteAdmin(call, me.id, caller.rid, caller.now);
  // Whoever makes one owns it, an administrator too (docs/using/access.md). Only an administrator's
  // `owners: []` makes one no one owns: a restore's, whose owners come back after it.
  let owned = !admin || v["owners"] === undefined || v["owners"] === null;
  if (admin && asked.length > 0) {
    const [found] = await primary(reads(call.env.directory), [
      accountsByLoginsQuery(asked),
    ] as const);
    const people = asked.map((o) =>
      found.find(
        (a) =>
          a.asked === o.toLowerCase() &&
          a.type === "User" &&
          a.retired_at === null,
      ),
    );
    if (people.some((p) => p === undefined))
      return fail(422, "owners must be existing people");
    if (people.some((p) => p?.id !== me.id))
      return fail(
        422,
        "owners: only you; add the organization's other owners once it's made",
      );
    owned = true;
  }
  if (restore && owned)
    return fail(
      400,
      "restore is an administrator's organization made with owners: [], its owners restored after it",
    );

  const made = await registerAccount(
    {
      AuthService: call.env.AuthService,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "create",
          acting: { kind: "on", seal: caller.seal },
          rid: caller.rid,
        },
        caller.now,
      ),
    },
    {
      login,
      type: "Organization",
      name: fullName,
      bio,
      ownerless: !owned,
    },
  ).catch((error: unknown) => {
    if (
      error instanceof HttpError &&
      error.status === 422 &&
      error.type === "already_exists"
    )
      return fail(409, "name taken");
    throw error;
  });

  const tenant = { tenantId: made.accountId };
  if (!owned)
    // Made with no owner, it has no base role yet: main's default, or the one asked.
    await TenantClient.restoreBase(
      {
        TenantDomain: call.env.TenantDomain,
        token: await serviceClaim(
          call.env.SERVICE_KEYS,
          {
            callee: "repo",
            purpose: "admin",
            acting: { kind: "for", id: me.id },
            rid: caller.rid,
          },
          caller.now,
        ),
      },
      tenant,
      { base, restored: restore },
    );
  else if (base !== DEFAULT_BASE)
    await TenantClient.putBase(
      { TenantDomain: call.env.TenantDomain, token: caller.seal },
      tenant,
      { base },
    );
  return json(
    {
      login: made.login,
      id: made.accountId,
      type: "Organization",
      baseRole: base ?? "none",
      owners: owned ? [me.login] : [],
      invited: [],
    },
    201,
  );
}

/** The organization main made instance agents under when no owner was named. */
const ACCEPTANCE_ORG = "acceptance";

/** A restore's `{creator, grant}` (main's restoreTree): only null or absent grant says none. */
function rebuildOf(v: unknown): {
  readonly creator: string | null;
  readonly grant: "pending" | "empty" | null;
} {
  const r = isRecord(v) ? v : {};
  const creator = r["creator"];
  const grant = r["grant"];
  return {
    creator: typeof creator === "string" && creator !== "" ? creator : null,
    grant:
      grant === "empty"
        ? "empty"
        : grant === undefined || grant === null
          ? null
          : "pending",
  };
}

/** auth's 422 for a login or agent name taken, as main's 409. */
function takenAs409(error: unknown): never {
  if (
    error instanceof HttpError &&
    error.status === 422 &&
    error.type === "already_exists"
  )
    return fail(409, "name taken");
  throw error;
}

/**
 * @route POST /api/principals
 */
async function postPrincipal(call: RestCall): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const v = await readBody(call.request);
  const name = text(v["name"] ?? v["login"], "name", MAX_LOGIN);
  const kind =
    v["kind"] === "user"
      ? "user"
      : v["kind"] === "agent" || v["kind"] === undefined
        ? "agent"
        : fail(400, "kind must be agent or user");
  const fullName =
    optText(v["fullName"] ?? v["display_name"], "fullName", MAX_FULL_NAME) ??
    "";
  const bio = optText(v["bio"], "bio", MAX_BIO);
  const seal = ownSeal(caller);

  if (kind === "user") {
    if (!validLogin(name)) return fail(400, invalidLogin("invalid name", name));
    const made = await registerAccount(
      {
        AuthService: call.env.AuthService,
        token: await serviceClaim(
          call.env.SERVICE_KEYS,
          {
            callee: "auth",
            purpose: "create",
            acting: { kind: "on", seal },
            rid: req.rid,
          },
          req.now,
        ),
      },
      { login: name, type: "User", name: fullName, bio },
    ).catch(takenAs409);
    const account = { AccountDomain: call.env.AccountDomain, token: seal };
    const ref = { accountId: made.accountId };
    const admin = v["admin"] === true;
    if (admin) await setSiteAdmin(account, ref, { siteAdmin: true });
    return json(
      {
        name: made.login,
        kind,
        admin,
        id: made.accountId,
        type: "User",
        owner: null,
        token: null,
        message:
          "A person makes their own tokens once signed in. Give them a one-time sign-in link, from a session you signed in to: POST /api/admin/signin/links " +
          JSON.stringify({ login: made.login }),
      },
      201,
    );
  }

  const owner = optText(v["owner"], "owner", MAX_LOGIN) ?? ACCEPTANCE_ORG;
  if (owner === "") return fail(422, "owner must be a user or organization");
  const slash = name.indexOf("/");
  const own = slash > 0 ? name.slice(slash + 1) : "";
  if (
    slash <= 0 ||
    name.slice(0, slash).toLowerCase() !== owner.toLowerCase() ||
    !validAgentName(own)
  )
    return fail(
      400,
      invalidLogin("invalid name: an agent is owner/name", name),
    );
  const [found] = await primary(reads(call.env.directory), [
    accountsByLoginsQuery([owner]),
  ] as const);
  const o = found[0];
  if (o === undefined || o.retired_at !== null)
    return fail(422, "owner must be a user or organization");
  if (v["placeholder"] === true) {
    if (o.type !== "Organization")
      return fail(422, "a placeholder is an organization's");
    const held = await makePlaceholder(
      {
        AccountDomain: call.env.AccountDomain,
        token: (await adminAccess(call.env, caller, req)).token,
      },
      { accountId: o.id },
      { name: own, createdAt: null },
    ).catch(takenAs409);
    return json(
      {
        name: held.agent.login,
        kind,
        admin: false,
        id: held.agent.accountId,
        type: "Bot",
        owner: o.login,
        token: null,
        placeholder: true,
      },
      held.created ? 201 : 200,
    );
  }
  const rebuild = rebuildOf(v["restore"]);
  const body: Agents.RebuildBody = {
    name: own,
    displayName: fullName === "" ? null : fullName,
    creator: rebuild.creator,
    grant: rebuild.grant,
    token: v["token"] !== false,
  };
  const made = await restoreOwnedAgent(
    {
      AccountDomain: call.env.AccountDomain,
      token: (await adminAccess(call.env, caller, req)).token,
    },
    { accountId: o.id },
    body,
  ).catch(takenAs409);
  return json(
    {
      name: made.agent.login,
      kind,
      admin: false,
      id: made.agent.accountId,
      type: "Bot",
      owner: o.login,
      token: made.token?.token ?? null,
      ...(v["restore"] !== undefined ? { restore: made.report } : {}),
    },
    201,
  );
}

export { postOrg, postPrincipal };

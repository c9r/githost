// A site administrator restores an account's pieces from a backup, at main's paths (scripts/backup.ts;
// program tests/parity/backup.ts B-21):
//
//   POST /api/admin/accounts/:login/identities {provider, issuer, subject, email?, createdAt?, lastUsedAt?}
//     → 201 {provider, subject, status: "linked"}, or 200 with status "already"
//
// A restored identity is a way into the person's account: whoever holds it at the provider signs in
// as them. So only a site administrator may link one, as on main. api refuses on sight what can't be
// one's own full credential (adminCaller: an agent, a connector, a fine-grained token: stricter than
// main, which took an administrator's fine-grained token too), and auth asks the caller's own Account
// whether they administer before it writes. The body is checked here first, with main's 400s, so a
// malformed one costs auth nothing.
//
// Subrequests: the caller's (CALLER_CALLS), auth's route (1), which makes three of its own: the
// administrator check, the person by login, the identity in signin.
//
//   DELETE /api/principals/:name/token
//     → 200 {login, organizations_without_owner: [{id, login}], more, complete}   (B-24)
//
// A site administrator revokes an account and the agents it made (main's revokeTree; backup.ts
// restores an account that was revoked so). Administrators only, as main: siteAdmin asks auth first,
// since the Account's own POST /revoke also admits an agent's owner. The name is a person's login or
// an agent's `owner/name` (one segment, `owner%2Fname`), read from the directory's primary, as
// backup.ts made it just before; 404 for no such live account. Then the Account's POST /revoke on
// the caller's seal, where the Account asks the caller's own Account once more and marks the revoke
// an administrator's, which only an administrator undoes. The answer names the organizations a
// person's revoke leaves with no owner who can act (admin-owners.ts). Subrequests: the caller's
// (CALLER_CALLS), auth's site-admin (1), the directory (1), the Account (1).
//
//   PUT /api/admin/accounts/:login/grant {grant, chosen?} → 200 {login, grant, chosen}   (B-22)
//
// A restored agent's grant, once its repositories are back (backup.ts's regrantAgents): main's
// API shape, {permissions, repositories: "all" | ["owner/name"], refs?, paths?, expires_at?},
// its repositories resolved to ids here (422 for one not here). Administrators only, never on a
// fine-grained token (adminCaller), as main. The agent's Account sets it with S(api, admin) only
// while it has the restore's empty grant (409 after); grants don't nest (#105), so its creator's
// doesn't bound it. With `chosen` ({by: login | null, at: ISO, grant}, as GET /api/admin/accounts/:name
// exported it), the choice a person made of it is put back with it (#105). `by` is a login, and a
// login here may be someone else's than when it was kept (another instance, or a name taken again),
// so it counts only for a person who is the agent's owner or in its chain as the restore rebuilt it
// (its Account's GET /tree). Any other (null, gone, no person, a stranger by that name) is attributed
// to the agent's owner when that's a person, else to the administrator restoring it, so a choice is
// never lost to no ceiling (rev-auth). Its grant's end may have passed. Subrequests: the caller's
// (CALLER_CALLS), auth's site-admin (1), the agent and the chooser on the directory's primary (1),
// both grants' repositories in one batch (≤1), the agent's GET /tree when a chooser is found (≤1),
// its Account's PUT /grant (1).
import { getTree, revokeAccount, setGrant } from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { restoreIdentity } from "@githost/auth/service-client";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  primary,
  reads,
  repoByNameQuery,
} from "@githost/directory/read";
import { parsePaths } from "@githost/repo/paths";
import { normalizePattern, validPattern } from "@githost/repo/patterns";
import type { IdentityRestoreBody } from "@githost/auth/service";
import { HttpError } from "@githost/lib/http-error";
import { unknownFields } from "@githost/rest/body";
import {
  adminAccess,
  adminCaller,
  siteAdmin,
  type AdminCall,
} from "./admin-ops.ts";
import { ownSeal } from "./instance-export.ts";

/** The sign-in providers an identity may be from: auth's. */
const PROVIDERS = ["github", "google", "oidc"] as const;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A string within `max` characters, never empty (main's `str`). */
function text(v: unknown, what: string, max: number): string {
  return typeof v === "string" && v !== "" && v.length <= max
    ? v
    : badRequest(what + " must be a string of at most " + String(max));
}

/** Milliseconds since 1970, or undefined when absent (main's). */
function time(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : badRequest(what + " must be milliseconds since 1970");
}

/** The email, trimmed and lowercased, or null; auth checks its domain. */
function email(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  const at = s.lastIndexOf("@");
  return at > 0 && at < s.length - 1 && s.length <= 254
    ? s
    : badRequest("not an email address");
}

async function readIdentity(request: Request): Promise<IdentityRestoreBody> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(v)) return badRequest("body must be a JSON object");
  const provider = PROVIDERS.find((p) => p === v["provider"]);
  if (provider === undefined)
    return badRequest("provider must be one of " + PROVIDERS.join(", "));
  return {
    provider,
    issuer: text(v["issuer"], "issuer", 500),
    subject: text(v["subject"], "subject", 255),
    email: email(v["email"]),
    createdAt: time(v["createdAt"], "createdAt"),
    lastUsedAt: time(v["lastUsedAt"], "lastUsedAt"),
  };
}

/**
 * @route POST /api/admin/accounts/:login/identities
 */
async function postAccountIdentity(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req } = await adminCaller(call);
  const body = await readIdentity(call.request);
  const made = await restoreIdentity(
    await adminAccess(call.env, caller, req),
    login,
    body,
  );
  return new Response(JSON.stringify(made), {
    status: made.status === "linked" ? 201 : 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** The longest name asked for: an agent's `owner/name` (main's 100 for each). */
const MAX_NAME = 201;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** A live account's id by a person's login or an agent's `owner/name`: one primary read. */
async function liveAccountId(call: AdminCall, name: string): Promise<number> {
  if (name === "" || name.length > MAX_NAME) return notFound();
  const isAgent = name.includes("/");
  const [accounts, agents] = await primary(reads(call.env.directory), [
    accountsByLoginsQuery(isAgent ? [] : [name]),
    agentsByLoginsQuery(isAgent ? [name] : []),
  ] as const);
  const account = accounts[0];
  if (account !== undefined && account.retired_at === null) return account.id;
  return agents[0]?.id ?? notFound();
}

/**
 * @route DELETE /api/principals/:name/token
 */
async function deletePrincipalToken(
  call: AdminCall,
  name: string,
): Promise<Response> {
  const { caller } = await siteAdmin(call);
  const accountId = await liveAccountId(call, name);
  const { withoutOwner } = await revokeAccount(
    { AccountDomain: call.env.AccountDomain, token: ownSeal(caller) },
    { accountId },
  );
  return Response.json({
    login: name,
    organizations_without_owner: withoutOwner?.organizations ?? [],
    more: withoutOwner?.more ?? false,
    complete: withoutOwner?.complete ?? true,
  });
}

/** main's grant limits: repositories and ref patterns. */
const MAX_GRANT_REPOS = 100;
const MAX_GRANT_REFS = 20;
/** `expiresAt`: main's older name for `expires_at`. */
const GRANT_FIELDS = [
  "permissions",
  "repositories",
  "refs",
  "paths",
  "expires_at",
  "expiresAt",
  "make_repositories",
  "models",
  "max_effort",
] as const;
const REQUIRED = "grant: required (an agent's grant can't be removed)";

const unprocessable = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

/** A grant as main's API takes it, before its repositories are resolved. */
interface GrantInput {
  readonly scopes: Readonly<Record<string, "read" | "write">>;
  readonly repositories: readonly string[] | "all";
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly expiresAt: number | null;
  /** githost's own: it may make repositories, and reaches those it makes. */
  readonly makesRepos: boolean;
  /** The models it may start agents on, and the most effort (auth checks both); null: any. */
  readonly models: readonly string[] | null;
  readonly effort: string | null;
}

/** main's parseGrant: 422 with its words for anything else. */
function grantInputOf(
  v: unknown,
  now: number,
  /** A kept choice's grant: its end may have passed since. */
  ended = false,
): GrantInput {
  if (!isRecord(v))
    return unprocessable(
      'grant must be an object: {"permissions", "repositories", "refs"?, "paths"?, "expires_at"?}',
    );
  const unknown = unknownFields(v, GRANT_FIELDS);
  if (unknown !== undefined) return unprocessable("grant: " + unknown);
  const p = v["permissions"];
  if (!isRecord(p))
    return unprocessable(
      'grant.permissions must be an object, e.g. {"contents": "write"}',
    );
  const scopes: Record<string, "read" | "write"> = {};
  for (const [k, level] of Object.entries(p)) {
    if (level !== "read" && level !== "write")
      return unprocessable(`permission ${k} must be read or write`);
    scopes[k] = level;
  }
  const r = v["repositories"];
  let repositories: readonly string[] | "all";
  if (r === undefined || r === "all") repositories = "all";
  else if (
    Array.isArray(r) &&
    r.length <= MAX_GRANT_REPOS &&
    r.every(
      (x): x is string => typeof x === "string" && /^[^/\s]+\/[^/\s]+$/.test(x),
    )
  )
    repositories = [...new Set(r.map((x) => x.toLowerCase()))];
  else
    return unprocessable(
      `grant.repositories must be "all" or a list of at most ${MAX_GRANT_REPOS} "owner/name"`,
    );
  const rawRefs = v["refs"];
  let refs: readonly string[] | null = null;
  if (rawRefs !== undefined && rawRefs !== null) {
    if (
      !Array.isArray(rawRefs) ||
      rawRefs.length === 0 ||
      rawRefs.length > MAX_GRANT_REFS ||
      !rawRefs.every(validPattern)
    )
      return unprocessable(
        `grant.refs must be a list of 1 to ${MAX_GRANT_REFS} ref patterns`,
      );
    refs = [...new Set(rawRefs.map(normalizePattern))];
  }
  const rawPaths = v["paths"];
  let paths: readonly string[] | null = null;
  if (rawPaths !== undefined && rawPaths !== null) {
    const parsed = parsePaths(rawPaths, "grant.paths");
    if (typeof parsed === "string") return unprocessable(parsed);
    paths = parsed;
  }
  const rawExpiry = v["expires_at"] ?? v["expiresAt"];
  let expiresAt: number | null = null;
  if (rawExpiry !== undefined && rawExpiry !== null) {
    expiresAt =
      typeof rawExpiry === "string" || typeof rawExpiry === "number"
        ? Date.parse(String(rawExpiry))
        : Number.NaN;
    if (!Number.isFinite(expiresAt) || (!ended && expiresAt <= now))
      return unprocessable(
        "grant.expires_at must be an ISO 8601 time in the future",
      );
  }
  const makes = v["make_repositories"] ?? null;
  if (makes !== null && typeof makes !== "boolean")
    return unprocessable("grant.make_repositories must be true or false");
  // Left out: what such a grant always could do, with every repository and administration: write.
  const makesRepos =
    makes ?? (repositories === "all" && scopes["administration"] === "write");
  const models = v["models"] ?? null;
  if (
    models !== null &&
    !(Array.isArray(models) && models.every((m) => typeof m === "string"))
  )
    return unprocessable("grant.models must be a list of model names, or null");
  const effort = v["max_effort"] ?? null;
  if (effort !== null && typeof effort !== "string")
    return unprocessable("grant.max_effort must be an effort, or null");
  return {
    scopes,
    repositories,
    refs,
    paths,
    expiresAt,
    makesRepos,
    models: models === null ? null : models.map(String),
    effort,
  };
}

/** A kept choice as the backup exported it, before its person and repositories are resolved. */
interface ChosenInput {
  readonly by: string | null;
  readonly at: number;
  readonly grant: GrantInput;
}

/** `chosen`: {by: login | null, at: ISO no later than now, grant}; null or absent: none. */
function chosenInputOf(v: unknown, now: number): ChosenInput | null {
  if (v === undefined || v === null) return null;
  if (!isRecord(v))
    return unprocessable('chosen must be {"by", "at", "grant"}');
  const unknown = unknownFields(v, ["by", "at", "grant"]);
  if (unknown !== undefined) return unprocessable("chosen: " + unknown);
  const by = v["by"] ?? null;
  if (by !== null && (typeof by !== "string" || by === "" || by.includes("/")))
    return unprocessable("chosen.by must be a person's login, or null");
  const rawAt = v["at"];
  const at = typeof rawAt === "string" ? Date.parse(rawAt) : Number.NaN;
  if (!Number.isFinite(at) || at <= 0 || at > now)
    return unprocessable("chosen.at must be an ISO 8601 time, not ahead");
  return { by, at, grant: grantInputOf(v["grant"], now, true) };
}

/** A grant in auth's terms, its repositories by id from `ids` (every name resolved already). */
function grantOf(
  input: GrantInput,
  ids: ReadonlyMap<string, number>,
): Agents.Grant {
  return {
    scopes: input.scopes,
    repos:
      input.repositories === "all"
        ? "all"
        : input.repositories.map((n) => ids.get(n) ?? 0),
    refs: input.refs,
    paths: input.paths,
    expiresAt: input.expiresAt,
    makesRepos: input.makesRepos,
    ...(input.models === null ? {} : { models: input.models }),
    ...(input.effort === null ? {} : { effort: input.effort }),
  };
}

/**
 * @route PUT /api/admin/accounts/:login/grant
 */
async function putAccountGrant(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const slash = login.indexOf("/");
  if (slash <= 0 || login.length > MAX_NAME) return notFoundAs("no such agent");
  let body: unknown;
  try {
    body = await call.request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  const v = isRecord(body) ? body["grant"] : undefined;
  if (v === undefined || v === null) return unprocessable(REQUIRED);
  const input = grantInputOf(v, req.now);
  const kept = chosenInputOf(
    isRecord(body) ? body["chosen"] : undefined,
    req.now,
  );
  const directory = reads(call.env.directory);
  const [agents, choosers] = await primary(directory, [
    agentsByLoginsQuery([login]),
    accountsByLoginsQuery(kept === null || kept.by === null ? [] : [kept.by]),
  ] as const);
  const agent = agents[0];
  if (agent === undefined) return notFoundAs("no such agent");
  const names = [
    ...new Set([
      ...(input.repositories === "all" ? [] : input.repositories),
      ...(kept === null || kept.grant.repositories === "all"
        ? []
        : kept.grant.repositories),
    ]),
  ];
  const found =
    names.length === 0
      ? []
      : await primary(
          directory,
          names.map((n) => {
            const i = n.indexOf("/");
            return repoByNameQuery(n.slice(0, i), n.slice(i + 1));
          }),
        );
  const ids = new Map<string, number>();
  const named = new Map<number, string>();
  for (const [i, n] of names.entries()) {
    const repo = found[i]?.[0];
    if (repo === undefined)
      return unprocessable(`grant.repositories: no repository ${n}`);
    ids.set(n, repo.id);
    named.set(repo.id, repo.owner + "/" + repo.name);
  }
  const grant = grantOf(input, ids);
  const auth = {
    AccountDomain: call.env.AccountDomain,
    token: (await adminAccess(call.env, caller, req)).token,
  };
  // The person who chose it, if still one here and one with standing over this agent: its owner, or
  // a person its chain runs through. Else its owner, if a person; else whoever restores it.
  const person = choosers.find(
    (a) => a.type === "User" && a.retired_at === null,
  );
  const chooser =
    person === undefined
      ? undefined
      : person.id === agent.owner_id ||
          (await getTree(auth, { accountId: agent.id })).chain.includes(
            person.id,
          )
        ? person
        : undefined;
  const by =
    chooser !== undefined
      ? { id: chooser.id, login: chooser.login }
      : agent.owner_type === "User"
        ? { id: agent.owner_id, login: agent.owner }
        : { id: caller.principal.id, login: caller.principal.login };
  const chosen: Agents.Chosen | null =
    kept === null
      ? null
      : { by: by.id, at: kept.at, grant: grantOf(kept.grant, ids) };
  const view = await setGrant(
    auth,
    { accountId: agent.id },
    { grant, version: null, chosen },
  );
  const set = view.grant ?? grant;
  return Response.json({
    login: agent.owner + "/" + agent.name,
    grant: {
      permissions: set.scopes,
      repositories:
        set.repos === "all"
          ? "all"
          : set.repos.map((id) => named.get(id) ?? "#" + String(id)),
      refs: set.refs,
      paths: set.paths,
      expires_at:
        set.expiresAt === null ? null : new Date(set.expiresAt).toISOString(),
      make_repositories: set.makesRepos,
      models: set.models ?? null,
      max_effort: set.effort ?? null,
    },
    chosen:
      kept === null
        ? null
        : { by: by.login, at: new Date(kept.at).toISOString() },
  });
}

const notFoundAs = (message: string): never => {
  throw new HttpError({ status: 404, type: "not-found", message });
};

export { deletePrincipalToken, postAccountIdentity, putAccountGrant };

// REST v3's reads of people, organizations and repositories (docs/api/v3.md), each one
// @githost/rest function on the caller's seal. The caller is authenticated once (caller-ops.ts);
// a request without a credential is anonymous, charged to its address. What any account,
// organization or repository shows the caller is its Domain's decision on the seal: api decides
// nothing about reach, and adds only GitHub's paging, Link, ETag and 301.
//
// Subrequests: the caller (CALLER_CALLS: the limiter, auth's verify on a miss), then the rest
// function's own bound (its BOUNDS), each route's sum in routes.ts.
import { credentialed, jobRefused } from "@githost/rest/names";
import { codeVersionOf } from "@githost/lib/code-version";
import { HttpError, acceptedPermissions } from "@githost/lib/http-error";
import { recordCredential } from "./credential-http.ts";
import { isSeal, type Principal } from "@githost/lib/claims";
import type { Meter } from "@githost/lib/ratelimit";
import { reads } from "@githost/directory/read";
import * as RepoClient from "@githost/repo/repo-client";
import type { Deps } from "@githost/rest/deps";
import * as Orgs from "@githost/rest/orgs";
import * as Me from "@githost/rest/me";
import * as Plans from "@githost/rest/plans";
import * as Pulls from "@githost/rest/pulls";
import type { MemberRoleFilter, TeamRoleFilter } from "@githost/rest/orgs";
import * as Repos from "@githost/rest/repos";
import * as Users from "@githost/rest/users";
import { authenticate, chargeAfter } from "../caller/caller-ops.ts";
import {
  authenticateJob,
  chargeJobAfter,
  jobReach,
  type JobClaims,
} from "../caller/job-caller.ts";
import { bearerOf, malformedAuthorization } from "../caller/caller.ts";
import { chargeAddress, chargeNow, NOW_LIMIT } from "@githost/lib/shed";
import { exportReader } from "../admin/instance-export.ts";
import { restoreWriter } from "../admin/instance-restore.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import { exportTokenReader } from "../admin/export-token.ts";
import type { Bindings } from "../cloudflare.ts";
import {
  MAX_BODY_BYTES,
  bodyTooLarge,
  boundedText,
  etagOf,
  json,
  movedResponse,
  notModified,
  notModifiedResponse,
  pageQueryOf,
  pageResponse,
} from "./rest-http.ts";
import {
  anonymousRate,
  enforceRate,
  rateLimitBody,
  meterFor,
  rateOf,
  recordLate,
  recordRate,
  refuseRate,
} from "./rate-http.ts";

/** What a REST call needs: the bindings, the request and its URL. */
interface RestCall {
  readonly env: Bindings;
  readonly request: Request;
  readonly url: URL;
}

/** A write: one unit of the core bucket, and a write's own count. */
const WRITE_METER: Meter = {
  resource: "core",
  cost: 1,
  write: true,
  conditional: false,
};

/** GET /rate_limit: free, and never refused once nothing remains. */
const FREE_METER: Meter = {
  resource: "core",
  cost: 0,
  write: false,
  conditional: false,
};

/** A read: one unit of the core bucket. */
const READ_METER: Meter = {
  resource: "core",
  cost: 1,
  write: false,
  conditional: false,
};

const limited = (retryAfter: number, verify = false): HttpError =>
  new HttpError({
    status: 429,
    type: "rate-limited",
    message: verify
      ? "Too many new credentials were checked from this address in the last minute; try again shortly. Your own rate limit isn't spent."
      : "API rate limit exceeded",
    retryAfter,
  });

/** The public origin without trailing slashes, or the request's own. */
function originOf(env: Bindings, url: URL): string {
  const o = env.PUBLIC_ORIGIN.trim().replace(/\/+$/, "");
  return o === "" ? url.origin : o;
}

/** Who a REST request is: its seal and principal (none for a stranger), its id and clock. */
interface RestCaller {
  readonly seal: string | undefined;
  /** The account asking; undefined for a stranger and for a job. */
  readonly principal: Principal | undefined;
  /** The CI job whose token (GITHUB_TOKEN) `seal` is: no account. */
  readonly job?: JobClaims | undefined;
  /**
   * The instance's scheduled backup, on the engine's claim (admin/instance-export.ts): no seal and
   * no principal, acting for site administrator `adminId`. Only its reads get here, and the two
   * that serve them (export-ops.ts claimFor, org-people-ops.ts standingOf) look for it first.
   */
  readonly instanceExport?:
    | {
        readonly adminId: number;
        /** A backup token's id (program#375), whose exports are recorded; undefined for the scheduled backup. */
        readonly token: string | undefined;
      }
    | undefined;
  readonly rid: string;
  readonly now: number;
}

/** GitHub's 401 for a credential refused or one that can't be read; `message` when there's more to say. */
function badCredentials(message = "Bad credentials"): HttpError {
  return new HttpError({
    status: 401,
    type: "bad_credentials",
    message,
  });
}

/**
 * Whether the request carries no credential, charged then to its address's limit for Agents pages
 * (NowLimiter) instead of its 60 a minute: 403 past it, as callerOf's. A request with one is
 * callerOf's to charge.
 */
async function strangerWatching(call: RestCall): Promise<boolean> {
  const { env, request } = call;
  if (request.headers.has("authorization")) return false;
  const ok = await chargeNow(
    env.NowLimiter,
    request.headers.get("cf-connecting-ip"),
  );
  enforceRate(
    request,
    { kind: "anonymous" },
    anonymousRate(ok, Date.now(), NOW_LIMIT),
  );
  return true;
}

/**
 * The caller, once: a stranger charged to its address, or a credential authenticated (the seal
 * cache, auth's verify on a miss) and charged by `meter`, or, for a conditional read, once its
 * answer is known (settleRate). 401 for a refused credential, 429 when shed.
 */
async function callerOf(call: RestCall, asked: Meter): Promise<RestCaller> {
  const { env, request } = call;
  const meter = meterFor(request, asked);
  const ip = request.headers.get("cf-connecting-ip");
  const rid = request.headers.get("cf-ray") ?? crypto.randomUUID();
  const now = Date.now();
  const authorization = request.headers.get("authorization");
  if (malformedAuthorization(authorization)) throw badCredentials();
  const credential = bearerOf(authorization);
  if (credential === undefined) {
    const ok = await chargeAddress(env.AnonLimiter, ip);
    enforceRate(request, { kind: "anonymous" }, anonymousRate(ok, now));
    return { seal: undefined, principal: undefined, rid, now };
  }
  if (isSeal(credential)) {
    const reader = await exportReader(call);
    if (reader !== undefined)
      return {
        seal: undefined,
        principal: undefined,
        instanceExport: {
          adminId: reader.caller.principal.id,
          token: undefined,
        },
        rid: reader.req.rid,
        now: reader.req.now,
      };
    // A restore's request, as the administrator who started it (admin/instance-restore.ts).
    const writer = await restoreWriter(call);
    if (writer !== undefined)
      return {
        seal: writer.caller.seal,
        principal: writer.caller.principal,
        rid: writer.req.rid,
        now: writer.req.now,
      };
    return await jobCaller(call, credential, meter, { ip, rid, now });
  }
  const who = await authenticate(env, credential, { ip, rid, meter, now });
  if (who.kind === "refused") throw badCredentials(who.message);
  if (who.kind === "limited")
    throw limited(who.retryAfter, who.verify === true);
  if (who.kind === "over")
    refuseRate(
      request,
      {
        kind: "account",
        id: who.principal?.id,
        login: who.principal?.login,
        owner: who.principal?.owner,
      },
      who.rate,
    );
  recordCredential(request, who.caller.principal);
  const backup = await exportTokenReader(
    env,
    who.caller.principal,
    { rid, now },
    request,
  );
  // A backup's token's one write is starting and ending an export, which it's held to already.
  if (backup === undefined)
    refuseFineGrainedWrite(request, call.url, who.caller.principal);
  if (meter.conditional)
    recordLate(request, () => chargeAfter(env, who.caller.principal, rid));
  if (who.caller.rate !== null)
    recordRate(
      request,
      {
        kind: "account",
        id: who.caller.principal.id,
        login: who.caller.principal.login,
        owner: who.caller.principal.owner,
      },
      who.caller.rate,
    );
  // A backup's token (#375): served as the scheduled backup is, for the administrator who made it.
  if (backup !== undefined)
    return {
      seal: undefined,
      principal: undefined,
      instanceExport: { adminId: backup.id, token: backup.token },
      rid,
      now,
    };
  return {
    seal: who.caller.seal,
    principal: who.caller.principal,
    rid,
    now,
  };
}

/**
 * callerOf for a CI job's token. What it reaches is decided once, by path (jobReach), so a route
 * that's an account's refuses it without knowing of jobs; a repository's passes its seal on.
 */
async function jobCaller(
  call: RestCall,
  seal: string,
  meter: Meter,
  req: {
    readonly ip: string | null;
    readonly rid: string;
    readonly now: number;
  },
): Promise<RestCaller> {
  const { env, request } = call;
  const { ip, rid, now } = req;
  const who = await authenticateJob(env, seal, { ip, meter, now });
  if (who.kind === "refused") throw badCredentials();
  if (who.kind === "limited") throw limited(who.retryAfter);
  if (who.kind === "over") refuseRate(request, { kind: "job" }, who.rate);
  const { job, rate } = who;
  if (meter.conditional)
    recordLate(request, () => chargeJobAfter(env, seal, job));
  recordRate(request, { kind: "job" }, rate);
  const reach = jobReach(request.method, call.url.pathname);
  if (reach === "refused") throw jobRefused();
  return reach === "stranger"
    ? { seal: undefined, principal: undefined, rid, now }
    : { seal, principal: undefined, job, rid, now };
}

/**
 * A fine-grained token's account- or org-level write, decided here once for every route, as main's
 * v3 router did (auth/can.ts fineGrainedWrite): its repositories and permissions describe
 * repositories, so a write that isn't a repository's is refused 403 unless it opts in. A repository's keys
 * (/api/repos/:owner/:repo/keys) are its own, and its Repo decides. Creating a
 * repository does with every repository and administration: write (GitHub's rule; the Domain's
 * creator.ts checks it again); the caller's own inbox does. Managing an organization's agents does
 * for a token with its "agents: write", which auth checks against the agent. GraphQL is decided by its
 * operation, not its path: each names a repository, whose Domain decides, but createRepository, which
 * takes refuseNarrowCreate as REST's does (graphql-ops.ts). A new route is refused by default.
 */
function refuseFineGrainedWrite(
  request: Request,
  url: URL,
  principal: Principal,
): void {
  const token = principal.token;
  if (token === null || request.method === "GET" || request.method === "HEAD")
    return;
  const path = url.pathname;
  // A deleted repository is one still, by its id: its Repo decides, as for a live one.
  if (/^\/api\/v3\/(repos|repositories|deleted-repos)\//.test(path)) return;
  if (/^\/api\/v3\/notifications(\/|$)/.test(path)) return;
  // A repository's keys: the Repo decides, by the token's secrets permission and its repositories.
  if (/^\/api\/repos\/[^/]+\/[^/]+\/keys(\/|$)/.test(path)) return;
  // An agent saying what it's on changes no account: a fine-grained token is what most agents hold.
  if (request.method === "POST" && /^\/api\/v3\/user\/statuses\/?$/.test(path))
    return;
  if (path === "/api/graphql") return;
  // An agent's own browser link: a fine-grained token's opens pages narrowed as the token is. Only an
  // agent's: a person's is refused here, and again by auth (notPersonsToken), so neither refusal
  // stands alone on the path that turns a token into a browser.
  if (
    principal.kind === "agent" &&
    request.method === "POST" &&
    /^\/api\/v3\/user\/web-session\/?$/.test(path)
  )
    return;
  if (
    token.agentsOrg !== null &&
    (request.method === "POST"
      ? /^\/api\/v3\/orgs\/[^/]+\/agents\/?$/.test(path) ||
        /^\/api\/v3\/agents\/[^/]+\/[^/]+\/(revoke|token)\/?$/.test(path)
      : request.method === "PUT" &&
        /^\/api\/v3\/agents\/[^/]+\/[^/]+\/grant\/?$/.test(path))
  )
    return;
  if (
    request.method === "POST" &&
    /^\/api\/v3\/(user|orgs\/[^/]+)\/repos\/?$/.test(path)
  ) {
    refuseNarrowCreate(principal);
    return;
  }
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "this token can't change accounts or organizations: sign in on the web, or use a full-access token from Settings › Tokens",
  });
}

/** 403 for a fine-grained token that can't create a repository: it needs every one, and administration: write. */
function refuseNarrowCreate(principal: Principal): void {
  const token = principal.token;
  if (
    token === null ||
    (token.repos === "all" && token.scopes.administration === "write")
  )
    return;
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      'fine-grained tokens can\'t create repositories without repositories "all" and administration: write; use a session or a full-access token',
    accepted: acceptedPermissions([[["administration", "write"]]]),
  });
}

/**
 * What @githost/rest takes for `caller`: auth's and repo's objects on the caller's seal (none for
 * a stranger), repo's merged reads with S(api, reads) on the seal, the directory and the origin. A
 * job's seal goes to Repo objects alone: auth, the Tenants and the Inboxes are accounts'.
 */
async function depsFor(call: RestCall, caller: RestCaller): Promise<Deps> {
  const { env, url } = call;
  const { seal } = caller;
  const readsToken = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "reads",
      acting: seal === undefined ? { kind: "anonymous" } : { kind: "on", seal },
      rid: caller.rid,
    },
    caller.now,
  );
  const repo = { RepoDomain: env.RepoDomain, token: seal };
  const own = caller.job === undefined ? seal : undefined;
  return {
    origin: originOf(env, url),
    directory: reads(env.directory),
    auth: { AccountDomain: env.AccountDomain, token: own },
    tenant: { TenantDomain: env.TenantDomain, token: own },
    reads: { RepoService: env.RepoService, token: readsToken },
    repo: { get: async (ref) => await RepoClient.get(repo, ref.repoId) },
    collab: repo,
    code: async () => ({
      RepoService: env.RepoService,
      claim: await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: "code",
          acting:
            seal === undefined ? { kind: "anonymous" } : { kind: "on", seal },
          rid: caller.rid,
        },
        caller.now,
      ),
    }),
    inbox: { InboxDomain: env.InboxDomain, token: own },
    viewer:
      caller.principal === undefined
        ? undefined
        : {
            accountId: caller.principal.id,
            ownerId: caller.principal.owner,
          },
    job: caller.job !== undefined,
  };
}

/** The caller and what @githost/rest takes for it. */
async function depsOf(call: RestCall, meter = READ_METER): Promise<Deps> {
  return await depsFor(call, await callerOf(call, meter));
}

/** `?role=` of an org's members: all, admin or member. */
function roleOf(url: URL): MemberRoleFilter | undefined {
  const r = url.searchParams.get("role");
  if (r === null) return undefined;
  if (r === "all" || r === "admin" || r === "member") return r;
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "role must be all, admin or member",
  });
}

/** `?role=` of a team's members: all, member or maintainer. */
function teamRoleOf(url: URL): TeamRoleFilter | undefined {
  const r = url.searchParams.get("role");
  if (r === null) return undefined;
  if (r === "all" || r === "member" || r === "maintainer") return r;
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "role must be all, member or maintainer",
  });
}

/** @route GET /api/v3/users/:username */
async function getUser(call: RestCall, login: string): Promise<Response> {
  return json(await Users.getUser(await depsOf(call), login));
}

/** @route GET /api/v3/user */
async function getViewer(call: RestCall): Promise<Response> {
  return json(await Users.getViewer(await depsOf(call)));
}

/** @route GET /api/me */
async function getMe(call: RestCall): Promise<Response> {
  return json(await Me.viewerMe(await depsOf(call)));
}

/** @route GET /api/v3/user/plan */
async function getViewerPlan(call: RestCall): Promise<Response> {
  return json(await Plans.viewerPlan(await depsOf(call)));
}

/** @route GET /api/v3/users/:username/repos */
async function getUserRepos(call: RestCall, login: string): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Users.userRepos(deps, login, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/user/repos */
async function getViewerRepos(call: RestCall): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Users.accountRepos(deps, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/user/orgs */
async function getViewerOrgs(call: RestCall): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Orgs.userOrgs(deps, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org */
async function getOrg(call: RestCall, login: string): Promise<Response> {
  return json(await Orgs.getOrg(await depsOf(call), login));
}

/** @route GET /api/v3/orgs/:org/repos */
async function getOrgRepos(call: RestCall, login: string): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Orgs.orgRepos(deps, login, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/members */
async function getOrgMembers(call: RestCall, login: string): Promise<Response> {
  const role = roleOf(call.url);
  const deps = await depsOf(call);
  const page = await Orgs.orgMembers(deps, login, {
    ...pageQueryOf(call.url),
    role,
  });
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/teams */
async function getOrgTeams(call: RestCall, login: string): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Orgs.orgTeams(deps, login, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/members/:username */
async function getOrgMember(
  call: RestCall,
  login: string,
  username: string,
): Promise<Response> {
  await Orgs.orgMember(await depsOf(call), login, username);
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/orgs/:org/memberships/:username */
async function getOrgMembership(
  call: RestCall,
  login: string,
  username: string,
): Promise<Response> {
  return json(await Orgs.orgMembership(await depsOf(call), login, username));
}

/** @route GET /api/v3/orgs/:org/teams/:team_slug */
async function getOrgTeam(
  call: RestCall,
  login: string,
  slug: string,
): Promise<Response> {
  return json(await Orgs.orgTeam(await depsOf(call), login, slug));
}

/** @route GET /api/v3/orgs/:org/teams/:team_slug/members */
async function getOrgTeamMembers(
  call: RestCall,
  login: string,
  slug: string,
): Promise<Response> {
  const role = teamRoleOf(call.url);
  const deps = await depsOf(call);
  const page = await Orgs.orgTeamMembers(deps, login, slug, {
    ...pageQueryOf(call.url),
    role,
  });
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/teams/:team_slug/memberships/:username */
async function getOrgTeamMembership(
  call: RestCall,
  login: string,
  slug: string,
  username: string,
): Promise<Response> {
  return json(
    await Orgs.orgTeamMembership(await depsOf(call), login, slug, username),
  );
}

/** @route GET /api/v3/repos/:owner/:repo */
async function getRepo(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const found = await Repos.getRepo(await depsOf(call), owner, name);
  if (found.redirected) return movedResponse(found.url);
  const etag = etagOf(found.version);
  if (notModified(call.request, etag)) return notModifiedResponse(etag);
  return json(found.repository, 200, { ETag: etag });
}

/**
 * The request's JSON object body: 413 past `max` (MAX_BODY_BYTES unless a route takes more; read
 * as it streams, never held whole), 400 for anything but an object.
 */
async function bodyOf(
  request: Request,
  max: number = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const text = await boundedText(request, max);
  if (text === undefined) throw bodyTooLarge(max);
  // No body at all is an empty object, as GitHub reads it (gh's POST forks sends none).
  if (text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Problems parsing JSON",
    });
  return { ...value };
}

/** @route POST /api/v3/repos/:owner/:repo/pulls */
async function postPull(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  const pull = await Pulls.createPull(deps, owner, name, body);
  return json(pull, 201, { Location: pull.url });
}

/**
 * GET /rate_limit: the caller's buckets as its charge (free) left them; an anonymous caller's are
 * its address's limit.
 */
async function getRateLimit(call: RestCall): Promise<Response> {
  await callerOf(call, FREE_METER);
  const rate = rateOf(call.request);
  if (rate === undefined)
    throw new HttpError({
      status: 500,
      message: "the caller was authenticated but not charged",
    });
  return json(rateLimitBody(rate));
}

/**
 * @route GET /api/v3
 * The API's root, as GitHub's: where its main resources are. gh reads it for the credential's
 * headers (`gh auth status`), so it authenticates and charges as any read does.
 */
async function getRoot(call: RestCall): Promise<Response> {
  await callerOf(call, READ_METER);
  const api = call.url.origin + "/api/v3";
  return json({
    current_user_url: api + "/user",
    current_user_repositories_url:
      api + "/user/repos{?type,page,per_page,sort}",
    issues_url: api + "/issues",
    notifications_url: api + "/notifications",
    organization_url: api + "/orgs/{org}",
    rate_limit_url: api + "/rate_limit",
    repository_url: api + "/repos/{owner}/{repo}",
    user_url: api + "/users/{user}",
  });
}

/**
 * @route GET /api/v3/meta
 * The instance's meta, in GitHub's shape: `verifiable_password_authentication` false, since githost
 * takes no password over git or the API, and githost's own `githost_version`, the commit this
 * instance was deployed from (its version's tag; null where no deploy tagged it). Not GHES's
 * `installed_version`: clients read that as a GHES release to decide what the server supports, and
 * a commit, or any version made up for it, would turn their features off (rev-wire). GitHub.com's
 * lists of its own address ranges and SSH keys have no githost counterpart and aren't answered. It
 * authenticates and charges as any read does; the version needs no call.
 */
async function getMeta(call: RestCall): Promise<Response> {
  await callerOf(call, READ_METER);
  return json({
    verifiable_password_authentication: false,
    githost_version: codeVersionOf(call.env.VERSION, call.env.GITHOST_COMMIT)
      .tag,
  });
}

/** @route GET /api/v3/repositories/:id */
async function getRepoById(call: RestCall, id: string): Promise<Response> {
  const n = Number(id);
  if (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(n))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const found = await Repos.getRepoById(await depsOf(call), n);
  const etag = etagOf(found.version);
  if (notModified(call.request, etag)) return notModifiedResponse(etag);
  return json(found.repository, 200, { ETag: etag });
}

export type { RestCall, RestCaller };
export {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  strangerWatching,
  depsFor,
  depsOf,
  getMeta,
  originOf,
  refuseNarrowCreate,
  getOrg,
  getOrgMember,
  getOrgMembers,
  getOrgMembership,
  getOrgRepos,
  getOrgTeam,
  getOrgTeamMembers,
  getOrgTeamMembership,
  getOrgTeams,
  getRepo,
  getRateLimit,
  getRoot,
  getRepoById,
  getUser,
  getViewer,
  getMe,
  getViewerPlan,
  getUserRepos,
  getViewerOrgs,
  getViewerRepos,
  postPull,
};

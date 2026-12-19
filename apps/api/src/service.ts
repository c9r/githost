// api's service scope (backend-service): every route is here, since api defines no Domain. The
// acceptance interface's three (acceptance/), an administrator's sign-in links (admin/) and REST v3
// (rest/), through @githost/rest's compositions, and GraphQL (graphql/) on the same. routes.ts
// API_ROUTES lists them, with what each accepts and its bound.
import { WorkerEntrypoint } from "cloudflare:workers";
import { isWikiNamed, reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import * as Acceptance from "./acceptance/acceptance.ts";
import * as AcceptanceOps from "./acceptance/acceptance-ops.ts";
import * as AdminAccounts from "./admin/admin-accounts.ts";
import * as LegacyAccounts from "./rest/legacy-accounts-ops.ts";
import * as AdminGrants from "./admin/admin-grants.ts";
import * as AdminBackup from "./admin/admin-backup.ts";
import * as AdminRestore from "./admin/admin-restore.ts";
import * as AdminPitr from "./admin/admin-pitr.ts";
import * as AdminCaps from "./admin/admin-caps.ts";
import * as AdminRefused from "./admin/admin-refused.ts";
import * as AdminAccountBackup from "./admin/admin-account-backup.ts";
import * as AdminOwners from "./admin/admin-owners.ts";
import * as AdminLists from "./admin/admin-lists.ts";
import * as AdminPlaces from "./admin/admin-places.ts";
import * as AdminSignIn from "./admin/admin-signin.ts";
import * as AdminRepos from "./admin/admin-repos.ts";
import { routeAdminProjects } from "./admin/admin-projects.ts";
import { postRestoredRepo } from "./admin/admin-restored-repo.ts";
import * as AdminNotifyStats from "./admin/admin-notify-stats.ts";
import * as AdminOps from "./admin/admin-ops.ts";
import * as PrincipalsOps from "./rest/principals-ops.ts";
import * as CachesOps from "./rest/ci-caches-ops.ts";
import * as SecretsOps from "./rest/ci-secrets-ops.ts";
import * as CiOps from "./rest/ci-ops.ts";
import * as IssuesOps from "./rest/issues-ops.ts";
import * as PullsOps from "./rest/pulls-ops.ts";
import * as ReviewsOps from "./rest/reviews-ops.ts";
import * as CodeOps from "./rest/code-ops.ts";
import * as GitObjectsOps from "./rest/git-objects-ops.ts";
import * as ContentsOps from "./rest/contents-ops.ts";
import * as ProvenanceOps from "./rest/provenance-ops.ts";
import * as RecordOps from "./rest/record-ops.ts";
import * as RepoKeysOps from "./rest/repo-keys-ops.ts";
import * as RepoMirrorOps from "./rest/repo-mirror-ops.ts";
import { exportRoute, restoreRoute } from "./rest/export-ops.ts";
import { importsRoute } from "./rest/imports-ops.ts";
import { routeTunnels } from "./rest/tunnels-ops.ts";
import * as WebhooksOps from "./rest/webhooks-ops.ts";
import * as NotificationsOps from "./rest/notifications-ops.ts";
import * as WatchesOps from "./rest/watches-ops.ts";
import * as DecisionsOps from "./rest/decisions-ops.ts";
import * as ReleasesOps from "./rest/releases-ops.ts";
import * as DeploymentsOps from "./rest/deployments-ops.ts";
import * as InstanceOps from "./rest/instance-ops.ts";
import * as PushHooksOps from "./rest/pushhooks-ops.ts";
import * as UserInbox from "./rest/user-inbox-ops.ts";
import * as DeletedRepos from "./rest/deleted-repos-ops.ts";
import * as UserAgents from "./rest/user-agents-ops.ts";
import * as CodespacesOps from "./rest/codespaces-ops.ts";
import * as ReachOps from "./rest/reach-ops.ts";
import * as OrgPeopleOps from "./rest/org-people-ops.ts";
import * as OrgV3Ops from "./rest/org-v3-ops.ts";
import * as ProjectsOps from "./rest/projects-ops.ts";
import * as RepoTeamGrantOps from "./rest/repo-team-grant-ops.ts";
import * as CollaboratorOps from "./rest/collaborator-ops.ts";
import * as ReposOps from "./rest/repos-ops.ts";
import * as ClaudeKeyOps from "./rest/claude-key-ops.ts";
import * as CodespacesSecretsOps from "./rest/codespaces-secrets-ops.ts";
import * as RunnersOps from "./rest/runners-ops.ts";
import * as MessagesOps from "./rest/messages-ops.ts";
import * as GoalOps from "./rest/goal-ops.ts";
import * as SessionsOps from "./rest/sessions-ops.ts";
import * as RepoAgentsOps from "./rest/repo-agents-ops.ts";
import * as StatusesOps from "./rest/statuses-ops.ts";
import * as TimelineOps from "./rest/timeline-ops.ts";
import * as TokensOps from "./rest/tokens-ops.ts";
import * as AppsOps from "./rest/apps-ops.ts";
import * as RestOps from "./rest/rest-ops.ts";
import {
  RateRefused,
  rateOf,
  refusedResponse,
  requestLine,
  settleRate,
} from "./rest/rate-http.ts";
import { answerStranger } from "./rest/strangers.ts";
import * as KeyOps from "./runner/key-ops.ts";
import * as RunnerOps from "./runner/runner-ops.ts";
import { runnerProtocol } from "./runner/runner-protocol.ts";
import { postGraphql } from "./graphql/graphql-ops.ts";
import type { Bindings, Env } from "./cloudflare.ts";
import { Budget, budgeted } from "@githost/lib/subrequest-budget";
import { exportReader } from "./admin/instance-export.ts";
import { restoreWriter } from "./admin/instance-restore.ts";
import { apiMaxSubrequests } from "./routes.ts";
import { mediaTypeFor, planLimitResponse } from "./rest/rest-http.ts";
import { stampCredential } from "./rest/credential-http.ts";
import { asRead, conventional, withoutBody } from "./rest/conventions.ts";

/** An import's id (repo's imports.ts IMPORT_ID). */
const IMPORT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ApiRouting = Routing<Bindings>;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
};

/** The request's id, for the callees' logs. */
function ridOf(request: Request): string {
  return request.headers.get("cf-ray") ?? crypto.randomUUID();
}

/** Which acceptance endpoint a path and method name, if any: matched before the token is read. */
type AcceptanceEndpoint =
  | { readonly kind: "agents" }
  | { readonly kind: "repos" }
  | { readonly kind: "log"; readonly name: string };

function acceptanceEndpoint(
  method: string,
  path: string,
): AcceptanceEndpoint | undefined {
  const [first, rest] = nextPathSegment(path);
  if (first === "agents" && isPathEnd(rest) && method === "POST")
    return { kind: "agents" };
  if (first !== "repos") return undefined;
  if (isPathEnd(rest)) return method === "POST" ? { kind: "repos" } : undefined;
  const [name, tail] = nextPathSegment(rest);
  const [log, end] = nextPathSegment(tail);
  return name !== undefined &&
    name !== "" &&
    log === "log" &&
    isPathEnd(end) &&
    method === "GET"
    ? { kind: "log", name }
    : undefined;
}

/**
 * @route /acceptance
 */
async function routeAcceptance(routing: ApiRouting): Promise<Response> {
  const { env, request } = routing;
  const endpoint = acceptanceEndpoint(request.method, routing.path);
  if (endpoint === undefined) return Acceptance.refuse(404, "not found");
  // An instance that didn't ask for the interface doesn't have it: no door, not a locked one.
  const token = env.ACCEPTANCE_TOKEN ?? "";
  if (token === "") return Acceptance.refuse(404, "not found");
  if (
    !(await Acceptance.isAcceptanceAdmin(
      request.headers.get("authorization"),
      token,
    ))
  )
    return Acceptance.refuse(401, "unauthorized");
  const call: AcceptanceOps.AcceptanceCall = {
    env,
    url: routing.url,
    request,
    rid: ridOf(request),
    now: Date.now(),
  };
  switch (endpoint.kind) {
    case "agents":
      return await AcceptanceOps.postAgents(call);
    case "repos":
      return await AcceptanceOps.postRepos(call);
    case "log":
      return await AcceptanceOps.getLog(call, endpoint.name);
  }
}

/**
 * @route /api/admin/signin/links
 */
async function routeSignInLinks(routing: ApiRouting): Promise<Response> {
  const call: AdminOps.AdminCall = {
    env: routing.env,
    request: routing.request,
  };
  const method = routing.request.method;
  if (isPathEnd(routing.path))
    return method === "POST"
      ? await AdminOps.postSignInLink(call)
      : notAllowed();
  const [login, end] = nextPathSegment(routing.path);
  if (login === undefined || login === "" || !isPathEnd(end)) return notFound();
  return method === "DELETE"
    ? await AdminOps.deleteSignInLinkOf(call, login)
    : notAllowed();
}

const adminCall = (routing: ApiRouting): AdminOps.AdminCall => ({
  env: routing.env,
  request: routing.request,
});

/**
 * @route /api/admin/signin
 * The sign-in settings and invitations (admin/admin-signin.ts); links are routeSignInLinks'.
 */
async function routeSignIn(routing: ApiRouting): Promise<Response> {
  const call = adminCall(routing);
  const method = routing.request.method;
  if (isPathEnd(routing.path))
    return method === "GET"
      ? await AdminSignIn.getSignIn(call)
      : method === "PUT"
        ? await AdminSignIn.putSignIn(call)
        : notAllowed();
  const [invites, end] = nextPathSegment(routing.path);
  if (invites === "invites" && isPathEnd(end))
    return method === "POST"
      ? await AdminSignIn.postInvite(call)
      : notAllowed();
  return notFound();
}

/**
 * @route /api/admin
 * An administrator's instance-wide routes (admin/): each refuses all but a site administrator.
 */
async function routeAdmin(routing: ApiRouting): Promise<Response> {
  const call: AdminOps.AdminCall = {
    env: routing.env,
    request: routing.request,
  };
  const s = segmentsOf(routing.path);
  if (s === undefined) return notFound();
  const get =
    routing.request.method === "GET" || routing.request.method === "HEAD";
  if (s.length === 1 && s[0] === "repos")
    return get
      ? await AdminLists.getInstanceRepos(call)
      : routing.request.method === "POST"
        ? await postRestoredRepo(call)
        : notAllowed();
  if (s[0] === "projects") return await routeAdminProjects(call, s.slice(1));
  // One account as a backup carries it (an agent's `owner/name` as one segment, `owner%2Fname`).
  if (s.length === 2 && s[0] === "accounts" && s[1] !== undefined)
    return get
      ? await AdminAccountBackup.getAdminAccount(call, s[1])
      : notAllowed();
  if (s.length === 2 && s[0] === "export" && s[1] === "accounts")
    return get ? await AdminLists.getAccountsExport(call) : notAllowed();
  if (s.length === 1 && s[0] === "backup")
    return get
      ? await AdminBackup.getBackup(call)
      : routing.request.method === "POST"
        ? await AdminBackup.postBackup(call)
        : notAllowed();
  if (s.length === 1 && s[0] === "restore")
    return get
      ? await AdminRestore.getRestore(call)
      : routing.request.method === "POST"
        ? await AdminRestore.postRestore(call)
        : notAllowed();
  if (s.length === 2 && s[0] === "instance" && s[1] === "deploy")
    return routing.request.method === "POST"
      ? await AdminBackup.postDeploy(call)
      : notAllowed();
  if (s.length === 1 && s[0] === "pitr")
    return routing.request.method === "POST"
      ? await AdminPitr.postPitr(call)
      : notAllowed();
  const [area, repo, kept, expire] = s;
  if (
    s.length === 3 &&
    area === "repos" &&
    repo !== undefined &&
    kept === "reclaim"
  )
    return get
      ? await AdminRepos.getReclaimState(call, repo)
      : routing.request.method === "POST"
        ? await AdminRepos.postReclaim(call, repo)
        : notAllowed();
  if (
    s.length === 3 &&
    area === "repos" &&
    repo !== undefined &&
    kept === "check"
  )
    // A GET only: it may start a check, which a HEAD mustn't.
    return routing.request.method === "GET"
      ? await AdminRepos.getCheck(call, repo)
      : notAllowed();
  if (
    s.length === 4 &&
    area === "repos" &&
    repo !== undefined &&
    kept === "kept" &&
    expire === "expire"
  )
    return routing.request.method === "POST"
      ? await AdminRepos.postKeptExpire(call, repo)
      : notAllowed();
  const [, org, members, member] = s;
  if (s.length === 2 && area === "orgs" && org === "without-owner")
    return routing.request.method === "GET"
      ? await AdminOwners.getOrgsWithoutOwner(call)
      : notAllowed();
  if (
    s.length === 4 &&
    area === "orgs" &&
    org !== undefined &&
    members === "members" &&
    member !== undefined
  )
    return routing.request.method === "PUT"
      ? await OrgPeopleOps.putRestoredMember(call, org, member)
      : notAllowed();
  // An account by login (backup.ts's restore of its pieces).
  const [, account, piece] = s;
  if (
    s.length === 3 &&
    area === "accounts" &&
    account !== undefined &&
    piece === "identities"
  )
    return routing.request.method === "POST"
      ? await AdminAccounts.postAccountIdentity(call, account)
      : notAllowed();
  if (
    s.length === 3 &&
    area === "accounts" &&
    account !== undefined &&
    piece === "owns-alone"
  )
    return routing.request.method === "GET"
      ? await AdminOwners.getOwnsAlone(call, account)
      : notAllowed();
  if (
    s.length === 3 &&
    area === "accounts" &&
    account !== undefined &&
    piece === "grant"
  )
    return routing.request.method === "PUT"
      ? await AdminAccounts.putAccountGrant(call, account)
      : notAllowed();
  // The repository as one segment (`owner%2Fname`, as backup.ts sends it).
  const [, full, grants, login] = s;
  if (
    s.length === 4 &&
    area === "repos" &&
    full !== undefined &&
    grants === "grants" &&
    login !== undefined
  )
    return routing.request.method === "PUT"
      ? await AdminGrants.putRestoredGrant(call, full, login)
      : notAllowed();
  return notFound();
}

/** A path's segments, decoded; undefined when one doesn't decode or is empty. */
function segmentsOf(path: string): string[] | undefined {
  const out: string[] = [];
  let rest = path;
  while (!isPathEnd(rest)) {
    const [s, tail] = nextPathSegment(rest);
    if (s === undefined || s === "") return undefined;
    try {
      out.push(decodeURIComponent(s));
    } catch {
      return undefined;
    }
    rest = tail;
  }
  return out;
}

/** What an account's path may name past its login (`/users/<login>/<what>/…`). */
const UNDER_USER = new Set([
  "sessions",
  "goal",
  "statuses",
  "timeline",
  "tokens",
  "retire",
  "repository_invitations",
  "adopt",
  "reassign",
  "model",
  "suspended",
  "remove",
  "budget",
  "usage",
  "messages",
]);

/**
 * `/users/<login>/<what>/…` (segments past `/api/v3`): the login, a person's or an agent's
 * `owner/name` as one segment (%2F) or two, what it names and the segments after. A person's
 * `<what>` wins when the second segment is one, so an agent's own name can't shadow it.
 */
function underUser(
  s: readonly string[],
):
  | { readonly login: string; readonly what: string; readonly rest: string[] }
  | undefined {
  const [a, b, c, d] = s;
  if (a !== "users" || b === undefined || c === undefined) return undefined;
  if (UNDER_USER.has(c)) return { login: b, what: c, rest: s.slice(3) };
  if (!b.includes("/") && d !== undefined && UNDER_USER.has(d))
    return { login: b + "/" + c, what: d, rest: s.slice(4) };
  return undefined;
}

/**
 * @route /api/v3
 */
/** `routing`, its `/repos/:owner/:name` renamed to one no repository can have (`~` is never in a name). */
function asNoRepository(routing: ApiRouting): ApiRouting {
  const raw = routing.path.split("/");
  raw[3] = "~" + (raw[3] ?? "");
  const path = raw.join("/");
  const url = new URL(routing.url);
  if (url.pathname.endsWith(routing.path))
    url.pathname =
      url.pathname.slice(0, url.pathname.length - routing.path.length) + path;
  return { ...routing, path, url };
}

async function routeV3(routing: ApiRouting): Promise<Response> {
  const s = segmentsOf(routing.path);
  if (s === undefined) return notFound();
  const call: RestOps.RestCall = {
    env: routing.env,
    request: routing.request,
    url: routing.url,
  };
  const get = (answer: () => Promise<Response>): Promise<Response> =>
    routing.request.method === "GET" ? answer() : Promise.resolve(notAllowed());
  const [a, b, c] = s;
  if (s.length === 0) return await get(() => RestOps.getRoot(call));
  // A repository's wiki isn't a repository over REST, as on GitHub: git, the web and MCP read it. One
  // read of the directory, for a name that could be one's. It goes on as a repository that never was,
  // under a name none can have, so every route answers it exactly as it answers one: an answer of
  // its own would differ where a route asks a signed-out caller to sign in, and say the wiki is there.
  if (
    a === "repos" &&
    b !== undefined &&
    c !== undefined &&
    /\.wiki$/i.test(c) &&
    // Not again for the name it goes on under, so a wiki asks the directory as often as any `.wiki` name.
    !c.startsWith("~") &&
    (await isWikiNamed(reads(routing.env.directory), b, c))
  )
    return await routeV3(asNoRepository(routing));
  // GitHub's Projects: /orgs|users/:owner/projectsV2/… and /user/:user_id/projectsV2/:n/drafts.
  if (b !== undefined && c === "projectsV2") {
    const answer = await ProjectsOps.routeProjects(call, s);
    if (answer !== undefined) return answer;
  }
  const post = (answer: () => Promise<Response>): Promise<Response> =>
    routing.request.method === "POST"
      ? answer()
      : Promise.resolve(notAllowed());
  if (s.length === 2 && a === "admin" && b === "users")
    return await post(() => PrincipalsOps.postAdminUser(call));
  if (
    s.length === 4 &&
    a === "admin" &&
    b === "users" &&
    c !== undefined &&
    s[3] === "authorizations"
  )
    return await post(() => PrincipalsOps.postImpersonationToken(call, c));
  if (s.length === 2 && a === "admin" && b === "organizations")
    return await post(() => PrincipalsOps.postAdminOrganization(call));
  // The events an account's Tenant refused, read and applied again (admin/admin-refused.ts).
  if (
    a === "admin" &&
    b === "accounts" &&
    c !== undefined &&
    s[3] === "refused" &&
    (s.length === 4 || (s.length === 5 && s[4] === "replay"))
  ) {
    const m = routing.request.method;
    return s.length === 4 && m === "GET"
      ? await AdminRefused.getRefused(adminCall(routing), c)
      : s.length === 5 && m === "POST"
        ? await AdminRefused.postReplay(adminCall(routing), c)
        : notAllowed();
  }
  // An administrator's caps on what one account makes (admin/admin-caps.ts).
  if (
    s.length === 4 &&
    a === "admin" &&
    b === "accounts" &&
    c !== undefined &&
    s[3] === "caps"
  ) {
    const m = routing.request.method;
    return m === "GET"
      ? await AdminCaps.getAdminCaps(adminCall(routing), c)
      : m === "PUT"
        ? await AdminCaps.putAdminCaps(adminCall(routing), c)
        : notAllowed();
  }
  // An administrator's plan and rate caps for one account (admin/admin-account-backup.ts).
  if (
    s.length === 4 &&
    a === "admin" &&
    b === "accounts" &&
    c !== undefined &&
    s[3] === "plan"
  ) {
    const m = routing.request.method;
    return m === "GET"
      ? await AdminAccountBackup.getAdminPlan(adminCall(routing), c)
      : m === "PUT"
        ? await AdminAccountBackup.putAdminPlan(adminCall(routing), c)
        : notAllowed();
  }
  if (
    s.length === 4 &&
    a === "admin" &&
    b === "accounts" &&
    c !== undefined &&
    s[3] === "places"
  ) {
    const m = routing.request.method;
    return m === "GET"
      ? await AdminPlaces.getAdminPlaces(adminCall(routing), c)
      : m === "PUT"
        ? await AdminPlaces.putAdminPlaces(adminCall(routing), c)
        : notAllowed();
  }
  if (
    s.length === 4 &&
    a === "admin" &&
    b === "users" &&
    c !== undefined &&
    s[3] === "rate_limit"
  )
    return routing.request.method === "PATCH"
      ? await AdminAccountBackup.patchRateLimit(adminCall(routing), c)
      : notAllowed();
  // How much reached someone: an agent's `owner/name` as one segment or two.
  if (a === "admin" && b === "users" && s.at(-1) === "notification-stats") {
    const login = s.slice(2, -1).join("/");
    return s.length === 4 || (s.length === 5 && !(c ?? "").includes("/"))
      ? routing.request.method === "GET"
        ? await AdminNotifyStats.getNotificationStats(adminCall(routing), login)
        : notAllowed()
      : notFound();
  }
  if (a === "notifications")
    return await routeNotifications(call, routing.request.method, s);
  if (s.length === 2 && a === "user" && b === "notices")
    return await get(() => NotificationsOps.getNotices(call));
  // GitHub's Codespaces over agents' machines (rest/codespaces-ops.ts); its secrets are keys'.
  if (a === "user" && b === "codespaces") {
    const answer = await CodespacesOps.routeUserCodespaces(
      call,
      routing.request.method,
      s.slice(2),
    );
    if (answer !== undefined) return answer;
  }
  if (s.length === 2 && a === "user" && b === "agents")
    return routing.request.method === "POST"
      ? await PrincipalsOps.postAgent(call, undefined)
      : await get(() => UserAgents.getAgents(call));
  if (s.length === 3 && a === "user" && b === "home" && s[2] === "stops")
    return await get(() => UserAgents.getHomeStops(call));
  if (s.length === 3 && a === "user" && b === "home" && s[2] === "spend")
    return await get(() => UserAgents.getHomeSpend(call));
  if (s.length === 3 && a === "user" && b === "home" && s[2] === "statuses")
    return await get(() => UserAgents.getHomeStatuses(call));
  // Deleted repositories: listed by owner, restored or deleted for good by id.
  if (s.length === 2 && a === "user" && b === "deleted-repos")
    return await get(() => DeletedRepos.getUserDeletedRepos(call));
  if (
    s.length === 3 &&
    a === "orgs" &&
    b !== undefined &&
    c === "deleted-repos"
  )
    return await get(() => DeletedRepos.getOrgDeletedRepos(call, b));
  if (s.length === 2 && a === "deleted-repos" && b !== undefined)
    return routing.request.method === "DELETE"
      ? await DeletedRepos.deleteForGood(call, b)
      : notAllowed();
  if (
    s.length === 3 &&
    a === "deleted-repos" &&
    b !== undefined &&
    c === "restore"
  )
    return await post(() => DeletedRepos.postRestore(call, b));
  // One of the caller's own agents (rest/user-agents-ops.ts), by name or `owner%2Fname`.
  if (s.length === 3 && a === "user" && b === "agents" && c !== undefined)
    return routing.request.method === "DELETE"
      ? await UserAgents.deleteAgent(call, c)
      : routing.request.method === "PATCH"
        ? await UserAgents.patchAgent(call, c)
        : notAllowed();
  if (
    s.length === 4 &&
    a === "user" &&
    b === "agents" &&
    c !== undefined &&
    s[3] === "restore"
  )
    return await post(() => UserAgents.postRestore(call, c));
  if (
    s.length === 4 &&
    a === "orgs" &&
    b !== undefined &&
    c === "agents" &&
    s[3] === "placeholders"
  )
    return await post(() => PrincipalsOps.postPlaceholder(call, b));
  if (s.length === 3 && a === "orgs" && b !== undefined && c === "agents")
    return routing.request.method === "POST"
      ? await PrincipalsOps.postAgent(call, b)
      : await get(() => OrgV3Ops.getOrgAgents(call, b));
  const act = s[3];
  if (
    s.length === 4 &&
    a === "agents" &&
    b !== undefined &&
    c !== undefined &&
    (act === "revoke" || act === "restore" || act === "token")
  )
    return await post(() => PrincipalsOps.postAgentState(call, b, c, act));
  if (
    s.length === 4 &&
    a === "agents" &&
    b !== undefined &&
    c !== undefined &&
    act === "grant"
  )
    return routing.request.method === "PUT"
      ? await PrincipalsOps.putAgentGrant(call, b, c)
      : await get(() => PrincipalsOps.getAgentGrant(call, b, c));
  if (s.length === 2 && a === "users" && b !== undefined)
    return await get(() => RestOps.getUser(call, b));
  if (s.length === 2 && a === "apps" && b !== undefined)
    return await get(() => AppsOps.getApp(call, b));
  // An agent's reach, its `owner/name` one segment (%2F) or two.
  if (s.length === 3 && a === "users" && b !== undefined && c === "reach")
    return await get(() => ReachOps.getReach(call, b));
  if (
    s.length === 4 &&
    a === "users" &&
    b !== undefined &&
    c !== undefined &&
    s[3] === "reach"
  )
    return await get(() => ReachOps.getReach(call, b + "/" + c));
  if (s.length === 3 && a === "users" && b !== undefined && c === "repos")
    return await get(() => RestOps.getUserRepos(call, b));
  // An owned agent's repositories, its `owner/name` in two segments.
  if (
    s.length === 4 &&
    a === "users" &&
    b !== undefined &&
    c !== undefined &&
    !b.includes("/") &&
    s[3] === "repos"
  )
    return await get(() => RestOps.getUserRepos(call, b + "/" + c));
  // Runners (runners-ops.ts): a person's own, or an organization's.
  if (a === "user" && b === "runners" && (s.length === 2 || s.length === 3))
    return await RunnersOps.runnersRoute(call, { kind: "user" }, c);
  if (
    a === "orgs" &&
    b !== undefined &&
    c === "runners" &&
    (s.length === 3 || s.length === 4)
  )
    return await RunnersOps.runnersRoute(call, { kind: "org", login: b }, s[3]);
  // Who may start agents on a computer (runners-ops.ts): a login, or an agent's owner/name.
  if (
    a === "user" &&
    b === "runners" &&
    c !== undefined &&
    s[3] === "allowed" &&
    s.length <= 6
  )
    return await RunnersOps.allowedRoute(
      call,
      { kind: "user" },
      c,
      s.length === 4 ? undefined : s.slice(4).join("/"),
    );
  if (
    a === "orgs" &&
    b !== undefined &&
    c === "runners" &&
    s[3] !== undefined &&
    s[4] === "allowed" &&
    s.length >= 5 &&
    s.length <= 7
  )
    return await RunnersOps.allowedRoute(
      call,
      { kind: "org", login: b },
      s[3],
      s.length === 5 ? undefined : s.slice(5).join("/"),
    );
  // GitHub's Codespaces secrets at a person's and an organization's level (codespaces-secrets-ops.ts).
  if (a === "user" && b === "codespaces" && c === "secrets")
    return await CodespacesSecretsOps.accountRoute(
      call,
      { kind: "user" },
      s.slice(3),
    );
  if (
    a === "orgs" &&
    b !== undefined &&
    c === "codespaces" &&
    s[3] === "secrets"
  )
    return await CodespacesSecretsOps.accountRoute(
      call,
      { kind: "org", login: b },
      s.slice(4),
    );
  // GitHub's Actions secrets at an organization's level, on the same rules (codespaces-secrets-ops.ts).
  if (a === "orgs" && b !== undefined && c === "actions" && s[3] === "secrets")
    return await CodespacesSecretsOps.accountRoute(
      call,
      { kind: "org", login: b },
      s.slice(4),
      "actions",
    );
  // The Claude key its agents run on in githost's containers (claude-key-ops.ts).
  if (a === "user" && b === "claude-key" && s.length === 2)
    return await ClaudeKeyOps.claudeKeyRoute(call, { kind: "user" });
  if (a === "orgs" && b !== undefined && c === "claude-key" && s.length === 3)
    return await ClaudeKeyOps.claudeKeyRoute(call, { kind: "org", login: b });
  // An account's sessions (sessions-ops.ts), tokens (tokens-ops.ts) and retirement, an agent's
  // `owner/name` one segment (%2F) or two.
  const under = underUser(s);
  if (under !== undefined) {
    const { login, what, rest } = under;
    if (what === "sessions" && login.includes("/") && rest.length <= 3)
      return await SessionsOps.sessionsRoute(call, login, rest);
    if (what === "goal" && login.includes("/") && rest.length <= 1)
      return await GoalOps.goalRoute(call, login, rest);
    if (what === "statuses" && rest.length === 0)
      return await get(() => StatusesOps.getStatuses(call, login));
    if (what === "timeline" && rest.length === 0)
      return await get(() => TimelineOps.getTimeline(call, login));
    if (what === "timeline" && rest.length === 1 && rest[0] === "agents")
      return await get(() => TimelineOps.getAgentsTimeline(call, login));
    if (what === "statuses" && rest.length === 1 && rest[0] === "agents")
      return await get(() => StatusesOps.getAgentsStatuses(call, login));
    if (what === "statuses" && rest.length === 1 && rest[0] === "latest")
      return await get(() => StatusesOps.getLatestStatuses(call, login));
    if (what === "statuses" && rest.length === 1 && rest[0] === "newest")
      return await get(() => StatusesOps.getNewestStatus(call, login));
    if (what === "statuses" && rest.length === 1 && rest[0] !== undefined)
      return routing.request.method === "DELETE"
        ? await StatusesOps.deleteStatus(call, login, rest[0])
        : notAllowed();
    if (what === "model" && login.includes("/") && rest.length === 0)
      return await SessionsOps.modelRoute(call, login);
    if (what === "suspended" && login.includes("/") && rest.length === 0)
      return await SessionsOps.suspendedRoute(call, login);
    if (what === "remove" && login.includes("/") && rest.length === 0)
      return await SessionsOps.removeRoute(call, login);
    if (what === "tokens" && rest.length <= 1)
      return await TokensOps.tokensRoute(
        call,
        { kind: "login", login },
        rest[0],
      );
    if (what === "repository_invitations" && rest.length === 0)
      return await get(() => OrgV3Ops.getAgentInvitations(call, login));
    const id = rest[0];
    if (
      what === "repository_invitations" &&
      rest.length === 1 &&
      id !== undefined
    ) {
      const m = routing.request.method;
      if (m === "PATCH" || m === "DELETE")
        return await OrgV3Ops.answerAgentInvitation(
          call,
          login,
          id,
          m === "PATCH",
        );
      return notAllowed();
    }
    if (what === "messages" && rest.length === 0)
      return await MessagesOps.postMessage(call, login);
    if (what === "messages" && rest.length === 1 && id !== undefined)
      return await MessagesOps.getMessage(call, login, id);
    if (what === "budget" && rest.length === 0 && login.includes("/"))
      return await SessionsOps.budgetRoute(call, login);
    if (what === "usage" && rest.length === 0 && login.includes("/"))
      return await SessionsOps.usageRoute(call, login);
    if (
      what === "usage" &&
      rest.length === 1 &&
      id === "goals" &&
      login.includes("/")
    )
      return await SessionsOps.usageGoalsRoute(call, login);
    const slash = login.indexOf("/");
    // A person, or anyone without an owner, is no agent to retire: 404, as for no such agent.
    if (what === "retire" && rest.length === 0 && slash <= 0) return notFound();
    if (what === "retire" && rest.length === 0 && slash > 0)
      return await post(() =>
        PrincipalsOps.postRetire(
          call,
          login.slice(0, slash),
          login.slice(slash + 1),
        ),
      );
    if (what === "reassign" && rest.length === 0 && slash > 0)
      return await post(() =>
        PrincipalsOps.postReassign(
          call,
          login.slice(0, slash),
          login.slice(slash + 1),
        ),
      );
    if (what === "adopt" && rest.length === 0 && slash > 0)
      return await post(() =>
        PrincipalsOps.postAdopt(
          call,
          login.slice(0, slash),
          login.slice(slash + 1),
        ),
      );
  }
  if (
    s.length === 4 &&
    a === "user" &&
    b === "tokens" &&
    c !== undefined &&
    s[3] === "agents"
  )
    return await get(() => TokensOps.getTokenAgents(call, c));
  if (
    s.length === 4 &&
    a === "user" &&
    b === "tokens" &&
    c !== undefined &&
    s[3] === "runners"
  )
    return await get(() => TokensOps.getTokenRunners(call, c));
  if (a === "user" && b === "tokens" && (s.length === 2 || s.length === 3))
    return await TokensOps.tokensRoute(call, { kind: "self" }, c);
  if (
    s.length === 4 &&
    a === "user" &&
    b === "sessions" &&
    c !== undefined &&
    s[3] === "usage"
  )
    return await SessionsOps.ownUsage(call, c);
  if (
    s.length === 4 &&
    a === "user" &&
    b === "sessions" &&
    c !== undefined &&
    s[3] === "web-session"
  )
    return await SessionsOps.ownWebSession(call, c);
  if (s.length === 2 && a === "user" && b === "web-session")
    return await SessionsOps.personWebSession(call);
  if (s.length === 2 && a === "user" && b === "statuses")
    return await post(() => StatusesOps.postStatus(call));
  if (s.length === 2 && a === "user" && b === "repos") {
    if (routing.request.method === "POST")
      return await ReposOps.postUserRepo(call);
    return await get(() => RestOps.getViewerRepos(call));
  }
  if (s.length === 1 && a === "user")
    return routing.request.method === "PATCH"
      ? await ReposOps.patchUser(call)
      : await get(() => RestOps.getViewer(call));
  if (
    s.length === 3 &&
    a === "users" &&
    b !== undefined &&
    c === "site_admin"
  ) {
    const m = routing.request.method;
    if (m === "PUT" || m === "DELETE")
      return await ReposOps.putSiteAdmin(call, b, m === "PUT");
    return notAllowed();
  }
  if (s.length === 2 && a === "user" && b === "repository_invitations")
    return await get(() => ReposOps.getReceivedInvitations(call));
  if (
    s.length === 3 &&
    a === "user" &&
    b === "repository_invitations" &&
    c !== undefined
  ) {
    const m = routing.request.method;
    if (m === "PATCH" || m === "DELETE")
      return await ReposOps.answerInvitation(call, c, m === "PATCH");
    return notAllowed();
  }
  if (s.length === 3 && a === "user" && b === "memberships" && c === "orgs")
    return await get(() => OrgV3Ops.getUserMemberships(call));
  const org = s[3];
  if (
    s.length === 4 &&
    a === "user" &&
    b === "memberships" &&
    c === "orgs" &&
    org !== undefined
  ) {
    const m = routing.request.method;
    return m === "GET" || m === "PATCH" || m === "DELETE"
      ? await OrgV3Ops.userMembership(call, org)
      : notAllowed();
  }
  if (s.length === 2 && a === "user" && b === "orgs")
    return await get(() => RestOps.getViewerOrgs(call));
  if (s.length === 2 && a === "user" && b === "plan")
    return await get(() => RestOps.getViewerPlan(call));
  // The caller's own Inbox (rest/user-inbox-ops.ts): push devices, mutes, watches, read markers.
  if (
    a === "user" &&
    (b === "push" ||
      b === "mutes" ||
      b === "watches" ||
      b === "subscriptions" ||
      b === "marks")
  ) {
    const m = routing.request.method;
    const d = s[3];
    if (s.length === 2 && b === "push")
      return await get(() => UserInbox.getPush(call));
    if (s.length === 3 && b === "push" && c === "devices")
      return m === "POST"
        ? await UserInbox.postDevice(call)
        : await get(() => UserInbox.getDevices(call));
    if (s.length === 4 && b === "push" && c === "devices" && d !== undefined)
      return m === "PATCH"
        ? await UserInbox.patchDevice(call, d)
        : m === "DELETE"
          ? await UserInbox.deleteDevice(call, d)
          : notAllowed();
    if (
      s.length === 5 &&
      b === "push" &&
      c === "devices" &&
      d !== undefined &&
      s[4] === "test"
    )
      return await post(() => UserInbox.postDeviceTest(call, d));
    if (s.length === 2 && b === "mutes")
      return m === "DELETE"
        ? await UserInbox.deleteMutes(call)
        : await get(() => UserInbox.getMutes(call));
    if (s.length === 2 && b === "subscriptions")
      return await get(() => UserInbox.getSubscriptions(call));
    if (s.length === 2 && b === "watches")
      return await get(() => UserInbox.getWatches(call));
    // A marker's thing may hold slashes (main's record:<repo id>/<project>): the rest of the path.
    if (s.length >= 3 && b === "marks")
      return m === "PUT"
        ? await UserInbox.putMark(call, s.slice(2).join("/"))
        : notAllowed();
  }
  if (a === "orgs" && b !== undefined) {
    const method = routing.request.method;
    if (s.length === 2)
      return method === "PATCH"
        ? await OrgV3Ops.patchOrg(call, b)
        : await get(() => RestOps.getOrg(call, b));
    if (s.length === 3 && c === "invitations")
      return await get(() => OrgV3Ops.getOrgInvitations(call, b));
    if (s.length === 4 && c === "invitations" && s[3] !== undefined) {
      const id = s[3];
      return method === "DELETE"
        ? await OrgV3Ops.deleteOrgInvitation(call, b, id)
        : notAllowed();
    }
    if (s.length === 3 && c === "plan")
      return await get(() => OrgV3Ops.getOrgPlan(call, b));
    if (s.length === 3 && c === "issue-types")
      return method === "POST"
        ? await OrgV3Ops.postIssueType(call, b)
        : await get(() => OrgV3Ops.getIssueTypes(call, b));
    if (s.length === 4 && c === "issue-types" && s[3] !== undefined) {
      const id = s[3];
      return method === "PUT"
        ? await OrgV3Ops.putIssueType(call, b, id)
        : method === "DELETE"
          ? await OrgV3Ops.deleteIssueType(call, b, id)
          : notAllowed();
    }
    if (s.length === 3 && c === "repos")
      return routing.request.method === "POST"
        ? await ReposOps.postOrgRepo(call, b)
        : await get(() => RestOps.getOrgRepos(call, b));
    if (s.length === 3 && c === "members")
      return await get(() => RestOps.getOrgMembers(call, b));
    if (s.length === 3 && c === "audit-log")
      return await get(() => OrgPeopleOps.getAuditLog(call, b));
    if (s.length === 3 && c === "teams")
      return method === "POST"
        ? await OrgV3Ops.postTeam(call, b)
        : await get(() => RestOps.getOrgTeams(call, b));
    const d = s[3];
    if (
      s.length === 4 &&
      (c === "members" || c === "memberships") &&
      d !== undefined
    ) {
      if (method === "DELETE") return await OrgV3Ops.deleteMember(call, b, d);
      if (method === "PUT" && c === "memberships")
        return await OrgV3Ops.putMembership(call, b, d);
      return await get(() =>
        c === "members"
          ? RestOps.getOrgMember(call, b, d)
          : RestOps.getOrgMembership(call, b, d),
      );
    }
    if (s.length === 4 && c === "agents" && d !== undefined)
      return method === "PATCH"
        ? await OrgV3Ops.patchOrgAgent(call, b, d)
        : notAllowed();
    if (c === "teams" && d !== undefined) {
      const e = s[4];
      const f = s[5];
      if (s.length === 4)
        return method === "DELETE"
          ? await OrgV3Ops.deleteTeam(call, b, d)
          : method === "PATCH"
            ? await OrgV3Ops.patchTeam(call, b, d)
            : await get(() => RestOps.getOrgTeam(call, b, d));
      if (s.length === 5 && e === "members")
        return await get(() => RestOps.getOrgTeamMembers(call, b, d));
      if (s.length === 5 && e === "repos")
        return await get(() => OrgV3Ops.getTeamRepos(call, b, d));
      if (s.length === 6 && e === "memberships" && f !== undefined)
        return method === "DELETE"
          ? await OrgV3Ops.deleteTeamMembership(call, b, d, f)
          : method === "PUT"
            ? await OrgV3Ops.putTeamMembership(call, b, d, f)
            : await get(() => RestOps.getOrgTeamMembership(call, b, d, f));
    }
    const [, , , slug, repos, o, r] = s;
    if (
      s.length === 7 &&
      c === "teams" &&
      slug !== undefined &&
      repos === "repos" &&
      o !== undefined &&
      r !== undefined
    )
      return await CollaboratorOps.teamRepo(call, b, slug, o, r);
  }
  if (s.length === 2 && a === "search" && b === "code")
    return await get(() => CodeOps.searchCode(call));
  if (s.length === 2 && a === "search" && b === "commits")
    return await get(() => CodeOps.searchCommits(call));
  const indexed = s[3];
  if (
    s.length === 4 &&
    a === "search" &&
    b === "index" &&
    c !== undefined &&
    indexed !== undefined
  )
    return await get(() => CodeOps.searchIndex(call, c, indexed));
  if (s.length === 2 && a === "search" && b === "issues")
    return await get(() => CodeOps.searchIssues(call));
  if (s.length === 2 && a === "search" && b === "repositories")
    return await get(() => CodeOps.searchRepositories(call));
  if (s.length === 1 && a === "meta")
    return await get(() => RestOps.getMeta(call));
  if (s.length === 1 && a === "rate_limit")
    return await get(() => RestOps.getRateLimit(call));
  if (s.length === 2 && a === "repositories" && b !== undefined)
    return await get(() => RestOps.getRepoById(call, b));
  if (s.length === 3 && a === "repos" && b !== undefined && c !== undefined) {
    const method = routing.request.method;
    if (method === "PATCH") return await ReposOps.patchRepo(call, b, c);
    if (method === "DELETE") return await ReposOps.deleteRepo(call, b, c);
    return await get(() => RestOps.getRepo(call, b, c));
  }
  if (a === "repos" && b !== undefined && c !== undefined) {
    const tail = s.slice(3);
    if (tail[0] === "codespaces") {
      const answer = await CodespacesOps.routeRepoCodespaces(
        call,
        routing.request.method,
        b,
        c,
        tail,
      );
      if (answer !== undefined) return answer;
    }
    if (tail[0] === "pulls" || tail[0] === "merge-queue")
      return await routePulls(call, routing.request.method, b, c, tail);
    if (tail[0] === "releases")
      return await routeReleases(call, routing.request.method, b, c, tail);
    if (tail[0] === "deployments" || tail[0] === "environments")
      return await routeDeployments(call, routing.request.method, b, c, tail);
    if (tail[0] === "hooks")
      return await WebhooksOps.routeHooks(
        call,
        routing.request.method,
        b,
        c,
        tail,
      );
    if (tail.length === 1 && tail[0] === "invitations")
      return await get(() => OrgV3Ops.getRepoInvitations(call, b, c));
    const invitation = tail[1];
    if (
      tail.length === 2 &&
      tail[0] === "invitations" &&
      invitation !== undefined
    )
      return routing.request.method === "DELETE"
        ? await OrgV3Ops.deleteRepoInvitation(call, b, c, invitation)
        : notAllowed();
    if (tail.length === 1 && tail[0] === "merge-upstream")
      return await post(() => ReposOps.postMergeUpstream(call, b, c));
    if (tail.length === 1 && tail[0] === "forks") {
      if (routing.request.method === "POST")
        return await ReposOps.postFork(call, b, c);
      return await get(() => ReposOps.getForks(call, b, c));
    }
    if (tail.length === 1 && tail[0] === "activity")
      return await get(() => ReposOps.getActivity(call, b, c));
    if (tail.length === 1 && tail[0] === "events")
      return await get(() => ReposOps.getEvents(call, b, c));
    if (tail.length === 1 && tail[0] === "push-hooks")
      return await get(() => PushHooksOps.getPushHooks(call, b, c));
    if (tail.length === 1 && tail[0] === "files")
      return routing.request.method === "POST"
        ? await ContentsOps.postFiles(call, b, c)
        : notAllowed();
    // A file's path holds slashes: the rest of the path is the file's (none: the root).
    if (tail.length >= 1 && tail[0] === "contents") {
      const path = tail.slice(1).join("/");
      const m = routing.request.method;
      if (m === "GET") return await CodeOps.getContents(call, b, c, path);
      if (tail.length >= 2 && m === "PUT")
        return await ContentsOps.putContents(call, b, c, path);
      if (tail.length >= 2 && m === "DELETE")
        return await ContentsOps.deleteContents(call, b, c, path);
      return notAllowed();
    }
    if (tail.length >= 1 && tail[0] === "readme")
      return await get(() =>
        CodeOps.getReadme(call, b, c, tail.slice(1).join("/")),
      );
    if (
      tail.length === 3 &&
      tail[0] === "git" &&
      (tail[1] === "trees" || tail[1] === "blobs") &&
      tail[2] !== undefined
    ) {
      const sha = tail[2];
      return await get(() =>
        tail[1] === "trees"
          ? CodeOps.getGitTree(call, b, c, sha)
          : CodeOps.getGitBlob(call, b, c, sha),
      );
    }
    if (tail.length === 1 && tail[0] === "commits")
      return await get(() => CodeOps.listCommits(call, b, c));
    if (tail.length >= 2 && tail[0] === "compare")
      return await get(() =>
        CodeOps.getCompare(call, b, c, tail.slice(1).join("/")),
      );
    if (tail.length >= 2 && tail[0] === "blame")
      return await get(() =>
        CodeOps.getBlame(call, b, c, tail.slice(1).join("/")),
      );
    // A ref holds slashes, and none is HEAD's branch; HEAD asks the archive's size alone.
    if (tail.length >= 1 && (tail[0] === "tarball" || tail[0] === "zipball")) {
      const m = routing.request.method;
      if (m !== "GET" && m !== "HEAD") return notAllowed();
      return await CodeOps.getArchive(
        call,
        b,
        c,
        tail.slice(1).join("/"),
        tail[0] === "zipball" ? "zip" : "tar.gz",
      );
    }
    if (tail.length === 2 && tail[0] === "provenance" && tail[1] === "sessions")
      return routing.request.method === "POST"
        ? await ProvenanceOps.postSessions(call, b, c)
        : await get(() => CodeOps.getProvenance(call, b, c, "sessions"));
    // A ref's check runs: …/commits/:ref/check-runs, the ref's slashes kept (`feature/x`). A branch
    // whose last segment is `check-runs` reads as this route, as on GitHub.
    if (
      tail.length >= 3 &&
      tail[0] === "commits" &&
      tail.at(-1) === "check-runs"
    ) {
      const ref = tail.slice(1, -1).join("/");
      return await get(() => CiOps.getCheckRuns(call, b, c, ref));
    }
    // Check suites: one by id, or a commit's (…/commits/:sha/check-suites, before the commit read below).
    if (
      tail.length === 3 &&
      tail[0] === "check-suites" &&
      tail[1] !== undefined &&
      tail[2] === "check-runs"
    ) {
      const suiteId = tail[1];
      return await get(() => CiOps.getSuiteCheckRuns(call, b, c, suiteId));
    }
    if (
      tail.length === 2 &&
      tail[0] === "check-suites" &&
      tail[1] !== undefined
    ) {
      const suiteId = tail[1];
      return await get(() => CiOps.getCheckSuite(call, b, c, suiteId));
    }
    if (
      tail.length === 3 &&
      tail[0] === "commits" &&
      tail[1] !== undefined &&
      tail[2] === "check-suites"
    ) {
      const sha = tail[1];
      return await get(() => CiOps.getCommitCheckSuites(call, b, c, sha));
    }
    // A ref's statuses, its combined status, its annotations, its rollup and its pulls, the ref's
    // slashes kept: a branch whose last segment names one of these reads as it, as on GitHub.
    if (tail.length >= 3 && tail[0] === "commits") {
      const ref = tail.slice(1, -1).join("/");
      switch (tail.at(-1)) {
        case "status":
          return await get(() => CiOps.getCombinedStatus(call, b, c, ref));
        case "statuses":
          return await get(() => CiOps.getCommitStatuses(call, b, c, ref));
        case "check-annotations":
          return await get(() => CiOps.getCommitAnnotations(call, b, c, ref));
        case "rollup":
          return await get(() => CiOps.getRollup(call, b, c, ref));
        case "pulls":
          return await get(() => PullsOps.getCommitPulls(call, b, c, ref));
      }
    }
    // A ref may hold slashes (a branch `feature/x`): the rest of the path is the ref.
    if (
      tail.length >= 2 &&
      (tail[0] === "commits" || tail[0] === "provenance")
    ) {
      const ref = tail.slice(1).join("/");
      return await get(() =>
        tail[0] === "commits"
          ? CodeOps.getCommit(call, b, c, ref)
          : CodeOps.getProvenance(call, b, c, ref),
      );
    }
    if (tail.length === 1 && tail[0] === "tags")
      return await get(() => CodeOps.listTags(call, b, c));
    // GitHub's git database: refs read three ways, created, moved and deleted, and objects made from
    // their parts. A ref is the rest of the path.
    if (tail.length >= 2 && tail[0] === "git") {
      const m = routing.request.method;
      const what = tail[1];
      const rest = tail.slice(2).join("/");
      if (tail.length === 2 && m === "POST" && GitObjectsOps.isWhat(what))
        return await GitObjectsOps.postGit(call, b, c, what);
      if (
        (what === "refs" && m === "GET") ||
        ((what === "ref" || what === "matching-refs") && tail.length >= 3)
      )
        return await get(() =>
          CodeOps.getGitRefs(
            call,
            b,
            c,
            what === "matching-refs" ? "matching" : what,
            rest,
          ),
        );
      if (what === "refs" && tail.length >= 3) {
        if (m === "PATCH")
          return await GitObjectsOps.patchRef(call, b, c, rest);
        if (m === "DELETE")
          return await ReposOps.deleteGitRef(call, b, c, rest);
        return notAllowed();
      }
      if (tail.length === 3 && what === "tags")
        return await get(() => CodeOps.getGitTag(call, b, c, rest));
      if (tail.length === 3 && what === "commits")
        return await get(() => GitObjectsOps.getGitCommit(call, b, c, rest));
      if (tail.length === 2 && (what === "refs" || GitObjectsOps.isWhat(what)))
        return notAllowed();
    }
    if (tail.length === 1 && tail[0] === "archived-refs") {
      if (routing.request.method === "DELETE")
        return await ReposOps.deleteArchivedRefs(call, b, c);
      return await get(() => ReposOps.getArchivedRefs(call, b, c));
    }
    if (
      tail.length === 2 &&
      tail[0] === "archived-refs" &&
      tail[1] === "removed"
    )
      return await get(() => ReposOps.getArchivedRemovals(call, b, c));
    if (tail[0] === "archived-refs" && tail[1] === "removals") {
      const id = tail[2];
      if (tail.length === 2) {
        if (routing.request.method !== "POST") return notAllowed();
        return await ReposOps.postRemoval(call, b, c);
      }
      if (tail.length === 3 && id !== undefined)
        return await get(() => ReposOps.getRemoval(call, b, c, id));
      if (tail.length === 4 && id !== undefined && tail[3] === "confirm")
        return await post(() => ReposOps.postRemovalConfirm(call, b, c, id));
    }
    if (
      tail.length === 2 &&
      tail[0] === "archived-refs" &&
      tail[1] === "restore"
    )
      return await post(() => ReposOps.postRestoreArchived(call, b, c));
    if (tail.length === 1 && tail[0] === "teams")
      return await get(() => CollaboratorOps.getRepoTeams(call, b, c));
    // Decisions and delegation (rest/decisions-ops.ts).
    if (tail.length === 1 && tail[0] === "decisions") {
      if (routing.request.method === "POST")
        return await DecisionsOps.postDecision(call, b, c);
      return await get(() => DecisionsOps.getDecisions(call, b, c));
    }
    if (tail.length === 2 && tail[0] === "decisions" && tail[1] !== undefined) {
      const id = tail[1];
      if (routing.request.method === "POST")
        return await DecisionsOps.postDecisionAct(call, b, c, id);
      return await get(() => DecisionsOps.getDecision(call, b, c, id));
    }
    // Who else is changing these files (main's api/v3-overlaps.ts; rest/watches-ops.ts).
    if (tail.length === 1 && tail[0] === "overlaps")
      return await get(() => WatchesOps.overlaps(call, b, c));
    // What agents said about the issues here (rest/statuses-ops.ts). An agent's login is one segment
    // (%2F) or two.
    if (tail.length === 2 && tail[0] === "agents" && tail[1] === "now")
      return await get(() => RepoAgentsOps.getAgentsNow(call, b, c));
    if (tail[0] === "agent-statuses") {
      if (tail.length === 1)
        return await get(() => StatusesOps.getRepoStatuses(call, b, c));
      const id = tail.at(-1);
      if ((tail.length !== 3 && tail.length !== 4) || id === undefined)
        return notFound();
      return routing.request.method === "DELETE"
        ? await StatusesOps.deleteRepoStatus(
            call,
            b,
            c,
            tail.slice(1, -1).join("/"),
            id,
          )
        : notAllowed();
    }
    // The caller's watches in the repository (main's api/v3-watches.ts; rest/watches-ops.ts).
    if (tail[0] === "watches" && tail.length <= 2)
      return await WatchesOps.watches(call, b, c, tail[1]);
    // The caller's subscription to the repository, and who watches it (rest/watches-ops.ts).
    if (tail.length === 1 && tail[0] === "notifications") {
      if (routing.request.method === "GET")
        return await NotificationsOps.getRepoNotifications(call, b, c);
      if (routing.request.method === "PUT")
        return await NotificationsOps.putRepoNotifications(call, b, c);
      return notAllowed();
    }
    if (tail.length === 1 && tail[0] === "subscription") {
      if (routing.request.method === "GET")
        return await WatchesOps.getSubscription(call, b, c);
      if (routing.request.method === "PUT")
        return await WatchesOps.putSubscription(call, b, c);
      if (routing.request.method === "DELETE")
        return await WatchesOps.deleteSubscription(call, b, c);
      return notAllowed();
    }
    if (tail.length === 1 && tail[0] === "subscribers")
      return await get(() => WatchesOps.getSubscribers(call, b, c));
    if (tail.length === 1 && tail[0] === "collaborators")
      return await get(() => ReposOps.getCollaborators(call, b, c));
    // A collaborator's permission: …/collaborators/:username/permission, an agent's `owner/name`
    // in one segment or two. A GET ending in `permission` is always this read.
    if (
      routing.request.method === "GET" &&
      (tail.length === 3 || tail.length === 4) &&
      tail[0] === "collaborators" &&
      tail.at(-1) === "permission"
    ) {
      const who = tail.slice(1, -1).join("/");
      return await CollaboratorOps.getCollaboratorPermission(call, b, c, who);
    }
    // An agent's `owner/name` is one segment (%2F) or two, as GitHub's clients send it either way.
    if (
      (tail.length === 2 || tail.length === 3) &&
      tail[0] === "collaborators" &&
      tail[1] !== undefined
    ) {
      const who = tail.slice(1).join("/");
      if (routing.request.method === "PUT")
        return await ReposOps.putCollaborator(call, b, c, who);
      if (routing.request.method === "DELETE")
        return await ReposOps.deleteCollaborator(call, b, c, who);
      if (routing.request.method === "GET")
        return await CollaboratorOps.getCollaborator(call, b, c, who);
      return notAllowed();
    }
    if (
      tail.length === 4 &&
      tail[0] === "actions" &&
      tail[1] === "jobs" &&
      tail[2] !== undefined &&
      tail[3] === "logs"
    ) {
      const jobId = tail[2];
      return await get(() => CiOps.getJobLogs(call, b, c, jobId));
    }
    if (
      tail.length === 4 &&
      tail[0] === "actions" &&
      tail[1] === "jobs" &&
      tail[2] !== undefined &&
      tail[3] === "rerun"
    ) {
      const jobId = tail[2];
      return routing.request.method === "POST"
        ? await CiOps.postJobRerun(call, b, c, jobId)
        : notAllowed();
    }
    if (
      tail.length === 2 &&
      tail[0] === "actions" &&
      tail[1] === "commit-states"
    )
      return await get(() => CiOps.getCommitStates(call, b, c));
    // Workflows and runs: …/actions/workflows[/:id[/runs]], …/actions/runs[/:id[/jobs |
    // /attempts/:n/jobs | /rerun | /rerun-failed-jobs | /cancel | /approve]].
    if (
      tail[0] === "actions" &&
      (tail[1] === "workflows" || tail[1] === "runs")
    ) {
      const method = routing.request.method;
      const [, area, id, more, n, last] = tail;
      if (area === "workflows" && tail.length === 2)
        return await get(() => CiOps.listWorkflows(call, b, c));
      if (area === "workflows" && tail.length === 3 && id !== undefined)
        return await get(() => CiOps.getWorkflow(call, b, c, id));
      if (
        area === "workflows" &&
        tail.length === 4 &&
        id !== undefined &&
        more === "runs"
      )
        return await get(() => CiOps.listRuns(call, b, c, id));
      if (area === "runs" && tail.length === 2)
        return await get(() => CiOps.listRuns(call, b, c, undefined));
      if (area === "runs" && tail.length === 3 && id !== undefined)
        return await get(() => CiOps.getRun(call, b, c, id));
      if (
        area === "runs" &&
        tail.length === 4 &&
        id !== undefined &&
        more === "jobs"
      )
        return await get(() => CiOps.listRunJobs(call, b, c, id, undefined));
      if (
        area === "runs" &&
        tail.length === 6 &&
        id !== undefined &&
        more === "attempts" &&
        n !== undefined &&
        last === "jobs"
      )
        return await get(() => CiOps.listRunJobs(call, b, c, id, n));
      if (
        area === "runs" &&
        tail.length === 4 &&
        id !== undefined &&
        (more === "rerun" ||
          more === "rerun-failed-jobs" ||
          more === "cancel" ||
          more === "approve")
      )
        return method === "POST"
          ? await CiOps.postRunAction(call, b, c, id, more)
          : notAllowed();
    }
    // Artifacts: …/actions/artifacts[/:id[/:format]] and …/actions/runs/:id/artifacts.
    if (
      tail[0] === "actions" &&
      (tail[1] === "artifacts" || tail[1] === "runs")
    ) {
      const method = routing.request.method;
      const [, area, id, more] = tail;
      if (area === "artifacts" && tail.length === 2)
        return await get(() => CiOps.listArtifacts(call, b, c, undefined));
      if (
        area === "runs" &&
        tail.length === 4 &&
        id !== undefined &&
        more === "artifacts"
      )
        return await get(() => CiOps.listArtifacts(call, b, c, id));
      if (area === "artifacts" && tail.length === 3 && id !== undefined) {
        if (method === "DELETE")
          return await CiOps.deleteArtifact(call, b, c, id);
        return await get(() => CiOps.getArtifact(call, b, c, id));
      }
      if (
        area === "artifacts" &&
        tail.length === 4 &&
        id !== undefined &&
        more !== undefined
      )
        return await get(() => CiOps.getArtifactZip(call, b, c, id, more));
    }
    // A job, and its live log as it's written: …/actions/jobs/:id[/logs/live].
    if (
      (tail.length === 3 || tail.length === 5) &&
      tail[0] === "actions" &&
      tail[1] === "jobs" &&
      tail[2] !== undefined &&
      (tail.length === 3 || (tail[3] === "logs" && tail[4] === "live"))
    ) {
      const jobId = tail[2];
      return await get(() =>
        tail.length === 3
          ? CiOps.getJob(call, b, c, jobId)
          : CiOps.getJobLogsLive(call, b, c, jobId),
      );
    }
    // What a job wrote to its step summary: …/actions/jobs/:id/summary.
    if (
      tail.length === 4 &&
      tail[0] === "actions" &&
      tail[1] === "jobs" &&
      tail[2] !== undefined &&
      tail[3] === "summary"
    ) {
      const jobId = tail[2];
      return await get(() => CiOps.getJobSummary(call, b, c, jobId));
    }
    // A run's logs, its latest attempt's or one attempt's: …/runs/:id[/attempts/:n]/logs.
    if (
      (tail.length === 4 || tail.length === 6) &&
      tail[0] === "actions" &&
      tail[1] === "runs" &&
      tail[2] !== undefined &&
      tail.at(-1) === "logs" &&
      (tail.length === 4 || tail[3] === "attempts")
    ) {
      const runId = tail[2];
      const attempt = tail.length === 6 ? (tail[4] ?? "") : undefined;
      return await get(() => CiOps.getRunLogs(call, b, c, runId, attempt));
    }
    // Caches: …/actions/caches[/:cache_id], …/actions/cache/{usage,usage-policy}.
    if (
      tail[0] === "actions" &&
      (tail[1] === "caches" || tail[1] === "cache") &&
      (tail.length === 2 || tail.length === 3)
    )
      return await routeCaches(call, routing.request.method, b, c, tail);
    // Codespaces secrets: …/codespaces/secrets[/public-key|/:name] (codespaces-secrets-ops.ts).
    if (tail[0] === "codespaces" && tail[1] === "secrets")
      return await CodespacesSecretsOps.repoRoute(call, b, c, tail.slice(2));
    // Secrets and variables: …/actions/secrets[/public-key|/:name], …/actions/variables[/:name].
    if (
      tail[0] === "actions" &&
      (tail[1] === "secrets" || tail[1] === "variables") &&
      (tail.length === 2 || tail.length === 3)
    )
      return await routeSecrets(call, routing.request.method, b, c, tail);
    if (
      tail.length === 4 &&
      tail[0] === "actions" &&
      tail[1] === "workflows" &&
      tail[2] !== undefined &&
      tail[3] === "dispatches"
    ) {
      if (routing.request.method !== "POST") return notAllowed();
      return await CiOps.postWorkflowDispatch(call, b, c, tail[2]);
    }
    if (
      tail.length === 4 &&
      tail[0] === "actions" &&
      tail[1] === "workflows" &&
      tail[2] !== undefined &&
      (tail[3] === "enable" || tail[3] === "disable")
    ) {
      if (routing.request.method !== "PUT") return notAllowed();
      return await CiOps.putWorkflowEnabled(
        call,
        b,
        c,
        tail[2],
        tail[3] === "enable",
      );
    }
    if (
      tail.length === 3 &&
      tail[0] === "actions" &&
      tail[1] === "permissions" &&
      tail[2] === "artifact-and-log-retention"
    ) {
      if (routing.request.method === "PUT")
        return await CiOps.putLogRetention(call, b, c);
      return await get(() => CiOps.getLogRetention(call, b, c));
    }
    if (
      tail[0] === "check-runs" ||
      tail[0] === "statuses" ||
      tail[0] === "branches" ||
      tail[0] === "rules" ||
      tail[0] === "rulesets" ||
      tail[0] === "secret-scanning"
    )
      return await routeCi(call, routing.request.method, b, c, tail);
    return await routeIssues(call, routing.request.method, b, c, tail);
  }
  // An owned agent named in two segments, `/users/ana/reviewer`, as gh and Octokit send it.
  // Last, so every `/users/<login>/<what>` route above wins over an agent's name.
  if (
    s.length === 3 &&
    a === "users" &&
    b !== undefined &&
    c !== undefined &&
    !b.includes("/")
  )
    return await get(() => RestOps.getUser(call, b + "/" + c));
  return notFound();
}

/**
 * @route /api/v3/repos/:owner/:repo/actions/{caches,cache}
 */
async function routeCaches(
  call: RestOps.RestCall,
  method: string,
  owner: string,
  name: string,
  s: readonly string[],
): Promise<Response> {
  const [, area, one] = s;
  if (area === "caches") {
    if (one === undefined) {
      if (method === "GET") return await CachesOps.getCaches(call, owner, name);
      if (method === "DELETE")
        return await CachesOps.deleteCachesByKey(call, owner, name);
      return notAllowed();
    }
    return method === "DELETE"
      ? await CachesOps.deleteCacheById(call, owner, name, one)
      : notAllowed();
  }
  if (one === "usage")
    return method === "GET"
      ? await CachesOps.getCacheUsage(call, owner, name)
      : notAllowed();
  if (one === "usage-policy") {
    if (method === "GET")
      return await CachesOps.getCachePolicy(call, owner, name);
    if (method === "PATCH")
      return await CachesOps.patchCachePolicy(call, owner, name);
    return notAllowed();
  }
  return notFound();
}

/**
 * @route /api/v3/repos/:owner/:repo/actions/{secrets,variables}
 */
async function routeSecrets(
  call: RestOps.RestCall,
  method: string,
  owner: string,
  name: string,
  s: readonly string[],
): Promise<Response> {
  const [, area, one] = s;
  if (area === "secrets") {
    if (one === undefined)
      return method === "GET"
        ? await SecretsOps.getSecrets(call, owner, name)
        : notAllowed();
    if (one === "public-key")
      return method === "GET"
        ? await SecretsOps.getSecretsKey(call, owner, name)
        : notAllowed();
    if (method === "GET")
      return await SecretsOps.getOneSecret(call, owner, name, one);
    if (method === "PUT")
      return await SecretsOps.putOneSecret(call, owner, name, one);
    if (method === "DELETE")
      return await SecretsOps.deleteOneSecret(call, owner, name, one);
    return notAllowed();
  }
  if (one === undefined) {
    if (method === "GET")
      return await SecretsOps.getVariables(call, owner, name);
    if (method === "POST")
      return await SecretsOps.postVariable(call, owner, name);
    return notAllowed();
  }
  if (method === "GET")
    return await SecretsOps.getOneVariable(call, owner, name, one);
  if (method === "PATCH")
    return await SecretsOps.patchVariable(call, owner, name, one);
  if (method === "DELETE")
    return await SecretsOps.deleteOneVariable(call, owner, name, one);
  return notAllowed();
}

/**
 * @route /api/v3/notifications
 * The caller's Inbox (rest/notifications-ops.ts).
 */
async function routeNotifications(
  call: RestOps.RestCall,
  method: string,
  s: readonly string[],
): Promise<Response> {
  const [, b, c, d] = s;
  const on = async (
    answers: Readonly<Record<string, () => Promise<Response>>>,
  ): Promise<Response> => {
    const answer = answers[method];
    return answer === undefined ? notAllowed() : await answer();
  };
  if (s.length === 1)
    return on({
      GET: () => NotificationsOps.getNotifications(call),
      PUT: () => NotificationsOps.putNotifications(call),
    });
  if (s.length === 2 && b === "count")
    return on({ GET: () => NotificationsOps.getCount(call) });
  if (s.length === 2 && b === "read")
    return on({ POST: () => NotificationsOps.postRead(call) });
  if (s.length === 3 && b === "threads" && c !== undefined)
    return on({
      GET: () => NotificationsOps.getThread(call, c),
      PATCH: () => NotificationsOps.patchThread(call, c),
      DELETE: () => NotificationsOps.deleteThread(call, c),
    });
  if (
    s.length === 4 &&
    b === "threads" &&
    c !== undefined &&
    d === "subscription"
  )
    return on({
      GET: () => NotificationsOps.getThreadSubscription(call, c),
      PUT: () => NotificationsOps.putThreadSubscription(call, c),
      DELETE: () => NotificationsOps.deleteThreadSubscription(call, c),
    });
  if (s.length === 4 && b === "deliveries" && c !== undefined && d === "ack")
    return on({ POST: () => NotificationsOps.postAck(call, c) });
  return notFound();
}

/**
 * @route /api/v3/repos/:owner/:repo/{check-runs,statuses,branches,rules,rulesets}
 */
async function routeCi(
  call: RestOps.RestCall,
  method: string,
  owner: string,
  name: string,
  s: readonly string[],
): Promise<Response> {
  const [a, b, c] = s;
  const only = async (
    m: string,
    answer: () => Promise<Response>,
  ): Promise<Response> => (method === m ? await answer() : notAllowed());
  if (s.length === 1 && a === "check-runs")
    return await only("POST", () => CiOps.postCheckRun(call, owner, name));
  if (s.length === 2 && a === "check-runs" && b !== undefined) {
    if (method === "PATCH")
      return await CiOps.patchCheckRun(call, owner, name, b);
    return await only("GET", () => CiOps.getCheckRun(call, owner, name, b));
  }
  if (
    s.length === 3 &&
    a === "check-runs" &&
    b !== undefined &&
    c === "annotations"
  )
    return await only("GET", () =>
      CiOps.getCheckRunAnnotations(call, owner, name, b),
    );
  if (s.length === 2 && a === "statuses" && b !== undefined)
    return await only("POST", () => CiOps.postStatus(call, owner, name, b));
  if (
    s.length === 2 &&
    a === "secret-scanning" &&
    b === "push-protection-bypasses"
  )
    return await only("POST", () =>
      CiOps.createPushProtectionBypass(call, owner, name),
    );
  // A branch may hold slashes, plain or encoded: …/branches/<b…>/protection, …/branches/<b…>.
  if (s.length >= 3 && a === "branches" && s.at(-1) === "protection") {
    const branch = s.slice(1, -1).join("/");
    if (method === "PUT")
      return await CiOps.putProtection(call, owner, name, branch);
    if (method === "GET")
      return await CiOps.getProtection(call, owner, name, branch);
    if (method === "DELETE")
      return await CiOps.deleteProtection(call, owner, name, branch);
    return notAllowed();
  }
  if (s.length === 1 && a === "branches")
    return await only("GET", () => CiOps.listBranches(call, owner, name));
  if (s.length >= 2 && a === "branches")
    return await only("GET", () =>
      CiOps.getBranch(call, owner, name, s.slice(1).join("/")),
    );
  if (s.length >= 3 && a === "rules" && b === "branches")
    return await only("GET", () =>
      CiOps.getBranchRules(call, owner, name, s.slice(2).join("/")),
    );
  if (s.length === 1 && a === "rulesets")
    return method === "POST"
      ? await CiOps.createRuleset(call, owner, name)
      : await only("GET", () => CiOps.listRulesets(call, owner, name));
  if (s.length === 2 && a === "rulesets" && b !== undefined)
    return method === "PUT"
      ? await CiOps.updateRuleset(call, owner, name, b)
      : method === "DELETE"
        ? await CiOps.deleteRuleset(call, owner, name, b)
        : await only("GET", () => CiOps.getRuleset(call, owner, name, b));
  return notFound();
}

/**
 * @route /api/v3/repos/:owner/:repo/{pulls,merge-queue}
 */
async function routePulls(
  call: RestOps.RestCall,
  method: string,
  owner: string,
  name: string,
  s: readonly string[],
): Promise<Response> {
  const [a, n, c, id, e] = s;
  const only = async (
    m: string,
    answer: () => Promise<Response>,
  ): Promise<Response> => (method === m ? await answer() : notAllowed());
  if (s.length === 1 && a === "merge-queue")
    return await only("GET", () => PullsOps.getMergeQueue(call, owner, name));
  if (a !== "pulls") return notFound();
  if (s.length === 1) {
    if (method === "GET") return await PullsOps.listPulls(call, owner, name);
    if (method === "POST") return await RestOps.postPull(call, owner, name);
    return notAllowed();
  }
  // The repository's line comments come before /pulls/:number, as GitHub's paths read.
  if (n === "comments") {
    if (s.length === 2)
      return await only("GET", () =>
        PullsOps.listRepoComments(call, owner, name),
      );
    if (s.length === 3 && c !== undefined) {
      if (method === "GET")
        return await PullsOps.getComment(call, owner, name, c);
      if (method === "PATCH")
        return await ReviewsOps.patchComment(call, owner, name, c);
      if (method === "DELETE")
        return await ReviewsOps.deleteComment(call, owner, name, c);
      return notAllowed();
    }
    if (c === undefined || id !== "reactions") return notFound();
    if (s.length === 4) {
      if (method === "GET")
        return await ReviewsOps.listReactions(call, owner, name, c);
      if (method === "POST")
        return await ReviewsOps.postReaction(call, owner, name, c);
      return notAllowed();
    }
    if (s.length === 5 && e !== undefined)
      return await only("DELETE", () =>
        ReviewsOps.deleteReaction(call, owner, name, c, e),
      );
    return notFound();
  }
  if (n === undefined) return notFound();
  if (s.length === 2) {
    if (method === "GET") return await PullsOps.getPull(call, owner, name, n);
    if (method === "PATCH")
      return await PullsOps.patchPull(call, owner, name, n);
    return notAllowed();
  }
  if (s.length === 3 && c === "merge") {
    if (method === "GET") return await PullsOps.getMerged(call, owner, name, n);
    if (method === "PUT") return await PullsOps.putMerge(call, owner, name, n);
    return notAllowed();
  }
  if (s.length === 3 && c === "update-branch")
    return await only("PUT", () =>
      PullsOps.putUpdateBranch(call, owner, name, n),
    );
  if (s.length === 3 && c === "requested_reviewers") {
    if (method === "GET")
      return await PullsOps.getRequestedReviewers(call, owner, name, n);
    if (method === "POST" || method === "DELETE")
      return await PullsOps.changeRequestedReviewers(
        call,
        owner,
        name,
        n,
        method === "POST" ? "add" : "remove",
      );
    return notAllowed();
  }
  if (s.length === 4 && c === "reviews" && id !== undefined) {
    if (method === "GET")
      return await PullsOps.getReview(call, owner, name, n, id);
    if (method === "PUT")
      return await ReviewsOps.putReview(call, owner, name, n, id);
    if (method === "DELETE")
      return await ReviewsOps.deleteReview(call, owner, name, n, id);
    return notAllowed();
  }
  if (s.length === 5 && c === "reviews" && id !== undefined) {
    if (e === "comments") {
      if (method === "GET")
        return await PullsOps.listReviewComments(call, owner, name, n, id);
      if (method === "POST")
        return await ReviewsOps.postReviewComment(call, owner, name, n, id);
      return notAllowed();
    }
    if (e === "events")
      return await only("POST", () =>
        ReviewsOps.postEvent(call, owner, name, n, id),
      );
    if (e === "dismissals")
      return await only("PUT", () =>
        ReviewsOps.putDismissal(call, owner, name, n, id),
      );
    return notFound();
  }
  if (s.length === 3 && c === "threads")
    return await only("GET", () =>
      ReviewsOps.listThreads(call, owner, name, n),
    );
  if (
    s.length === 5 &&
    c === "threads" &&
    id !== undefined &&
    e === "resolution"
  ) {
    if (method === "PUT" || method === "DELETE")
      return await ReviewsOps.changeResolution(
        call,
        owner,
        name,
        n,
        id,
        method === "PUT",
      );
    return notAllowed();
  }
  if (s.length === 3 && c === "suggestions")
    return await only("POST", () =>
      ReviewsOps.postSuggestions(call, owner, name, n),
    );
  if (s.length === 3 && c === "auto-merge") {
    if (method === "PUT")
      return await ReviewsOps.putAutoMerge(call, owner, name, n);
    if (method === "DELETE")
      return await ReviewsOps.deleteAutoMerge(call, owner, name, n);
    return notAllowed();
  }
  if (s.length === 4 && c === "threads" && id !== undefined)
    return await only("GET", () =>
      PullsOps.getThread(call, owner, name, n, id),
    );
  if (s.length === 3 && c === "files")
    return await only("GET", () => PullsOps.listFiles(call, owner, name, n));
  if (s.length === 3 && c === "commits")
    return await only("GET", () => PullsOps.listCommits(call, owner, name, n));
  if (s.length === 3 && c === "queue") {
    if (method === "PUT") return await PullsOps.putQueue(call, owner, name, n);
    if (method === "DELETE")
      return await PullsOps.deleteQueue(call, owner, name, n);
    return notAllowed();
  }
  if (s.length === 3 && c === "reviews") {
    if (method === "GET")
      return await PullsOps.listReviews(call, owner, name, n);
    if (method === "POST")
      return await PullsOps.postReview(call, owner, name, n);
    return notAllowed();
  }
  if (s.length === 3 && c === "comments") {
    if (method === "GET")
      return await PullsOps.listComments(call, owner, name, n);
    if (method === "POST")
      return await PullsOps.postComment(call, owner, name, n);
    return notAllowed();
  }
  if (s.length === 5 && c === "comments" && id !== undefined && e === "replies")
    return await only("POST", () =>
      PullsOps.postReply(call, owner, name, n, id),
    );
  return notFound();
}

/** @route /api/v3/repos/:owner/:repo/{deployments,environments} */
async function routeDeployments(
  call: RestOps.RestCall,
  method: string,
  owner: string,
  name: string,
  s: readonly string[],
): Promise<Response> {
  const [a, b, c, d] = s;
  if (a === "environments") {
    if (s.length === 1)
      return method === "GET"
        ? await DeploymentsOps.getEnvironments(call, owner, name)
        : notAllowed();
    if (s.length !== 2 || b === undefined) return notFound();
    if (method === "GET")
      return await DeploymentsOps.getEnvironment(call, owner, name, b);
    if (method === "PUT")
      return await DeploymentsOps.putEnvironment(call, owner, name, b);
    if (method === "DELETE")
      return await DeploymentsOps.deleteEnvironment(call, owner, name, b);
    return notAllowed();
  }
  if (s.length === 1) {
    if (method === "GET")
      return await DeploymentsOps.getDeployments(call, owner, name);
    if (method === "POST")
      return await DeploymentsOps.postDeployment(call, owner, name);
    return notAllowed();
  }
  if (b === undefined) return notFound();
  if (s.length === 2) {
    if (method === "GET")
      return await DeploymentsOps.getDeployment(call, owner, name, b);
    if (method === "DELETE")
      return await DeploymentsOps.deleteDeployment(call, owner, name, b);
    return notAllowed();
  }
  if (c !== "statuses") return notFound();
  if (s.length === 3) {
    if (method === "GET")
      return await DeploymentsOps.getStatuses(call, owner, name, b);
    if (method === "POST")
      return await DeploymentsOps.postStatus(call, owner, name, b);
    return notAllowed();
  }
  if (s.length === 4 && d !== undefined)
    return method === "GET"
      ? await DeploymentsOps.getStatus(call, owner, name, b, d)
      : notAllowed();
  return notFound();
}

/** @route /api/v3/repos/:owner/:repo/releases */
async function routeReleases(
  call: RestOps.RestCall,
  method: string,
  owner: string,
  name: string,
  s: readonly string[],
): Promise<Response> {
  const [, b, c, d, e] = s;
  if (s.length === 1) {
    if (method === "GET")
      return await ReleasesOps.getReleases(call, owner, name);
    if (method === "POST")
      return await ReleasesOps.postRelease(call, owner, name);
    return notAllowed();
  }
  if (b === undefined) return notFound();
  if (s.length === 2 && b === "latest")
    return method === "GET"
      ? await ReleasesOps.getRelease(call, owner, name, { kind: "latest" })
      : notAllowed();
  // A tag with slashes is one segment (%2F) or several, as GitHub's clients send it.
  if (b === "tags" && s.length >= 3)
    return method === "GET"
      ? await ReleasesOps.getRelease(call, owner, name, {
          kind: "tag",
          tag: s.slice(2).join("/"),
        })
      : notAllowed();
  // An upload in parts: begun, each part, completed.
  if (s.length === 5 && b === "assets" && d === "parts" && c !== undefined)
    return method === "PUT" && e !== undefined
      ? await ReleasesOps.putAssetPart(call, owner, name, c, e)
      : notAllowed();
  if (s.length === 4 && b === "assets" && d === "complete" && c !== undefined)
    return method === "POST"
      ? await ReleasesOps.postAssetComplete(call, owner, name, c)
      : notAllowed();
  if (s.length === 4 && c === "assets" && d === "uploads")
    return method === "POST"
      ? await ReleasesOps.postAssetUpload(call, owner, name, b)
      : notAllowed();
  if (b === "assets" && s.length === 3 && c !== undefined) {
    if (method === "GET")
      return await ReleasesOps.getAsset(call, owner, name, c);
    if (method === "PATCH")
      return await ReleasesOps.patchAsset(call, owner, name, c);
    if (method === "DELETE")
      return await ReleasesOps.deleteAsset(call, owner, name, c);
    return notAllowed();
  }
  if (s.length === 2) {
    if (method === "GET")
      return await ReleasesOps.getReleaseById(call, owner, name, b);
    if (method === "PATCH")
      return await ReleasesOps.patchRelease(call, owner, name, b);
    if (method === "DELETE")
      return await ReleasesOps.deleteRelease(call, owner, name, b);
    return notAllowed();
  }
  if (s.length === 3 && c === "assets") {
    if (method === "GET")
      return await ReleasesOps.getAssets(call, owner, name, b);
    if (method === "POST")
      return await ReleasesOps.postAsset(call, owner, name, b);
    return notAllowed();
  }
  return notFound();
}

/**
 * @route /api/v3/repos/:owner/:repo/{issues,labels,milestones}
 */
async function routeIssues(
  call: RestOps.RestCall,
  method: string,
  owner: string,
  name: string,
  s: readonly string[],
): Promise<Response> {
  const [a, b, c, d, e] = s;
  const only = async (
    m: string,
    answer: () => Promise<Response>,
  ): Promise<Response> => (method === m ? await answer() : notAllowed());
  const among = async (
    ms: readonly string[],
    answer: () => Promise<Response>,
  ): Promise<Response> => (ms.includes(method) ? await answer() : notAllowed());
  if (s.length === 1 && a === "issues") {
    if (method === "GET") return await IssuesOps.listIssues(call, owner, name);
    return await only("POST", () => IssuesOps.postIssue(call, owner, name));
  }
  if (s.length === 1 && a === "labels") {
    if (method === "GET") return await IssuesOps.listLabels(call, owner, name);
    return await only("POST", () => IssuesOps.postLabel(call, owner, name));
  }
  if (s.length === 2 && a === "labels" && b !== undefined)
    return await among(["GET", "PATCH", "DELETE"], () =>
      IssuesOps.labelRoute(call, method, owner, name, b),
    );
  if (s.length === 1 && a === "milestones") {
    if (method === "GET")
      return await IssuesOps.listMilestones(call, owner, name);
    return await only("POST", () => IssuesOps.postMilestone(call, owner, name));
  }
  if (s.length === 2 && a === "milestones" && b !== undefined)
    return await among(["GET", "PATCH", "DELETE"], () =>
      IssuesOps.milestoneRoute(call, method, owner, name, b),
    );
  if (s.length === 1 && a === "assignees")
    return await only("GET", () => IssuesOps.listAssignees(call, owner, name));
  if (s.length === 2 && a === "assignees" && b !== undefined)
    return await only("GET", () =>
      CollaboratorOps.getAssignee(call, owner, name, b),
    );
  if (a !== "issues" || b === undefined) return notFound();
  if (s.length === 2 && b === "import")
    return await only("POST", () => IssuesOps.importRoute(call, owner, name));
  // /issues/comments…: the repository's comments, one by id, and its reactions.
  if (b === "comments") {
    if (s.length === 2)
      return await only("GET", () =>
        IssuesOps.listRepoComments(call, owner, name),
      );
    if (c === undefined) return notFound();
    if (s.length === 3)
      return await among(["GET", "PATCH", "DELETE"], () =>
        IssuesOps.commentRoute(call, method, owner, name, c),
      );
    if (s.length === 4 && d === "reactions") {
      if (method === "GET")
        return await IssuesOps.listReactions(
          call,
          owner,
          name,
          "issue-comment",
          c,
        );
      return await only("POST", () =>
        IssuesOps.postReaction(call, owner, name, "issue-comment", c),
      );
    }
    if (s.length === 5 && d === "reactions" && e !== undefined)
      return await only("DELETE", () =>
        IssuesOps.deleteReaction(call, owner, name, "issue-comment", c, e),
      );
    return notFound();
  }
  if (s.length === 2) {
    if (method === "GET") return await IssuesOps.getIssue(call, owner, name, b);
    if (method === "PATCH")
      return await IssuesOps.patchIssue(call, owner, name, b);
    return notAllowed();
  }
  if (s.length === 3 && c === "comments") {
    if (method === "GET")
      return await IssuesOps.listComments(call, owner, name, b);
    if (method === "POST")
      return await IssuesOps.postComment(call, owner, name, b);
    return notAllowed();
  }
  if (s.length === 3 && c === "reactions") {
    if (method === "GET")
      return await IssuesOps.listReactions(call, owner, name, "issue", b);
    return await only("POST", () =>
      IssuesOps.postReaction(call, owner, name, "issue", b),
    );
  }
  if (s.length === 4 && c === "reactions" && d !== undefined)
    return await only("DELETE", () =>
      IssuesOps.deleteReaction(call, owner, name, "issue", b, d),
    );
  if (s.length === 3 && c === "labels")
    return await among(["GET", "POST", "PUT", "DELETE"], () =>
      IssuesOps.issueLabelsRoute(call, method, owner, name, b),
    );
  if (s.length === 4 && c === "labels" && d !== undefined)
    return await only("DELETE", () =>
      IssuesOps.deleteIssueLabel(call, owner, name, b, d),
    );
  if (s.length === 3 && c === "assignees")
    return await among(["POST", "DELETE"], () =>
      IssuesOps.assigneesRoute(call, method, owner, name, b),
    );
  if (s.length === 3 && c === "sub_issues") {
    if (method === "GET")
      return await IssuesOps.listSubIssues(call, owner, name, b);
    return await only("POST", () =>
      IssuesOps.subIssueRoute(call, "add", owner, name, b),
    );
  }
  if (s.length === 3 && c === "sub_issue")
    return await only("DELETE", () =>
      IssuesOps.subIssueRoute(call, "remove", owner, name, b),
    );
  if (s.length === 4 && c === "sub_issues" && d === "priority")
    return await only("PATCH", () =>
      IssuesOps.subIssueRoute(call, "reprioritize", owner, name, b),
    );
  if (s.length === 4 && c === "dependencies") {
    if (d === "blocking")
      return await only("GET", () =>
        IssuesOps.listDependencies(call, owner, name, b, "blocking"),
      );
    if (d === "blocked_by") {
      if (method === "GET")
        return await IssuesOps.listDependencies(
          call,
          owner,
          name,
          b,
          "blocked_by",
        );
      return await only("POST", () =>
        IssuesOps.addBlockedBy(call, owner, name, b),
      );
    }
  }
  if (s.length === 5 && c === "dependencies" && d === "blocked_by") {
    const by = s[4];
    if (by !== undefined)
      return await only("DELETE", () =>
        IssuesOps.removeBlockedBy(call, owner, name, b, by),
      );
  }
  if (s.length === 3 && c === "parent")
    return await only("GET", () => IssuesOps.getParent(call, owner, name, b));
  if (s.length === 3 && c === "lock")
    return await among(["PUT", "DELETE"], () =>
      IssuesOps.lockRoute(call, method, owner, name, b),
    );
  if (s.length === 3 && (c === "events" || c === "timeline"))
    return await only("GET", () =>
      IssuesOps.listHistory(call, owner, name, b, c),
    );
  return notFound();
}

/**
 * @route /api
 */
/** `/api/repos/:owner/:repo/…`: githost's own reads beside REST v3 (the record, its projects). */
async function routeRepos(routing: ApiRouting): Promise<Response> {
  const s = segmentsOf(routing.path);
  if (s === undefined) return notFound();
  const [owner, name, area] = s;
  const call = {
    env: routing.env,
    request: routing.request,
    url: routing.url,
  };
  // Imports: /api/repos/:owner/:repo/imports/…, or /api/repos/:repo/imports/… for an acceptance
  // repository (an import's id is a UUID, so a repository named "imports" stays the owner form).
  if (
    owner !== undefined &&
    name === "imports" &&
    (s[2] === undefined || IMPORT_ID.test(s[2]))
  )
    return await importsRoute(
      call,
      Acceptance.ACCEPTANCE_OWNER,
      owner,
      s.slice(2),
    );
  if (owner !== undefined && name !== undefined && area === "imports")
    return await importsRoute(call, owner, name, s.slice(3));
  // A repository's mirror: /api/repos/:owner/:repo/mirror, and /push below it.
  if (owner !== undefined && name !== undefined && area === "mirror")
    return await RepoMirrorOps.routeRepoMirror(
      call,
      routing.request.method,
      owner,
      name,
      s.slice(3),
    );
  // A repository's keys, by name: /api/repos/:owner/:repo/keys/:name, and /agents/:login below it.
  if (owner !== undefined && name !== undefined && area === "keys")
    return await RepoKeysOps.routeRepoKeys(
      call,
      routing.request.method,
      owner,
      name,
      s.slice(3),
    );
  // Export and restore: /api/repos/:owner%2Fname/export/…, as backup.ts names a repository, or the
  // owner form.
  const full = owner?.split("/") ?? [];
  if (full.length === 2 && name === "export")
    return await exportRoute(call, full[0] ?? "", full[1] ?? "", s.slice(2));
  if (owner !== undefined && name !== undefined && area === "export")
    return await exportRoute(call, owner, name, s.slice(3));
  // A team's grant, as backup.ts's regrant restores it: /api/repos/:owner%2Fname/teams/:slug.
  if (
    full.length === 2 &&
    name === "teams" &&
    s.length === 3 &&
    s[2] !== undefined
  )
    return routing.request.method === "PUT"
      ? await RepoTeamGrantOps.putRepoTeamGrant(
          call,
          full[0] ?? "",
          full[1] ?? "",
          s[2],
        )
      : notAllowed();
  if (full.length === 2 && name === "restore")
    return await restoreRoute(call, full[0] ?? "", full[1] ?? "", s.slice(2));
  if (owner !== undefined && name !== undefined && area === "restore")
    return await restoreRoute(call, owner, name, s.slice(3));
  // A board's columns, as main served them: /board/columns, and its older /record/board/columns.
  const at = area === "record" ? 4 : 3;
  if (
    owner !== undefined &&
    name !== undefined &&
    (area === "board" || (area === "record" && s[3] === "board")) &&
    s[at] === "columns" &&
    s.length <= at + 2
  )
    return await RecordOps.columns(call, owner, name, s[at + 1]);
  // A project's issue schema and its front matter counted (main's issues/schema, issues/counts).
  if (
    s.length === 4 &&
    owner !== undefined &&
    name !== undefined &&
    area === "issues" &&
    (s[3] === "schema" || s[3] === "counts")
  ) {
    if (routing.request.method !== "GET") return notAllowed();
    return s[3] === "schema"
      ? await RecordOps.getIssueSchema(call, owner, name)
      : await RecordOps.getValueCounts(call, owner, name);
  }
  // Issue files opened, one or several in one commit (the gateway's POST /conversations), in the
  // owner form or as the web names a repository (/api/repos/:owner%2Fname/conversations).
  if (routing.request.method === "POST") {
    if (
      s.length === 3 &&
      owner !== undefined &&
      name !== undefined &&
      area === "conversations"
    )
      return await RecordOps.postConversations(call, owner, name);
    if (s.length === 2 && full.length === 2 && name === "conversations")
      return await RecordOps.postConversations(
        call,
        full[0] ?? "",
        full[1] ?? "",
      );
  }
  if (
    s.length === 3 &&
    owner !== undefined &&
    name !== undefined &&
    (area === "record" || area === "projects")
  ) {
    if (area === "projects" && routing.request.method === "POST")
      return await RecordOps.postProject(call, owner, name);
    if (routing.request.method !== "GET") return notAllowed();
    return area === "record"
      ? await RecordOps.getRecord(call, owner, name)
      : await RecordOps.getProjects(call, owner, name);
  }
  return notFound();
}

/**
 * @route /api/orgs
 * An organization's people and teams at main's paths (scripts/backup.ts's accounts half).
 */
async function routeOrgs(routing: ApiRouting): Promise<Response> {
  const s = segmentsOf(routing.path);
  if (s === undefined) return notFound();
  const call: RestOps.RestCall = {
    env: routing.env,
    request: routing.request,
    url: routing.url,
  };
  const method = routing.request.method;
  // main's organization create (scripts/backup.ts's restore).
  if (s.length === 0)
    return method === "POST"
      ? await LegacyAccounts.postOrg(call)
      : notAllowed();
  const [org, area, slug, members, login] = s;
  if (org === undefined || area === undefined) return notFound();
  if (s.length === 2 && area === "members")
    return method === "GET"
      ? await OrgPeopleOps.getMembers(call, org)
      : notAllowed();
  if (s.length === 2 && area === "teams") {
    if (method === "GET") return await OrgPeopleOps.getTeams(call, org);
    if (method === "POST") return await OrgPeopleOps.postTeam(call, org);
    return notAllowed();
  }
  if (area !== "teams" || slug === undefined || members !== "members")
    return notFound();
  if (s.length === 4)
    return method === "GET"
      ? await OrgPeopleOps.getTeamMembers(call, org, slug)
      : notAllowed();
  if (s.length === 5 && login !== undefined)
    return method === "PUT"
      ? await OrgPeopleOps.putTeamMember(call, org, slug, login)
      : notAllowed();
  return notFound();
}

/** A job's number, or another row's, as a path carries it. */
const PATH_ID = /^[1-9]\d{0,15}$/;

/**
 * @route /api/runner
 */
async function routeRunner(routing: ApiRouting): Promise<Response> {
  const s = segmentsOf(routing.path);
  if (s === undefined) return notFound();
  const [ci, whose, id, job] = s;
  // The engine's questions about saved keys (key-ops.ts).
  if (s.length === 1 && ci === "keys")
    return routing.request.method === "GET"
      ? await KeyOps.getKeys(routing)
      : notAllowed();
  if (s.length === 2 && ci === "keys" && whose === "use")
    return routing.request.method === "POST"
      ? await KeyOps.postKeyUse(routing)
      : notAllowed();
  // The runner protocol: a registered runner's own calls, on its credential (runner-protocol.ts).
  if (ci !== "ci")
    return await runnerProtocol(
      { env: routing.env, request: routing.request, url: routing.url },
      s,
    );
  if (whose === "jobs" && id !== undefined && job !== undefined)
    return await routeRunningJob(
      routing,
      { repoId: id, jobId: job },
      s.slice(4),
    );
  return notFound();
}

/**
 * @route /api/runner/ci/jobs/:repoId/:jobId
 * A job in a machine of its own: its report, and its calls about itself.
 */
async function routeRunningJob(
  routing: ApiRouting,
  caller: RunnerOps.RunnerCaller,
  s: readonly string[],
): Promise<Response> {
  if (s.length === 0)
    return routing.request.method === "POST"
      ? await RunnerOps.postRunningJob(routing, caller)
      : notAllowed();
  return s[0] === "runs" || s[2] === "zip"
    ? await routeRunnerRead(routing, caller, s)
    : await routeRunnerJob(routing, caller, s);
}

/** download-artifact's reads: `runs/:runId/artifacts` and `artifacts/:id/zip`. */
async function routeRunnerRead(
  routing: ApiRouting,
  caller: RunnerOps.RunnerCaller,
  s: readonly string[],
): Promise<Response> {
  const [what, id, then] = s;
  if (
    s.length !== 3 ||
    id === undefined ||
    !PATH_ID.test(id) ||
    !(
      (what === "runs" && then === "artifacts") ||
      (what === "artifacts" && then === "zip")
    )
  )
    return notFound();
  return routing.request.method === "GET"
    ? await RunnerOps.artifactRead(
        routing,
        caller,
        "/" + what + "/" + id + "/" + then,
      )
    : notAllowed();
}

/** A job's log, summary, artifacts and caches: `s` is what follows the job. */
async function routeRunnerJob(
  routing: ApiRouting,
  caller: RunnerOps.RunnerCaller,
  s: readonly string[],
): Promise<Response> {
  const [what, id, step, n] = s;
  const { method } = routing.request;
  if (what === "caches" && s.length <= 4)
    return await RunnerOps.cacheCall(routing, caller, s.slice(1));
  if (what === "log" && s.length === 1)
    return method === "POST"
      ? await RunnerOps.postJobLog(routing, caller)
      : notAllowed();
  if (what === "log" && s.length === 3 && id === "parts" && step !== undefined)
    return method === "POST"
      ? await RunnerOps.postLogPart(routing, caller, step)
      : notAllowed();
  if (what === "summary" && s.length === 1)
    return method === "PUT"
      ? await RunnerOps.putSummary(routing, caller)
      : notAllowed();
  if (what !== "artifacts") return notFound();
  if (s.length === 1)
    return method === "POST"
      ? await RunnerOps.artifactCall(routing, caller, "", "POST")
      : notAllowed();
  if (id === undefined || !PATH_ID.test(id)) return notFound();
  if (
    s.length === 4 &&
    step === "parts" &&
    n !== undefined &&
    /^\d{1,6}$/.test(n)
  )
    return method === "PUT"
      ? await RunnerOps.artifactCall(
          routing,
          caller,
          "/" + id + "/parts/" + n,
          "PUT",
        )
      : notAllowed();
  if (s.length === 3 && (step === "complete" || step === "abort"))
    return method === "POST"
      ? await RunnerOps.artifactCall(
          routing,
          caller,
          "/" + id + "/" + step,
          "POST",
        )
      : notAllowed();
  return notFound();
}

/**
 * @route /api/principals
 * main's accounts for a restore (scripts/backup.ts): an agent's name is one segment, `owner%2Fname`.
 */
async function routePrincipals(routing: ApiRouting): Promise<Response> {
  const s = segmentsOf(routing.path);
  if (s === undefined) return notFound();
  if (s.length === 0)
    return routing.request.method === "POST"
      ? await LegacyAccounts.postPrincipal({
          env: routing.env,
          request: routing.request,
          url: routing.url,
        })
      : notAllowed();
  const [name, token] = s;
  if (s.length === 2 && name !== undefined && token === "token")
    return routing.request.method === "DELETE"
      ? await AdminAccounts.deletePrincipalToken(adminCall(routing), name)
      : notAllowed();
  return notFound();
}

async function routeApi(routing: ApiRouting): Promise<Response> {
  const [v3, rest] = nextPathSegment(routing.path);
  if (v3 === "v3") {
    try {
      return await routeV3({ ...routing, path: rest });
    } catch (error) {
      // A path or method no route answers is authenticated and charged too, as main did, so
      // probing for routes is metered like any request; one a route charged already isn't again.
      if (
        error instanceof HttpError &&
        (error.status === 404 || error.status === 405) &&
        rateOf(routing.request) === undefined
      )
        await RestOps.callerOf(
          { env: routing.env, request: routing.request, url: routing.url },
          RestOps.READ_METER,
        );
      throw error;
    }
  }
  // The instance as a signed-out client sees it (rest/instance-ops.ts): main's two names for it.
  if ((v3 === "instance" || v3 === "signin") && isPathEnd(rest))
    return routing.request.method === "GET" || routing.request.method === "HEAD"
      ? await InstanceOps.getInstance(routing.env, routing.request)
      : notAllowed();
  // Who the caller is, with its commit identity, in main's shape (rest/me.ts): what an agent
  // reads before anything else.
  if (v3 === "me" && isPathEnd(rest))
    return routing.request.method === "GET" || routing.request.method === "HEAD"
      ? await RestOps.getMe({
          env: routing.env,
          request: routing.request,
          url: routing.url,
        })
      : notAllowed();
  // What happened in the repositories the caller reads, followed by a cursor (docs/api/events.md).
  if (v3 === "events" && isPathEnd(rest))
    return routing.request.method === "GET" || routing.request.method === "HEAD"
      ? await ReposOps.getFeed({
          env: routing.env,
          request: routing.request,
          url: routing.url,
        })
      : notAllowed();
  if (v3 === "runner") return await routeRunner({ ...routing, path: rest });
  if (v3 === "orgs") return await routeOrgs({ ...routing, path: rest });
  if (v3 === "repos") return await routeRepos({ ...routing, path: rest });
  if (v3 === "graphql" && isPathEnd(rest))
    return await postGraphql({
      env: routing.env,
      request: routing.request,
      url: routing.url,
    });
  // The decisions asked of the caller across repositories (rest/decisions-ops.ts).
  if (v3 === "user" && routing.request.method === "GET") {
    const [decisions, end] = nextPathSegment(rest);
    if (decisions === "decisions" && isPathEnd(end))
      return await DecisionsOps.getUserDecisions({
        env: routing.env,
        request: routing.request,
        url: routing.url,
      });
  }
  if (v3 === "principals")
    return await routePrincipals({ ...routing, path: rest });
  const [admin, p1] = nextPathSegment(routing.path);
  const [signin, p2] = nextPathSegment(p1);
  const [links, path] = nextPathSegment(p2);
  if (admin === "admin" && signin === "signin" && links === "links")
    return await routeSignInLinks({ ...routing, path });
  if (admin === "admin" && signin === "signin")
    return await routeSignIn({ ...routing, path: p2 });
  // The instance: its name is auth's (admin-signin.ts), its line on Home the engine's (admin-backup.ts).
  if (admin === "admin" && signin === "instance" && isPathEnd(p2))
    return routing.request.method === "PUT"
      ? await AdminSignIn.putInstance(adminCall(routing))
      : routing.request.method === "GET"
        ? await AdminBackup.getInstance(adminCall(routing))
        : notAllowed();
  if (admin === "admin") return await routeAdmin({ ...routing, path: p1 });
  return notFound();
}

/**
 * @route /
 */
async function routeApiService(routing: ApiRouting): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  switch (segment) {
    case "acceptance":
      return await routeAcceptance({ ...routing, path });
    case "api":
      return await routeApi({ ...routing, path });
    // gh's Dev Tunnels calls for a codespace, at its serviceUri: this origin's root (program#394).
    case "tunnels": {
      const segments = path.split("/").filter((x) => x !== "");
      if (segments.length === 0) return notFound();
      return await routeTunnels(
        routing.env,
        routing.request,
        routing.url,
        // Names and port numbers only: nothing here is percent-encoded.
        segments,
        ridOf(routing.request),
      );
    }
    default:
      return notFound();
  }
}

/**
 * One request to api's host, `env` its bindings, answered: what the entrypoint runs, and what tests
 * call. The API shares the instance's own origin with people's sessions
 * (config/workers.ts `apex`), so no answer may be read as a type it doesn't name.
 */
async function handleApiRequest(
  request: Request,
  env: Bindings,
  after: (work: Promise<void>) => void,
): Promise<Response> {
  const read = asRead(request, new URL(request.url));
  const whole = await answerApiRequest(read, env, after);
  const answer = read === request ? whole : await withoutBody(whole);
  // A copy: a response passed on from another Worker has headers that can't be set.
  const out = new Response(answer.body, answer);
  out.headers.set("X-Content-Type-Options", "nosniff");
  // GitHub's media type names the param the caller asked for (html, full, a preview's).
  if (out.headers.has("X-GitHub-Media-Type"))
    out.headers.set("X-GitHub-Media-Type", mediaTypeFor(read));
  stampCredential(read, out.headers);
  // Charged as `read`, the request the routes saw.
  console.log(JSON.stringify(requestLine(read, out.status)));
  return out;
}

async function answerApiRequest(
  request: Request,
  env: Bindings,
  after: (work: Promise<void>) => void,
): Promise<Response> {
  const url = new URL(request.url);
  // Every call that leaves the Worker counts, and the one past the most any route declares throws
  // instead of being made, in every mode (@githost/lib/subrequest-budget; main's enforced budget).
  env = budgeted(env, new Budget(apiMaxSubrequests()));
  try {
    // The scheduled backup's claim reaches its own reads alone (admin/instance-export.ts): anything
    // else it asks for is refused here, before any route, so no route needs to know of it.
    await exportReader({ env, request });
    // The restore's claim too, to its own requests (admin/instance-restore.ts).
    await restoreWriter({ env, request });
    // A stranger's JSON leaves out what's about people (rest/strangers.ts), for every route.
    return settleRate(
      request,
      await conventional(
        request,
        url,
        await answerStranger(
          request,
          url,
          await routeApiService({ env, url, path: url.pathname, request }),
        ),
      ),
      after,
    );
  } catch (error) {
    if (error instanceof RateRefused)
      return settleRate(request, refusedResponse(error), after);
    if (!(error instanceof HttpError) || error.status === 500)
      console.error(error);
    return settleRate(
      request,
      await conventional(
        request,
        url,
        error instanceof HttpError && error.planLimit !== undefined
          ? planLimitResponse(error, error.planLimit, url.origin)
          : toHttpErrorResponse(error),
      ),
      after,
    );
  } finally {
    // An unread body holds resources whether the route answered or threw.
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  }
}

class ApiService extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    return await handleApiRequest(request, this.env, (work) => {
      this.ctx.waitUntil(work);
    });
  }
}

export { ApiService, handleApiRequest };

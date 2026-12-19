// Each route's subrequest bound (routes.ts): its worst case, driven through the service against the
// fakes, makes no more calls than the table says (resources.ts declares the table's most).
import { issueId } from "@githost/github-shapes/ids";
import { describe, expect, it } from "vitest";
import { agentAccount, messageInbox } from "./agent-fakes.ts";
import * as Orgs from "@githost/rest/orgs";
import * as CodespacesRest from "@githost/rest/codespaces";
import * as TunnelsRest from "@githost/rest/tunnels";
import * as Archived from "@githost/rest/archived";
import * as Actions from "@githost/rest/actions";
import * as Ci from "@githost/rest/ci";
import * as Activity from "@githost/rest/activity";
import * as Events from "@githost/rest/events";
import * as Commits from "@githost/rest/commits";
import * as Collaborators from "@githost/rest/collaborators";
import * as Forks from "@githost/rest/forks";
import * as Invitations from "@githost/rest/invitations";
import * as Issues from "@githost/rest/issues";
import * as Branches from "@githost/rest/branches";
import * as Protection from "@githost/rest/protection";
import * as Webhooks from "@githost/rest/webhooks";
import * as Pulls from "@githost/rest/pulls";
import * as Reviews from "@githost/rest/reviews";
import * as Releases from "@githost/rest/releases";
import * as Deployments from "@githost/rest/deployments";
import * as CommitsRest from "@githost/rest/commits";
import * as Code from "@githost/rest/code";
import * as Contents from "@githost/rest/contents";
import * as ProvenanceRest from "@githost/rest/provenance";
import * as PushHooksRest from "@githost/rest/pushhooks";
import * as RecordRest from "@githost/rest/record";
import * as Repos from "@githost/rest/repos";
import * as Search from "@githost/rest/search";
import * as Users from "@githost/rest/users";
import * as Overlaps from "@githost/rest/overlaps";
import * as SecretScanning from "@githost/rest/secret-scanning";
import * as Watches from "@githost/rest/watches";
import * as NotificationsRest from "@githost/rest/notifications";
import * as Push from "@githost/rest/push";
import * as Me from "@githost/rest/me";
import * as Plans from "@githost/rest/plans";
import * as AgentsRest from "@githost/rest/agents";
import * as HomeRest from "@githost/rest/home";
import * as DeletedRest from "@githost/rest/deleted";
import * as DecisionsRest from "@githost/rest/decisions";
import * as Tags from "@githost/rest/tags";
import * as GitObjects from "@githost/rest/git-objects";
import * as Collaborator from "../src/rest/collaborator-ops.ts";
import * as Reach from "../src/rest/reach-ops.ts";
import * as OrgPeople from "../src/rest/org-people-ops.ts";
import * as AdminOwners from "../src/admin/admin-owners.ts";
import * as OrgV3 from "../src/rest/org-v3-ops.ts";
import * as ProjectsOps from "../src/rest/projects-ops.ts";
import * as RepoTeamGrant from "../src/rest/repo-team-grant-ops.ts";
import * as Credential from "@githost/auth/credential";
import { nodeId } from "@githost/github-shapes/ids";
import {
  API_ROUTES,
  CALLER_CALLS,
  GRAPHQL_SUBREQUESTS,
  REST_ROUTES,
  apiMaxSubrequests,
} from "../src/routes.ts";
import {
  SCOUT_ID,
  reportSeal,
  fakeWorld,
  keyUseSeal,
  update,
  type FakeWorld,
} from "./fakes.ts";
import { ADMIN_AUTH, ORIGIN, call } from "./http.ts";
import { SESSION, sessionAccount } from "./session-fakes.ts";
import { TOKEN_ID, tokenAccount } from "./token-fakes.ts";

function boundOf(method: string, path: string): number {
  const route = API_ROUTES.find((r) => r.method === method && r.path === path);
  if (route === undefined) throw new Error("no route " + method + " " + path);
  return route.subrequests;
}

/** A status as REST answers it (fakes.ts's Tenant keeps it). */
const SAID = {
  id: 4,
  at: "2026-12-03T00:00:00.000Z",
  agent: "mona/scout",
  session: null,
  text: "Moving the carriers",
  issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
  // Its session waits on a usage limit, until an hour later.
  session_now: {
    moment: "waiting",
    why: "limit",
    until: "2026-12-03T01:00:00.000Z",
    at: "2026-12-03T00:00:00.000Z",
  },
  agent_now: null,
};

/** A runner's credential, which runnerWorld's Account verifies as runner rn-1 of account 9. */
const RUNNER_CREDENTIAL = Credential.mint("n", 9);

/** A world whose Account verifies RUNNER_CREDENTIAL and whose RunnerQueue answers each call. */
function runnerWorld(): FakeWorld {
  return fakeWorld({
    account: (s) =>
      s.path === "/runner/verify"
        ? { status: 200, body: { seal: "seal", runner: "rn-1", ownerId: 9 } }
        : s.path.startsWith("/session/token")
          ? { status: 200, body: { token: "t", expiresAt: 1000 } }
          : s.path.startsWith("/transcripts/")
            ? { status: 200, body: { bytes: 1, final: false } }
            : s.path === "/session/ends"
              ? { status: 200, body: {} }
              : undefined,
    runnerQueue: (s) =>
      s.path === "/"
        ? {
            status: 200,
            body: {
              runner: {
                runnerId: "rn-1",
                ownerId: 9,
                ownerType: "User",
                name: "box",
                kind: "container",
                agentId: 7,
                capacity: 1,
              },
              sessions: [],
              folders: [],
              jobs: [],
              openJobs: 0,
              jobsPrunedBefore: null,
            },
          }
        : s.path === "/jobs/take"
          ? { status: 200, body: { job: null } }
          : s.path.endsWith("/ack")
            ? {
                status: 200,
                body: {
                  job: { id: "0123456789abcdef", kind: "start", state: "done" },
                },
              }
            : s.path === "/report"
              ? { status: 200, body: { stop: [], unknown: [] } }
              : s.path === "/socket"
                ? {
                    status: 409,
                    body: { message: "a container takes over HTTP" },
                  }
                : s.path.endsWith("/state")
                  ? { status: 204, body: null }
                  : s.path.endsWith("/agent")
                    ? { status: 200, body: { agentId: 2 ** 40 + 5 } }
                    : undefined,
  });
}

/** A container start's login calls, with stand-ins: a box that is no seal. */
const LOGIN_BOOT = "11111111-1111-4111-8111-111111111111";
const LOGIN_ASK = { boot: LOGIN_BOOT };
const LOGIN_RENEW = { boot: LOGIN_BOOT, generation: 1 };
const LOGIN_PUT = { ...LOGIN_RENEW, box: "stand-in-box-2", expiresAt: 2 };

/** Each runner protocol route, a path that reaches it, its body, and whether the case is its worst. */
const RUNNER_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
  boolean,
])[] = [
  ["GET", "/api/runner", "/api/runner", undefined, true],
  // Its worst waits on a channel the fakes don't answer: the bound counts its retries.
  [
    "POST",
    "/api/runner/jobs/take",
    "/api/runner/jobs/take",
    { wait: 1 },
    false,
  ],
  [
    "POST",
    "/api/runner/jobs/:id/ack",
    "/api/runner/jobs/0123456789abcdef/ack",
    { ok: true },
    true,
  ],
  [
    "POST",
    "/api/runner/sessions/:id/state",
    "/api/runner/sessions/s-1/state",
    { state: "asleep" },
    true,
  ],
  ["POST", "/api/runner/report", "/api/runner/report", {}, true],
  [
    "POST",
    "/api/runner/sessions/:id/token",
    "/api/runner/sessions/s-1/token",
    undefined,
    true,
  ],
  [
    "PUT",
    "/api/runner/sessions/:id/transcript",
    "/api/runner/sessions/s-1/transcript?offset=0",
    "x",
    true,
  ],
];

interface Case {
  readonly method: string;
  readonly route: string;
  readonly name: string;
  /** Exactly the bound: the worst case reaches it. */
  readonly exact: boolean;
  run(): Promise<FakeWorld>;
}

/** Each principal route, a path that reaches it, and its body: each reaches its bound. */
/** A route of the issues area: issues, their comments and reactions, labels, milestones. */
const issuesRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/(issues|labels|milestones|assignees)/.test(path);

const PIN_ = "/api/v3/repos/acceptance/pin";
/** An export or a restore of a Project, as the admin routes take its id. */
const PROJECT_HANDLE = "00000000-0000-4000-8000-000000000002";
const R_ = "/api/v3/repos/:owner/:repo";

/** A route of the pulls area: pull requests, their reviews and comments, the merge queue. */
const pullsRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/(pulls|merge-queue|commits\/:commit_sha\/pulls)/.test(
    path,
  );

/** A write of the accounts and repositories area: its key is `METHOD path`. */
const accountRoute = (key: string): boolean =>
  /^(POST \/api\/v3\/(user|orgs\/:org)\/repos|(PATCH|DELETE) \/api\/v3\/repos\/:owner\/:repo|PATCH \/api\/v3\/user|\w+ \/api\/v3\/users\/:username\/site_admin|(PUT|DELETE) \/api\/v3\/repos\/:owner\/:repo\/collaborators\/:username|GET \/api\/v3\/repos\/:owner\/:repo\/collaborators|\w+ \/api\/v3\/user\/repository_invitations(\/:invitation_id)?|GET \/api\/v3\/repos\/:owner\/:repo\/(activity|events)|\w+ \/api\/v3\/repos\/:owner\/:repo\/(forks|merge-upstream)|\w+ \/api\/v3\/repos\/:owner\/:repo\/archived-refs(\/(restore|removed|removals|removals\/:id|removals\/:id\/confirm))?|DELETE \/api\/v3\/repos\/:owner\/:repo\/git\/refs\/\*ref|POST \/api\/v3\/repos\/:owner\/:repo\/provenance\/sessions|GET \/api\/v3\/repos\/:owner\/:repo\/push-hooks|GET \/api\/v3\/repos\/:owner\/:repo\/(commits|provenance)\/:ref|POST \/api\/v3\/repos\/:owner\/:repo\/files|GET \/api\/v3\/repos\/:owner\/:repo\/(commits|compare\/\*basehead|blame\/\*path|tarball\/\*ref|zipball\/\*ref|contents\/\*path|readme|readme\/\*dir|git\/trees\/:sha|git\/blobs\/:sha|tags|git\/refs|git\/(refs|matching-refs|ref)\/\*ref|git\/(tags|commits)\/:sha)|POST \/api\/v3\/repos\/:owner\/:repo\/git\/\w+|PATCH \/api\/v3\/repos\/:owner\/:repo\/git\/refs\/\*ref|(PUT|DELETE) \/api\/v3\/repos\/:owner\/:repo\/contents\/\*path|POST \/api\/repos\/:owner\/:repo\/(projects|conversations))$/.test(
    key,
  );

/** A route of the CI and protection area. */
const ciRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/(check-runs|check-suites|statuses|branches|actions|rules|rulesets|commits\/:ref\/(check-runs|check-suites|check-annotations|status|statuses|rollup))/.test(
    path,
  );

/** An import's route (src/rest/imports-ops.ts), in either name form. */
const importsRoute = (path: string): boolean => /\/imports(\/|$)/.test(path);
/** An export's route (src/rest/export-ops.ts), in either name form. */
const exportRoute = (path: string): boolean =>
  /\/(export|restore)(\/|$)/.test(path);
const EXPORT_ID = "00000000-0000-4000-8000-000000000002";
const IMPORT_ID = "00000000-0000-4000-8000-000000000001";

/** A route of the releases area: releases and their assets. */
const releasesRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/releases/.test(path);

const SHA_ = "e".repeat(40);

/** A route of the deployments area: deployments, their statuses and environments. */
const deploymentsRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/(deployments|environments)/.test(path);

/** A route of the webhooks area. */
const hooksRoute = (path: string): boolean =>
  /\/repos\/:owner\/:repo\/hooks/.test(path);

/** Webhooks and their deliveries, each called by a person. */
const HOOK_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  ["GET", R_ + "/hooks", PIN_ + "/hooks", undefined],
  [
    "POST",
    R_ + "/hooks",
    PIN_ + "/hooks",
    { config: { url: "https://hooks.example.com/", secret: "s" } },
  ],
  ["GET", R_ + "/hooks/:hook_id", PIN_ + "/hooks/1", undefined],
  ["PATCH", R_ + "/hooks/:hook_id", PIN_ + "/hooks/1", { active: false }],
  ["DELETE", R_ + "/hooks/:hook_id", PIN_ + "/hooks/1", undefined],
  ["GET", R_ + "/hooks/:hook_id/config", PIN_ + "/hooks/1/config", undefined],
  [
    "PATCH",
    R_ + "/hooks/:hook_id/config",
    PIN_ + "/hooks/1/config",
    { content_type: "json" },
  ],
  ["POST", R_ + "/hooks/:hook_id/pings", PIN_ + "/hooks/1/pings", undefined],
  [
    "GET",
    R_ + "/hooks/:hook_id/deliveries",
    PIN_ + "/hooks/1/deliveries?per_page=10",
    undefined,
  ],
  [
    "GET",
    R_ + "/hooks/:hook_id/deliveries/:delivery_id",
    PIN_ + "/hooks/1/deliveries/1",
    undefined,
  ],
  [
    "POST",
    R_ + "/hooks/:hook_id/deliveries/:delivery_id/attempts",
    PIN_ + "/hooks/1/deliveries/1/attempts",
    undefined,
  ],
];

/** The caller's own Inbox (user-inbox-ops.ts): push devices, mutes, watches, read markers. */
const USER_INBOX_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", "/api/v3/user/push", "/api/v3/user/push", undefined],
  ["GET", "/api/v3/user/push/devices", "/api/v3/user/push/devices", undefined],
  [
    "POST",
    "/api/v3/user/push/devices",
    "/api/v3/user/push/devices",
    { subscription: {}, name: "phone" },
  ],
  [
    "PATCH",
    "/api/v3/user/push/devices/:id",
    "/api/v3/user/push/devices/d1",
    { name: "phone" },
  ],
  [
    "DELETE",
    "/api/v3/user/push/devices/:id",
    "/api/v3/user/push/devices/d1",
    undefined,
  ],
  [
    "POST",
    "/api/v3/user/push/devices/:id/test",
    "/api/v3/user/push/devices/d1/test",
    undefined,
  ],
  ["GET", "/api/v3/user/mutes", "/api/v3/user/mutes", undefined],
  [
    "DELETE",
    "/api/v3/user/mutes",
    "/api/v3/user/mutes?kind=repo&target=501",
    undefined,
  ],
  ["GET", "/api/v3/user/watches", "/api/v3/user/watches", undefined],
  [
    "GET",
    "/api/v3/user/subscriptions",
    "/api/v3/user/subscriptions",
    undefined,
  ],
  [
    "PUT",
    "/api/v3/user/marks/*thing",
    "/api/v3/user/marks/record:501/roadmap",
    { at: 1 },
  ],
];

/** GitHub's codespaces over agents' machines (codespaces-ops.ts). */
const CODESPACES_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", "/api/v3/user/codespaces", "/api/v3/user/codespaces", undefined],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/codespaces",
    "/api/v3/repos/mona/pin/codespaces",
    undefined,
  ],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/codespaces/machines",
    "/api/v3/repos/mona/pin/codespaces/machines",
    undefined,
  ],
  [
    "GET",
    "/api/v3/user/codespaces/:codespace_name",
    "/api/v3/user/codespaces/mona-scout-1",
    undefined,
  ],
  [
    "POST",
    "/api/v3/user/codespaces/:codespace_name/start",
    "/api/v3/user/codespaces/mona-scout-1/start",
    undefined,
  ],
  [
    "POST",
    "/api/v3/user/codespaces/:codespace_name/stop",
    "/api/v3/user/codespaces/mona-scout-1/stop",
    undefined,
  ],
  [
    "GET",
    "/api/v3/user/codespaces/:codespace_name/machines",
    "/api/v3/user/codespaces/mona-scout-1/machines",
    undefined,
  ],
];

/** A codespaces route (codespaces-ops.ts). */
const codespacesRoute = (path: string): boolean =>
  path.startsWith("/api/v3/user/codespaces") ||
  path.startsWith("/api/v3/repos/:owner/:repo/codespaces");

/** The caller's own agents (user-agents-ops.ts). */
const USER_AGENTS_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", "/api/v3/user/agents", "/api/v3/user/agents", undefined],
  ["GET", "/api/v3/user/home/stops", "/api/v3/user/home/stops", undefined],
  ["GET", "/api/v3/user/home/spend", "/api/v3/user/home/spend", undefined],
  [
    "GET",
    "/api/v3/user/home/statuses",
    "/api/v3/user/home/statuses",
    undefined,
  ],
  [
    "DELETE",
    "/api/v3/user/agents/:login",
    "/api/v3/user/agents/scout",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/user/agents/:login",
    "/api/v3/user/agents/scout",
    { rate_limit: { core: 100 } },
  ],
  [
    "POST",
    "/api/v3/user/agents/:login/restore",
    "/api/v3/user/agents/scout/restore",
    undefined,
  ],
];

/** Deleted repositories (deleted-repos-ops.ts). */
const DELETED_CALLS: typeof USER_AGENTS_CALLS = [
  [
    "GET",
    "/api/v3/user/deleted-repos",
    "/api/v3/user/deleted-repos",
    undefined,
  ],
  [
    "GET",
    "/api/v3/orgs/:org/deleted-repos",
    "/api/v3/orgs/acceptance/deleted-repos",
    undefined,
  ],
  [
    "POST",
    "/api/v3/deleted-repos/:id/restore",
    "/api/v3/deleted-repos/7/restore",
    undefined,
  ],
  ["DELETE", "/api/v3/deleted-repos/:id", "/api/v3/deleted-repos/7", undefined],
];

const deletedRoute = (path: string): boolean => path.includes("deleted-repos");

/** A route of the caller's own agents, but creating one (principals-ops.ts). */
const userAgentsRoute = (key: string): boolean =>
  /^(GET \/api\/v3\/user\/(agents|home\/(stops|spend|statuses))|(DELETE|PATCH) \/api\/v3\/user\/agents\/:login|POST \/api\/v3\/user\/agents\/:login\/restore)$/.test(
    key,
  );

/** A route of the caller's own Inbox. */
const userInboxRoute = (path: string): boolean =>
  /^\/api\/v3\/user\/(push|mutes|watches|subscriptions|marks)(\/|$)/.test(path);

/** Repository writes, the caller's profile, site administrators and collaborators. */
const ACCOUNT_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  ["POST", "/api/v3/user/repos", "/api/v3/user/repos", { name: "field-guide" }],
  [
    "POST",
    "/api/v3/orgs/:org/repos",
    "/api/v3/orgs/acceptance/repos",
    { name: "field-guide" },
  ],
  ["PATCH", "/api/v3/user", "/api/v3/user", { name: "Mona" }],
  [
    "PUT",
    "/api/v3/users/:username/site_admin",
    "/api/v3/users/mona/site_admin",
    undefined,
  ],
  [
    "DELETE",
    "/api/v3/users/:username/site_admin",
    "/api/v3/users/mona/site_admin",
    undefined,
  ],
  [
    "PUT",
    R_ + "/collaborators/:username",
    PIN_ + "/collaborators/mona",
    { permission: "pull" },
  ],
  [
    "DELETE",
    R_ + "/collaborators/:username",
    PIN_ + "/collaborators/mona",
    undefined,
  ],
  ["GET", R_ + "/collaborators", PIN_ + "/collaborators", undefined],
  ["PATCH", R_, PIN_, { description: "Pins." }],
  ["DELETE", R_, PIN_, undefined],
  ["GET", R_ + "/activity", PIN_ + "/activity?direction=asc", undefined],
  ["GET", R_ + "/events", PIN_ + "/events?per_page=10", undefined],
  ["POST", R_ + "/forks", PIN_ + "/forks", { name: "pin-fork" }],
  ["GET", R_ + "/forks", PIN_ + "/forks?per_page=10", undefined],
  [
    "POST",
    R_ + "/merge-upstream",
    PIN_ + "/merge-upstream",
    { branch: "main" },
  ],
  [
    "GET",
    "/api/v3/user/repository_invitations",
    "/api/v3/user/repository_invitations",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/user/repository_invitations/:invitation_id",
    "/api/v3/user/repository_invitations/" + String(2 ** 22 + 12),
    undefined,
  ],
  [
    "DELETE",
    "/api/v3/user/repository_invitations/:invitation_id",
    "/api/v3/user/repository_invitations/" + String(2 ** 22 + 12),
    undefined,
  ],
  [
    "GET",
    R_ + "/archived-refs",
    PIN_ + "/archived-refs?ref=refs/heads/topic",
    undefined,
  ],
  [
    "GET",
    R_ + "/archived-refs/removed",
    PIN_ + "/archived-refs/removed",
    undefined,
  ],
  [
    "POST",
    R_ + "/archived-refs/removals",
    PIN_ + "/archived-refs/removals",
    { commit: "9".repeat(40) },
  ],
  [
    "GET",
    R_ + "/archived-refs/removals/:id",
    PIN_ + "/archived-refs/removals/1",
    undefined,
  ],
  [
    "POST",
    R_ + "/archived-refs/removals/:id/confirm",
    PIN_ + "/archived-refs/removals/1/confirm",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/archived-refs",
    PIN_ +
      "/archived-refs?archive=refs/archive/heads/topic/19700101T000000Z-41",
    undefined,
  ],
  ["DELETE", R_ + "/git/refs/*ref", PIN_ + "/git/refs/heads/topic", undefined],
  [
    "POST",
    R_ + "/archived-refs/restore",
    PIN_ + "/archived-refs/restore",
    { archive: "refs/archive/heads/topic/19700101T000000Z-41" },
  ],
  [
    "POST",
    R_ + "/provenance/sessions",
    PIN_ + "/provenance/sessions",
    { commits: [SHA_], session: "https://claude.ai/code/session_01" },
  ],
  ["GET", R_ + "/commits/:ref", PIN_ + "/commits/main?per_page=10", undefined],
  ["GET", R_ + "/provenance/:ref", PIN_ + "/provenance/feature/x", undefined],
  ["GET", R_ + "/commits", PIN_ + "/commits?per_page=2", undefined],
  ["GET", R_ + "/compare/*basehead", PIN_ + "/compare/main...dev", undefined],
  ["GET", R_ + "/blame/*path", PIN_ + "/blame/docs/a.md?ranges=1-2", undefined],
  ["GET", R_ + "/tarball/*ref", PIN_ + "/tarball/main", undefined],
  ["GET", R_ + "/zipball/*ref", PIN_ + "/zipball/main", undefined],
  ["GET", R_ + "/contents/*path", PIN_ + "/contents/docs/a.md", undefined],
  ["GET", R_ + "/readme", PIN_ + "/readme", undefined],
  ["GET", R_ + "/readme/*dir", PIN_ + "/readme/docs", undefined],
  [
    "GET",
    R_ + "/git/trees/:sha",
    PIN_ + "/git/trees/main?recursive=1",
    undefined,
  ],
  ["GET", R_ + "/git/blobs/:sha", PIN_ + "/git/blobs/" + SHA_, undefined],
  ["GET", R_ + "/push-hooks", PIN_ + "/push-hooks?per_page=5", undefined],
  ["GET", R_ + "/tags", PIN_ + "/tags?per_page=2", undefined],
  ["GET", R_ + "/git/refs", PIN_ + "/git/refs", undefined],
  ["GET", R_ + "/git/refs/*ref", PIN_ + "/git/refs/tags/v1", undefined],
  [
    "GET",
    R_ + "/git/matching-refs/*ref",
    PIN_ + "/git/matching-refs/heads/f",
    undefined,
  ],
  ["GET", R_ + "/git/ref/*ref", PIN_ + "/git/ref/heads/main", undefined],
  ["GET", R_ + "/git/commits/:sha", PIN_ + "/git/commits/" + SHA_, undefined],
  [
    "POST",
    R_ + "/git/refs",
    PIN_ + "/git/refs",
    { ref: "refs/heads/topic", sha: SHA_ },
  ],
  [
    "PATCH",
    R_ + "/git/refs/*ref",
    PIN_ + "/git/refs/heads/topic",
    { sha: SHA_, force: true },
  ],
  ["POST", R_ + "/git/blobs", PIN_ + "/git/blobs", { content: "a" }],
  [
    "POST",
    R_ + "/git/trees",
    PIN_ + "/git/trees",
    { tree: [{ path: "a.md", mode: "100644", content: "a" }] },
  ],
  [
    "POST",
    R_ + "/git/commits",
    PIN_ + "/git/commits",
    { message: "m", tree: SHA_, parents: [SHA_] },
  ],
  [
    "POST",
    R_ + "/git/tags",
    PIN_ + "/git/tags",
    { tag: "v1", message: "m", object: SHA_, type: "commit" },
  ],
  ["GET", R_ + "/git/tags/:sha", PIN_ + "/git/tags/" + SHA_, undefined],
  [
    "POST",
    R_ + "/files",
    PIN_ + "/files",
    { message: "x", edits: [{ path: "a.md", content: "a\n", base: null }] },
  ],
  [
    "PUT",
    R_ + "/contents/*path",
    PIN_ + "/contents/docs/a.md",
    { message: "x", content: "YQo=" },
  ],
  [
    "DELETE",
    R_ + "/contents/*path",
    PIN_ + "/contents/docs/a.md",
    { message: "x", sha: SHA_ },
  ],
];

/** A route of the notifications area: the caller's own Inbox. */
const notificationsRoute = (path: string): boolean =>
  /^\/api\/v3\/(notifications|user\/notices$|repos\/:owner\/:repo\/notifications$)/.test(
    path,
  );

const N_ = "/api/v3/notifications";

/** The notifications area's routes, each called by a person. */
const NOTIFICATION_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", N_, N_ + "?all=true", undefined],
  ["GET", "/api/v3/user/notices", "/api/v3/user/notices?all=true", undefined],
  ["GET", N_, N_ + "?wait=5", undefined],
  ["PUT", N_, N_, { last_read_at: "2026-12-15T00:00:00Z" }],
  ["GET", N_ + "/count", N_ + "/count", undefined],
  ["GET", N_ + "/threads/:thread_id", N_ + "/threads/1", undefined],
  ["PATCH", N_ + "/threads/:thread_id", N_ + "/threads/1", undefined],
  ["DELETE", N_ + "/threads/:thread_id", N_ + "/threads/1", undefined],
  [
    "GET",
    N_ + "/threads/:thread_id/subscription",
    N_ + "/threads/1/subscription",
    undefined,
  ],
  [
    "PUT",
    N_ + "/threads/:thread_id/subscription",
    N_ + "/threads/1/subscription",
    { ignored: true },
  ],
  [
    "DELETE",
    N_ + "/threads/:thread_id/subscription",
    N_ + "/threads/1/subscription",
    undefined,
  ],
  [
    "POST",
    N_ + "/deliveries/:delivery_id/ack",
    N_ + "/deliveries/0123456789abcdef/ack",
    undefined,
  ],
  [
    "POST",
    N_ + "/read",
    N_ + "/read",
    { repo: "acceptance/pin", type: "Issue", number: 1 },
  ],
  ["GET", R_ + "/notifications", PIN_ + "/notifications", undefined],
  ["PUT", R_ + "/notifications", PIN_ + "/notifications", {}],
];

/** Deployments, their statuses and environments. */
const DEPLOYMENT_CALLS: readonly (readonly [
  string,
  string,
  string,
  unknown,
])[] = [
  ["GET", R_ + "/deployments", PIN_ + "/deployments", undefined],
  [
    "POST",
    R_ + "/deployments",
    PIN_ + "/deployments",
    { ref: "main", required_contexts: [] },
  ],
  [
    "GET",
    R_ + "/deployments/:deployment_id",
    PIN_ + "/deployments/1",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/deployments/:deployment_id",
    PIN_ + "/deployments/1",
    undefined,
  ],
  [
    "GET",
    R_ + "/deployments/:deployment_id/statuses",
    PIN_ + "/deployments/1/statuses",
    undefined,
  ],
  [
    "POST",
    R_ + "/deployments/:deployment_id/statuses",
    PIN_ + "/deployments/1/statuses",
    { state: "success" },
  ],
  [
    "GET",
    R_ + "/deployments/:deployment_id/statuses/:status_id",
    PIN_ + "/deployments/1/statuses/1",
    undefined,
  ],
  ["GET", R_ + "/environments", PIN_ + "/environments", undefined],
  [
    "GET",
    R_ + "/environments/:environment_name",
    PIN_ + "/environments/production",
    undefined,
  ],
  [
    "PUT",
    R_ + "/environments/:environment_name",
    PIN_ + "/environments/production",
    {},
  ],
  [
    "DELETE",
    R_ + "/environments/:environment_name",
    PIN_ + "/environments/production",
    undefined,
  ],
];

/** The CI and protection area's routes, each called by a person. */
/** Releases and their assets (an upload's bytes are a JSON body here: its bound is the same). */
const RELEASE_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  ["GET", R_ + "/releases", PIN_ + "/releases", undefined],
  ["POST", R_ + "/releases", PIN_ + "/releases", { tag_name: "v1" }],
  ["GET", R_ + "/releases/latest", PIN_ + "/releases/latest", undefined],
  ["GET", R_ + "/releases/tags/:tag", PIN_ + "/releases/tags/v1", undefined],
  ["GET", R_ + "/releases/:release_id", PIN_ + "/releases/1", undefined],
  [
    "PATCH",
    R_ + "/releases/:release_id",
    PIN_ + "/releases/1",
    { name: "One" },
  ],
  ["DELETE", R_ + "/releases/:release_id", PIN_ + "/releases/1", undefined],
  [
    "GET",
    R_ + "/releases/:release_id/assets",
    PIN_ + "/releases/1/assets",
    undefined,
  ],
  [
    "POST",
    R_ + "/releases/:release_id/assets",
    PIN_ + "/releases/1/assets?name=a.txt",
    { bytes: "x" },
  ],
  [
    "POST",
    R_ + "/releases/:release_id/assets/uploads",
    PIN_ + "/releases/1/assets/uploads?name=big.bin",
    { size: 9 },
  ],
  [
    "PUT",
    R_ + "/releases/assets/:asset_id/parts/:n",
    PIN_ + "/releases/assets/1/parts/1",
    { bytes: "x" },
  ],
  [
    "POST",
    R_ + "/releases/assets/:asset_id/complete",
    PIN_ + "/releases/assets/1/complete",
    { parts: [{ part_number: 1, etag: "e1" }] },
  ],
  [
    "GET",
    R_ + "/releases/assets/:asset_id",
    PIN_ + "/releases/assets/1",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/releases/assets/:asset_id",
    PIN_ + "/releases/assets/1",
    { label: "A" },
  ],
  [
    "DELETE",
    R_ + "/releases/assets/:asset_id",
    PIN_ + "/releases/assets/1",
    undefined,
  ],
];

const CI_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  ["GET", R_ + "/check-runs/:check_run_id", PIN_ + "/check-runs/3", undefined],
  [
    "PATCH",
    R_ + "/check-runs/:check_run_id",
    PIN_ + "/check-runs/3",
    { conclusion: "success" },
  ],
  [
    "GET",
    R_ + "/check-suites/:check_suite_id/check-runs",
    PIN_ + "/check-suites/5/check-runs",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/check-annotations",
    PIN_ + "/commits/" + "a".repeat(40) + "/check-annotations",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/status",
    PIN_ + "/commits/" + "a".repeat(40) + "/status",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/statuses",
    PIN_ + "/commits/" + "a".repeat(40) + "/statuses",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/rollup",
    PIN_ + "/commits/" + "a".repeat(40) + "/rollup",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/commit-states",
    PIN_ + "/actions/commit-states?sha=" + "a".repeat(40),
    undefined,
  ],
  ["GET", R_ + "/actions/artifacts", PIN_ + "/actions/artifacts", undefined],
  [
    "GET",
    R_ + "/actions/runs/:run_id/artifacts",
    PIN_ + "/actions/runs/8/artifacts",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/artifacts/:artifact_id",
    PIN_ + "/actions/artifacts/12",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/actions/artifacts/:artifact_id",
    PIN_ + "/actions/artifacts/12",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/artifacts/:artifact_id/:archive_format",
    PIN_ + "/actions/artifacts/12/zip",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/jobs/:job_id/logs",
    PIN_ + "/actions/jobs/7/logs",
    undefined,
  ],
  [
    "POST",
    R_ + "/actions/jobs/:job_id/rerun",
    PIN_ + "/actions/jobs/7/rerun",
    {},
  ],
  [
    "GET",
    R_ + "/actions/jobs/:job_id/summary",
    PIN_ + "/actions/jobs/7/summary",
    undefined,
  ],
  ["GET", R_ + "/actions/jobs/:job_id", PIN_ + "/actions/jobs/7", undefined],
  ["GET", R_ + "/actions/workflows", PIN_ + "/actions/workflows", undefined],
  [
    "GET",
    R_ + "/actions/workflows/:workflow_id",
    PIN_ + "/actions/workflows/ci.yml",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/workflows/:workflow_id/runs",
    PIN_ + "/actions/workflows/ci.yml/runs?actor=mona",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs",
    PIN_ + "/actions/runs?status=success",
    undefined,
  ],
  ["GET", R_ + "/actions/runs/:run_id", PIN_ + "/actions/runs/8", undefined],
  [
    "GET",
    R_ + "/actions/runs/:run_id/jobs",
    PIN_ + "/actions/runs/8/jobs",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs/:run_id/attempts/:attempt_number/jobs",
    PIN_ + "/actions/runs/8/attempts/1/jobs",
    undefined,
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/rerun",
    PIN_ + "/actions/runs/8/rerun",
    {},
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/rerun-failed-jobs",
    PIN_ + "/actions/runs/8/rerun-failed-jobs",
    {},
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/cancel",
    PIN_ + "/actions/runs/8/cancel",
    {},
  ],
  [
    "POST",
    R_ + "/actions/runs/:run_id/approve",
    PIN_ + "/actions/runs/8/approve",
    {},
  ],
  [
    "GET",
    R_ + "/check-suites/:check_suite_id",
    PIN_ + "/check-suites/5",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/check-suites",
    PIN_ + "/commits/" + "a".repeat(40) + "/check-suites",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/jobs/:job_id/logs/live",
    PIN_ + "/actions/jobs/7/logs/live?after=2",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs/:run_id/logs",
    PIN_ + "/actions/runs/8/logs",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/runs/:run_id/attempts/:attempt_number/logs",
    PIN_ + "/actions/runs/8/attempts/2/logs",
    undefined,
  ],
  ["GET", R_ + "/actions/caches", PIN_ + "/actions/caches", undefined],
  [
    "DELETE",
    R_ + "/actions/caches",
    PIN_ + "/actions/caches?key=npm-",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/actions/caches/:cache_id",
    PIN_ + "/actions/caches/3",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/cache/usage",
    PIN_ + "/actions/cache/usage",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/cache/usage-policy",
    PIN_ + "/actions/cache/usage-policy",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/actions/cache/usage-policy",
    PIN_ + "/actions/cache/usage-policy",
    { repo_cache_size_limit_in_gb: 5 },
  ],
  ["GET", R_ + "/actions/secrets", PIN_ + "/actions/secrets", undefined],
  [
    "GET",
    R_ + "/actions/secrets/public-key",
    PIN_ + "/actions/secrets/public-key",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/secrets/:secret_name",
    PIN_ + "/actions/secrets/TOKEN",
    undefined,
  ],
  [
    "PUT",
    R_ + "/actions/secrets/:secret_name",
    PIN_ + "/actions/secrets/TOKEN",
    { value: "v" },
  ],
  [
    "DELETE",
    R_ + "/actions/secrets/:secret_name",
    PIN_ + "/actions/secrets/TOKEN",
    undefined,
  ],
  ["GET", R_ + "/codespaces/secrets", PIN_ + "/codespaces/secrets", undefined],
  [
    "GET",
    R_ + "/codespaces/secrets/public-key",
    PIN_ + "/codespaces/secrets/public-key",
    undefined,
  ],
  [
    "GET",
    R_ + "/codespaces/secrets/:secret_name",
    PIN_ + "/codespaces/secrets/TOKEN",
    undefined,
  ],
  [
    "PUT",
    R_ + "/codespaces/secrets/:secret_name",
    PIN_ + "/codespaces/secrets/TOKEN",
    { value: "v" },
  ],
  [
    "DELETE",
    R_ + "/codespaces/secrets/:secret_name",
    PIN_ + "/codespaces/secrets/TOKEN",
    undefined,
  ],
  ["GET", R_ + "/actions/variables", PIN_ + "/actions/variables", undefined],
  [
    "POST",
    R_ + "/actions/variables",
    PIN_ + "/actions/variables",
    { name: "REGION", value: "eu" },
  ],
  [
    "GET",
    R_ + "/actions/variables/:name",
    PIN_ + "/actions/variables/REGION",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/actions/variables/:name",
    PIN_ + "/actions/variables/REGION",
    { value: "us" },
  ],
  [
    "DELETE",
    R_ + "/actions/variables/:name",
    PIN_ + "/actions/variables/REGION",
    undefined,
  ],
  [
    "GET",
    R_ + "/actions/permissions/artifact-and-log-retention",
    PIN_ + "/actions/permissions/artifact-and-log-retention",
    undefined,
  ],
  [
    "PUT",
    R_ + "/actions/permissions/artifact-and-log-retention",
    PIN_ + "/actions/permissions/artifact-and-log-retention",
    { days: 30 },
  ],
  [
    "POST",
    R_ + "/actions/workflows/:workflow_id/dispatches",
    PIN_ + "/actions/workflows/ci.yml/dispatches",
    { ref: "main" },
  ],
  [
    "PUT",
    R_ + "/actions/workflows/:workflow_id/enable",
    PIN_ + "/actions/workflows/ci.yml/enable",
    undefined,
  ],
  [
    "PUT",
    R_ + "/actions/workflows/:workflow_id/disable",
    PIN_ + "/actions/workflows/ci.yml/disable",
    undefined,
  ],
  [
    "GET",
    R_ + "/commits/:ref/check-runs",
    PIN_ + "/commits/" + SHA_ + "/check-runs",
    undefined,
  ],
  [
    "POST",
    R_ + "/check-runs",
    PIN_ + "/check-runs",
    { name: "gate", head_sha: SHA_ },
  ],
  [
    "GET",
    R_ + "/check-runs/:check_run_id/annotations",
    PIN_ + "/check-runs/3/annotations",
    undefined,
  ],
  [
    "POST",
    R_ + "/statuses/:sha",
    PIN_ + "/statuses/" + SHA_,
    { state: "success", context: "ci" },
  ],
  [
    "PUT",
    R_ + "/branches/:branch/protection",
    PIN_ + "/branches/main/protection",
    {
      required_pull_request_reviews: {
        bypass_pull_request_allowances: { users: ["mona"] },
      },
      enforce_admins: true,
      restrictions: null,
    },
  ],
  [
    "GET",
    R_ + "/branches/:branch/protection",
    PIN_ + "/branches/main/protection",
    undefined,
  ],
  ["GET", R_ + "/branches", PIN_ + "/branches?per_page=2", undefined],
  ["GET", R_ + "/branches/*branch", PIN_ + "/branches/release/1", undefined],
  [
    "GET",
    R_ + "/rules/branches/*branch",
    PIN_ + "/rules/branches/main",
    undefined,
  ],
  ["GET", R_ + "/rulesets", PIN_ + "/rulesets", undefined],
  ["GET", R_ + "/rulesets/:ruleset_id", PIN_ + "/rulesets/1", undefined],
  [
    "DELETE",
    R_ + "/branches/:branch/protection",
    PIN_ + "/branches/main/protection",
    undefined,
  ],
  // Rulesets' writes at their worst: the default branch named by GitHub's alias (a read of the
  // repository), then moved to a pattern of its own (the old one deleted), then deleted.
  [
    "POST",
    R_ + "/rulesets",
    PIN_ + "/rulesets",
    {
      name: "queue",
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [{ type: "deletion" }],
    },
  ],
  [
    "PUT",
    R_ + "/rulesets/:ruleset_id",
    PIN_ + "/rulesets/" + String(Branches.rulesetId(501, { number: 1 })),
    {
      conditions: { ref_name: { include: ["refs/heads/rel/*"], exclude: [] } },
      rules: [{ type: "non_fast_forward" }],
    },
  ],
  [
    "DELETE",
    R_ + "/rulesets/:ruleset_id",
    PIN_ + "/rulesets/" + String(Branches.rulesetId(501, { number: 1 })),
    undefined,
  ],
];

/** The pulls area's routes (POST /pulls has its own case), each called by a person. */
const PULL_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  [
    "GET",
    R_ + "/commits/:commit_sha/pulls",
    PIN_ + "/commits/" + "a".repeat(40) + "/pulls",
    undefined,
  ],
  ["GET", R_ + "/pulls", PIN_ + "/pulls?state=all", undefined],
  ["GET", R_ + "/pulls/:number", PIN_ + "/pulls/5", undefined],
  ["PATCH", R_ + "/pulls/:number", PIN_ + "/pulls/5", { body: "b" }],
  [
    "PUT",
    R_ + "/pulls/:number/merge",
    PIN_ + "/pulls/5/merge",
    { merge_method: "squash" },
  ],
  [
    "PUT",
    R_ + "/pulls/:number/update-branch",
    PIN_ + "/pulls/5/update-branch",
    {},
  ],
  [
    "POST",
    R_ + "/pulls/:number/reviews",
    PIN_ + "/pulls/5/reviews",
    {
      event: "COMMENT",
      body: "b",
      comments: [{ path: "a", line: 1, body: "c" }],
    },
  ],
  ["GET", R_ + "/pulls/:number/reviews", PIN_ + "/pulls/5/reviews", undefined],
  [
    "GET",
    R_ + "/pulls/:number/comments",
    PIN_ + "/pulls/5/comments",
    undefined,
  ],
  [
    "POST",
    R_ + "/pulls/:number/comments",
    PIN_ + "/pulls/5/comments",
    { body: "b", path: "a", line: 1 },
  ],
  [
    "POST",
    R_ + "/pulls/:number/comments/:comment_id/replies",
    PIN_ + "/pulls/5/comments/7/replies",
    { body: "b" },
  ],
  ["PUT", R_ + "/pulls/:number/queue", PIN_ + "/pulls/5/queue", {}],
  ["DELETE", R_ + "/pulls/:number/queue", PIN_ + "/pulls/5/queue", undefined],
  ["GET", R_ + "/pulls/comments", PIN_ + "/pulls/comments", undefined],
  [
    "GET",
    R_ + "/pulls/comments/:comment_id",
    PIN_ + "/pulls/comments/7",
    undefined,
  ],
  ["GET", R_ + "/pulls/:number/merge", PIN_ + "/pulls/5/merge", undefined],
  [
    "GET",
    R_ + "/pulls/:number/requested_reviewers",
    PIN_ + "/pulls/5/requested_reviewers",
    undefined,
  ],
  [
    "POST",
    R_ + "/pulls/:number/requested_reviewers",
    PIN_ + "/pulls/5/requested_reviewers",
    { reviewers: ["hubot"] },
  ],
  [
    "DELETE",
    R_ + "/pulls/:number/requested_reviewers",
    PIN_ + "/pulls/5/requested_reviewers",
    { reviewers: ["hubot"] },
  ],
  [
    "GET",
    R_ + "/pulls/:number/reviews/:review_id",
    PIN_ + "/pulls/5/reviews/3",
    undefined,
  ],
  [
    "GET",
    R_ + "/pulls/:number/reviews/:review_id/comments",
    PIN_ + "/pulls/5/reviews/3/comments",
    undefined,
  ],
  [
    "GET",
    R_ + "/pulls/:number/threads/:thread_id",
    PIN_ + "/pulls/5/threads/7",
    undefined,
  ],
  ["GET", R_ + "/pulls/:number/files", PIN_ + "/pulls/5/files", undefined],
  [
    "POST",
    R_ + "/pulls/:number/reviews/:review_id/events",
    PIN_ + "/pulls/5/reviews/4/events",
    { event: "COMMENT", body: "b" },
  ],
  [
    "PUT",
    R_ + "/pulls/:number/reviews/:review_id",
    PIN_ + "/pulls/5/reviews/3",
    { body: "b" },
  ],
  [
    "DELETE",
    R_ + "/pulls/:number/reviews/:review_id",
    PIN_ + "/pulls/5/reviews/4",
    undefined,
  ],
  [
    "PUT",
    R_ + "/pulls/:number/reviews/:review_id/dismissals",
    PIN_ + "/pulls/5/reviews/3/dismissals",
    { message: "Stale." },
  ],
  [
    "POST",
    R_ + "/pulls/:number/reviews/:review_id/comments",
    PIN_ + "/pulls/5/reviews/4/comments",
    { body: "b", path: "a", line: 1 },
  ],
  [
    "PATCH",
    R_ + "/pulls/comments/:comment_id",
    PIN_ + "/pulls/comments/7",
    { body: "b" },
  ],
  [
    "DELETE",
    R_ + "/pulls/comments/:comment_id",
    PIN_ + "/pulls/comments/7",
    undefined,
  ],
  [
    "GET",
    R_ + "/pulls/comments/:comment_id/reactions",
    PIN_ + "/pulls/comments/7/reactions",
    undefined,
  ],
  [
    "POST",
    R_ + "/pulls/comments/:comment_id/reactions",
    PIN_ + "/pulls/comments/7/reactions",
    { content: "heart" },
  ],
  [
    "DELETE",
    R_ + "/pulls/comments/:comment_id/reactions/:reaction_id",
    PIN_ + "/pulls/comments/7/reactions/8",
    undefined,
  ],
  ["GET", R_ + "/pulls/:number/threads", PIN_ + "/pulls/5/threads", undefined],
  [
    "PUT",
    R_ + "/pulls/:number/threads/:thread_id/resolution",
    PIN_ + "/pulls/5/threads/7/resolution",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/pulls/:number/threads/:thread_id/resolution",
    PIN_ + "/pulls/5/threads/7/resolution",
    undefined,
  ],
  [
    "POST",
    R_ + "/pulls/:number/suggestions",
    PIN_ + "/pulls/5/suggestions",
    { comments: [7] },
  ],
  [
    "PUT",
    R_ + "/pulls/:number/auto-merge",
    PIN_ + "/pulls/5/auto-merge",
    { merge_method: "squash" },
  ],
  [
    "DELETE",
    R_ + "/pulls/:number/auto-merge",
    PIN_ + "/pulls/5/auto-merge",
    undefined,
  ],
  ["GET", R_ + "/pulls/:number/commits", PIN_ + "/pulls/5/commits", undefined],
  ["GET", R_ + "/merge-queue", PIN_ + "/merge-queue?branch=main", undefined],
];

/** The issues area's routes, each called by a person on acceptance/pin. */
const ISSUE_CALLS: readonly (readonly [string, string, string, unknown])[] = [
  [
    "POST",
    "/api/v3/repos/:owner/:repo/issues",
    "/api/v3/repos/acceptance/pin/issues",
    { title: "t", assignees: ["mona", "mona/scout"] },
  ],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/issues/:number",
    "/api/v3/repos/acceptance/pin/issues/1",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/repos/:owner/:repo/issues/:number",
    "/api/v3/repos/acceptance/pin/issues/1",
    { state: "closed" },
  ],
  [
    "GET",
    "/api/v3/repos/:owner/:repo/issues/:number/comments",
    "/api/v3/repos/acceptance/pin/issues/1/comments",
    undefined,
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/issues/:number/comments",
    "/api/v3/repos/acceptance/pin/issues/1/comments",
    { body: "b" },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/issues/:number/reactions",
    "/api/v3/repos/acceptance/pin/issues/1/reactions",
    { content: "rocket" },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions",
    "/api/v3/repos/acceptance/pin/issues/comments/1/reactions",
    { content: "heart" },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/labels",
    "/api/v3/repos/acceptance/pin/labels",
    { name: "bug" },
  ],
  [
    "POST",
    "/api/v3/repos/:owner/:repo/milestones",
    "/api/v3/repos/acceptance/pin/milestones",
    { title: "v1" },
  ],
  [
    "GET",
    R_ + "/issues",
    PIN_ + "/issues?assignee=mona&creator=mona/scout&mentioned=octo",
    undefined,
  ],
  ["GET", R_ + "/issues/comments", PIN_ + "/issues/comments", undefined],
  [
    "GET",
    R_ + "/issues/comments/:comment_id",
    PIN_ + "/issues/comments/1",
    undefined,
  ],
  [
    "PATCH",
    R_ + "/issues/comments/:comment_id",
    PIN_ + "/issues/comments/1",
    { body: "b" },
  ],
  [
    "DELETE",
    R_ + "/issues/comments/:comment_id",
    PIN_ + "/issues/comments/1",
    undefined,
  ],
  [
    "GET",
    R_ + "/issues/comments/:comment_id/reactions",
    PIN_ + "/issues/comments/1/reactions",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/issues/comments/:comment_id/reactions/:reaction_id",
    PIN_ + "/issues/comments/1/reactions/9",
    undefined,
  ],
  [
    "GET",
    R_ + "/issues/:number/reactions",
    PIN_ + "/issues/1/reactions",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/issues/:number/reactions/:reaction_id",
    PIN_ + "/issues/1/reactions/9",
    undefined,
  ],
  ["GET", R_ + "/issues/:number/labels", PIN_ + "/issues/1/labels", undefined],
  [
    "POST",
    R_ + "/issues/:number/labels",
    PIN_ + "/issues/1/labels",
    { labels: ["bug"] },
  ],
  [
    "PUT",
    R_ + "/issues/:number/labels",
    PIN_ + "/issues/1/labels",
    { labels: ["bug"] },
  ],
  [
    "DELETE",
    R_ + "/issues/:number/labels",
    PIN_ + "/issues/1/labels",
    undefined,
  ],
  [
    "DELETE",
    R_ + "/issues/:number/labels/:name",
    PIN_ + "/issues/1/labels/bug",
    undefined,
  ],
  [
    "POST",
    R_ + "/issues/:number/assignees",
    PIN_ + "/issues/1/assignees",
    { assignees: ["mona", "mona/scout"] },
  ],
  [
    "DELETE",
    R_ + "/issues/:number/assignees",
    PIN_ + "/issues/1/assignees",
    { assignees: ["mona"] },
  ],
  [
    "GET",
    R_ + "/issues/:number/sub_issues",
    PIN_ + "/issues/1/sub_issues",
    undefined,
  ],
  [
    "POST",
    R_ + "/issues/:number/sub_issues",
    PIN_ + "/issues/1/sub_issues",
    { sub_issue_id: issueId(501, 2) },
  ],
  [
    "DELETE",
    R_ + "/issues/:number/sub_issue",
    PIN_ + "/issues/1/sub_issue",
    { sub_issue_id: issueId(501, 2) },
  ],
  [
    "PATCH",
    R_ + "/issues/:number/sub_issues/priority",
    PIN_ + "/issues/1/sub_issues/priority",
    { sub_issue_id: issueId(501, 2), before_id: issueId(501, 3) },
  ],
  [
    "GET",
    R_ + "/issues/:number/dependencies/blocked_by",
    PIN_ + "/issues/1/dependencies/blocked_by",
    undefined,
  ],
  [
    "GET",
    R_ + "/issues/:number/dependencies/blocking",
    PIN_ + "/issues/1/dependencies/blocking",
    undefined,
  ],
  [
    "POST",
    R_ + "/issues/:number/dependencies/blocked_by",
    PIN_ + "/issues/1/dependencies/blocked_by",
    { issue_id: issueId(501, 2) },
  ],
  [
    "DELETE",
    R_ + "/issues/:number/dependencies/blocked_by/:issue_id",
    PIN_ + "/issues/1/dependencies/blocked_by/" + String(issueId(501, 2)),
    undefined,
  ],
  ["GET", R_ + "/issues/:number/parent", PIN_ + "/issues/2/parent", undefined],
  [
    "POST",
    R_ + "/issues/import",
    PIN_ + "/issues/import",
    { path: "issues/fix-it.md" },
  ],
  [
    "PUT",
    R_ + "/issues/:number/lock",
    PIN_ + "/issues/1/lock",
    { lock_reason: "spam" },
  ],
  ["DELETE", R_ + "/issues/:number/lock", PIN_ + "/issues/1/lock", undefined],
  ["GET", R_ + "/issues/:number/events", PIN_ + "/issues/1/events", undefined],
  [
    "GET",
    R_ + "/issues/:number/timeline",
    PIN_ + "/issues/1/timeline",
    undefined,
  ],
  ["GET", R_ + "/labels", PIN_ + "/labels", undefined],
  ["GET", R_ + "/labels/:name", PIN_ + "/labels/bug", undefined],
  ["PATCH", R_ + "/labels/:name", PIN_ + "/labels/bug", { new_name: "defect" }],
  ["DELETE", R_ + "/labels/:name", PIN_ + "/labels/bug", undefined],
  ["GET", R_ + "/milestones", PIN_ + "/milestones?state=all", undefined],
  ["GET", R_ + "/milestones/:number", PIN_ + "/milestones/1", undefined],
  [
    "PATCH",
    R_ + "/milestones/:number",
    PIN_ + "/milestones/1",
    { state: "closed" },
  ],
  ["DELETE", R_ + "/milestones/:number", PIN_ + "/milestones/1", undefined],
  ["GET", R_ + "/assignees", PIN_ + "/assignees", undefined],
  [
    "GET",
    R_ + "/assignees/:assignee",
    PIN_ + "/assignees/mona/scout",
    undefined,
  ],
];

const PRINCIPAL_CALLS: readonly (readonly [string, string, unknown])[] = [
  ["/api/v3/admin/users", "/api/v3/admin/users", { login: "octo" }],
  [
    "/api/v3/admin/users/:username/authorizations",
    "/api/v3/admin/users/mona/authorizations",
    { scopes: ["repo"], note: "seed" },
  ],
  [
    "/api/v3/admin/organizations",
    "/api/v3/admin/organizations",
    { login: "acme" },
  ],
  [
    "/api/v3/user/agents",
    "/api/v3/user/agents",
    {
      name: "scout",
      grant: { permissions: {}, repositories: ["acceptance/pin"] },
    },
  ],
  [
    "/api/v3/orgs/:org/agents",
    "/api/v3/orgs/acceptance/agents",
    {
      name: "builder",
      grant: { permissions: {}, repositories: ["acceptance/pin"] },
    },
  ],
  [
    "/api/v3/agents/:owner/:name/revoke",
    "/api/v3/agents/acceptance/w/revoke",
    undefined,
  ],
  [
    "/api/v3/agents/:owner/:name/restore",
    "/api/v3/agents/acceptance/w/restore",
    undefined,
  ],
  [
    "/api/v3/agents/:owner/:name/token",
    "/api/v3/agents/acceptance/w/token",
    undefined,
  ],
  ["/api/v3/users/:agent/retire", "/api/v3/users/acceptance/w/retire", {}],
  [
    "/api/v3/users/:agent/reassign",
    "/api/v3/users/acceptance/w/reassign",
    { to: "acceptance/v" },
  ],
];

/** Each REST route, and a path that reaches it. */
const REST_PATHS: readonly (readonly [string, string])[] = [
  ["/api/v3", "/api/v3"],
  ["/api/v3/agents/:owner/:name/grant", "/api/v3/agents/acceptance/w/grant"],
  ["/api/v3/user", "/api/v3/user"],
  ["/api/v3/user/plan", "/api/v3/user/plan"],
  ["/api/v3/users/:username", "/api/v3/users/mona"],
  ["/api/v3/apps/:slug", "/api/v3/apps/agent-programs-2u-1"],
  ["/api/v3/users/:username/repos", "/api/v3/users/mona/repos"],
  ["/api/v3/user/repos", "/api/v3/user/repos"],
  ["/api/v3/user/orgs", "/api/v3/user/orgs"],
  ["/api/v3/orgs/:org", "/api/v3/orgs/acceptance"],
  ["/api/v3/orgs/:org/repos", "/api/v3/orgs/acceptance/repos"],
  ["/api/v3/orgs/:org/members", "/api/v3/orgs/acceptance/members"],
  ["/api/v3/orgs/:org/teams", "/api/v3/orgs/acceptance/teams"],
  [
    "/api/v3/orgs/:org/members/:username",
    "/api/v3/orgs/acceptance/members/mona",
  ],
  [
    "/api/v3/orgs/:org/memberships/:username",
    "/api/v3/orgs/acceptance/memberships/mona",
  ],
  ["/api/v3/orgs/:org/teams/:team_slug", "/api/v3/orgs/acceptance/teams/core"],
  [
    "/api/v3/orgs/:org/teams/:team_slug/members",
    "/api/v3/orgs/acceptance/teams/core/members",
  ],
  [
    "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
    "/api/v3/orgs/acceptance/teams/core/memberships/mona",
  ],
  ["/api/v3/repos/:owner/:repo", "/api/v3/repos/acceptance/pin"],
  ["/api/v3/repositories/:id", "/api/v3/repositories/501"],
  ["/api/v3/meta", "/api/v3/meta"],
  ["/api/v3/rate_limit", "/api/v3/rate_limit"],
  // Five repositories, each one call: the bound's worst.
  [
    "/api/v3/search/code",
    "/api/v3/search/code?q=wrap+repo:a/b+repo:a/c+repo:a/d+repo:a/e+repo:a/f",
  ],
  [
    "/api/v3/search/commits",
    "/api/v3/search/commits?q=wrap+repo:a/b+repo:a/c+repo:a/d+repo:a/e+repo:a/f",
  ],
  [
    "/api/v3/search/index/:owner/:repo",
    "/api/v3/search/index/acceptance/atlas",
  ],
  // A login and a repository named: every call the search makes.
  [
    "/api/v3/search/issues",
    "/api/v3/search/issues?q=wrap+author:mona+repo:acceptance/pin",
  ],
  ["/api/v3/search/repositories", "/api/v3/search/repositories?q=pin"],
];

/** The org routes at main's paths (rest/org-people-ops.ts), each as a site administrator outside the org asks it. */
const ORG_PEOPLE_CASES: readonly Case[] = (
  [
    [
      "GET",
      "/api/orgs/:org/members",
      "/api/orgs/acceptance/members",
      undefined,
    ],
    [
      "GET",
      "/api/orgs/:org/teams",
      "/api/orgs/acceptance/teams?after=core",
      undefined,
    ],
    [
      "GET",
      "/api/orgs/:org/teams/:slug/members",
      "/api/orgs/acceptance/teams/core/members?after=mona",
      undefined,
    ],
    [
      "POST",
      "/api/orgs/:org/teams",
      "/api/orgs/acceptance/teams",
      { name: "Core" },
    ],
    [
      "PUT",
      "/api/orgs/:org/teams/:slug/members/:login",
      "/api/orgs/acceptance/teams/core/members/mona",
      undefined,
    ],
    [
      "PUT",
      "/api/admin/orgs/:org/members/:login",
      "/api/admin/orgs/acceptance/members/mona",
      { role: "member" },
    ],
    [
      "GET",
      "/api/admin/orgs/without-owner",
      "/api/admin/orgs/without-owner",
      undefined,
    ],
    [
      "GET",
      "/api/admin/accounts/:login/owns-alone",
      "/api/admin/accounts/mona/owns-alone",
      undefined,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/audit-log",
      "/api/v3/orgs/acceptance/audit-log?what=role&why=repository-made",
      undefined,
    ],
    [
      "PUT",
      "/api/repos/:repo/teams/:slug",
      "/api/repos/acceptance%2Fpin/teams/core",
      { role: "write" },
    ],
  ] as const
).map(([method, route, path, body]): Case => ({
  method,
  route,
  name: "a site administrator outside the org",
  exact: false,
  async run() {
    const w = fakeWorld();
    await call(w, method, path, {
      auth: "Bearer " + w.accounts.admin.token,
      body,
    });
    return w;
  },
}));

/** GitHub's org writes and owner reads (rest/org-v3-ops.ts): each route, a path, a body, its bound. */
const ORG_V3: readonly (readonly [string, string, string, unknown, number])[] =
  [
    [
      "PATCH",
      "/api/v3/orgs/:org",
      "/api/v3/orgs/acceptance",
      { default_repository_permission: "read" },
      OrgV3.BOUNDS.patchOrg,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/plan",
      "/api/v3/orgs/acceptance/plan",
      undefined,
      OrgV3.BOUNDS.orgPlan,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/issue-types",
      "/api/v3/orgs/acceptance/issue-types",
      undefined,
      OrgV3.BOUNDS.issueTypes,
    ],
    [
      "POST",
      "/api/v3/orgs/:org/issue-types",
      "/api/v3/orgs/acceptance/issue-types",
      { name: "Epic", is_enabled: true, color: "purple" },
      OrgV3.BOUNDS.postIssueType,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/issue-types/:issue_type_id",
      "/api/v3/orgs/acceptance/issue-types/1",
      { name: "Chore", is_enabled: false },
      OrgV3.BOUNDS.putIssueType,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/issue-types/:issue_type_id",
      "/api/v3/orgs/acceptance/issue-types/1",
      undefined,
      OrgV3.BOUNDS.deleteIssueType,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/memberships/:username",
      "/api/v3/orgs/acceptance/memberships/mona",
      { role: "admin" },
      OrgV3.BOUNDS.putMembership,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/members/:username",
      "/api/v3/orgs/acceptance/members/mona",
      undefined,
      OrgV3.BOUNDS.deleteMember,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/memberships/:username",
      "/api/v3/orgs/acceptance/memberships/mona%2Fscout",
      undefined,
      OrgV3.BOUNDS.deleteMember,
    ],
    [
      "POST",
      "/api/v3/orgs/:org/teams",
      "/api/v3/orgs/acceptance/teams",
      { name: "Docs" },
      OrgV3.BOUNDS.postTeam,
    ],
    [
      "PATCH",
      "/api/v3/orgs/:org/teams/:team_slug",
      "/api/v3/orgs/acceptance/teams/core",
      { name: "Docs" },
      OrgV3.BOUNDS.patchTeam,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/teams/:team_slug",
      "/api/v3/orgs/acceptance/teams/core",
      undefined,
      OrgV3.BOUNDS.deleteTeam,
    ],
    [
      "PUT",
      "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
      "/api/v3/orgs/acceptance/teams/core/memberships/mona",
      undefined,
      OrgV3.BOUNDS.putTeamMembership,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/teams/:team_slug",
      "/api/v3/orgs/acceptance/teams/core",
      undefined,
      OrgV3.BOUNDS.deleteTeam,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
      "/api/v3/orgs/acceptance/teams/core/memberships/mona",
      undefined,
      OrgV3.BOUNDS.deleteTeamMembership,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/teams/:team_slug/repos",
      "/api/v3/orgs/acceptance/teams/core/repos",
      undefined,
      OrgV3.BOUNDS.teamRepos,
    ],
    [
      "PATCH",
      "/api/v3/orgs/:org/agents/:name",
      "/api/v3/orgs/acceptance/agents/deployer",
      { rate_limit: { core: 1000 } },
      OrgV3.BOUNDS.patchOrgAgent,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/agents",
      "/api/v3/orgs/octo-org/agents",
      undefined,
      OrgV3.BOUNDS.orgAgents,
    ],
    [
      "GET",
      "/api/v3/users/:agent/repository_invitations",
      "/api/v3/users/mona%2Fscout/repository_invitations",
      undefined,
      OrgV3.BOUNDS.agentInvitations,
    ],
    [
      "GET",
      "/api/v3/orgs/:org/invitations",
      "/api/v3/orgs/acceptance/invitations",
      undefined,
      OrgV3.BOUNDS.orgInvitations,
    ],
    [
      "DELETE",
      "/api/v3/orgs/:org/invitations/:invitation_id",
      "/api/v3/orgs/acceptance/invitations/4194316",
      undefined,
      OrgV3.BOUNDS.cancelOrgInvitation,
    ],
    [
      "GET",
      "/api/v3/repos/:owner/:repo/invitations",
      "/api/v3/repos/acceptance/pin/invitations",
      undefined,
      OrgV3.BOUNDS.repoInvitations,
    ],
    [
      "DELETE",
      "/api/v3/repos/:owner/:repo/invitations/:invitation_id",
      "/api/v3/repos/acceptance/pin/invitations/4194316",
      undefined,
      OrgV3.BOUNDS.cancelRepoInvitation,
    ],
    [
      "GET",
      "/api/v3/user/memberships/orgs",
      "/api/v3/user/memberships/orgs",
      undefined,
      OrgV3.BOUNDS.userMemberships,
    ],
    [
      "GET",
      "/api/v3/user/memberships/orgs/:org",
      "/api/v3/user/memberships/orgs/acceptance",
      undefined,
      OrgV3.BOUNDS.userMembership,
    ],
    [
      "PATCH",
      "/api/v3/user/memberships/orgs/:org",
      "/api/v3/user/memberships/orgs/acceptance",
      { state: "active" },
      OrgV3.BOUNDS.answerMembership,
    ],
    [
      "DELETE",
      "/api/v3/user/memberships/orgs/:org",
      "/api/v3/user/memberships/orgs/acceptance",
      undefined,
      OrgV3.BOUNDS.answerMembership,
    ],
    [
      "PATCH",
      "/api/v3/users/:agent/repository_invitations/:invitation_id",
      "/api/v3/users/mona%2Fscout/repository_invitations/4194316",
      undefined,
      OrgV3.BOUNDS.agentInvitation,
    ],
    [
      "DELETE",
      "/api/v3/users/:agent/repository_invitations/:invitation_id",
      "/api/v3/users/mona/scout/repository_invitations/4194316",
      undefined,
      OrgV3.BOUNDS.agentInvitation,
    ],
  ];

const ORG_V3_KEYS = new Set(ORG_V3.map(([m, route]) => m + " " + route));

/** GitHub's Projects REST (rest/projects-ops.ts): each route and a path for it. */
const PROJECTS: readonly (readonly [string, string, string, unknown])[] = [
  ...(
    [
      ["orgs", ":org", "acceptance"],
      ["users", ":username", "mona"],
    ] as const
  ).flatMap(([kind, who, login]) => {
    const route = "/api/v3/" + kind + "/" + who + "/projectsV2";
    const path = "/api/v3/" + kind + "/" + login + "/projectsV2";
    return [
      ["GET", route, path, undefined],
      ["GET", route + "/:project_number", path + "/1", undefined],
      ["GET", route + "/:project_number/fields", path + "/1/fields", undefined],
      [
        "POST",
        route + "/:project_number/fields",
        path + "/1/fields",
        { name: "Due", data_type: "date" },
      ],
      [
        "GET",
        route + "/:project_number/fields/:field_id",
        path + "/1/fields/3",
        undefined,
      ],
      ["GET", route + "/:project_number/items", path + "/1/items", undefined],
      [
        "POST",
        route + "/:project_number/items",
        path + "/1/items",
        { type: "Issue", owner: "acme", repo: "pin", number: 1 },
      ],
      [
        "GET",
        route + "/:project_number/items/:item_id",
        path + "/1/items/1",
        undefined,
      ],
      [
        "PATCH",
        route + "/:project_number/items/:item_id",
        path + "/1/items/1",
        { fields: [] },
      ],
      [
        "DELETE",
        route + "/:project_number/items/:item_id",
        path + "/1/items/1",
        undefined,
      ],
    ] as const;
  }),
  [
    "POST",
    "/api/v3/orgs/:org/projectsV2/:project_number/drafts",
    "/api/v3/orgs/acceptance/projectsV2/1/drafts",
    { title: "T" },
  ],
  [
    "POST",
    "/api/v3/user/:user_id/projectsV2/:project_number/drafts",
    "/api/v3/user/1/projectsV2/1/drafts",
    { title: "T" },
  ],
  [
    "GET",
    "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number/items",
    "/api/v3/orgs/acceptance/projectsV2/1/views/1/items",
    undefined,
  ],
  [
    "GET",
    "/api/v3/users/:username/projectsV2/:project_number/views/:view_number/items",
    "/api/v3/users/acceptance/projectsV2/1/views/1/items",
    undefined,
  ],
  [
    "POST",
    "/api/v3/orgs/:org/projectsV2/:project_number/views",
    "/api/v3/orgs/acceptance/projectsV2/1/views",
    { name: "Board", layout: "board" },
  ],
  [
    "POST",
    "/api/v3/users/:user_id/projectsV2/:project_number/views",
    "/api/v3/users/1/projectsV2/1/views",
    { name: "Board", layout: "board" },
  ],
  [
    "GET",
    "/api/v3/orgs/:org/projectsV2/:project_number/views",
    "/api/v3/orgs/acceptance/projectsV2/1/views",
    undefined,
  ],
  [
    "GET",
    "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    "/api/v3/orgs/acceptance/projectsV2/1/views/1",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    "/api/v3/orgs/acceptance/projectsV2/1/views/1",
    { group_by: [], slice_by: null, after: null },
  ],
  [
    "DELETE",
    "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    "/api/v3/orgs/acceptance/projectsV2/1/views/1",
    undefined,
  ],
  [
    "GET",
    "/api/v3/users/:user_id/projectsV2/:project_number/views",
    "/api/v3/users/1/projectsV2/1/views",
    undefined,
  ],
  [
    "GET",
    "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    "/api/v3/users/1/projectsV2/1/views/1",
    undefined,
  ],
  [
    "PATCH",
    "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    "/api/v3/users/1/projectsV2/1/views/1",
    { group_by: [], slice_by: null, after: null },
  ],
  [
    "DELETE",
    "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    "/api/v3/users/1/projectsV2/1/views/1",
    undefined,
  ],
];

const projectsRoute = (path: string): boolean => path.includes("/projectsV2");

/** gh's Dev Tunnels calls for a codespace (tunnels-ops.ts): a token the Account turns down, within the bound. */
const TUNNEL =
  "/tunnels/" +
  CodespacesRest.codespaceName({
    id: 2 ** 40 + 5,
    owner: "mona",
    name: "helper",
  });
const TUNNEL_CASES: readonly Case[] = (
  [
    ["GET", "/tunnels/:tunnel_id", ""],
    ["GET", "/tunnels/:tunnel_id/ports", "/ports"],
    ["POST", "/tunnels/:tunnel_id/ports", "/ports"],
    ["GET", "/tunnels/:tunnel_id/ports/:port", "/ports/22"],
    ["PUT", "/tunnels/:tunnel_id/ports/:port", "/ports/22"],
    ["DELETE", "/tunnels/:tunnel_id/ports/:port", "/ports/22"],
  ] as const
).map(([method, route, suffix]) => ({
  method,
  route,
  name: "gh's tunnel call",
  exact: false,
  async run() {
    const w = fakeWorld();
    await call(w, method, TUNNEL + suffix, {
      auth: "Tunnel ght1.x.y",
      body:
        method === "GET" || method === "DELETE"
          ? undefined
          : { portNumber: 22 },
    });
    return w;
  },
}));

const CASES: readonly Case[] = [
  ...ORG_PEOPLE_CASES,
  ...TUNNEL_CASES,
  ...PROJECTS.map(([method, route, path, body]): Case => ({
    method,
    route,
    name: "a person's call",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
      return w;
    },
  })),
  ...ORG_V3.map(([method, route, path, body]): Case => ({
    method,
    route,
    name: "a person's call",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
      return w;
    },
  })),
  ...(
    [
      ["/api/repos/:owner/:repo/export", "/api/repos/acme/pin/export"],
      ["/api/repos/:repo/export", "/api/repos/acme%2Fpin/export"],
    ] as const
  ).flatMap(([route, base]): Case[] =>
    (
      [
        ["POST", ""],
        ["GET", "/:id"],
        ["DELETE", "/:id"],
        ["GET", "/:id/tables/:table"],
        ["GET", "/:id/keys/:part"],
        ["GET", "/:id/collaborators"],
        ["GET", "/:id/teams"],
        ["GET", "/:id/shut-out"],
        ["GET", "/:id/objects"],
        ["GET", "/:id/object"],
      ] as const
    ).map(([method, suffix]): Case => ({
      method,
      route: route + suffix,
      name: "an admin's export call",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(
          w,
          method,
          base +
            suffix
              .replace(":id", EXPORT_ID)
              .replace(":table", "refs")
              .replace(":part", "keys") +
            (suffix.endsWith("/object")
              ? "?path=packs%2F%7Bkey%7D%2F1.pack"
              : ""),
          { auth: "Bearer " + w.accounts.person.token },
        );
        return w;
      },
    })),
  ),
  ...(
    [
      ["/api/repos/:owner/:repo/restore", "/api/repos/acme/pin/restore"],
      ["/api/repos/:repo/restore", "/api/repos/acme%2Fpin/restore"],
    ] as const
  ).flatMap(([route, base]): Case[] =>
    (
      [
        ["POST", ""],
        ["DELETE", "/:id"],
        ["POST", "/:id/tables/:table"],
        ["POST", "/:id/keys/:part"],
        ["POST", "/:id/commit"],
        ["PUT", "/:id/object"],
        ["POST", "/:id/uploads"],
        ["PUT", "/:id/uploads/:upload/parts/:n"],
        ["POST", "/:id/uploads/:upload/complete"],
      ] as const
    ).map(([method, suffix]): Case => ({
      method,
      route: route + suffix,
      name: "an admin's restore call",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(
          w,
          method,
          base +
            suffix
              .replace(":id", EXPORT_ID)
              .replace(":table", "refs")
              .replace(":part", "keys")
              .replace(":upload", EXPORT_ID)
              .replace(":n", "1"),
          { auth: "Bearer " + w.accounts.person.token },
        );
        return w;
      },
    })),
  ),
  {
    method: "POST",
    route: "/api/repos/:owner/:repo/restore/publish",
    name: "an admin makes a restored repository public",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/repos/acme/pin/restore/publish", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  ...(
    [
      ["/api/repos/:owner/:repo/imports", "/api/repos/acceptance/pin/imports"],
      ["/api/repos/:repo/imports", "/api/repos/pin/imports"],
    ] as const
  ).flatMap(([route, base]): Case[] =>
    (
      [
        ["POST", "", undefined, undefined],
        ["GET", `/${IMPORT_ID}/parts/:n`, `/${IMPORT_ID}/parts/1`, undefined],
        ["PUT", `/${IMPORT_ID}/parts/:n`, `/${IMPORT_ID}/parts/1`, "PACK"],
        ["POST", `/${IMPORT_ID}/complete`, `/${IMPORT_ID}/complete`, "{}"],
      ] as const
    ).map(([method, suffix, path, raw]): Case => ({
      method,
      route: route + suffix.replace(IMPORT_ID, ":id"),
      name: "a person's import call",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(w, method, base + (path ?? ""), {
          auth: "Bearer " + w.accounts.person.token,
          ...(raw === undefined
            ? {}
            : { raw, headers: { "content-length": String(raw.length) } }),
        });
        return w;
      },
    })),
  ),
  {
    method: "POST",
    route: "/api/repos/:owner/:repo/conversations",
    name: "a signed-in caller opens issue files in one commit",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/repos/acceptance/pin/conversations", {
        auth: "Bearer " + w.accounts.person.token,
        body: { issues: [{ title: "One" }, { title: "Two" }] },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/repos/:owner/:repo/projects",
    name: "a signed-in caller makes a project",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/repos/acceptance/pin/projects", {
        auth: "Bearer " + w.accounts.person.token,
        body: { name: "Web header" },
      });
      return w;
    },
  },
  ...(
    [
      ["POST", "/board/columns", "", { value: "review" }],
      ["POST", "/record/board/columns", "", { value: "review" }],
      ["PATCH", "/board/columns", "/doing", { limit: 3 }],
      ["DELETE", "/board/columns", "/todo", undefined],
    ] as const
  ).map(([method, path, value, body]): Case => ({
    method,
    route:
      "/api/repos/:owner/:repo/board/columns" + (value === "" ? "" : "/:value"),
    name:
      "a signed-in caller changes a board's columns: " +
      method +
      " " +
      path +
      value,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, "/api/repos/acceptance/pin" + path + value, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  ...(
    [
      ["GET", "", undefined],
      ["PUT", "", { value: "made-up", where: { hosts: ["api.example.com"] } }],
      ["DELETE", "", undefined],
      ["PUT", "/agents/deployer", { until: null }],
      ["DELETE", "/agents/deployer", undefined],
      ["GET", "/uses", undefined],
      ["PUT", "/workflows", { until: null }],
      ["DELETE", "/workflows", undefined],
      ["PUT", "/mirror", {}],
      ["DELETE", "/mirror", undefined],
    ] as const
  ).map(([method, below, body]): Case => ({
    method,
    route:
      "/api/repos/:owner/:repo/keys/:name" +
      (below === "" ||
      below === "/uses" ||
      below === "/workflows" ||
      below === "/mirror"
        ? below
        : "/agents/:login"),
    name: "a signed-in caller's key, by name: " + method + below,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        method,
        "/api/repos/acceptance/pin/keys/SITE_TOKEN" + below,
        {
          auth: "Bearer " + w.accounts.person.token,
          ...(body === undefined ? {} : { body }),
        },
      );
      return w;
    },
  })),
  ...(
    [
      ["GET", "", undefined],
      ["PUT", "", { remote: "github.com/c9r/pin", key: "SITE_TOKEN" }],
      ["DELETE", "", undefined],
      ["POST", "/push", undefined],
    ] as const
  ).map(([method, below, body]): Case => ({
    method,
    route: "/api/repos/:owner/:repo/mirror" + below,
    name: "a repository's mirror: " + method + below,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, "/api/repos/acceptance/pin/mirror" + below, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  ...(
    [
      [
        "POST",
        "",
        { name: "SITE_TOKEN", where: { hosts: ["api.example.com"] }, why: "" },
      ],
      ["GET", "", undefined],
      ["PUT", "/1", { value: "made-up" }],
      ["DELETE", "/1", undefined],
    ] as const
  ).map(([method, below, body]): Case => ({
    method,
    route: "/api/repos/:owner/:repo/keys/asks" + (below === "" ? "" : "/:id"),
    name: "an ask for a key: " + method + below,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, "/api/repos/acceptance/pin/keys/asks" + below, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  ...[
    "/api/repos/acceptance/pin/projects",
    "/api/repos/acceptance/pin/projects?path=",
  ].map((path): Case => ({
    method: "GET",
    route: "/api/repos/:owner/:repo/projects",
    name: "a signed-in caller's projects: " + path,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  })),
  ...(["schema", "counts"] as const).map((what) => ({
    method: "GET",
    route: "/api/repos/:owner/:repo/issues/" + what,
    name: "a signed-in caller's project issue " + what,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/repos/acceptance/pin/issues/" + what, {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/repos/:owner/:repo/record",
    name: "a signed-in caller's record page, its authors named",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/repos/acceptance/pin/record", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    name: "a team's grant on an org repository, by slug",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "GET",
        "/api/v3/orgs/acceptance/teams/core/repos/acceptance/pin",
        {
          auth: "Bearer " + w.accounts.person.token,
        },
      );
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    name: "a team's grant on an org repository, by slug",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "PUT",
        "/api/v3/orgs/acceptance/teams/core/repos/acceptance/pin",
        {
          auth: "Bearer " + w.accounts.person.token,
          body: { permission: "maintain" },
        },
      );
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    name: "a team's grant on an org repository, by slug",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "DELETE",
        "/api/v3/orgs/acceptance/teams/core/repos/acceptance/pin",
        {
          auth: "Bearer " + w.accounts.person.token,
        },
      );
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/teams",
    name: "an org repository's teams, a page from its Tenant",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/v3/repos/acceptance/pin/teams", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/acceptance/agents",
    name: "a new agent",
    exact: true,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/acceptance/agents", {
        auth: ADMIN_AUTH,
        body: { name: "acc-bound" },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/acceptance/repos",
    name: "a repository with writers and readers, its grants tried twice",
    exact: true,
    async run() {
      const w = fakeWorld({ grantFailures: 1 });
      await call(w, "POST", "/acceptance/repos", {
        auth: ADMIN_AUTH,
        body: { name: "acc-bound", writers: ["w"], readers: ["r"] },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/acceptance/repos/:name/log",
    name: "a long log, streamed through",
    exact: true,
    async run() {
      const w = fakeWorld({
        log: Array.from({ length: 6000 }, (_, i) =>
          update(i + 1, i % 2 === 0 ? "w" : "r"),
        ),
      });
      await call(w, "GET", "/acceptance/repos/pin/log", { auth: ADMIN_AUTH });
      return w;
    },
  },
  ...(
    [
      ["GET", "/api/admin/projects", "/api/admin/projects?limit=500"],
      [
        "POST",
        "/api/admin/projects/:id/export",
        "/api/admin/projects/7/export",
      ],
      [
        "GET",
        "/api/admin/projects/:id/export/:export",
        `/api/admin/projects/7/export/${PROJECT_HANDLE}`,
      ],
      [
        "GET",
        "/api/admin/projects/:id/export/:export/tables/:table",
        `/api/admin/projects/7/export/${PROJECT_HANDLE}/tables/fields?after=0`,
      ],
      [
        "DELETE",
        "/api/admin/projects/:id/export/:export",
        `/api/admin/projects/7/export/${PROJECT_HANDLE}`,
      ],
      ["POST", "/api/admin/projects/restore", "/api/admin/projects/restore"],
      [
        "POST",
        "/api/admin/projects/:id/restore/:restore/tables/:table",
        `/api/admin/projects/7/restore/${PROJECT_HANDLE}/tables/fields`,
      ],
      [
        "POST",
        "/api/admin/projects/:id/restore/:restore/commit",
        `/api/admin/projects/7/restore/${PROJECT_HANDLE}/commit`,
      ],
      [
        "POST",
        "/api/admin/projects/:id/restore/:restore/repositories/:repo",
        `/api/admin/projects/7/restore/${PROJECT_HANDLE}/repositories/501`,
      ],
      [
        "DELETE",
        "/api/admin/projects/:id/restore/:restore",
        `/api/admin/projects/7/restore/${PROJECT_HANDLE}`,
      ],
    ] as const
  ).map(([method, route, path]): Case => ({
    method,
    route,
    name: "a site administrator not yet verified, on the instance's Projects",
    exact: false,
    async run() {
      // Every call to the Project or RepoService answers, so the route goes as far as it can.
      const ok = () => ({
        status: 200,
        body: {
          id: PROJECT_HANDLE,
          tables: [],
          restore: PROJECT_HANDLE,
          staged: 0,
          rows: 0,
          repositories: [],
          columns: [],
          next: null,
        },
      });
      const w = fakeWorld({ project: ok, service: ok });
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.admin.token,
        ...(method === "POST"
          ? { body: { manifest: {}, columns: [], rows: [] } }
          : {}),
      });
      return w;
    },
  })),
  ...(["/api/admin/repos", "/api/admin/export/accounts"] as const).map(
    (route) => ({
      method: "GET",
      route,
      name: "a site administrator not yet verified",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(w, "GET", route, {
          auth: "Bearer " + w.accounts.admin.token,
        });
        return w;
      },
    }),
  ),
  {
    method: "POST",
    route: "/api/admin/repos",
    name: "a site administrator not yet verified makes a repository to restore into",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/repos", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { owner: "mona", name: "notes" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/backup",
    name: "a site administrator not yet verified reads the scheduled backup",
    exact: false,
    async run() {
      const w = fakeWorld({
        engine: () => ({
          status: 200,
          body: { running: false, last: null, report: null },
        }),
      });
      await call(w, "GET", "/api/admin/backup", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/backup",
    name: "a site administrator not yet verified starts the scheduled backup",
    exact: false,
    async run() {
      const w = fakeWorld({
        engine: () => ({ status: 200, body: { started: true, sha: "abc" } }),
      });
      await call(w, "POST", "/api/admin/backup?force=1", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/restore",
    name: "a site administrator not yet verified reads how the instance's restore goes",
    exact: false,
    async run() {
      const w = fakeWorld({
        engine: () => ({
          status: 200,
          body: { running: null, last: null, failed: [], wasPublic: [] },
        }),
      });
      await call(w, "GET", "/api/admin/restore", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/restore",
    name: "a site administrator not yet verified starts the instance's restore",
    exact: false,
    async run() {
      const w = fakeWorld({
        engine: () => ({ status: 201, body: { started: true, id: "r" } }),
      });
      await call(w, "POST", "/api/admin/restore", {
        auth: "Bearer " + w.accounts.admin.token,
        body: {},
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/instance",
    name: "a site administrator not yet verified reads the instance's line",
    exact: false,
    async run() {
      const w = fakeWorld({
        engine: () => ({
          status: 200,
          body: {
            version: null,
            deployed_at: null,
            backup: null,
            backup_running: false,
            deploy: null,
          },
        }),
      });
      await call(w, "GET", "/api/admin/instance", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/instance/deploy",
    name: "a site administrator not yet verified records a deploy",
    exact: false,
    async run() {
      const w = fakeWorld({
        engine: () => ({
          status: 201,
          body: { version: "abc", outcome: "held", why: null, at: 1 },
        }),
      });
      const raw = '{"version":"abc","outcome":"held","why":null}';
      await call(w, "POST", "/api/admin/instance/deploy", {
        auth: "Bearer " + w.accounts.admin.token,
        raw,
        headers: { "content-length": String(raw.length) },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/pitr",
    name: "a site administrator not yet verified recovers a repository",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/pitr", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { object: "repo", name: "acceptance/pin", bookmark: "b" },
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/repos/:repo/grants/:login",
    name: "a site administrator not yet verified restores an agent's grant",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "PUT",
        "/api/admin/repos/acceptance%2Fpin/grants/acceptance-agents%2Fw",
        { auth: "Bearer " + w.accounts.admin.token, body: { role: "write" } },
      );
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/repos/:repo/kept/expire",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/repos/pin/kept/expire", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/repos/:repo/reclaim",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/repos/pin/reclaim", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/repos/:repo/reclaim",
    name: "a site administrator not yet verified makes reclaim's scan due",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/repos/pin/reclaim", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/repos/:repo/check",
    name: "a site administrator starting a check",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/repos/pin/check", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/principals",
    name: "a site administrator's person, an administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/principals", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { name: "octocat", kind: "user", admin: true },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/orgs",
    name: "a site administrator's ownerless organization, not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/orgs", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { login: "octo", owners: ["mona"], baseRole: "admin" },
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/v3/agents/:owner/:name/grant",
    name: "an owner's, naming a repository",
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "PUT", "/api/v3/agents/acceptance/w/grant", {
        auth: "Bearer " + w.accounts.person.token,
        body: {
          version: 3,
          grant: { permissions: {}, repositories: ["acceptance/pin"] },
        },
      });
      expect(r.status).toBe(200);
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/accounts/:login/grant",
    name: "a site administrator's grant naming a repository, with a choice whose chooser's chain is read",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "PUT",
        "/api/admin/accounts/" +
          encodeURIComponent("acceptance-agents/w") +
          "/grant",
        {
          auth: "Bearer " + w.accounts.admin.token,
          body: {
            grant: { permissions: {}, repositories: ["acceptance/pin"] },
            chosen: {
              by: "mona",
              at: "2026-12-01T00:00:00.000Z",
              grant: { permissions: {}, repositories: ["acceptance/pin"] },
            },
          },
        },
      );
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/principals/:name/token",
    name: "a site administrator not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "DELETE", "/api/principals/mona/token", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/accounts/:login/identities",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/accounts/mona/identities", {
        auth: "Bearer " + w.accounts.admin.token,
        body: {
          provider: "github",
          issuer: "https://github.com",
          subject: "1",
        },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/signin/links",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/signin/links", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { login: "hubot" },
      });
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/admin/signin/links/:login",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "DELETE", "/api/admin/signin/links/hubot", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/signin",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/signin", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/signin",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/signin", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { join: "open", domains: [], verifiedEmail: true },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/signin/invites",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/signin/invites", {
        auth: "Bearer " + w.accounts.admin.token,
        body: {
          email: "used@example.com",
          invitedBy: "mona",
          createdAt: 1,
          usedBy: "mona",
          usedAt: 2,
        },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/me",
    name: "an agent",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/me", {
        auth: "Bearer " + w.accounts.agent.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/instance",
    name: "a stranger",
    exact: true,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/instance");
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/signin",
    name: "a stranger",
    exact: true,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/signin");
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/admin/instance",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/admin/instance", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { name: "Acme" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/admin/accounts/:name",
    name: "an agent, with its tree, grant, caps, names and repositories",
    // The caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/admin/accounts/mona%2Fscout", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/admin/accounts/:login/refused",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      const res = await call(w, "GET", "/api/v3/admin/accounts/mona/refused", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      expect(res.status).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/v3/admin/accounts/:login/refused/replay",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      const res = await call(
        w,
        "POST",
        "/api/v3/admin/accounts/mona/refused/replay",
        {
          auth: "Bearer " + w.accounts.admin.token,
          body: { stream: { kind: "account", id: 9 }, seq: 3 },
        },
      );
      expect(res.status).toBe(200);
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/admin/accounts/:login/caps",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/v3/admin/accounts/mona/caps", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/v3/admin/accounts/:login/caps",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/v3/admin/accounts/mona/caps", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { agents: 2_000, reason: "runs a program" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/admin/accounts/:login/plan",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/v3/admin/accounts/mona/plan", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/admin/accounts/:login/places",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", "/api/v3/admin/accounts/mona/places", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/v3/admin/accounts/:login/places",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/v3/admin/accounts/mona/places", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { jobs: 100, sessions: 100 },
      });
      return w;
    },
  },
  {
    method: "PUT",
    route: "/api/v3/admin/accounts/:login/plan",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PUT", "/api/v3/admin/accounts/mona/plan", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { plan: "pro", reason: "restored" },
      });
      return w;
    },
  },
  {
    method: "PATCH",
    route: "/api/v3/admin/users/:login/rate_limit",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "PATCH", "/api/v3/admin/users/mona/rate_limit", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { rate_limit: { core: 100 } },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/admin/users/:login/notification-stats",
    name: "a site administrator",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "GET",
        "/api/v3/admin/users/mona/notification-stats?hours=2",
        { auth: "Bearer " + w.accounts.admin.token },
      );
      return w;
    },
  },
  // REST v3: each read with a person's credential on a cold seal cache (the caller's worst). The
  // fakes answer what api's own steps reach; rest's own calls are bounded by its BOUNDS (below).
  {
    method: "POST",
    route: "/api/v3/repos/:owner/:repo/pulls",
    name: "a person opens a pull request",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/v3/repos/acceptance/pin/pulls", {
        auth: "Bearer " + w.accounts.person.token,
        body: { title: "t", head: "feature", base: "main" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/users/:agent/reach",
    name: "its person's read, the goal's title fetched (the worst case)",
    exact: false,
    async run() {
      const w = fakeWorld({
        reach: {
          session: {
            state: "running",
            goal: { repo: "acceptance/pin", number: 7 },
            machine: false,
          },
          exhausted: false,
          roles: { 101: "admin", [SCOUT_ID]: "write" },
        },
      });
      await call(
        w,
        "GET",
        "/api/v3/users/mona%2Fscout/reach?repo=acceptance/pin",
        {
          auth: "Bearer " + w.accounts.admin.token,
        },
      );
      return w;
    },
  },
  ...(
    [
      ["GET", "/api/v3/repos/:owner/:repo/decisions", "?for=mona", null],
      [
        "POST",
        "/api/v3/repos/:owner/:repo/decisions",
        "",
        { kind: "merge", subject: 3, asked_of: "mona" },
      ],
      ["GET", "/api/v3/repos/:owner/:repo/decisions/:id", "/7", null],
      [
        "POST",
        "/api/v3/repos/:owner/:repo/decisions/:id",
        "/7",
        { action: "delegate", to: "mona" },
      ],
    ] as const
  ).map(([method, route, tail, body]) => ({
    method,
    route,
    name: "a decision as the caller, its logins read and its users named",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, PIN_ + "/decisions" + tail, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === null ? {} : { body }),
      });
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/events",
    name: "one actor's events in one repository, from a cursor",
    exact: false,
    async run() {
      const w = fakeWorld({
        service: (s) =>
          s.path.startsWith("/reads/events?")
            ? {
                status: 200,
                body: {
                  events: [
                    {
                      tenantId: 1,
                      seq: 9,
                      at: 1,
                      repoId: 501,
                      actorId: 101,
                      kind: "pulls.thread_resolved",
                      payload: { pull: 5 },
                      subject: { kind: "review-comment", id: "7" },
                      title: null,
                    },
                  ],
                  cursor: null,
                  tail: "c1.next",
                },
              }
            : undefined,
      });
      const r = await call(
        w,
        "GET",
        "/api/events?repo=acceptance/pin&actor=mona&after=c1.here&wait=5",
        { auth: "Bearer " + w.accounts.person.token },
      );
      expect(r.status).toBe(200);
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/user/decisions",
    name: "the decisions asked of the caller, in repositories they read now",
    exact: false,
    async run() {
      const w = fakeWorld({
        inbox: (s) =>
          s.path.startsWith("/decisions/repos")
            ? { status: 200, body: { repoIds: [501], more: false } }
            : s.path.startsWith("/decisions")
              ? { status: 200, body: { decisions: [], total: 0 } }
              : undefined,
      });
      await call(w, "GET", "/api/user/decisions", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  ...NOTIFICATION_CALLS.map(([method, route, path, body]) => ({
    method,
    route,
    name: "the caller's own Inbox",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  {
    method: "POST",
    route:
      "/api/v3/repos/:owner/:repo/secret-scanning/push-protection-bypasses",
    name: "push protection's bypass, the Repo's to decide for the pusher",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(
        w,
        "POST",
        PIN_ + "/secret-scanning/push-protection-bypasses",
        {
          auth: "Bearer " + w.accounts.person.token,
          body: { reason: "used_in_tests", placeholder_id: "p".repeat(27) },
        },
      );
      // Answered by the Repo, not by the API's own 404 for a path nothing takes.
      expect(w.sent.map((x) => x.path)).toContain(
        "/secret-scanning/push-protection-bypasses",
      );
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/overlaps",
    name: "who else is changing these files, the Repo's overlap index",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", PIN_ + "/overlaps?ref=fix", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  ...(
    [
      ["GET", ""],
      ["GET", "/docs"],
      ["PUT", "/docs"],
      ["DELETE", "/docs"],
    ] as const
  ).map(([method, id]) => ({
    method,
    route: "/api/v3/repos/:owner/:repo/watches" + (id === "" ? "" : "/:id"),
    name: "the caller's watches in a repository: " + method + " watches" + id,
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, PIN_ + "/watches" + id, {
        auth: "Bearer " + w.accounts.person.token,
        ...(method === "PUT" ? { body: { paths: ["docs/**"] } } : {}),
      });
      return w;
    },
  })),
  ...(["GET", "PUT", "DELETE"] as const).map((method) => ({
    method,
    route: "/api/v3/repos/:owner/:repo/subscription",
    name: "the caller's watching or mute of a repository",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, PIN_ + "/subscription", {
        auth: "Bearer " + w.accounts.person.token,
        ...(method === "PUT" ? { body: { ignored: true } } : {}),
      });
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/subscribers",
    name: "who watches a repository, named by the directory",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", PIN_ + "/subscribers", {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  },
  ...(
    [
      "/api/v3/repos/:owner/:repo/collaborators/:username",
      "/api/v3/repos/:owner/:repo/collaborators/:username/permission",
    ] as const
  ).map((route) => ({
    method: "GET",
    route,
    name: "an agent's role, its chain from its Account (the worst case)",
    exact: false,
    async run() {
      const w = fakeWorld({
        reach: {
          session: null,
          exhausted: false,
          roles: { 101: "admin", [SCOUT_ID]: "write" },
        },
      });
      await call(
        w,
        "GET",
        "/api/v3/repos/acceptance/pin/collaborators/mona%2Fscout" +
          (route.endsWith("/permission") ? "/permission" : ""),
        { auth: "Bearer " + w.accounts.admin.token },
      );
      return w;
    },
  })),
  ...(
    [
      ["POST", "", "", '{"status":"in_progress"}'],
      ["POST", "/log", "/log", "log\n"],
      ["POST", "/log/parts/:seq", "/log/parts/0", "log\n"],
      ["PUT", "/summary", "/summary", "# done\n"],
      ["POST", "/artifacts", "/artifacts", "{}"],
      [
        "PUT",
        "/artifacts/:artifactId/parts/:n",
        "/artifacts/12/parts/1",
        "PK\u0003\u0004",
      ],
      [
        "POST",
        "/artifacts/:artifactId/complete",
        "/artifacts/12/complete",
        "{}",
      ],
      ["POST", "/artifacts/:artifactId/abort", "/artifacts/12/abort", "{}"],
      ["GET", "/runs/:runId/artifacts", "/runs/8/artifacts", ""],
      ["GET", "/artifacts/:artifactId/zip", "/artifacts/12/zip", ""],
      ["POST", "/caches/lookup", "/caches/lookup", '{"key":"k"}'],
      ["POST", "/caches", "/caches", '{"key":"k"}'],
      ["GET", "/caches/:cacheId", "/caches/3", ""],
      ["PUT", "/caches/:cacheId/parts/:n", "/caches/3/parts/1", "data"],
      ["POST", "/caches/:cacheId/complete", "/caches/3/complete", "{}"],
      ["POST", "/caches/:cacheId/abort", "/caches/3/abort", "{}"],
    ] as const
  ).map(([method, route, path, raw]): Case => ({
    method,
    route: "/api/runner/ci/jobs/:repoId/:jobId" + route,
    name: "a running job's own call, on its report claims",
    exact: true,
    async run() {
      const w = fakeWorld();
      const r = await call(w, method, "/api/runner/ci/jobs/501/7" + path, {
        auth: "Bearer " + (await reportSeal(501, 7)),
        headers:
          method === "GET"
            ? {}
            : {
                "content-length": String(raw.length),
                "x-githost-upload-id": "u-12",
              },
        ...(method === "GET" ? {} : { raw }),
      });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/runner/keys",
    name: "the keys an agent may use, for its session: its home, then the most repositories",
    exact: true,
    async run() {
      const agent = 2 ** 40 + 5;
      const w = fakeWorld({
        tenant: (st) =>
          st.path === "/reach/agent-keys/" + String(agent)
            ? {
                status: 200,
                body: {
                  repoIds: Array.from({ length: 20 }, (_, i) => 600 + i),
                  more: true,
                  below: false,
                },
              }
            : undefined,
        keys: () => ({ status: 200, body: { keys: [], more: false } }),
      });
      const r = await call(w, "GET", "/api/runner/keys", {
        auth: "Bearer " + (await keyUseSeal(agent)),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/keys/use",
    name: "the engine's question about a saved key",
    exact: true,
    async run() {
      const w = fakeWorld({
        keys: () => ({
          status: 200,
          body: { answers: [{ may: false, message: "no" }] },
        }),
      });
      const r = await call(w, "POST", "/api/runner/keys/use", {
        auth: "Bearer " + (await keyUseSeal(2 ** 40 + 5)),
        body: { uses: [{ key: "r501.1" }] },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  ...(
    [
      ["GET", "", undefined],
      ["POST", "", { name: "box" }],
      ["GET", "/:runner_id", undefined],
      ["PATCH", "/:runner_id", { capacity: 2 }],
      ["DELETE", "/:runner_id", undefined],
      ["GET", "/:runner_id/allowed", undefined],
      ["PUT", "/:runner_id/allowed/:login", undefined],
      ["DELETE", "/:runner_id/allowed/:login", undefined],
    ] as const
  ).flatMap(([method, suffix, body]) =>
    (
      [
        ["/api/v3/user/runners", "/api/v3/user/runners"],
        ["/api/v3/orgs/:org/runners", "/api/v3/orgs/acceptance/runners"],
      ] as const
    ).map(([base, path]): Case => ({
      method,
      route: base + suffix,
      name: "a person's runner registration call",
      exact: false,
      async run() {
        const w = fakeWorld();
        await call(
          w,
          method,
          path +
            (suffix === ""
              ? ""
              : "/0123456789abcdef" +
                suffix
                  .replace("/:runner_id", "")
                  .replace(":login", "mona/scout")),
          {
            auth: "Bearer " + w.accounts.person.token,
            ...(body === undefined ? {} : { body }),
          },
        );
        return w;
      },
    })),
  ),
  // Codespaces secrets at a person's and an organization's level (codespaces-secrets-ops.ts).
  ...(
    [
      ["GET", "", undefined],
      ["GET", "/public-key", undefined],
      ["GET", "/:secret_name", undefined],
      ["PUT", "/:secret_name", { value: "v", selected_repository_ids: [1] }],
      ["DELETE", "/:secret_name", undefined],
      ["GET", "/:secret_name/repositories", undefined],
      ["PUT", "/:secret_name/repositories", { selected_repository_ids: [1] }],
      ["PUT", "/:secret_name/repositories/:repository_id", undefined],
      ["DELETE", "/:secret_name/repositories/:repository_id", undefined],
    ] satisfies readonly (readonly [string, string, object | undefined])[]
  ).flatMap(([method, suffix, body]) =>
    (
      [
        ["/api/v3/user/codespaces/secrets", "/api/v3/user/codespaces/secrets"],
        [
          "/api/v3/orgs/:org/codespaces/secrets",
          "/api/v3/orgs/acceptance/codespaces/secrets",
        ],
        [
          "/api/v3/orgs/:org/actions/secrets",
          "/api/v3/orgs/acceptance/actions/secrets",
        ],
      ] as const
    ).map(([route, path]): Case => ({
      method,
      route: route + suffix,
      name: "a codespace secret's call",
      exact: false,
      async run() {
        const secret = {
          name: "TOKEN",
          createdAt: 0,
          updatedAt: 0,
          updatedBy: 101,
          version: 1,
          visibility: "all",
          place: null,
        };
        const w = fakeWorld({
          account: (s) =>
            s.path === "/codespaces/claim"
              ? { status: 200, body: { token: "claim", by: 101 } }
              : undefined,
          keys: (s) =>
            s.method === "DELETE" ||
            (s.path.endsWith("/repositories") && s.method === "PUT") ||
            /\/repositories\/\d+$/.test(s.path)
              ? { status: 204, body: null }
              : s.path.endsWith("/public-key")
                ? { status: 200, body: { keyId: "1", key: "k" } }
                : s.path.endsWith("/repositories")
                  ? { status: 200, body: { totalCount: 1, repoIds: [1] } }
                  : s.method === "PUT"
                    ? { status: 201, body: { created: true, secret } }
                    : s.path.endsWith("/secrets") ||
                        s.path.includes("/secrets?")
                      ? {
                          status: 200,
                          body: { totalCount: 1, secrets: [secret] },
                        }
                      : { status: 200, body: secret },
        });
        await call(
          w,
          method,
          path +
            suffix
              .replace(":secret_name", "TOKEN")
              .replace(":repository_id", "1"),
          {
            auth: "Bearer " + w.accounts.person.token,
            ...(body === undefined ? {} : { body }),
          },
        );
        return w;
      },
    })),
  ),
  // Which of a person's agents use their secret (codespaces-secrets-ops.ts agentsRoute): a person's level only.
  ...(
    [
      ["GET", "/:secret_name/agents", undefined],
      ["PUT", "/:secret_name/agents", { selected_agent_ids: [2 ** 40 + 1] }],
      ["PUT", "/:secret_name/agents/:agent_id", undefined],
      ["DELETE", "/:secret_name/agents/:agent_id", undefined],
    ] satisfies readonly (readonly [string, string, object | undefined])[]
  ).map(([method, suffix, body]): Case => ({
    method,
    route: "/api/v3/user/codespaces/secrets" + suffix,
    name: "a person's codespace secret's agents",
    exact: false,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/codespaces/claim"
            ? { status: 200, body: { token: "claim", by: 101 } }
            : undefined,
        keys: (s) =>
          s.method === "GET"
            ? {
                status: 200,
                body: { totalCount: 1, agentIds: [2 ** 40 + 1] },
              }
            : { status: 204, body: null },
      });
      await call(
        w,
        method,
        "/api/v3/user/codespaces/secrets" +
          suffix
            .replace(":secret_name", "TOKEN")
            .replace(":agent_id", String(2 ** 40 + 1)),
        {
          auth: "Bearer " + w.accounts.person.token,
          ...(body === undefined ? {} : { body }),
        },
      );
      return w;
    },
  })),
  // The Claude key (claude-key-ops.ts).
  ...(["GET", "PUT", "DELETE"] as const).flatMap((method) =>
    (
      [
        ["/api/v3/user/claude-key", "/api/v3/user/claude-key"],
        ["/api/v3/orgs/:org/claude-key", "/api/v3/orgs/acceptance/claude-key"],
      ] as const
    ).map(([route, path]): Case => ({
      method,
      route,
      name: "a Claude key's call",
      exact: false,
      async run() {
        const w = fakeWorld({
          account: (s) =>
            s.path !== "/claude-key"
              ? undefined
              : method === "DELETE"
                ? { status: 204, body: null }
                : {
                    status: 200,
                    body: { key: { kind: "key", addedBy: 101, addedAt: 0 } },
                  },
        });
        await call(w, method, path, {
          auth: "Bearer " + w.accounts.person.token,
          ...(method === "PUT" ? { body: { key: "sk-ant-stand-in" } } : {}),
        });
        return w;
      },
    })),
  ),
  ...(
    [
      ["POST", "/api/runner/claude", undefined, true],
      ["POST", "/api/runner/claude/used", undefined, true],
      ["POST", "/api/runner/ended", undefined, true],
      ["POST", "/api/runner/ran", undefined, true],
      // A login call that doesn't verify stops at auth's standing: its bound is a standing agent's.
      ["POST", "/api/runner/claude-login", LOGIN_ASK, false],
      ["PUT", "/api/runner/claude-login", LOGIN_PUT, false],
      ["POST", "/api/runner/claude-login/lease", LOGIN_RENEW, false],
      ["DELETE", "/api/runner/claude-login/lease", { boot: LOGIN_BOOT }, false],
      ["POST", "/api/runner/claude-login/carry", { boot: LOGIN_BOOT }, true],
      [
        "PUT",
        "/api/runner/claude-login/carry",
        { boot: LOGIN_BOOT, box: "stand-in-box" },
        false,
      ],
    ] as const
  ).map(
    ([method, path, body, exact]: readonly [
      string,
      string,
      object | undefined,
      boolean,
    ]): Case => ({
      method,
      route: path,
      name: "a container's claim that doesn't verify",
      exact,
      async run() {
        const w = fakeWorld({
          account: () => ({ status: 401, body: { message: "no" } }),
        });
        await call(w, method, path, {
          auth: "Bearer v2.forged.signature",
          headers: { "x-githost-owner": "9" },
          body: body ?? { agent: 9 },
        });
        return w;
      },
    }),
  ),
  {
    method: "POST",
    route: "/api/runner/secrets",
    name: "a container start's codespace secrets: auth, the directory, the repository's Repo, and three levels' keys objects",
    exact: true,
    async run() {
      const claim = "Bearer v2.engine-claim.signature";
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/start-secrets" && s.authorization === claim
            ? {
                status: 200,
                body: {
                  agentId: 2 ** 40 + 77,
                  ownerId: 9,
                  personId: 101,
                  chain: [101],
                  repo: "acceptance/pin",
                  remoteControl: false,
                  remoteControlBy: null,
                },
              }
            : undefined,
        repo: (s) =>
          s.path === "/codespaces/may-write"
            ? { status: 200, body: { may: true } }
            : undefined,
        keys: (s) =>
          s.path === "/codespaces/start"
            ? { status: 200, body: { secrets: [] } }
            : undefined,
      });
      await call(w, "POST", "/api/runner/secrets", {
        auth: claim,
        headers: { "x-githost-owner": "9" },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/runner/secrets/use",
    name: "a held-back secret's use at the key door: auth, the directory, the repository's Repo, and the one level's keys object",
    exact: true,
    async run() {
      const claim = "Bearer v2.engine-claim.signature";
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/start-secrets" && s.authorization === claim
            ? {
                status: 200,
                body: {
                  agentId: 2 ** 40 + 77,
                  ownerId: 9,
                  personId: 101,
                  chain: [101],
                  repo: "acceptance/pin",
                  remoteControl: false,
                  remoteControlBy: null,
                },
              }
            : undefined,
        repo: (s) =>
          s.path === "/codespaces/may-write"
            ? { status: 200, body: { may: true } }
            : undefined,
        keys: (s) =>
          s.path === "/codespaces/use"
            ? { status: 200, body: { may: false, message: "no" } }
            : undefined,
      });
      await call(w, "POST", "/api/runner/secrets/use", {
        auth: claim,
        headers: { "x-githost-owner": "9" },
        body: { secret: "a101:CLOUDFLARE_API_TOKEN" },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/runner/channel",
    // The fakes hand over no socket. Its queue is asked once, and the socket is in that answer.
    name: "a computer's socket, which its queue refuses",
    exact: true,
    async run() {
      const w = runnerWorld();
      const r = await call(w, "GET", "/api/runner/channel", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
        headers: { Upgrade: "websocket" },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/runner",
    name: "a computer removes itself, on its credential",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/verify"
            ? {
                status: 200,
                body: { seal: "seal", runner: "rn-1", ownerId: 9 },
              }
            : s.path === "/runner/leave"
              ? { status: 204, body: null }
              : undefined,
        runnerQueue: (s) =>
          s.path === "/revoke" ? { status: 204, body: null } : undefined,
      });
      const r = await call(w, "DELETE", "/api/runner", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(204);
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/runner",
    name: "a computer whose leave auth refuses after verify: the limiter in place of the queue",
    exact: true,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runner/verify"
            ? {
                status: 200,
                body: { seal: "seal", runner: "rn-1", ownerId: 9 },
              }
            : s.path === "/runner/leave"
              ? {
                  status: 401,
                  body: { type: "bad_credentials", message: "Bad credentials" },
                }
              : undefined,
      });
      const r = await call(w, "DELETE", "/api/runner", {
        auth: "Bearer " + RUNNER_CREDENTIAL,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(401);
      return w;
    },
  },
  ...RUNNER_CALLS.map(([method, route, path, body, exact]): Case => ({
    method,
    route,
    name: "a runner's call, on its credential",
    exact,
    async run() {
      const w = runnerWorld();
      const r = await call(w, method, path, {
        auth: "Bearer " + RUNNER_CREDENTIAL,
        ...(typeof body === "string" ? { raw: body } : { body }),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  })),
  ...[
    ...ISSUE_CALLS,
    ...PULL_CALLS,
    ...CI_CALLS,
    ...RELEASE_CALLS,
    ...DEPLOYMENT_CALLS,
    ...HOOK_CALLS,
    ...ACCOUNT_CALLS,
    ...USER_INBOX_CALLS,
    ...USER_AGENTS_CALLS,
    ...CODESPACES_CALLS,
    ...DELETED_CALLS,
  ].map(([method, route, path, body]): Case => ({
    method,
    route,
    name: "a person's issue call",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/v3/user/tokens/:token_id/agents",
    name: "the agents a token made",
    exact: false,
    async run() {
      const w = fakeWorld({ account: tokenAccount });
      const r = await call(
        w,
        "GET",
        "/api/v3/user/tokens/" + TOKEN_ID + "/agents",
        { auth: "Bearer " + w.accounts.person.token },
      );
      expect(r.status).toBe(200);
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/user/tokens/:token_id/runners",
    name: "the runners a token registered",
    exact: false,
    async run() {
      const w = fakeWorld({ account: tokenAccount });
      const r = await call(
        w,
        "GET",
        "/api/v3/user/tokens/" + TOKEN_ID + "/runners",
        { auth: "Bearer " + w.accounts.person.token },
      );
      expect(r.status).toBe(200);
      return w;
    },
  },
  // Fine-grained tokens (tokens-ops.ts): the caller's own, and an agent's by its login.
  ...(
    [
      ["GET", "", "", undefined],
      [
        "POST",
        "",
        "",
        { name: "t", permissions: {}, repositories: ["acceptance/pin"] },
      ],
      ["DELETE", "/:token_id", "/" + TOKEN_ID, undefined],
    ] as const
  ).flatMap(([method, suffix, rest, body]) =>
    (
      [
        ["/api/v3/user/tokens", "/api/v3/user/tokens"],
        ["/api/v3/users/:login/tokens", "/api/v3/users/mona/scout/tokens"],
      ] as const
    ).map(([base, path]): Case => ({
      method,
      route: base + suffix,
      name: "a token's call",
      // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
      exact: false,
      async run() {
        const w = fakeWorld({ account: tokenAccount });
        const r = await call(w, method, path + rest, {
          auth: "Bearer " + w.accounts.person.token,
          ...(body === undefined ? {} : { body }),
        });
        expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
        return w;
      },
    })),
  ),
  // An agent's sessions (sessions-ops.ts): each reaches its bound on the live session.
  ...(
    [
      ["GET", "", "", undefined, "person"],
      ["POST", "", "", { message: "go" }, "person"],
      ["PATCH", "/:session_id", "/" + SESSION, { goal: null }, "person"],
      ["POST", "/:session_id/renew", "/" + SESSION + "/renew", {}, "person"],
      [
        "POST",
        "/:session_id/cancel",
        "/" + SESSION + "/cancel",
        undefined,
        "person",
      ],
      [
        "POST",
        "/:session_id/wake",
        "/" + SESSION + "/wake",
        undefined,
        "person",
      ],
      ["GET", "/:session_id", "/" + SESSION, undefined, "person"],
      [
        "GET",
        "/:session_id/transcript",
        "/" + SESSION + "/transcript",
        undefined,
        "person",
      ],
      [
        "GET",
        "/:session_id/transcript.jsonl",
        "/" + SESSION + "/transcript.jsonl",
        undefined,
        "person",
      ],
      [
        "POST",
        "/:session_id/usage",
        "/" + SESSION + "/usage",
        { turns: [] },
        "agent",
      ],
    ] as const
  ).map(([method, suffix, rest, body, who]): Case => ({
    method,
    route: "/api/v3/users/:agent/sessions" + suffix,
    name: "an agent's sessions",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: sessionAccount });
      const r = await call(
        w,
        method,
        "/api/v3/users/mona/scout/sessions" + rest,
        {
          auth: "Bearer " + w.accounts[who].token,
          ...(body === undefined ? {} : { body }),
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return w;
    },
  })),
  // What agents say they're on (statuses-ops.ts).
  {
    method: "POST",
    route: "/api/v3/user/statuses",
    name: "an agent says what it's on",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "POST", "/api/v3/user/statuses", {
        auth: "Bearer " + w.accounts.agent.token,
        body: {
          // A status is just text: the issue it names first indexes it.
          text: "Moving the carriers",
          // A client written before a status was just text may still send its other fields.
          issue: "acceptance/pin#7",
          assuming: ["One server runs it; I haven't checked"],
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      // The status and who reads it: no dropped beliefs asked about.
      expect(r.body).toEqual({
        ...SAID,
        readers:
          "Anyone can read this. Start with a sentence anybody could follow: what you're doing, and what it will do for people. Details for colleagues come after it.",
      });
      expect(
        w.sent.find((s) => s.to === "tenant" && s.path === "/statuses")?.body,
      ).toEqual({
        text: "Moving the carriers (acceptance/pin#7). One server runs it; I haven't checked.",
        issue: { repoId: 501, repo: "acceptance/pin", number: 7 },
        copies: [],
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/api/v3/users/:agent/statuses/newest",
    name: "the newest an agent said that someone who doesn't read its statuses may read, from the repositories its home names",
    // One under, as the other statuses' reads.
    exact: false,
    async run() {
      const w = fakeWorld();
      // Signed in, as a person its home says doesn't read its statuses: every call the bound counts.
      const r = await call(
        w,
        "GET",
        "/api/v3/users/mona/scout/statuses/newest",
        {
          auth: "Bearer " + w.accounts.person.token,
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual({
        id: 4,
        at: "2026-12-03T00:00:00.000Z",
        agent: "mona/scout",
        text: "On the carriers",
        issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
      });
      expect(
        w.sent.filter(
          (s) => s.to === "repo" && /^\/statuses\/\d+\/4$/.test(s.path),
        ),
      ).toHaveLength(4);
      return w;
    },
  },
  ...(
    [
      ["/api/v3/users/:agent/statuses", "/api/v3/users/mona/scout/statuses"],
      [
        "/api/v3/users/:login/statuses/agents",
        "/api/v3/users/mona/statuses/agents",
      ],
      [
        "/api/v3/users/:login/statuses/latest",
        "/api/v3/users/mona/statuses/latest",
      ],
    ] as const
  ).map(([route, path]): Case => ({
    method: "GET",
    route,
    name: "what agents said they were on",
    // One under, as above.
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual(
        path.endsWith("latest")
          ? [{ agent: "mona/scout", status: SAID }]
          : [SAID],
      );
      return w;
    },
  })),
  ...(
    [
      [
        "/api/v3/users/:agent/timeline",
        "/api/v3/users/mona/scout/timeline?with=mona",
      ],
      [
        "/api/v3/users/:agent/timeline",
        "/api/v3/users/mona/scout/timeline?kinds=status,message,session&told=steering",
      ],
      [
        "/api/v3/users/:login/timeline/agents",
        "/api/v3/users/mona/timeline/agents",
      ],
    ] as const
  ).map(([route, path]): Case => ({
    method: "GET",
    route,
    name: "an agent's timeline: what it was told and did",
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual({
        events: [
          {
            id: "m7",
            at: "2026-12-03T00:00:00.002Z",
            agent: "mona/scout",
            kind: "message",
            direction: "received",
            from: {
              login: "acceptance",
              type: "User",
              avatar_url: ORIGIN + "/avatars/acceptance",
            },
            via: "agent-programs",
            to: {
              login: "mona/scout",
              type: "Bot",
              avatar_url: ORIGIN + "/avatars/mona/scout",
            },
            text: "Move the carriers first.",
            session: null,
            steering: true,
            read_at: "2026-12-03T00:00:00.003Z",
            read_in: { session: "s-1", at: "2026-12-03T00:00:00.003Z" },
          },
          {
            id: "p501.9",
            at: "2026-12-03T00:00:00.001Z",
            agent: "mona/scout",
            kind: "push",
            repository: "acceptance/pin",
            ref: "refs/heads/carriers",
            before: null,
            after: "a".repeat(40),
          },
          {
            id: "a3",
            at: "2026-12-02T23:59:59.999Z",
            agent: "mona/scout",
            kind: "act",
            act: "act-1",
            what: "stop",
            by: { login: "acceptance", type: "User" },
            admin: false,
            session: null,
            why: null,
            before: null,
            after: { at: Date.UTC(2026, 11, 3) - 1, by: 1, rank: 0 },
          },
          {
            id: "n4",
            at: "2026-12-02T23:59:59.998Z",
            agent: "mona/scout",
            kind: "session",
            session: "s-1",
            moment: "ended",
            why: "stopped",
            until: null,
            detail: null,
            by: { login: "acceptance", type: "User" },
          },
        ],
        next: null,
        // One agent's whole read: its unheard notes, and whether the caller may send it one.
        ...(path.includes("told=")
          ? { unread_steering: 1, viewer: { can_steer: true } }
          : {}),
      });
      const asked = w.sent.find(
        (s) => s.to === "tenant" && s.path.startsWith("/timeline"),
      );
      // A person's agents together are every agent at their home; an agent's, the ones it made.
      expect(asked?.path).toContain(
        path.includes("agents")
          ? "all=1"
          : path.includes("told=")
            ? "told=steering"
            : "with=",
      );
      return w;
    },
  })),
  {
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/agent-statuses",
    name: "what agents said about an issue, one of them removed",
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "GET", PIN_ + "/agent-statuses?issue=7", {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual([
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: "mona/scout",
          text: "",
          issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
          removed: { by: "mona", at: "2026-12-04T00:00:00.000Z" },
        },
      ]);
      expect(r.headers.get("link")).toContain("before=4");
      expect(w.sent.some((s) => s.path === "/statuses?number=7&limit=30")).toBe(
        true,
      );
      return w;
    },
  },
  ...(["person", null] as const).map((who): Case => ({
    method: "GET",
    route: "/api/v3/repos/:owner/:repo/agents/now",
    name:
      "what a repository's agents are doing, " +
      (who === null ? "to a stranger" : "signed in"),
    exact: false,
    async run() {
      const w = fakeWorld({
        service: (s) =>
          s.path === "/-/vis/acceptance/pin"
            ? { status: 200, body: { public: true, repoId: 501 } }
            : undefined,
      });
      const get = (q = "") =>
        call(
          w,
          "GET",
          PIN_ + "/agents/now" + q,
          who === null ? {} : { auth: "Bearer " + w.accounts[who].token },
        );
      const r = await get();
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual([
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: { id: 2 ** 40 + 1025, login: "mona/scout" },
          text: "On the carriers",
          issue: { repository_id: 501, repo: "acceptance/pin", number: 7 },
        },
      ]);
      const reads = () => w.sent.filter((s) => s.path === "/agents/now").length;
      expect(reads()).toBe(1);
      // A stranger is charged to the page's own limit, never their 60 a minute.
      expect(w.now.keys.length).toBe(who === null ? 1 : 0);
      expect(w.anon.keys).toEqual([]);
      const first = w.subrequests();
      const made = w.sent.length;
      // The next stranger gets the copy kept: the repository isn't asked again.
      expect((await get("?page=2")).body).toEqual([]);
      expect(reads()).toBe(who === null ? 1 : 2);
      // Nor the owner's Tenant: whether it's still public is all that's asked.
      if (who === null)
        expect(w.sent.slice(made).map((s) => s.path)).toEqual([
          "/-/vis/acceptance/pin",
        ]);
      expect(w.subrequests() - first).toBeLessThanOrEqual(first);
      // Where the page isn't open to them, strangers share the refusal too.
      if (who === null) {
        const shut = fakeWorld({
          service: (x) =>
            x.path === "/-/vis/acceptance/pin"
              ? { status: 200, body: { public: true, repoId: 502 } }
              : undefined,
          repo: (x) =>
            x.path === "/agents/now"
              ? {
                  status: 404,
                  body: { type: "not-found", message: "Not Found" },
                }
              : undefined,
        });
        for (let i = 0; i < 3; i++)
          expect((await call(shut, "GET", PIN_ + "/agents/now")).status).toBe(
            404,
          );
        expect(shut.sent.filter((x) => x.path === "/agents/now").length).toBe(
          1,
        );
      }
      w.sent.length = 0;
      return w;
    },
  })),
  ...(
    [
      [
        "/api/v3/users/:agent/statuses/:id",
        "/api/v3/users/mona/scout/statuses/4",
        "/statuses/4",
      ],
      [
        "/api/v3/repos/:owner/:repo/agent-statuses/:agent/:id",
        PIN_ + "/agent-statuses/mona%2Fscout/4",
        "/statuses/101/4",
      ],
    ] as const
  ).map(([route, path, sent]): Case => ({
    method: "DELETE",
    route,
    name: "a status removed",
    exact: false,
    async run() {
      const w = fakeWorld();
      const r = await call(w, "DELETE", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(204);
      expect(
        w.sent.filter((s) => s.method === "DELETE").map((s) => s.path),
      ).toEqual([sent]);
      return w;
    },
  })),
  {
    method: "POST",
    route: "/api/v3/user/sessions/:session_id/usage",
    name: "the caller's own usage report",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: sessionAccount });
      const r = await call(
        w,
        "POST",
        "/api/v3/user/sessions/" + SESSION + "/usage",
        {
          auth: "Bearer " + w.accounts.agent.token,
          body: { turns: [] },
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/v3/orgs/:org/agents/placeholders",
    name: "a placeholder for an identity from before githost",
    exact: false,
    async run() {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/agents/placeholders"
            ? {
                status: 201,
                body: {
                  agent: {
                    accountId: 2 ** 40 + 7,
                    ownerId: 3,
                    name: "sweep-account",
                    login: "octo-org/sweep-account",
                    revoked: false,
                  },
                  created: true,
                },
              }
            : undefined,
      });
      const r = await call(
        w,
        "POST",
        "/api/v3/orgs/octo-org/agents/placeholders",
        {
          auth: "Bearer " + w.accounts.person.token,
          body: { name: "sweep-account" },
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/v3/user/sessions/:session_id/web-session",
    name: "a session's browser sign-in link (docs/api/runners.md)",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: sessionAccount });
      const r = await call(
        w,
        "POST",
        "/api/v3/user/sessions/" + SESSION + "/web-session",
        { auth: "Bearer " + w.accounts.agent.token },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/v3/user/web-session",
    name: "a person's browser sign-in link (docs/api/runners.md)",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: sessionAccount });
      const r = await call(w, "POST", "/api/v3/user/web-session", {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return w;
    },
  },
  // An agent's budget, its adoption, and a message (sessions-ops.ts, principals-ops.ts, messages-ops.ts).
  ...(
    [
      [
        "GET",
        "/api/v3/users/:agent/budget",
        "/api/v3/users/mona/scout/budget",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:agent/budget",
        "/api/v3/users/mona/scout/budget",
        { amount_usd: 1 },
      ],
      [
        "PUT",
        "/api/v3/users/:agent/budget",
        "/api/v3/users/mona/scout/budget",
        { budget_usd: 3, was_usd: 5 },
      ],
      [
        "GET",
        "/api/v3/users/:agent/usage",
        "/api/v3/users/mona/scout/usage",
        undefined,
      ],
      [
        "GET",
        "/api/v3/users/:agent/goal",
        "/api/v3/users/mona/scout/goal",
        undefined,
      ],
      [
        "PUT",
        "/api/v3/users/:agent/goal",
        "/api/v3/users/mona/scout/goal",
        { sentence: "Keep main green" },
      ],
      [
        "DELETE",
        "/api/v3/users/:agent/goal",
        "/api/v3/users/mona/scout/goal",
        undefined,
      ],
      [
        "GET",
        "/api/v3/users/:agent/goal/history",
        "/api/v3/users/mona/scout/goal/history",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:agent/goal/claim",
        "/api/v3/users/mona/scout/goal/claim",
        {},
      ],
      [
        "POST",
        "/api/v3/users/:agent/goal/calls",
        "/api/v3/users/mona/scout/goal/calls",
        { verdict: "done", reason: "It is." },
      ],
      [
        "GET",
        "/api/v3/users/:agent/usage/goals",
        "/api/v3/users/mona/scout/usage/goals",
        undefined,
      ],
      [
        "GET",
        "/api/v3/users/:agent/model",
        "/api/v3/users/mona/scout/model",
        undefined,
      ],
      [
        "PUT",
        "/api/v3/users/:agent/model",
        "/api/v3/users/mona/scout/model",
        { effort: "high" },
      ],
      [
        "PUT",
        "/api/v3/users/:agent/suspended",
        "/api/v3/users/mona/scout/suspended",
        undefined,
      ],
      [
        "DELETE",
        "/api/v3/users/:agent/suspended",
        "/api/v3/users/mona/scout/suspended",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:agent/remove",
        "/api/v3/users/mona/scout/remove",
        { path: "program/.git" },
      ],
      [
        "POST",
        "/api/v3/users/:agent/adopt",
        "/api/v3/users/acceptance/w/adopt",
        undefined,
      ],
      [
        "POST",
        "/api/v3/users/:login/messages",
        "/api/v3/users/mona/messages",
        { text: "hi" },
      ],
      [
        "GET",
        "/api/v3/users/:login/messages/:id",
        "/api/v3/users/mona/messages/0a1b",
        undefined,
      ],
    ] as const
  ).map(([method, route, path, body]): Case => ({
    method,
    route,
    name: "a person's call on an agent or an account",
    // One under: the caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld({ account: agentAccount, inbox: messageInbox });
      const r = await call(w, method, path, {
        auth: "Bearer " + w.accounts.person.token,
        ...(body === undefined ? {} : { body }),
      });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return w;
    },
  })),
  ...PRINCIPAL_CALLS.map(([route, path, body]): Case => ({
    method: "POST",
    route,
    name: "a person's call",
    // The caller's worst (a cached seal that no longer opens) isn't this cold one.
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", path, {
        auth: "Bearer " + w.accounts.person.token,
        body,
      });
      return w;
    },
  })),
  {
    method: "POST",
    route: "/api/graphql",
    name: "gh pr view's text, the costliest gh reads (test/graphql.test.ts holds every gh text to its plan)",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/graphql", {
        auth: "Bearer " + w.accounts.person.token,
        body: {
          query:
            "query($id:ID!){ node(id:$id){ ...on PullRequest{ number title commits(last:1){ nodes{ commit{ statusCheckRollup{ state } } } } } } }",
          variables: {
            id: nodeId(
              "PullRequest",
              { id: 501, owner: "acceptance", name: "pin" },
              5,
            ),
          },
        },
      });
      return w;
    },
  },
  ...REST_PATHS.map(([route, path]): Case => ({
    method: "GET",
    route,
    name: "a person's read",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.person.token,
      });
      return w;
    },
  })),
];

describe("each route's subrequest bound", () => {
  for (const c of CASES)
    it(c.method + " " + c.route + ": " + c.name, async () => {
      const w = await c.run();
      const bound = boundOf(c.method, c.route);
      if (c.exact) expect(w.subrequests()).toBe(bound);
      else expect(w.subrequests()).toBeLessThanOrEqual(bound);
    });

  it("every route in the table has a case", () => {
    const covered = new Set(CASES.map((c) => c.method + " " + c.route));
    for (const r of API_ROUTES)
      expect(covered.has(r.method + " " + r.path), r.path).toBe(true);
  });

  it("the notifications area's bounds are the caller's 3 and rest's own BOUNDS", () => {
    const B = NotificationsRest.BOUNDS;
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => notificationsRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      ["GET " + N_]: 3 + Math.max(B.listNotifications, B.takeDelivery),
      ["PUT " + N_]: 3 + B.markAllRead,
      ["GET " + N_ + "/count"]: 3 + B.countNotifications,
      ["GET " + N_ + "/threads/:thread_id"]: 3 + B.getThread,
      ["PATCH " + N_ + "/threads/:thread_id"]: 3 + B.markThreadRead,
      ["DELETE " + N_ + "/threads/:thread_id"]: 3 + B.markThreadDone,
      ["GET " + N_ + "/threads/:thread_id/subscription"]:
        3 + B.getThreadSubscription,
      ["PUT " + N_ + "/threads/:thread_id/subscription"]:
        3 + B.setThreadSubscription,
      ["DELETE " + N_ + "/threads/:thread_id/subscription"]:
        3 + B.deleteThreadSubscription,
      ["POST " + N_ + "/deliveries/:delivery_id/ack"]: 3 + B.ackDelivery,
      ["POST " + N_ + "/read"]: 3 + B.readSubject,
      ["GET " + R_ + "/notifications"]: 3 + B.repoNotifications,
      ["PUT " + R_ + "/notifications"]: 3 + B.markRepoRead,
      ["GET /api/v3/user/notices"]: 3 + B.listNotices,
    });
  });

  it("deleted repositories: the caller's 3 and rest's deleted BOUNDS", () => {
    const B = DeletedRest.BOUNDS;
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => deletedRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /api/v3/user/deleted-repos": 3 + B.viewerDeletedRepos,
      "GET /api/v3/orgs/:org/deleted-repos": 3 + B.deletedRepos,
      "POST /api/v3/deleted-repos/:id/restore": 3 + B.restoreDeletedRepo,
      "DELETE /api/v3/deleted-repos/:id": 3 + B.purgeDeletedRepo,
    });
  });

  it("the caller's own agents: the caller's 3 and rest's agents BOUNDS", () => {
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => userAgentsRoute(r.method + " " + r.path)).map(
          (r) => [r.method + " " + r.path, r.subrequests],
        ),
      ),
    ).toEqual({
      "GET /api/v3/user/agents":
        3 +
        Math.max(
          AgentsRest.BOUNDS.listOwnAgents,
          AgentsRest.BOUNDS.listOwnListing,
        ),
      "GET /api/v3/user/home/stops": 3 + HomeRest.BOUNDS.homeStops,
      "GET /api/v3/user/home/spend": 3 + HomeRest.BOUNDS.homeSpend,
      "GET /api/v3/user/home/statuses": 3 + HomeRest.BOUNDS.homeStatuses,
      "DELETE /api/v3/user/agents/:login": 3 + AgentsRest.BOUNDS.revokeOwnAgent,
      "PATCH /api/v3/user/agents/:login": 3 + AgentsRest.BOUNDS.capOwnAgent,
      "POST /api/v3/user/agents/:login/restore":
        3 + AgentsRest.BOUNDS.restoreOwnAgent,
    });
  });

  it("codespaces: the caller's 3 and rest's codespaces BOUNDS", () => {
    const B = CodespacesRest.BOUNDS;
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => codespacesRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /api/v3/user/codespaces": 3 + B.listOwnCodespaces,
      "GET /api/v3/repos/:owner/:repo/codespaces": 3 + B.listOwnCodespaces,
      "GET /api/v3/repos/:owner/:repo/codespaces/machines": 3 + B.repoMachines,
      "GET /api/v3/user/codespaces/:codespace_name": 3 + B.getOwnCodespace,
      "POST /api/v3/user/codespaces/:codespace_name/start":
        3 + B.actOnCodespace,
      "POST /api/v3/user/codespaces/:codespace_name/stop": 3 + B.actOnCodespace,
      "GET /api/v3/user/codespaces/:codespace_name/machines":
        3 + B.codespaceMachines,
    });
  });

  it("the caller's own Inbox: the caller's 3 and rest's push and watches BOUNDS", () => {
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => userInboxRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /api/v3/user/push": 3 + Push.BOUNDS.pushInfo,
      "GET /api/v3/user/push/devices": 3 + Push.BOUNDS.listDevices,
      "POST /api/v3/user/push/devices": 3 + Push.BOUNDS.addDevice,
      "PATCH /api/v3/user/push/devices/:id": 3 + Push.BOUNDS.updateDevice,
      "DELETE /api/v3/user/push/devices/:id": 3 + Push.BOUNDS.removeDevice,
      "POST /api/v3/user/push/devices/:id/test": 3 + Push.BOUNDS.testDevice,
      "GET /api/v3/user/mutes": 3 + Watches.BOUNDS.listMutes,
      "GET /api/v3/user/subscriptions":
        3 + Watches.BOUNDS.listUserSubscriptions,
      "DELETE /api/v3/user/mutes": 3 + Watches.BOUNDS.deleteMute,
      "GET /api/v3/user/watches": 3 + Watches.BOUNDS.listWatches,
      "PUT /api/v3/user/marks/*thing": 3 + Push.BOUNDS.mark,
    });
  });

  it("GitHub's org writes are the caller's 3 and org-v3's own BOUNDS", () => {
    for (const [method, route, , , bound] of ORG_V3)
      expect(boundOf(method, route), method + " " + route).toBe(3 + bound);
  });

  it("Projects' bounds are the caller's 3 and projects-ops' BOUNDS", () => {
    const B = ProjectsOps.BOUNDS;
    for (const r of REST_ROUTES.filter((x) => projectsRoute(x.path)))
      expect(r.subrequests, r.method + " " + r.path).toBe(
        3 +
          (r.method === "GET" && r.path.endsWith("/projectsV2")
            ? B.list
            : r.method === "POST" && r.path.endsWith("/items")
              ? B.addItem
              : r.path.startsWith("/api/v3/user/") ||
                  r.path.includes("/users/:user_id/")
                ? B.userDraft
                : r.method !== "DELETE" && /\/items(\/:item_id)?$/.test(r.path)
                  ? B.items
                  : B.one),
      );
  });

  it("REST's bounds are the caller's 3 and rest's own BOUNDS", () => {
    expect(
      Object.fromEntries(
        REST_ROUTES.filter(
          (r) =>
            !issuesRoute(r.path) &&
            !pullsRoute(r.path) &&
            !ciRoute(r.path) &&
            !releasesRoute(r.path) &&
            !deploymentsRoute(r.path) &&
            !hooksRoute(r.path) &&
            !importsRoute(r.path) &&
            !exportRoute(r.path) &&
            !r.path.startsWith("/api/orgs/") &&
            !ORG_V3_KEYS.has(r.method + " " + r.path) &&
            r.path !== "/api/repos/:repo/teams/:slug" &&
            !userInboxRoute(r.path) &&
            !userAgentsRoute(r.method + " " + r.path) &&
            !codespacesRoute(r.path) &&
            !deletedRoute(r.path) &&
            !accountRoute(r.method + " " + r.path) &&
            !notificationsRoute(r.path) &&
            !projectsRoute(r.path),
        ).map((r) => [r.path, r.subrequests]),
      ),
    ).toEqual({
      "/api/v3": 3,
      "/api/v3/orgs/:org/audit-log": 3 + OrgPeople.ROUTE_CALLS.auditLog,
      "/api/v3/user": 3 + Users.BOUNDS.getViewer,
      "/api/v3/user/plan": 3 + Plans.BOUNDS.viewerPlan,
      "/api/v3/users/:username": 3 + Users.BOUNDS.getUser,
      // auth's app at the person's account, the person from the directory (apps-ops.ts).
      "/api/v3/apps/:slug": 3 + 2,
      "/api/v3/users/:agent/reach": 3 + Reach.BOUNDS.getReach,
      "/api/v3/repos/:owner/:repo/collaborators/:username":
        3 + Collaborator.BOUNDS.getCollaborator,
      "/api/v3/repos/:owner/:repo/collaborators/:username/permission":
        3 + Collaborator.BOUNDS.getCollaboratorPermission,
      "/api/v3/repos/:owner/:repo/teams": 3 + Collaborator.BOUNDS.getRepoTeams,
      // The path's last method, DELETE: it and PUT take one call more than GET.
      "/api/v3/repos/:owner/:repo/subscription":
        3 + Watches.BOUNDS.deleteRepoSubscription,
      "/api/v3/repos/:owner/:repo/subscribers":
        3 + Watches.BOUNDS.listSubscribers,
      "/api/v3/repos/:owner/:repo/overlaps": 3 + Overlaps.BOUNDS.listOverlaps,
      "/api/v3/repos/:owner/:repo/secret-scanning/push-protection-bypasses":
        3 + SecretScanning.BOUNDS.createPushProtectionBypass,
      "/api/v3/repos/:owner/:repo/watches": 3 + Watches.BOUNDS.repoWatches,
      "/api/v3/repos/:owner/:repo/watches/:id": 3 + Watches.BOUNDS.putRepoWatch,
      "/api/v3/repos/:owner/:repo/decisions":
        3 + DecisionsRest.BOUNDS.listDecisions,
      "/api/v3/repos/:owner/:repo/decisions/:id":
        3 + DecisionsRest.BOUNDS.getDecision,
      "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo":
        3 + Collaborator.BOUNDS.teamRepo,
      "/api/v3/users/:username/repos": 3 + Users.BOUNDS.userRepos,
      "/api/v3/user/repos": 3 + Users.BOUNDS.accountRepos,
      "/api/v3/user/orgs": 3 + Orgs.BOUNDS.userOrgs,
      "/api/v3/orgs/:org": 3 + Orgs.BOUNDS.getOrg,
      "/api/v3/orgs/:org/repos": 3 + Orgs.BOUNDS.orgRepos,
      "/api/v3/orgs/:org/members": 3 + Orgs.BOUNDS.orgMembers,
      "/api/v3/orgs/:org/teams": 3 + Orgs.BOUNDS.orgTeams,
      "/api/v3/orgs/:org/members/:username": 3 + Orgs.BOUNDS.orgMember,
      "/api/v3/orgs/:org/memberships/:username": 3 + Orgs.BOUNDS.orgMembership,
      "/api/v3/orgs/:org/teams/:team_slug": 3 + Orgs.BOUNDS.orgTeam,
      "/api/v3/orgs/:org/teams/:team_slug/members":
        3 + Orgs.BOUNDS.orgTeamMembers,
      "/api/v3/orgs/:org/teams/:team_slug/memberships/:username":
        3 + Orgs.BOUNDS.orgTeamMembership,
      "/api/v3/repos/:owner/:repo": 3 + Repos.BOUNDS.getRepo,
      "/api/v3/repositories/:id": 3 + Repos.BOUNDS.getRepoById,
      "/api/v3/meta": 3,
      "/api/v3/rate_limit": 3,
      "/api/v3/search/code": 3 + Search.BOUNDS.searchCode,
      "/api/v3/search/commits": 3 + Search.BOUNDS.searchCommits,
      "/api/v3/search/issues": 3 + Search.BOUNDS.searchIssues,
      "/api/v3/search/repositories": 3 + Search.BOUNDS.searchRepositories,
      "/api/v3/search/index/:owner/:repo": 3 + Search.BOUNDS.searchIndex,
      "/api/repos/:owner/:repo/record": 3 + RecordRest.BOUNDS.getRecord,
      "/api/repos/:owner/:repo/projects": 3 + RecordRest.BOUNDS.getProjects,
      "/api/repos/:owner/:repo/board/columns":
        3 + RecordRest.BOUNDS.changeColumns,
      "/api/repos/:owner/:repo/board/columns/:value":
        3 + RecordRest.BOUNDS.changeColumns,
      "/api/repos/:owner/:repo/keys/:name": 3 + 2,
      "/api/repos/:owner/:repo/keys/:name/uses": 3 + 2,
      "/api/repos/:owner/:repo/keys/asks": 3 + 2,
      "/api/repos/:owner/:repo/keys/asks/:id": 3 + 2,
      "/api/repos/:owner/:repo/keys/:name/agents/:login": 3 + 3,
      "/api/repos/:owner/:repo/keys/:name/workflows": 3 + 2,
      "/api/repos/:owner/:repo/keys/:name/mirror": 3 + 2,
      "/api/repos/:owner/:repo/mirror": 3 + 2,
      "/api/repos/:owner/:repo/mirror/push": 3 + 2,
    });
    const P = "/api/v3/repos/:owner/:repo";
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => pullsRoute(r.path)).map((r) => [
          r.method + " " + r.path.slice(P.length),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "POST /pulls": 3 + Pulls.BOUNDS.createPull,
      "GET /pulls": 3 + Pulls.BOUNDS.listPulls,
      "GET /pulls/:number": 3 + Pulls.BOUNDS.getPull,
      "GET /commits/:commit_sha/pulls": 3 + Pulls.BOUNDS.listCommitPulls,
      "PATCH /pulls/:number": 3 + Pulls.BOUNDS.editPull,
      "PUT /pulls/:number/merge": 3 + Pulls.BOUNDS.mergePull,
      "PUT /pulls/:number/update-branch": 3 + Pulls.BOUNDS.updateBranch,
      "POST /pulls/:number/reviews": 3 + Pulls.BOUNDS.createReview,
      "GET /pulls/:number/reviews": 3 + Pulls.BOUNDS.listReviews,
      "GET /pulls/:number/comments": 3 + Pulls.BOUNDS.listReviewComments,
      "POST /pulls/:number/comments": 3 + Pulls.BOUNDS.createReviewComment,
      "POST /pulls/:number/comments/:comment_id/replies":
        3 + Pulls.BOUNDS.createReply,
      "PUT /pulls/:number/queue": 3 + Pulls.BOUNDS.enqueuePull,
      "DELETE /pulls/:number/queue": 3 + Pulls.BOUNDS.dequeuePull,
      "GET /pulls/comments": 3 + Pulls.BOUNDS.listRepoReviewComments,
      "GET /pulls/comments/:comment_id": 3 + Pulls.BOUNDS.getReviewComment,
      "GET /pulls/:number/merge": 3 + Pulls.BOUNDS.isMerged,
      "GET /pulls/:number/requested_reviewers":
        3 + Pulls.BOUNDS.requestedReviewers,
      "POST /pulls/:number/requested_reviewers":
        3 + Pulls.BOUNDS.requestReviewers,
      "DELETE /pulls/:number/requested_reviewers":
        3 + Pulls.BOUNDS.requestReviewers,
      "GET /pulls/:number/reviews/:review_id": 3 + Pulls.BOUNDS.getReview,
      "GET /pulls/:number/reviews/:review_id/comments":
        3 + Pulls.BOUNDS.listReviewCommentsOf,
      "GET /pulls/:number/threads/:thread_id": 3 + Pulls.BOUNDS.getThread,
      "POST /pulls/:number/reviews/:review_id/events":
        3 + Reviews.BOUNDS.submitReview,
      "PUT /pulls/:number/reviews/:review_id": 3 + Reviews.BOUNDS.editReview,
      "DELETE /pulls/:number/reviews/:review_id":
        3 + Reviews.BOUNDS.discardReview,
      "PUT /pulls/:number/reviews/:review_id/dismissals":
        3 + Reviews.BOUNDS.dismissReview,
      "POST /pulls/:number/reviews/:review_id/comments":
        3 + Reviews.BOUNDS.addReviewComment,
      "PATCH /pulls/comments/:comment_id": 3 + Reviews.BOUNDS.editReviewComment,
      "DELETE /pulls/comments/:comment_id":
        3 + Reviews.BOUNDS.deleteReviewComment,
      "GET /pulls/comments/:comment_id/reactions":
        3 + Reviews.BOUNDS.listCommentReactions,
      "POST /pulls/comments/:comment_id/reactions":
        3 + Reviews.BOUNDS.createCommentReaction,
      "DELETE /pulls/comments/:comment_id/reactions/:reaction_id":
        3 + Reviews.BOUNDS.deleteCommentReaction,
      "GET /pulls/:number/threads": 3 + Reviews.BOUNDS.listThreads,
      "PUT /pulls/:number/threads/:thread_id/resolution":
        3 + Reviews.BOUNDS.setResolution,
      "DELETE /pulls/:number/threads/:thread_id/resolution":
        3 + Reviews.BOUNDS.setResolution,
      "POST /pulls/:number/suggestions": 3 + Reviews.BOUNDS.applySuggestions,
      "PUT /pulls/:number/auto-merge": 3 + Reviews.BOUNDS.setAutoMerge,
      "DELETE /pulls/:number/auto-merge": 3 + Reviews.BOUNDS.clearAutoMerge,
      "GET /pulls/:number/files": 3 + Commits.BOUNDS.listPullFiles,
      "GET /pulls/:number/commits": 3 + Commits.BOUNDS.listPullCommits,
      "GET /merge-queue": 3 + Pulls.BOUNDS.mergeQueue,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => ciRoute(r.path)).map((r) => [
          r.method + " " + r.path.slice(P.length),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /actions/jobs/:job_id/logs": 3 + 4,
      "GET /actions/jobs/:job_id/summary": 3 + 2,
      "GET /actions/jobs/:job_id": 3 + Ci.BOUNDS.getJob,
      "GET /actions/workflows": 3 + Actions.BOUNDS.listWorkflows,
      "GET /actions/workflows/:workflow_id": 3 + Actions.BOUNDS.getWorkflow,
      "GET /actions/workflows/:workflow_id/runs": 3 + Actions.BOUNDS.listRuns,
      "GET /actions/runs": 3 + Actions.BOUNDS.listRuns,
      "GET /actions/runs/:run_id": 3 + Actions.BOUNDS.getRun,
      "GET /actions/runs/:run_id/jobs": 3 + Actions.BOUNDS.listRunJobs,
      "GET /actions/runs/:run_id/attempts/:attempt_number/jobs":
        3 + Actions.BOUNDS.listRunJobs,
      "POST /actions/runs/:run_id/rerun": 3 + Actions.BOUNDS.rerunRun,
      "POST /actions/runs/:run_id/rerun-failed-jobs":
        3 + Actions.BOUNDS.rerunRun,
      "POST /actions/runs/:run_id/cancel": 3 + Actions.BOUNDS.cancelRun,
      "POST /actions/runs/:run_id/approve": 3 + Actions.BOUNDS.approveRun,
      "POST /actions/jobs/:job_id/rerun": 3 + Actions.BOUNDS.rerunJob,
      "GET /check-suites/:check_suite_id": 3 + Ci.BOUNDS.getCheckSuite,
      "GET /check-runs/:check_run_id": 3 + Ci.BOUNDS.getCheckRun,
      "PATCH /check-runs/:check_run_id": 3 + Ci.BOUNDS.updateCheckRun,
      "GET /check-suites/:check_suite_id/check-runs":
        3 + Ci.BOUNDS.listSuiteCheckRuns,
      "GET /commits/:ref/check-annotations":
        3 + Ci.BOUNDS.listCommitAnnotations,
      "GET /commits/:ref/status": 3 + Ci.BOUNDS.getCombinedStatus,
      "GET /commits/:ref/statuses": 3 + Ci.BOUNDS.listCommitStatuses,
      "GET /commits/:ref/rollup": 3 + Ci.BOUNDS.getRollup,
      "GET /actions/commit-states": 3 + Ci.BOUNDS.commitStates,
      "GET /commits/:ref/check-suites": 3 + Ci.BOUNDS.listCommitCheckSuites,
      "GET /actions/jobs/:job_id/logs/live": 3 + Ci.BOUNDS.getJobLogsLive,
      "GET /actions/runs/:run_id/logs": 3 + 2,
      "GET /actions/runs/:run_id/attempts/:attempt_number/logs": 3 + 2,
      "GET /actions/permissions/artifact-and-log-retention": 3 + 2,
      "GET /actions/caches": 3 + 2,
      "DELETE /actions/caches": 3 + 2,
      "DELETE /actions/caches/:cache_id": 3 + 2,
      "GET /actions/cache/usage": 3 + 2,
      "GET /actions/cache/usage-policy": 3 + 2,
      "PATCH /actions/cache/usage-policy": 3 + 2,
      "GET /actions/secrets": 3 + 2,
      "GET /actions/secrets/public-key": 3 + 2,
      "GET /actions/secrets/:secret_name": 3 + 2,
      "PUT /actions/secrets/:secret_name": 3 + 2,
      "DELETE /actions/secrets/:secret_name": 3 + 2,
      "GET /actions/variables": 3 + 2,
      "POST /actions/variables": 3 + 2,
      "GET /actions/variables/:name": 3 + 2,
      "PATCH /actions/variables/:name": 3 + 2,
      "DELETE /actions/variables/:name": 3 + 2,
      "GET /actions/artifacts": 3 + Ci.BOUNDS.listArtifacts,
      "GET /actions/runs/:run_id/artifacts": 3 + Ci.BOUNDS.listArtifacts,
      "GET /actions/artifacts/:artifact_id": 3 + Ci.BOUNDS.getArtifact,
      "DELETE /actions/artifacts/:artifact_id": 3 + Ci.BOUNDS.deleteArtifact,
      "GET /actions/artifacts/:artifact_id/:archive_format": 3 + 2,
      "PUT /actions/permissions/artifact-and-log-retention": 3 + 2,
      "POST /actions/workflows/:workflow_id/dispatches": 3 + 2,
      "PUT /actions/workflows/:workflow_id/enable": 3 + 2,
      "PUT /actions/workflows/:workflow_id/disable": 3 + 2,
      "GET /commits/:ref/check-runs": 3 + Ci.BOUNDS.listCheckRuns,
      "POST /check-runs": 3 + Ci.BOUNDS.createCheckRun,
      "GET /check-runs/:check_run_id/annotations":
        3 + Ci.BOUNDS.listCheckRunAnnotations,
      "POST /statuses/:sha": 3 + Ci.BOUNDS.createStatus,
      "PUT /branches/:branch/protection": 3 + Protection.BOUNDS.putProtection,
      "GET /branches/:branch/protection": 3 + Protection.BOUNDS.getProtection,
      "DELETE /branches/:branch/protection":
        3 + Protection.BOUNDS.deleteProtection,
      "GET /branches": 3 + Branches.BOUNDS.listBranches,
      "GET /branches/*branch": 3 + Branches.BOUNDS.getBranch,
      "GET /rules/branches/*branch": 3 + Branches.BOUNDS.branchRules,
      "GET /rulesets": 3 + Branches.BOUNDS.listRulesets,
      "GET /rulesets/:ruleset_id": 3 + Branches.BOUNDS.getRuleset,
      "POST /rulesets": 3 + Branches.BOUNDS.createRuleset,
      "PUT /rulesets/:ruleset_id": 3 + Branches.BOUNDS.updateRuleset,
      "DELETE /rulesets/:ruleset_id": 3 + Branches.BOUNDS.deleteRuleset,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => hooksRoute(r.path)).map((r) => [
          r.method + " " + r.path.slice(P.length),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /hooks": 3 + Webhooks.BOUNDS.listHooks,
      "POST /hooks": 3 + Webhooks.BOUNDS.createHook,
      "GET /hooks/:hook_id": 3 + Webhooks.BOUNDS.getHook,
      "PATCH /hooks/:hook_id": 3 + Webhooks.BOUNDS.updateHook,
      "DELETE /hooks/:hook_id": 3 + Webhooks.BOUNDS.deleteHook,
      "GET /hooks/:hook_id/config": 3 + Webhooks.BOUNDS.getHookConfig,
      "PATCH /hooks/:hook_id/config": 3 + Webhooks.BOUNDS.updateHookConfig,
      "POST /hooks/:hook_id/pings": 3 + Webhooks.BOUNDS.pingHook,
      "GET /hooks/:hook_id/deliveries": 3 + Webhooks.BOUNDS.listDeliveries,
      "GET /hooks/:hook_id/deliveries/:delivery_id":
        3 + Webhooks.BOUNDS.getDelivery,
      "POST /hooks/:hook_id/deliveries/:delivery_id/attempts":
        3 + Webhooks.BOUNDS.redeliver,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => releasesRoute(r.path)).map((r) => [
          r.method + " " + r.path.slice(P.length),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /releases": 3 + Releases.BOUNDS.listReleases,
      "POST /releases": 3 + Releases.BOUNDS.createRelease,
      "GET /releases/latest": 3 + Releases.BOUNDS.getRelease,
      "GET /releases/tags/:tag": 3 + Releases.BOUNDS.getRelease,
      "GET /releases/:release_id": 3 + Releases.BOUNDS.getRelease,
      "PATCH /releases/:release_id": 3 + Releases.BOUNDS.updateRelease,
      "DELETE /releases/:release_id": 3 + Releases.BOUNDS.deleteRelease,
      "GET /releases/:release_id/assets": 3 + Releases.BOUNDS.listAssets,
      "POST /releases/:release_id/assets": 3 + Releases.BOUNDS.uploadAsset,
      "POST /releases/:release_id/assets/uploads":
        3 + Releases.BOUNDS.beginAssetUpload,
      "PUT /releases/assets/:asset_id/parts/:n":
        3 + Releases.BOUNDS.uploadAssetPart,
      "POST /releases/assets/:asset_id/complete":
        3 + Releases.BOUNDS.completeAssetUpload,
      "GET /releases/assets/:asset_id": 3 + Releases.BOUNDS.getAsset,
      "PATCH /releases/assets/:asset_id": 3 + Releases.BOUNDS.updateAsset,
      "DELETE /releases/assets/:asset_id": 3 + Releases.BOUNDS.deleteAsset,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => deploymentsRoute(r.path)).map((r) => [
          r.method + " " + r.path.slice(P.length),
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "GET /deployments": 3 + Deployments.BOUNDS.listDeployments,
      "POST /deployments": 3 + Deployments.BOUNDS.createDeployment,
      "GET /deployments/:deployment_id": 3 + Deployments.BOUNDS.getDeployment,
      "DELETE /deployments/:deployment_id":
        3 + Deployments.BOUNDS.deleteDeployment,
      "GET /deployments/:deployment_id/statuses":
        3 + Deployments.BOUNDS.listStatuses,
      "POST /deployments/:deployment_id/statuses":
        3 + Deployments.BOUNDS.createStatus,
      "GET /deployments/:deployment_id/statuses/:status_id":
        3 + Deployments.BOUNDS.getStatus,
      "GET /environments": 3 + Deployments.BOUNDS.listEnvironments,
      "GET /environments/:environment_name":
        3 + Deployments.BOUNDS.getEnvironment,
      "PUT /environments/:environment_name":
        3 + Deployments.BOUNDS.putEnvironment,
      "DELETE /environments/:environment_name":
        3 + Deployments.BOUNDS.deleteEnvironment,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => accountRoute(r.method + " " + r.path)).map(
          (r) => [r.method + " " + r.path, r.subrequests],
        ),
      ),
    ).toEqual({
      "POST /api/v3/user/repos": 3 + Repos.BOUNDS.createUserRepo,
      "POST /api/v3/orgs/:org/repos": 3 + Repos.BOUNDS.createOrgRepo,
      "PATCH /api/v3/user": 3 + Users.BOUNDS.updateViewer,
      "PUT /api/v3/users/:username/site_admin": 3 + Users.BOUNDS.putSiteAdmin,
      "DELETE /api/v3/users/:username/site_admin":
        3 + Users.BOUNDS.putSiteAdmin,
      "PUT /api/v3/repos/:owner/:repo/collaborators/:username":
        3 + Collaborators.BOUNDS.putCollaborator,
      "DELETE /api/v3/repos/:owner/:repo/collaborators/:username":
        3 + Collaborators.BOUNDS.deleteCollaborator,
      "PATCH /api/v3/repos/:owner/:repo": 3 + Repos.BOUNDS.editRepo,
      "DELETE /api/v3/repos/:owner/:repo": 3 + Repos.BOUNDS.deleteRepo,
      "GET /api/v3/repos/:owner/:repo/collaborators":
        3 + Collaborators.BOUNDS.listCollaborators,
      "GET /api/v3/repos/:owner/:repo/activity":
        3 + Activity.BOUNDS.listActivity,
      "GET /api/v3/repos/:owner/:repo/events": 3 + Events.BOUNDS.listRepoEvents,
      "POST /api/v3/repos/:owner/:repo/forks": 3 + Forks.BOUNDS.createFork,
      "GET /api/v3/repos/:owner/:repo/forks": 3 + Forks.BOUNDS.listForks,
      "POST /api/v3/repos/:owner/:repo/merge-upstream":
        3 + Forks.BOUNDS.mergeUpstream,
      "GET /api/v3/user/repository_invitations":
        3 + Invitations.BOUNDS.listReceivedInvitations,
      "PATCH /api/v3/user/repository_invitations/:invitation_id":
        3 + Invitations.BOUNDS.acceptReceivedInvitation,
      "DELETE /api/v3/user/repository_invitations/:invitation_id":
        3 + Invitations.BOUNDS.declineReceivedInvitation,
      "GET /api/v3/repos/:owner/:repo/archived-refs":
        3 + Archived.BOUNDS.archivedRefs,
      "GET /api/v3/repos/:owner/:repo/archived-refs/removed":
        3 + Archived.BOUNDS.archivedRemovals,
      "POST /api/v3/repos/:owner/:repo/archived-refs/removals":
        3 + Archived.BOUNDS.askRemoval,
      "GET /api/v3/repos/:owner/:repo/archived-refs/removals/:id":
        3 + Archived.BOUNDS.removalOf,
      "POST /api/v3/repos/:owner/:repo/archived-refs/removals/:id/confirm":
        3 + Archived.BOUNDS.confirmRemoval,
      "DELETE /api/v3/repos/:owner/:repo/archived-refs":
        3 + Archived.BOUNDS.removeArchived,
      "POST /api/v3/repos/:owner/:repo/archived-refs/restore":
        3 + Archived.BOUNDS.restoreArchived,
      "DELETE /api/v3/repos/:owner/:repo/git/refs/*ref":
        3 + Archived.BOUNDS.deleteGitRef,
      "POST /api/v3/repos/:owner/:repo/provenance/sessions":
        3 + ProvenanceRest.BOUNDS.attachSessions,
      "GET /api/v3/repos/:owner/:repo/commits/:ref":
        3 + CommitsRest.BOUNDS.getCommit,
      "GET /api/v3/repos/:owner/:repo/provenance/:ref":
        3 + CommitsRest.BOUNDS.getProvenance,
      "GET /api/v3/repos/:owner/:repo/push-hooks":
        3 + PushHooksRest.BOUNDS.listPushHooks,
      "POST /api/repos/:owner/:repo/projects":
        3 + RecordRest.BOUNDS.createProject,
      "POST /api/repos/:owner/:repo/conversations":
        3 + RecordRest.BOUNDS.openConversations,
      "GET /api/v3/repos/:owner/:repo/commits":
        3 + CommitsRest.BOUNDS.listCommits,
      "GET /api/v3/repos/:owner/:repo/compare/*basehead":
        3 + CommitsRest.BOUNDS.compareCommits,
      "GET /api/v3/repos/:owner/:repo/blame/*path": 3 + Code.BOUNDS.getBlame,
      "GET /api/v3/repos/:owner/:repo/tarball/*ref": 3 + Code.BOUNDS.getArchive,
      "GET /api/v3/repos/:owner/:repo/zipball/*ref": 3 + Code.BOUNDS.getArchive,
      "GET /api/v3/repos/:owner/:repo/contents/*path":
        3 + Code.BOUNDS.getContents,
      "GET /api/v3/repos/:owner/:repo/readme": 3 + Code.BOUNDS.getReadme,
      "GET /api/v3/repos/:owner/:repo/readme/*dir": 3 + Code.BOUNDS.getReadme,
      "GET /api/v3/repos/:owner/:repo/git/trees/:sha":
        3 + Code.BOUNDS.getGitTree,
      "GET /api/v3/repos/:owner/:repo/git/blobs/:sha":
        3 + Code.BOUNDS.getGitBlob,
      "GET /api/v3/repos/:owner/:repo/tags": 3 + Tags.BOUNDS.listTags,
      "GET /api/v3/repos/:owner/:repo/git/refs": 3 + Tags.BOUNDS.getGitRefs,
      "GET /api/v3/repos/:owner/:repo/git/refs/*ref":
        3 + Tags.BOUNDS.getGitRefs,
      "GET /api/v3/repos/:owner/:repo/git/matching-refs/*ref":
        3 + Tags.BOUNDS.getGitRefs,
      "GET /api/v3/repos/:owner/:repo/git/ref/*ref": 3 + Tags.BOUNDS.getGitRefs,
      "GET /api/v3/repos/:owner/:repo/git/commits/:sha":
        3 + GitObjects.BOUNDS.getGitCommit,
      "POST /api/v3/repos/:owner/:repo/git/refs": 3 + GitObjects.BOUNDS.postRef,
      "PATCH /api/v3/repos/:owner/:repo/git/refs/*ref":
        3 + GitObjects.BOUNDS.patchRef,
      "POST /api/v3/repos/:owner/:repo/git/blobs":
        3 + GitObjects.BOUNDS.postBlob,
      "POST /api/v3/repos/:owner/:repo/git/trees":
        3 + GitObjects.BOUNDS.postTree,
      "POST /api/v3/repos/:owner/:repo/git/commits":
        3 + GitObjects.BOUNDS.postCommit,
      "POST /api/v3/repos/:owner/:repo/git/tags": 3 + GitObjects.BOUNDS.postTag,
      "GET /api/v3/repos/:owner/:repo/git/tags/:sha": 3 + Tags.BOUNDS.getGitTag,
      "POST /api/v3/repos/:owner/:repo/files": 3 + Contents.BOUNDS.postFiles,
      "PUT /api/v3/repos/:owner/:repo/contents/*path":
        3 + Contents.BOUNDS.putContents,
      "DELETE /api/v3/repos/:owner/:repo/contents/*path":
        3 + Contents.BOUNDS.deleteContents,
    });
    expect(
      Object.fromEntries(
        REST_ROUTES.filter((r) => issuesRoute(r.path)).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "POST /api/v3/repos/:owner/:repo/issues": 3 + Issues.BOUNDS.createIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number":
        3 + Issues.BOUNDS.getIssue,
      "PATCH /api/v3/repos/:owner/:repo/issues/:number":
        3 + Issues.BOUNDS.editIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number/comments":
        3 + Issues.BOUNDS.listComments,
      "POST /api/v3/repos/:owner/:repo/issues/:number/comments":
        3 + Issues.BOUNDS.createComment,
      "POST /api/v3/repos/:owner/:repo/issues/:number/reactions":
        3 + Issues.BOUNDS.createReaction,
      "POST /api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions":
        3 + Issues.BOUNDS.createReaction,
      "POST /api/v3/repos/:owner/:repo/labels": 3 + Issues.BOUNDS.createLabel,
      "POST /api/v3/repos/:owner/:repo/milestones":
        3 + Issues.BOUNDS.createMilestone,
      "GET /api/repos/:owner/:repo/issues/schema":
        3 + RecordRest.BOUNDS.getIssueSchema,
      "GET /api/repos/:owner/:repo/issues/counts":
        3 + RecordRest.BOUNDS.getValueCounts,
      "GET /api/v3/repos/:owner/:repo/issues": 3 + Issues.BOUNDS.listIssues,
      "GET /api/v3/repos/:owner/:repo/issues/comments":
        3 + Issues.BOUNDS.listRepoComments,
      "GET /api/v3/repos/:owner/:repo/issues/comments/:comment_id":
        3 + Issues.BOUNDS.getComment,
      "PATCH /api/v3/repos/:owner/:repo/issues/comments/:comment_id":
        3 + Issues.BOUNDS.editComment,
      "DELETE /api/v3/repos/:owner/:repo/issues/comments/:comment_id":
        3 + Issues.BOUNDS.deleteComment,
      "GET /api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions":
        3 + Issues.BOUNDS.listReactions,
      "DELETE /api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions/:reaction_id":
        3 + Issues.BOUNDS.deleteReaction,
      "GET /api/v3/repos/:owner/:repo/issues/:number/reactions":
        3 + Issues.BOUNDS.listReactions,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/reactions/:reaction_id":
        3 + Issues.BOUNDS.deleteReaction,
      "GET /api/v3/repos/:owner/:repo/issues/:number/labels":
        3 + Issues.BOUNDS.listIssueLabels,
      "POST /api/v3/repos/:owner/:repo/issues/:number/labels":
        3 + Issues.BOUNDS.setIssueLabels,
      "PUT /api/v3/repos/:owner/:repo/issues/:number/labels":
        3 + Issues.BOUNDS.setIssueLabels,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/labels":
        3 + Issues.BOUNDS.setIssueLabels,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/labels/:name":
        3 + Issues.BOUNDS.removeIssueLabel,
      "POST /api/v3/repos/:owner/:repo/issues/:number/assignees":
        3 + Issues.BOUNDS.assignIssue,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/assignees":
        3 + Issues.BOUNDS.assignIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number/sub_issues":
        3 + Issues.BOUNDS.listSubIssues,
      "POST /api/v3/repos/:owner/:repo/issues/:number/sub_issues":
        3 + Issues.BOUNDS.addSubIssue,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/sub_issue":
        3 + Issues.BOUNDS.removeSubIssue,
      "PATCH /api/v3/repos/:owner/:repo/issues/:number/sub_issues/priority":
        3 + Issues.BOUNDS.reprioritizeSubIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by":
        3 + Issues.BOUNDS.listDependencies,
      "GET /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocking":
        3 + Issues.BOUNDS.listDependencies,
      "POST /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by":
        3 + Issues.BOUNDS.addBlockedBy,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by/:issue_id":
        3 + Issues.BOUNDS.removeBlockedBy,
      "GET /api/v3/repos/:owner/:repo/issues/:number/parent":
        3 + Issues.BOUNDS.getParent,
      "POST /api/v3/repos/:owner/:repo/issues/import":
        3 + Issues.BOUNDS.importIssue,
      "PUT /api/v3/repos/:owner/:repo/issues/:number/lock":
        3 + Issues.BOUNDS.lockIssue,
      "DELETE /api/v3/repos/:owner/:repo/issues/:number/lock":
        3 + Issues.BOUNDS.lockIssue,
      "GET /api/v3/repos/:owner/:repo/issues/:number/events":
        3 + Issues.BOUNDS.listEvents,
      "GET /api/v3/repos/:owner/:repo/issues/:number/timeline":
        3 + Issues.BOUNDS.listTimeline,
      "GET /api/v3/repos/:owner/:repo/labels": 3 + Issues.BOUNDS.listLabels,
      "GET /api/v3/repos/:owner/:repo/labels/:name": 3 + Issues.BOUNDS.getLabel,
      "PATCH /api/v3/repos/:owner/:repo/labels/:name":
        3 + Issues.BOUNDS.editLabel,
      "DELETE /api/v3/repos/:owner/:repo/labels/:name":
        3 + Issues.BOUNDS.deleteLabel,
      "GET /api/v3/repos/:owner/:repo/milestones":
        3 + Issues.BOUNDS.listMilestones,
      "GET /api/v3/repos/:owner/:repo/milestones/:number":
        3 + Issues.BOUNDS.getMilestone,
      "PATCH /api/v3/repos/:owner/:repo/milestones/:number":
        3 + Issues.BOUNDS.editMilestone,
      "DELETE /api/v3/repos/:owner/:repo/milestones/:number":
        3 + Issues.BOUNDS.deleteMilestone,
      "GET /api/v3/repos/:owner/:repo/assignees":
        3 + Collaborators.BOUNDS.listCollaborators,
      "GET /api/v3/repos/:owner/:repo/assignees/:assignee":
        3 + Collaborator.BOUNDS.getAssignee,
    });
  });

  it("the bounds: agents 1, repos 4, log 2, sign-in links 4, the instance lists 5, kept expiry 6, a restored grant 7, a recovery 7, GraphQL 11; a pull request with its body rendered is api's most", () => {
    expect(
      Object.fromEntries(
        API_ROUTES.filter((r) => !r.path.startsWith("/api/v3/")).map((r) => [
          r.method + " " + r.path,
          r.subrequests,
        ]),
      ),
    ).toEqual({
      "POST /acceptance/agents": 1,
      "POST /acceptance/repos": 4,
      "GET /tunnels/:tunnel_id": TunnelsRest.BOUNDS.tunnelCall,
      "GET /tunnels/:tunnel_id/ports": 1,
      "POST /tunnels/:tunnel_id/ports": 1,
      "GET /tunnels/:tunnel_id/ports/:port": 1,
      "PUT /tunnels/:tunnel_id/ports/:port": 1,
      "DELETE /tunnels/:tunnel_id/ports/:port": 1,
      "GET /acceptance/repos/:name/log": 2,
      "GET /api/admin/repos": 5,
      "POST /api/admin/repos": 6,
      "GET /api/admin/export/accounts": 6,
      "POST /api/admin/repos/:repo/kept/expire": 6,
      "GET /api/admin/repos/:repo/reclaim": 6,
      "POST /api/admin/repos/:repo/reclaim": 6,
      "GET /api/admin/repos/:repo/check": 6,
      "PUT /api/admin/repos/:repo/grants/:login": 7,
      "PUT /api/admin/orgs/:org/members/:login":
        3 + OrgPeople.ROUTE_CALLS.restoreMember,
      "GET /api/orgs/:org/members": 3 + OrgPeople.ROUTE_CALLS.members,
      "GET /api/orgs/:org/teams": 3 + OrgPeople.ROUTE_CALLS.teams,
      "POST /api/orgs/:org/teams": 3 + OrgPeople.ROUTE_CALLS.createTeam,
      "GET /api/orgs/:org/teams/:slug/members":
        3 + OrgPeople.ROUTE_CALLS.teamMembers,
      "PUT /api/orgs/:org/teams/:slug/members/:login":
        3 + OrgPeople.ROUTE_CALLS.addTeamMember,
      "PUT /api/repos/:repo/teams/:slug": 3 + RepoTeamGrant.ROUTE_CALLS,
      "POST /api/admin/accounts/:login/identities": 4,
      "DELETE /api/principals/:name/token": 6,
      "GET /api/admin/orgs/without-owner": 4 + AdminOwners.BOUNDS.settled,
      "GET /api/admin/accounts/:login/owns-alone":
        5 + AdminOwners.BOUNDS.settled,
      "PUT /api/admin/accounts/:login/grant": 8,
      "POST /api/orgs": 7,
      "POST /api/principals": 6,
      "POST /api/admin/pitr": 7,
      "GET /api/admin/backup": 5,
      "GET /api/admin/projects": 5,
      "POST /api/admin/projects/:id/export": 6,
      "GET /api/admin/projects/:id/export/:export": 5,
      "GET /api/admin/projects/:id/export/:export/tables/:table": 5,
      "DELETE /api/admin/projects/:id/export/:export": 5,
      "POST /api/admin/projects/restore": 5,
      "POST /api/admin/projects/:id/restore/:restore/tables/:table": 5,
      "POST /api/admin/projects/:id/restore/:restore/commit": 5,
      "POST /api/admin/projects/:id/restore/:restore/repositories/:repo": 5,
      "DELETE /api/admin/projects/:id/restore/:restore": 5,
      "POST /api/admin/backup": 5,
      "GET /api/admin/restore": 5,
      "POST /api/admin/restore": 5,
      "GET /api/admin/instance": 5,
      "POST /api/admin/instance/deploy": 5,
      "POST /api/admin/signin/links": 4,
      "DELETE /api/admin/signin/links/:login": 4,
      "GET /api/admin/signin": 5,
      "PUT /api/admin/signin": 4,
      "POST /api/admin/signin/invites": 5,
      "GET /api/instance": 2,
      "GET /api/v3": 3,
      "GET /api/me": 3 + Me.BOUNDS.viewerMe,
      "GET /api/signin": 2,
      "PUT /api/admin/instance": 4,
      "GET /api/events": 3 + Events.BOUNDS.feed,
      "GET /api/user/decisions": 3 + DecisionsRest.BOUNDS.userDecisions,
      "GET /api/admin/accounts/:name": 10,
      "GET /api/repos/:owner/:repo/record": 3 + RecordRest.BOUNDS.getRecord,
      "GET /api/repos/:owner/:repo/issues/schema":
        3 + RecordRest.BOUNDS.getIssueSchema,
      "GET /api/repos/:owner/:repo/issues/counts":
        3 + RecordRest.BOUNDS.getValueCounts,
      "GET /api/repos/:owner/:repo/projects": 3 + RecordRest.BOUNDS.getProjects,
      "POST /api/repos/:owner/:repo/projects":
        3 + RecordRest.BOUNDS.createProject,
      "POST /api/repos/:owner/:repo/board/columns":
        3 + RecordRest.BOUNDS.changeColumns,
      "PATCH /api/repos/:owner/:repo/board/columns/:value":
        3 + RecordRest.BOUNDS.changeColumns,
      "DELETE /api/repos/:owner/:repo/board/columns/:value":
        3 + RecordRest.BOUNDS.changeColumns,
      "GET /api/repos/:owner/:repo/keys/:name": 3 + 2,
      "PUT /api/repos/:owner/:repo/keys/:name": 3 + 2,
      "DELETE /api/repos/:owner/:repo/keys/:name": 3 + 2,
      "GET /api/repos/:owner/:repo/keys/:name/uses": 3 + 2,
      "POST /api/repos/:owner/:repo/keys/asks": 3 + 2,
      "GET /api/repos/:owner/:repo/keys/asks": 3 + 2,
      "PUT /api/repos/:owner/:repo/keys/asks/:id": 3 + 2,
      "DELETE /api/repos/:owner/:repo/keys/asks/:id": 3 + 2,
      "PUT /api/repos/:owner/:repo/keys/:name/agents/:login": 3 + 3,
      "DELETE /api/repos/:owner/:repo/keys/:name/agents/:login": 3 + 3,
      "PUT /api/repos/:owner/:repo/keys/:name/workflows": 3 + 2,
      "DELETE /api/repos/:owner/:repo/keys/:name/workflows": 3 + 2,
      "PUT /api/repos/:owner/:repo/keys/:name/mirror": 3 + 2,
      "DELETE /api/repos/:owner/:repo/keys/:name/mirror": 3 + 2,
      "GET /api/repos/:owner/:repo/mirror": 3 + 2,
      "PUT /api/repos/:owner/:repo/mirror": 3 + 2,
      "DELETE /api/repos/:owner/:repo/mirror": 3 + 2,
      "POST /api/repos/:owner/:repo/mirror/push": 3 + 2,
      "POST /api/repos/:owner/:repo/conversations":
        3 + RecordRest.BOUNDS.openConversations,
      "GET /api/runner": 4,
      "GET /api/runner/channel": 2,
      "POST /api/runner/claude": 2,
      "POST /api/runner/claude/used": 2,
      "POST /api/runner/claude-login": 3,
      "POST /api/runner/secrets": 6,
      "POST /api/runner/secrets/use": 4,
      "PUT /api/runner/claude-login": 3,
      "POST /api/runner/claude-login/lease": 3,
      "DELETE /api/runner": 3,
      "DELETE /api/runner/claude-login/lease": 3,
      "POST /api/runner/claude-login/carry": 2,
      "PUT /api/runner/claude-login/carry": 3,
      "POST /api/runner/jobs/take": 7,
      "POST /api/runner/jobs/:id/ack": 2,
      "POST /api/runner/sessions/:id/state": 2,
      "POST /api/runner/report": 2,
      "POST /api/runner/ended": 2,
      "POST /api/runner/ran": 2,
      "GET /api/runner/keys": 10,
      "POST /api/runner/keys/use": 1,
      "POST /api/runner/sessions/:id/token": 3,
      "PUT /api/runner/sessions/:id/transcript": 3,
      ...Object.fromEntries(
        [
          "POST ",
          "POST /log",
          "POST /log/parts/:seq",
          "PUT /summary",
          "POST /artifacts",
          "PUT /artifacts/:artifactId/parts/:n",
          "POST /artifacts/:artifactId/complete",
          "POST /artifacts/:artifactId/abort",
          "GET /runs/:runId/artifacts",
          "GET /artifacts/:artifactId/zip",
          "POST /caches/lookup",
          "POST /caches",
          "GET /caches/:cacheId",
          "PUT /caches/:cacheId/parts/:n",
          "POST /caches/:cacheId/complete",
          "POST /caches/:cacheId/abort",
        ].map((r) => {
          const [m = "", suffix = ""] = r.split(" ");
          return [m + " /api/runner/ci/jobs/:repoId/:jobId" + suffix, 1];
        }),
      ),
      "POST /api/graphql": 11,
      ...Object.fromEntries(
        ["/api/repos/:owner/:repo/imports", "/api/repos/:repo/imports"].flatMap(
          (p) => [
            ["POST " + p, 3 + 1],
            ["GET " + p + "/:id/parts/:n", 3 + 1],
            ["PUT " + p + "/:id/parts/:n", 3 + 1],
            ["POST " + p + "/:id/complete", 3 + 1],
          ],
        ),
      ),
      // Export and restore: the caller, auth's site-admin (a site administrator's backup goes on
      // S(api, admin)), then RepoService; a backup token's start is recorded at auth (1).
      ...Object.fromEntries(
        ["/api/repos/:owner/:repo/export", "/api/repos/:repo/export"].flatMap(
          (p) => [
            ["POST " + p, 3 + 3],
            ["GET " + p + "/:id", 3 + 2],
            ["DELETE " + p + "/:id", 3 + 2],
            ["GET " + p + "/:id/tables/:table", 3 + 2],
            ["GET " + p + "/:id/keys/:part", 3 + 2],
            // The names, and whose givers are of the agent's own tree (1).
            ["GET " + p + "/:id/collaborators", 3 + 5],
            ["GET " + p + "/:id/teams", 3 + 3],
            ["GET " + p + "/:id/shut-out", 3 + 4],
            ["GET " + p + "/:id/objects", 3 + 2],
            ["GET " + p + "/:id/object", 3 + 2],
          ],
        ),
      ),
      ...Object.fromEntries(
        ["/api/repos/:owner/:repo/restore", "/api/repos/:repo/restore"].flatMap(
          (p) =>
            [
              "POST ",
              "DELETE /:id",
              "POST /:id/tables/:table",
              "POST /:id/keys/:part",
              "POST /:id/commit",
              "PUT /:id/object",
              "POST /:id/uploads",
              "PUT /:id/uploads/:upload/parts/:n",
              "POST /:id/uploads/:upload/complete",
            ].map((r) => {
              const [m = "", suffix = ""] = r.split(" ");
              return [m + " " + p + suffix, 3 + 2];
            }),
        ),
      ),
      "POST /api/repos/:owner/:repo/restore/publish": 3 + 2,
    });
    // GET /pulls/:number with Accept: …html+json: the merge gate's reads and one body's render.
    expect(apiMaxSubrequests()).toBe(CALLER_CALLS + Pulls.BOUNDS.getPull);
    expect(apiMaxSubrequests()).toBeGreaterThanOrEqual(GRAPHQL_SUBREQUESTS);
  });
});

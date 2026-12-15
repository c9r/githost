import { RateLimited } from "./auth/meter";
import { cutText } from "./text-cut";
import { gitIdentity, noreplyHost } from "./accounts/git-identity";
import { userDecisions } from "./api/user-decisions";
import { CASCADE_BUDGET } from "./accounts/cascade";
import { mirrorSync } from "./mirror-sync";
import { engineFetch } from "./budget";
import {
  type Association,
  association,
  fineGrainedWrite,
  inRepository,
  pathScopes,
  pathsAllowed,
  pathGate,
} from "./auth/can";
import { CODE_AREAS, codeApi } from "./code/routes";
import { codeEngine, strangerReads } from "./code/engine";
import { teamIdsOf, teamsOf } from "./pulls/owners";
import { importRoutes } from "./imports";
import { FORK_STAYS_PRIVATE } from "./forks/visibility";
// The JSON API for people and agents: docs/API.md.
import { actorOf } from "./events/emit";
import { setMembership } from "./accounts/orgs";
import {
  type Env,
  json,
  publicOrigin,
  repoStub,
  sha256Hex,
  accountStub,
  accountStubByLogin,
} from "./env";
import { matchesAny } from "./patterns";
import type { Kind, Principal } from "./directory/directory";
import type { EventQuery, Reader } from "./events/feed";
import type { Action } from "./auth/actions";
import { parsePaths } from "./auth/paths";
import {
  type Authorized,
  authenticate,
  authorize,
  kindOf,
  legacyRole,
  readerOf,
} from "./auth/authorize";
import {
  HOST_SESSION_COOKIE,
  SESSION_COOKIE,
  sessionCookieName,
} from "./auth/credentials";
import { signInInfo, signInRoutes } from "./signin/api";
import { normalizeEmail } from "./signin/signin-ops";
import type { AccountInfo } from "./accounts/account";
import { gitLine } from "./plans/plans-refusal";
import { plansOn } from "./plans/plans-config";
import { planPage } from "./plans/plans";
import {
  createAccount,
  createRepo,
  deleteRepo,
  ensureAcceptanceOrg,
  type NewGrant,
} from "./accounts/create";
import { setTeamGrant } from "./accounts/grants";
import {
  agentTreeExport,
  resolveGrant,
  restoreTree,
} from "./accounts/restore-tree";
import { exceeds } from "./accounts/grant";
import { grantJson } from "./accounts/grant";
import {
  ACCEPTANCE_ORG,
  parseRepo,
  repoHtmlUrl,
  repoName,
  type RepoRef,
  repoRef,
  invalidLogin,
  scopedParts,
  validAcceptanceLogin,
  validAgentName,
  validLogin,
  validRepoName,
  validTeamSlug,
} from "./accounts/names";
import { parseToken } from "./accounts/tokens";
import { orgRoutes } from "./api/orgs";
import { queryParam } from "./api/param";
import * as BillingStripe from "./billing/billing-stripe";
import {
  body,
  csrf,
  fail,
  HttpError,
  intParam,
  optStr,
  parseRole,
  patterns,
  str,
} from "./api/http";
import { exportRoutes, restoreRoutes } from "./repo/export-routes";
import { REF_LIST } from "./repo";
import { assignableHere, type CollabCtx, dispatch } from "./issues/http";
import { issueRoutes } from "./issues/routes";
import { projectRoutes } from "./projects/routes";
import { conversationRoutes } from "./conversations/routes";

/** A percent-encoded segment decoded, or as it is when it isn't valid. */
const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
import { pullRoutes } from "./pulls/routes";
import { permissionsOf } from "./api/permissions";
import { MAX_RULES, protectionRoutes } from "./pulls/protection";
import {
  accountPage,
  directoryRepoPage,
  signinIdentities,
} from "./registry-client";
import {
  accountsForWrite,
  exportAccounts,
  setRevoked,
} from "./directory/accounts-d1";
import { signinLink } from "./signin/signin-d1";
import * as TenantReads from "./events/tenant-reads";
import { tenantStub } from "./env";
import { isNamed, statusOf } from "./crossed";
/** Page cap for name-keyed lists (`/api/repos`, `/api/agents`). */
const PAGE = 500;

/**
 * A repository's protected patterns from a request: at most MAX_RULES (422 past it), as adding a
 * rule one at a time is refused (repo.ts setProtectionRule), so every rule reaches can().
 */
const protectedList = (v: unknown, field: string): string[] => {
  const pats = patterns(v, field);
  return new Set(pats).size <= MAX_RULES
    ? pats
    : fail(422, `at most ${MAX_RULES} protected patterns`);
};

/** A grant's `paths` from a request (auth/paths.ts): null (every path) when absent; 400 when malformed. */
const pathsField = (v: unknown): string[] | null => {
  if (v === undefined || v === null) return null;
  const p = parsePaths(v, "paths");
  return typeof p === "string" ? fail(400, p) : p;
};

/** `?limit=`, at most `max`; missing or 0 asks for `def`. */
const limitParam = (url: URL, def: number, max: number): number => {
  const n = intParam(url.searchParams.get("limit"), def, max);
  return n > 0 ? n : def;
};

/**
 * The account whose agent list holds an agent of `owner`: the owner, unless it's the acceptance
 * org (which keeps none). An owner given as "" has none, as it always had.
 */
const listingOwner = (owner: string | null): string | undefined =>
  owner === null || owner === "" || owner.toLowerCase() === ACCEPTANCE_ORG
    ? undefined
    : owner;

/** Git path: `/<name>.git` for acceptance repositories, `/<owner>/<name>.git` otherwise. */
const gitPath = (r: RepoRef) =>
  r.handle === r.name ? `/${r.name}.git` : `/${r.owner}/${r.name}.git`;

const principalOf = (a: AccountInfo): Principal => ({
  name: a.login,
  kind: kindOf(a.type),
  admin: a.siteAdmin,
});

// ---- engine ----

const CODE_READS = new Set(["log", "commits", "tree", "blob", "diff"]);

async function engine(
  env: Env,
  repo: string,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<Response> {
  // The code stream's reads go through its interface; anything else (merge and collab's review
  // actions) stays on the per-repo route.
  if (CODE_READS.has(action))
    return codeEngine(env, repo, action, packs, payload);
  return engineFetch(env, `${env.ENGINE_URL}/repos/${repo}/${action}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({ ...payload, packs }),
  });
}

async function engineJson<T>(
  env: Env,
  repo: string,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await engine(env, repo, action, packs, payload);
  const v = await res.json<T & { error?: string }>();
  if (res.status === 404) fail(404, v.error ?? "not found");
  if (!res.ok) fail(502, `engine: ${v.error ?? res.status}`);
  return v;
}

// ---- repository context ----

interface Ctx {
  env: Env;
  p: Principal;
  /** The handle: `<name>` for acceptance repositories, else `owner/name` (events, the index). */
  repo: string;
  /** Storage key for the engine and R2 (`r<id>`). */
  key: string;
  ref: RepoRef;
  auth: Authorized;
  stub: ReturnType<typeof repoStub>;
  state?: Awaited<ReturnType<ReturnType<typeof repoStub>["state"]>>;
}

async function repoCtx(
  env: Env,
  req: Request,
  url: URL,
  name: string,
  fresh = false,
): Promise<Ctx> {
  const rn = parseRepo(name);
  if (rn === undefined) fail(404, "repository not found");
  // Handlers check their own actions later: a write asks the owner fresh (Want.write), and so does
  // the repository's own GET, which reports the caller's role (Want.fresh).
  const auth = await authorize(env, req, rn!, {
    action: "metadata:read",
    write: req.method !== "GET" && req.method !== "HEAD",
    fresh,
  });
  if (auth.badCredentials) fail(401, "bad credentials");
  csrf(req, url, auth);
  const d = auth.can("metadata:read");
  if (!d.ok)
    fail(
      d.status === 401 ? 401 : 404,
      d.status === 401 ? "authentication required" : "repository not found",
    );
  const ref = repoRef(
    repoName(auth.policy!.owner, auth.policy!.name),
    auth.policy!.id,
  );
  const p = auth.principal ?? {
    name: "",
    kind: "agent" as const,
    admin: false,
  };
  return {
    env,
    p,
    repo: ref.handle,
    key: ref.key,
    ref,
    auth,
    stub: repoStub(env, ref.full),
  };
}

async function state(c: Ctx) {
  c.state ??= await c.stub.state();
  return c.state;
}

const actor = (c: Ctx) => ({ repo: c.repo, ...c.auth.actor });
const canWrite = (c: Ctx) => c.auth.can("contents:write").ok;
/** The caller's login, undefined when anonymous (the one subject whose login is ""). */
const viewerLogin = (c: Ctx): string | undefined =>
  c.auth.subject.type === "Anonymous" ? undefined : c.auth.subject.login;
/** Refuse with can()'s reason and hint. */
const need = (c: Ctx, action: Action, ref?: string): void => {
  const d = c.auth.can(action, ref);
  if (!d.ok)
    fail(
      d.status === 401 ? 401 : d.status,
      d.reason,
      d.hint !== undefined ? { hint: d.hint } : {},
    );
};

interface Commit {
  oid: string;
  parents: string[];
  author: unknown;
  committer: unknown;
  message: string;
}

async function commitSubject(c: Ctx, oid: string): Promise<string | null> {
  try {
    const [commit] = await engineJson<(Commit | null)[]>(
      c.env,
      c.key,
      "commits",
      (c.state ?? (await c.stub.stateFor([]))).packs,
      { oids: [oid] },
    );
    // No commit and an empty first line both mean no subject.
    // GitHub's title limit is 256: a longer subject is cut, and ends in "…".
    const subject = cutText(commit?.message.split("\n")[0] ?? "", 256);
    return subject !== "" ? subject : null;
  } catch {
    return null;
  }
}

/**
 * First lines of commits `oids` (at most a push's refs/for refs), in one engine call: oid →
 * subject, missing for commits it can't read. Never throws: a review then gets a default title.
 */
export async function commitSubjects(
  env: Env,
  repo: RepoRef,
  packs: string[],
  oids: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (oids.length === 0) return out;
  try {
    const commits = await engineJson<(Commit | null)[]>(
      env,
      repo.key,
      "commits",
      packs,
      { oids },
    );
    for (const [i, c] of commits.entries()) {
      const oid = oids[i];
      // No commit and an empty first line both mean no subject.
      const s = c?.message.split("\n")[0]?.slice(0, 200) ?? "";
      if (oid !== undefined && s !== "") out.set(oid, s);
    }
  } catch {
    // default titles
  }
  return out;
}

/**
 * A ref log row as the API shows it: a pull request's head moves under its client name,
 * refs/pull/<n>/head, with reason `pull_request` and the number (the internal refs/reviews/<n>
 * and reason `review` stay in the Repo DO, and in the acceptance log, which is unchanged).
 */
export function shownLogRow<T extends { ref: string; reason: string }>(
  r: T,
): T & { pull_request?: number } {
  const m = /^refs\/reviews\/(\d+)$/.exec(r.ref);
  return m !== null
    ? {
        ...r,
        ref: `refs/pull/${m[1]}/head`,
        reason: "pull_request",
        pull_request: Number(m[1]),
      }
    : r;
}

/** Open or update a pull request from a push to `refs/for/*`. */
export async function propose(
  env: Env,
  repo: RepoRef,
  who: { name: string; kind: Kind },
  r: {
    target: string;
    topic: string;
    head: string;
    title: string | null;
    description: string | null;
    reason: "push" | "api";
    association: Association;
  },
) {
  const c = {
    env,
    repo: repo.handle,
    key: repo.key,
    ref: repo,
    stub: repoStub(env, repo.full),
  } as Ctx;
  const title =
    r.title ??
    (await commitSubject(c, r.head)) ??
    `Pull request for ${r.target.replace(/^refs\/heads\//, "")}`;
  return c.stub.propose(
    { repo: repo.handle, ...who },
    {
      target: r.target,
      topic: r.topic,
      head: r.head,
      title,
      description: r.description,
      reason: r.reason,
      association: r.association,
    },
  );
}

/**
 * The context the issue and pull request handlers (issues/, pulls/) run in. Permissions are
 * platform's can() (auth/), through this request's authorize(): issues:*, pulls:*, and
 * pulls:review / pulls:merge on the base ref.
 */
function collabCtx(req: Request, c: Ctx, url: URL): Omit<CollabCtx, "params"> {
  const origin = publicOrigin(c.env, url);
  return {
    env: c.env,
    req,
    url,
    repo: c.repo,
    key: c.key,
    stub: c.stub,
    actor: actor(c),
    admin: c.p.admin,
    // An id of 0 (anonymous) means none (the deferred id-0 item: kept as it was).
    actorId: c.auth.subject.id,
    can: (action: Action, ref?: string) => c.auth.can(action, ref).ok,
    decide: (action: Action, ref?: string) => c.auth.can(action, ref),
    teams: teamsOf(c.auth.subject, c.ref.owner),
    teamIds: teamIdsOf(c.auth.subject, c.ref.owner),
    owner: c.ref.owner,
    paths: pathGate(c.auth.subject, c.auth.policy, c.auth.role()),
    isProtected: (ref: string) =>
      matchesAny(ref, c.auth.policy?.protected ?? []),
    association: () => association(c.auth.subject, c.auth.policy),
    conditional: async () => ({ notModified: null, headers: {} }),
    ...assignableHere(
      c.stub,
      c.p.name !== "" ? { login: c.p.name, kind: c.p.kind } : null,
    ),
    node: {
      id: c.auth.policy?.id ?? c.ref.id,
      owner: c.auth.policy?.owner ?? c.ref.owner,
      name: c.auth.policy?.name ?? c.ref.name,
    },
    apiBase: `${origin}/api/repos/${encodeURIComponent(c.repo)}`,
    htmlBase: repoHtmlUrl(origin, c.ref),
    origin,
  };
}

// ---- routes ----

async function repoRoutes(
  req: Request,
  env: Env,
  url: URL,
  name: string,
  rest: string[],
): Promise<Response> {
  // Empty and missing path segments mean the same here (`/api/repos/x/` is the repository): absent.
  const seg = (i: number) => (rest[i] === "" ? undefined : rest[i]);
  const [a, b, d] = [seg(0), seg(1), seg(2)];
  const c = await repoCtx(
    env,
    req,
    url,
    name,
    a === undefined && req.method === "GET",
  );
  const p = c.p;
  const q = url.searchParams;
  const m = req.method;

  if (a === undefined && m === "GET") {
    // Who has access: to those in the repository; someone reading only because it's public sees
    // the owner (null: hidden, not none). Teams, as on the collaborators list, only to the owning
    // org's members, the repository's writers and site administrators. The caller's standing came
    // with authorize(): no call.
    const pol = c.auth.policy!;
    const s = c.auth.subject;
    const inside = inRepository(s, pol);
    // Plans: the owner's warnings, for the repository's administrators (the header's banner),
    // in the same Repo DO call: never a call to the owner's DO on a read. The grants only when shown.
    const r = await c.stub.accessInfoWith(
      plansOn(env) && c.auth.role() === "admin",
      inside,
    );
    const info = r.info!;
    const warnings = r.planWarnings;
    const orgView =
      pol.ownerType !== "Organization" ||
      s.siteAdmin ||
      Object.keys(s.orgs).some(
        (o) => o.toLowerCase() === pol.owner.toLowerCase(),
      ) ||
      c.auth.can("contents:write").ok;
    return json({
      name: c.repo,
      full_name: c.ref.full,
      owner: c.ref.owner,
      id: c.ref.id,
      visibility: info.visibility,
      url: `${publicOrigin(env, url)}${gitPath(c.ref)}`,
      role: legacyRole(c.auth.role()),
      permission: c.auth.role(),
      // GitHub's shape, which the UI's viewerCan() reads.
      permissions: permissionsOf(c.auth.role()),
      defaultBranch: (c.state ?? (await c.stub.stateFor([]))).head,
      // A record summary (.githost/ on the default branch; repo/record.ts): the Record tab.
      record: r.record,
      createdAt: info.createdAt,
      protected: info.protected,
      // GitHub's `description`, from the same Repo DO call; null when unset.
      description: r.description,
      grants: !inside
        ? null
        : r.grants.map((g) => ({
            name: g.login,
            kind: kindOf(g.type),
            role: legacyRole(g.role),
            permission: g.role,
            refs: g.refs,
            paths: g.paths,
          })),
      teams:
        inside && orgView
          ? r.teams.map((t) => ({ slug: t.slug, role: t.role }))
          : null,
      // The lists above hold the first LISTED_GRANTS (repo.ts); the rest page through
      // GET /api/v3/repos/:owner/:repo/collaborators and /teams.
      ...(inside && r.grantsMore ? { grantsMore: true } : {}),
      ...(inside && orgView && r.teamsMore ? { teamsMore: true } : {}),
      ...(warnings.length > 0
        ? {
            plan_warnings: warnings,
            plan_page: planPage(
              c.ref.owner,
              c.auth.policy?.ownerType === "Organization",
            ),
          }
        : {}),
    });
  }
  if (a === undefined && m === "DELETE") {
    // Administrators (and tokens with administration:write), as on GitHub.
    need(c, "members:admin");
    if (c.ref.owner.toLowerCase() === ACCEPTANCE_ORG)
      fail(422, "acceptance repositories can't be deleted");
    const r = await deleteRepo(env, c.ref, c.auth.policy!.ownerType, actor(c));
    if (r === "busy") {
      const res = json(
        {
          message:
            "The repository couldn't be deleted just now, and nothing was removed. Retry in a few seconds.",
        },
        503,
      );
      res.headers.set("retry-after", "5");
      return res;
    }
    if (r === "missing") fail(404, "no such repository");
    return new Response(null, { status: 204 });
  }
  if (a === undefined && m === "PATCH") {
    need(c, "members:admin");
    const v = await body(req);
    if (v.visibility !== "private" && v.visibility !== "public")
      fail(400, "visibility must be private or public");
    if (
      c.ref.owner.toLowerCase() === ACCEPTANCE_ORG &&
      v.visibility === "public"
    )
      fail(422, "acceptance repositories are always private");
    if (
      (await c.stub.setVisibility(
        v.visibility as "private" | "public",
        actor(c),
      )) === "fork-of-private"
    )
      fail(422, FORK_STAYS_PRIVATE);
    return json({
      name: c.repo,
      full_name: c.ref.full,
      visibility: v.visibility,
    });
  }
  if (a === "grants" && b !== undefined && (m === "PUT" || m === "DELETE")) {
    need(c, "members:admin");
    if (m === "DELETE") {
      const removed = await c.stub.removeCollaborator(b, actor(c));
      if (removed !== null)
        await TenantReads.hideRemoved(
          env,
          b,
          c.ref.owner,
          c.ref.id,
          removed.seq,
        );
      return new Response(null, { status: 204 });
    }
    const v = await body(req);
    const role = parseRole(v.role);
    const refs =
      v.refs === undefined || v.refs === null ? null : patterns(v.refs, "refs");
    const paths = pathsField(v.paths);
    const [acct] = await accountsForWrite(env, [b]);
    if (acct === undefined || acct.type === "Organization")
      fail(404, "no such user or agent");
    // Threat review H6, as on /api/v3: an invitation they accept, unless they may be added at once.
    const ic = {
      env,
      subject: c.auth.subject,
      policy: c.auth.policy,
      repo: c.stub,
      full: c.ref,
      origin: publicOrigin(env, url),
    };
    // Loaded here, not at the top: v3-invitations imports the v3 router, which imports this module's peers.
    const { invitationShape, inviteOrAdd } =
      await import("./api/v3-invitations");
    const out = await inviteOrAdd(ic, acct!, { role, refs, paths }, actor(c));
    if ("invitation" in out)
      return json(
        {
          name: acct!.login,
          role: null,
          permission: null,
          refs: null,
          paths: null,
          invitation: invitationShape(
            ic.origin,
            {
              id: c.ref.id,
              full: c.ref.full,
              owner: c.ref.owner,
              name: c.ref.name,
            },
            out.invitation,
            acct!,
          ),
        },
        201,
      );
    return json({
      name: acct!.login,
      role: legacyRole(role),
      permission: role,
      refs,
      paths,
    });
  }
  if (
    a === "teams" &&
    b !== undefined &&
    d === undefined &&
    (m === "PUT" || m === "DELETE")
  ) {
    need(c, "members:admin");
    if (c.auth.policy!.ownerType !== "Organization")
      fail(422, "only organization repositories have team grants");
    if (!validTeamSlug(b)) fail(404, "no such team");
    const role = m === "DELETE" ? null : parseRole((await body(req)).role);
    if ((await setTeamGrant(env, c.ref, b, role, actor(c))) === "no team")
      fail(404, "no such team");
    return role !== null
      ? json({ slug: b, permission: role })
      : new Response(null, { status: 204 });
  }
  if (a === "protected" && b === undefined && m === "PUT") {
    need(c, "settings:write");
    const pats = protectedList((await body(req)).patterns, "patterns");
    await c.stub.setProtected(pats, actor(c));
    return json({ patterns: pats });
  }
  if (a === "export" || a === "restore") {
    // Export and restore (docs/selfhost/backup.md): everything in the repository, so its admins only.
    need(c, "members:admin");
    const who = { key: c.key, stub: c.stub };
    return a === "export"
      ? exportRoutes(req, env, url, who, rest.slice(1))
      : restoreRoutes(req, env, url, who, rest.slice(1));
  }
  if (a === "imports") {
    if (!canWrite(c)) fail(403, "writers only");
    return importRoutes(
      req,
      env,
      { repo: c.key, handle: c.repo, auth: c.auth, stub: c.stub },
      rest.slice(1),
    );
  }
  if (a === "refs" && b === undefined && m === "GET") {
    need(c, "contents:read");
    // The ref picker's list, bounded: at most REF_LIST branches (the default first) and REF_LIST
    // tags, `q` to search the rest, `include=a,b` for refs a page needs whatever the cut (the one
    // it shows). The true totals in x-githost-branches and x-githost-tags. A branch whose tip is a
    // pull request's head (open, closed or merged) names it as `pull`, so "Compare & pull request"
    // isn't offered for work already proposed (lib/propose.ts).
    const l = await c.stub.refList({
      limit: REF_LIST,
      q: url.searchParams.get("q") ?? "",
      include: (url.searchParams.get("include") ?? "")
        .split(",")
        .filter((x) => x !== ""),
    });
    const res = json(
      l.refs.map((r) => ({
        ...r,
        protected: matchesAny(r.name, c.auth.policy!.protected),
        viewerCanPush: c.auth.can("contents:write", r.name).ok,
      })),
    );
    res.headers.set("x-githost-branches", String(l.branches));
    res.headers.set("x-githost-tags", String(l.tags));
    return res;
  }
  if (a === "log" && b === undefined && m === "GET") {
    need(c, "contents:read");
    // Empty and missing mean the same: from the newest.
    const before = q.get("before") ?? "";
    // One ref's history (?ref=refs/heads/x): a pull request's head is stored as refs/reviews/<n>.
    const ref = q.get("ref");
    if (ref !== null && !ref.startsWith("refs/"))
      throw new HttpError(
        422,
        "ref must be a full ref name: refs/heads/<branch>",
      );
    const pull = ref === null ? null : /^refs\/pull\/(\d+)\/head$/.exec(ref);
    return json(
      (
        await c.stub.history(
          intParam(q.get("limit"), 50, 1000),
          before !== "" ? intParam(before, 0, Number.MAX_SAFE_INTEGER) : null,
          pull != null ? `refs/reviews/${pull[1]}` : ref,
        )
      ).map(shownLogRow),
    );
  }
  // A repository's issues, projects, plans, statuses and decisions are read from its files by
  // convention, .githost/config only overriding (repo/record.ts, docs/api/record.md): every route
  // here answers for every repository. `record/board`, `record/schema`, `record/counts` and
  // `record` itself are the old names, kept until v0.9.0 (CHANGELOG).
  const legacy = a === "record";
  const area =
    legacy && b === "board"
      ? "board"
      : legacy && (b === "schema" || b === "counts")
        ? `issues/${b}`
        : a === "issues" && (b === "schema" || b === "counts")
          ? `issues/${b}`
          : a;
  const projectParam = () => (q.get("project") ?? "").replace(/^\/+|\/+$/g, "");
  const noProject = (project: string) =>
    fail(
      404,
      `no project at ${project}: a project is a folder holding a STATUS.md or PLAN.md`,
    );
  const issuesOff =
    "issues are turned off in this repository (`issues: []` in .githost/config)";
  const columnsAt = legacy ? 2 : 1;
  if (area === "board" && rest[columnsAt] === "columns") {
    // A board's columns (conversations/routes.ts changeColumns): POST adds one, PATCH …/<value>
    // renames it or sets its details, DELETE …/<value> deletes an empty one, each a commit to the
    // project's schema file as the caller.
    const value = rest.slice(columnsAt + 1).join("/");
    const res = await dispatch(
      conversationRoutes,
      m,
      `/board/columns${value !== "" ? `/${encodeURIComponent(safeDecode(value))}` : ""}`,
      collabCtx(req, c, url),
    );
    if (res !== null) return res;
  }
  if (area === "board" && rest.length === columnsAt && m === "GET") {
    // A board (repo/record.ts readBoard, docs/api/record.md "The board"): one Repo DO read of the
    // issue index, a project's issues and those below it, in columns of at most 50 cards.
    need(c, "contents:read");
    const project = projectParam();
    // `due=<date>`: only cards with a `due` on or before it.
    const due = q.get("due") ?? undefined;
    if (due !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(due))
      fail(422, "due must be a date: YYYY-MM-DD");
    const r = await c.stub.recordBoard(project, due);
    if (r === "no-project") return noProject(project);
    if (r === "no-board") return fail(404, issuesOff);
    // Each card: may the viewer's path grants write its file (the Move menu shows only where they
    // may)? Every card, without any. Pure: no subrequest.
    const scopes =
      c.auth.policy !== null ? pathScopes(c.auth.subject, c.auth.policy) : [];
    // May the viewer add and rename columns: push to the schema file's branch, unprotected, with
    // path grants reaching the file (conversations/routes.ts changeColumns). Pure, as `movable`.
    const { columns_file: file, ...board } = r;
    const columnsEditable =
      file !== null &&
      c.auth.can("contents:write", file.ref).ok &&
      !matchesAny(file.ref, c.auth.policy?.protected ?? []) &&
      pathsAllowed(scopes, [file.path], file.toDefault).ok;
    return json({
      ...board,
      columns_editable: columnsEditable,
      columns: board.columns.map((col) => ({
        ...col,
        cards: col.cards.map((card) => ({
          ...card,
          movable: pathsAllowed(scopes, [card.path], true).ok,
        })),
      })),
    });
  }
  if (area === "issues/schema" && rest.length === 2 && m === "GET") {
    // A project's issue schema (repo/issue-schema.ts, docs/api/record.md "Issue schemas"): its
    // file, up the project tree, or the default, with the text to commit. One Repo DO read.
    need(c, "contents:read");
    const project = projectParam();
    const r = await c.stub.recordSchema(project);
    if (typeof r === "string")
      return r === "no-project" ? noProject(project) : fail(404, issuesOff);
    return json(r);
  }
  if (area === "issues/counts" && rest.length === 2 && m === "GET") {
    // What a project's issues' front matter holds, counted (repo/record.ts readValueCounts,
    // docs/api/record.md "Value counts"): one Repo DO read of the index's counts.
    need(c, "contents:read");
    const project = projectParam();
    const r = await c.stub.recordCounts(project);
    if (r === "no-project") return noProject(project);
    if (r === "no-issues") return fail(404, issuesOff);
    return json(r);
  }
  if (legacy && b === "conversation" && m === "GET") {
    // The old form of GET …/conversations/file:<path> (repo/record.ts readConversation), kept one
    // release: one Repo DO read of the issue index.
    need(c, "contents:read");
    const path = (q.get("path") ?? "").replace(/^\/+/, "");
    if (path === "") fail(400, "path is required: the issue file's path");
    const r = await c.stub.recordConversation(path, q.get("cursor") ?? "");
    if (r === null)
      fail(
        404,
        `no issue at ${path}: an issue is a Markdown file in a project's issues/ folder`,
      );
    return json(r);
  }
  if (a === "decisions" && rest.length >= 2 && m === "GET") {
    // One decision (repo/record.ts readDecision, docs/API.md "Decisions"): one Repo DO read of the
    // index: its keys, who decided (the commit, and its pusher where githost witnessed it), its
    // blob and body, and whether this viewer may decide it.
    need(c, "contents:read");
    const path = rest.slice(1).join("/");
    const r = await c.stub.recordDecision(
      {
        login: viewerLogin(c),
        owner: c.auth.role() === "admin",
        write: canWrite(c),
      },
      path,
    );
    if (r === null)
      fail(
        404,
        `no decision at ${path}: a decision is a Markdown file in a project's decisions/ folder`,
      );
    return json(r);
  }
  if (a === "projects" && b === undefined && m === "GET") {
    // Projects (repo/record.ts readProjects and readProject, docs/api/record.md "Projects"): the
    // list, or with `path` one project's page (`path=` the root's, which every repository has: a
    // query survives the trailing-slash normalization a path segment wouldn't, and names no
    // folder). One Repo DO read, computed after ref updates, never here.
    need(c, "contents:read");
    const path = q.get("path")?.replace(/^\/+|\/+$/g, "");
    if (path === undefined) {
      const under = (q.get("under") ?? "").replace(/^\/+|\/+$/g, "");
      const r = await c.stub.projectList(under, q.get("after") ?? undefined);
      if (r === "no-project") return noProject(under);
      return json(r);
    }
    const r = await c.stub.projectRead(
      { login: viewerLogin(c), owner: c.auth.role() === "admin" },
      path,
    );
    if (r === "no-project") return noProject(path);
    return json(r);
  }
  if (a === "projects" && b === undefined && m === "POST") {
    const res = await dispatch(
      projectRoutes,
      m,
      "/projects",
      collabCtx(req, c, url),
    );
    if (res !== null) return res;
  }
  if (legacy && b === undefined && m === "GET") {
    // The old summary (repo/record.ts readRecord), kept one release: GET …/projects?path= is the
    // project's page now, and GET …/branches the branches. One Repo DO read.
    need(c, "contents:read");
    const project = projectParam();
    const r = await c.stub.recordSummary(
      {
        login: viewerLogin(c),
        owner: c.auth.role() === "admin",
      },
      project,
    );
    if (r === "no-project") return noProject(project);
    return json(r);
  }
  if (a !== undefined && CODE_AREAS.has(a)) {
    const d = c.auth.can("contents:read");
    if (!d.ok) fail(d.status, d.reason);
  }
  // A stranger's by-commit code reads come from the engine cache (code/engine.ts).
  const code = await strangerReads(c.auth.subject.type === "Anonymous", () =>
    codeApi(
      req,
      {
        env,
        repo: c.repo,
        key: c.key,
        stub: c.stub,
        state: (names) =>
          names !== undefined ? c.stub.stateFor(names) : state(c),
        isProtected: (ref) => matchesAny(ref, c.auth.policy?.protected ?? []),
      },
      url,
      rest,
    ),
  );
  if (code !== null) return code;
  if (a === "events" && b === undefined && m === "GET")
    return events(
      env,
      url,
      readerOf(p, c.auth.subject),
      c.repo,
      null,
      c.auth.policy?.ownerId ?? undefined,
    );
  if (a === "branches" || a === "rules") {
    const res = await protectionRoutes(
      m,
      `/${rest.join("/")}`,
      collabCtx(req, c, url),
    );
    if (res !== null) return res;
  }
  if (a === "conversations") {
    // A subject is one segment, percent-encoded; a file subject's raw path (`file:issues/x.md`,
    // slashes and all) is read the same. After it, `/entries` or `/promote` names an action, and
    // `/entries/<entry>` one comment (a comment file's name or path, or a database comment's id).
    // The subject ends at its first segment that closes one: a `.md`, or `issue:<n>`.
    const tail = rest.slice(1);
    const ends = (i: number) => {
      const s = safeDecode(tail.slice(0, i).join("/"));
      return s.endsWith(".md") || /^issue:\d+$/.test(s);
    };
    let cut = tail.length;
    for (let i = 1; i < tail.length; i++)
      if (ends(i) && (tail[i] === "entries" || tail[i] === "promote")) {
        cut = i;
        break;
      }
    const subject = tail.slice(0, cut).join("/");
    const action = tail[cut];
    const entry = tail.slice(cut + 1).join("/");
    const path =
      subject === ""
        ? "/conversations"
        : `/conversations/${encodeURIComponent(subject.includes("/") ? subject : safeDecode(subject))}${action !== undefined ? `/${action}` : ""}${entry !== "" ? `/${encodeURIComponent(safeDecode(entry))}` : ""}`;
    const res = await dispatch(
      conversationRoutes,
      m,
      path,
      collabCtx(req, c, url),
    );
    if (res !== null) return res;
  }
  if (
    a === "issues" ||
    a === "labels" ||
    a === "milestones" ||
    a === "assignees" ||
    a === "pulls" ||
    a === "merge-queue"
  ) {
    const res = await dispatch(
      a === "pulls" || a === "merge-queue" ? pullRoutes : issueRoutes,
      m,
      `/${rest.join("/")}`,
      collabCtx(req, c, url),
    );
    if (res !== null) return res;
  }

  return fail(404, "not found");
}

/**
 * One Tenant DO call, filtered to what `reader` reads (a fine-grained token's list narrows it):
 * a repository's (`repo`), its tenant's; otherwise the reader's home, their own tenant and what
 * other tenants feed it (an agent's activity: its events there, in repositories the reader reads). `wait` long-polls by at most 3 such
 * calls (events/tenant-reads.ts).
 */
async function events(
  env: Env,
  url: URL,
  reader: Reader,
  repo: string | null,
  agent: string | null,
  repoTenant?: number,
): Promise<Response> {
  const q = url.searchParams;
  // Empty and missing parameters mean the same here: absent.
  const param = (k: string) => {
    const v = q.get(k);
    return v === null || v === "" ? undefined : v;
  };
  const after = param("after");
  const filterRepo = param("repo");
  if (repo !== null && filterRepo !== undefined && filterRepo !== repo)
    return json({ events: [], cursor: after ?? "0" });
  const limit = intParam(q.get("limit"), 100, 1000);
  const last =
    param("last") !== undefined ? intParam(q.get("last"), 0, 1000) : 0;
  const types = param("types")
    ?.split(",")
    .filter((t) => t !== "");
  const fq: EventQuery = {
    after:
      after !== undefined ? intParam(after, 0, Number.MAX_SAFE_INTEGER) : 0,
    // limit=0 asks for the default.
    limit: limit > 0 ? limit : 100,
    repo: repo ?? filterRepo,
    agent: agent ?? undefined,
    types: types !== undefined && types.length > 0 ? types : undefined,
    wait: intParam(q.get("wait"), 0, 30),
    last: last > 0 ? last : undefined,
    // Ours: with `last`, the newest `last` before this event's id, for paging back (Older).
    before:
      param("before") !== undefined
        ? intParam(q.get("before"), 0, Number.MAX_SAFE_INTEGER)
        : undefined,
  };
  try {
    // A repository's feed is its tenant's, its owner's: the policy's ownerId when the route authorized it, else the directory.
    const t =
      fq.repo !== undefined
        ? (repoTenant ?? (await TenantReads.tenantOfRepo(env, fq.repo)))
        : await TenantReads.homeTenant(env, reader);
    return json(await TenantReads.events(env, t, reader, fq));
  } catch (e) {
    if (!(e instanceof TenantReads.CursorGone)) throw e;
    // The feed keeps 90 days (docs/selfhost/retention.md), and each tenant's cursors are its own: what came
    // after this cursor may be gone, or it's another feed's, so say so.
    return json(
      {
        message:
          "This cursor is older than the feed's 90-day window, or belongs to another feed: some events after it may be missing. Resync from current state, then follow the feed from `cursor`.",
        cursor: String(e.through),
        documentation_url: `${publicOrigin(env, url)}/docs/selfhost/retention`,
      },
      410,
    );
  }
}

/** A page of a list keyed by name: `?after=<name>&limit=`, and a `Link: rel="next"` when full. */
function namePage<T extends { name: string }>(
  url: URL,
  rows: T[],
  limit: number,
): Response {
  const res = json(rows);
  const last = rows.at(-1);
  if (rows.length === limit && last !== undefined) {
    const next = new URL(url);
    next.searchParams.set("after", last.name);
    res.headers.set("link", `<${next.pathname}${next.search}>; rel="next"`);
  }
  return res;
}

async function route(req: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").slice(2).map(decodeURIComponent); // after "/api/"
  const m = req.method;
  if (parts[0] === "session" && parts.length === 1) {
    if (m === "POST") {
      const v = await body(req);
      const name = str(v.name, "name", 100);
      const token = str(v.token, "token", 1000);
      const t = parseToken(token);
      if (
        t === null ||
        t.kind !== "p" ||
        t.login.toLowerCase() !== name.toLowerCase()
      )
        fail(401, "bad name or token");
      const out = await accountStubByLogin(env, t!.login).signIn(
        await sha256Hex(token),
      );
      if (out === null)
        fail(401, "bad name or token (sign in with a full-access token)");
      const secure = url.protocol === "https:" ? "; Secure" : "";
      return new Response(
        JSON.stringify({
          session: out!.session,
          expiresAt: out!.expiresAt,
          me: me(principalOf(out!.account)),
        }),
        {
          status: 201,
          headers: {
            "content-type": "application/json",
            "set-cookie": `${sessionCookieName(secure !== "")}=${out!.session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}${secure}`,
          },
        },
      );
    }
    if (m === "DELETE") {
      const a = await authenticate(env, req);
      if (a.session !== null && a.account !== null)
        await accountStub(env, a.account).endSession(
          await sha256Hex(a.session),
        );
      const h = new Headers({
        "set-cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
      });
      if (url.protocol === "https:")
        h.append(
          "set-cookie",
          `${HOST_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`,
        );
      return new Response(null, { status: 204, headers: h });
    }
  }

  if (
    (parts[0] === "signin" || parts[0] === "instance") &&
    parts.length === 1 &&
    m === "GET"
  )
    return signInInfo(env, req);

  // Per-repository routes authorize themselves (one round of at most 3 DO calls).
  if (parts[0] === "repos" && parts[1] !== undefined)
    return repoRoutes(req, env, url, parts[1], parts.slice(2));

  // Decisions asked of the caller across repositories (api/user-decisions.ts): it authenticates
  // as it lists what the caller reads, so it goes before the check below rather than twice.
  if (
    parts[0] === "user" &&
    parts[1] === "decisions" &&
    parts.length === 2 &&
    m === "GET"
  )
    return userDecisions(req, env, url);

  const auth = await authenticate(env, req);
  if (auth.principal === null)
    return json({ error: "authentication required" }, 401);
  csrf(req, url, auth);
  const p = auth.principal;
  // Lists and feeds: a fine-grained token's repository list narrows them (in the Tenant's query).
  const reader = readerOf(p, auth.subject);
  // Account- and org-level writes (repository ones went through can() above): a fine-grained
  // token is refused, but for the one opt-in, creating a repository (POST /api/repos).
  if (auth.subject.token !== null && m !== "GET" && m !== "HEAD") {
    const refused = fineGrainedWrite(
      auth.subject.token,
      parts[0] === "repos" && parts.length === 1 && m === "POST"
        ? "create-repository"
        : undefined,
    );
    if (refused !== null) fail(403, refused);
  }

  if (
    (parts[0] === "me" && parts[1] === "identities") ||
    (parts[0] === "admin" && (parts[1] === "signin" || parts[1] === "instance"))
  ) {
    const r = await signInRoutes(req, env, parts, auth, url);
    if (r !== null) return r;
  }
  if (
    parts[0] === "me" &&
    parts[1] === "orgs" &&
    parts.length === 2 &&
    m === "GET"
  ) {
    if (auth.account === null) fail(401, "authentication required");
    // By org, `after` the last one; 500 when no limit is asked, all there was before paging.
    return json(
      await accountStub(env, auth.account!).memberships(
        url.searchParams.get("after") ?? "",
        limitParam(url, 500, 500),
      ),
    );
  }
  // `plans: true` only on a host with plans (the UI shows its Plan settings then), and
  // `billing: true` only where Stripe is configured too (the UI offers upgrades); absent otherwise.
  if (parts[0] === "me" && parts.length === 1 && m === "GET")
    return json({
      ...me(p),
      login: p.name,
      type: auth.account?.type ?? "User",
      id: auth.account?.id ?? null,
      // An agent: its owner, who made it, and its chain up to a person (accounts.md "Agents
      // that make agents"), from the verify already made.
      ...(auth.account?.type === "Bot"
        ? {
            // With ids: names may be reused later (an agent retired, another of its name).
            owner:
              auth.account.owner !== null
                ? {
                    login: auth.account.owner,
                    id: auth.account.ownerId,
                    // Null for an agent made before its owner's type was kept, as /users/:agent says.
                    type: auth.account.ownerType ?? null,
                  }
                : null,
            creator:
              auth.account.creator !== null
                ? {
                    login: auth.account.creator.login,
                    id: auth.account.creator.id,
                  }
                : null,
            chain: auth.account.chain.map((l) => ({
              login: l.login,
              id: l.id,
              type: l.type,
            })),
          }
        : {}),
      // An agent acting with a session token: the session it acts in.
      ...(auth.actor.session !== undefined
        ? { session: auth.actor.session }
        : {}),
      // How to commit as this account (accounts/git-identity.ts): user.name and user.email.
      git: gitIdentity(
        { login: p.name, id: auth.account?.id },
        noreplyHost(env),
      ),
      ...(plansOn(env) ? { plans: true } : {}),
      ...(BillingStripe.stripeConfig(env) !== undefined
        ? { billing: true }
        : {}),
    });

  // The post-deploy call for the directory D1 (src/mirror-sync.ts): site administrators, never a
  // fine-grained token. Repeat until "pending" is 0 (docs/selfhost/deploy.md).
  if (
    parts[0] === "admin" &&
    parts[1] === "mirror" &&
    parts[2] === "sync" &&
    parts.length === 3 &&
    m === "POST"
  ) {
    if (!p.admin) fail(403, "administrators only");
    if (auth.subject.token !== null)
      fail(
        403,
        "fine-grained tokens can't sync the read copies; use a session or a full-access token",
      );
    return mirrorSync(env);
  }

  if (
    (parts[0] === "principals" || parts[0] === "users") &&
    parts.length === 1 &&
    m === "POST"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const v = await body(req);
    const name = str(v.name ?? v.login, "name", 100);
    const kind =
      parts[0] === "users" || v.kind === "user"
        ? "user"
        : v.kind === "agent" || v.kind === undefined
          ? "agent"
          : fail(400, "kind must be agent or user");
    const owner =
      kind === "agent"
        ? (optStr(v.owner, "owner", 100) ?? ACCEPTANCE_ORG)
        : null;
    // An owned agent's `owner/name` (a restore's: scripts/backup.ts) only under that owner.
    const scoped = kind === "agent" ? scopedParts(name) : null;
    if (
      kind === "user"
        ? !validLogin(name)
        : scoped !== null
          ? scoped.owner.toLowerCase() !== (owner ?? "").toLowerCase() ||
            !validAgentName(scoped.name)
          : !validAcceptanceLogin(name)
    )
      fail(400, invalidLogin("invalid name", name));
    // An empty owner names no one: refused here, so "no owner" has one form (null) downstream.
    if (owner === "") fail(422, "owner must be a user or organization");
    const listing = listingOwner(owner);
    const ownerAccount =
      listing !== undefined
        ? (await accountsForWrite(env, [listing])).find((x) => x.type !== "Bot")
        : undefined;
    if (listing !== undefined && ownerAccount === undefined)
      fail(422, "owner must be a user or organization");
    // V2: a person's agent does at most what its person can, however it was made (an
    // administrator's, a restore's): its person is its creator and chain. An org's stays a root.
    const person =
      kind === "agent" && ownerAccount?.type === "User"
        ? { id: ownerAccount.id, login: ownerAccount.login }
        : null;
    // A restore's agent (scripts/backup.ts, `restore`): its creator and whether it had a grant. It
    // fails closed: an unresolvable creator, a grant still to come (repositories are restored after
    // accounts: PUT /api/admin/accounts/:name/grant), or "empty" leaves it no access until set.
    const restore =
      kind === "agent" && v.restore !== undefined
        ? await restoreTree(env, v.restore, owner!, ownerAccount)
        : null;
    const fullName =
      optStr(v.fullName ?? v.display_name, "fullName", 200) ?? "";
    // An agent of a person or org goes in its owner's list too, as one its owner made would
    // (api/agents.ts createAgent): its place reserved first, so a full list leaves no stray agent.
    const list =
      listing !== undefined ? accountStubByLogin(env, listing) : null;
    if (list !== null) {
      const r = await list.addAgent(name);
      if (r === "full") fail(422, "the owner has as many agents as it may");
      if (r === "exists") fail(409, "name taken");
    }
    const id = await createAccount(env, {
      login: name,
      type: kind === "user" ? "User" : "Bot",
      owner: owner ?? undefined,
      siteAdmin: kind === "user" && v.admin === true,
      name: fullName,
      bio: optStr(v.bio, "bio", 160) ?? "",
      ...(restore !== null
        ? {
            creator: restore.creator,
            chain: restore.chain,
            grant: restore.grant,
          }
        : person !== null
          ? { creator: person, chain: [{ ...person, type: "User" as const }] }
          : {}),
    });
    if (id === undefined) {
      await list?.dropAgent(name);
      fail(409, "name taken");
    }
    const creator =
      restore !== null
        ? (restore.creator?.login ?? null)
        : (person?.login ?? null);
    await list?.agentMade(name, id!, fullName, creator);
    // `"token": false`: no credential at all (a restore; people sign in through their provider).
    const t =
      v.token === false
        ? null
        : await accountStub(env, { id: id!, login: name }).createToken({
            name: "initial",
            full: true,
          });
    return json(
      {
        name,
        kind,
        admin: kind === "user" && v.admin === true,
        id,
        type: kind === "user" ? "User" : "Bot",
        owner,
        token: t?.token ?? null,
        ...(restore !== null ? { restore: restore.report } : {}),
      },
      201,
    );
  }

  // A restored agent's grant, once its repositories are back (scripts/backup.ts): only while the
  // agent still has the restore's empty grant (no access); any other grant is set for good (narrow
  // by recreating). Every name must resolve and the grant must lie within its creator's, or nothing
  // changes. Administrators only. Calls: the agent's Account, D1, its creator's Account, the set.
  if (
    parts[0] === "admin" &&
    parts[1] === "accounts" &&
    parts[2] !== undefined &&
    parts[3] === "grant" &&
    parts.length === 4 &&
    m === "PUT"
  ) {
    if (!p.admin) fail(403, "administrators only");
    if (auth.subject.token !== null)
      fail(
        403,
        "fine-grained tokens can't set grants; use a session or a full-access token",
      );
    const stub = accountStubByLogin(env, parts[2]);
    const a = await stub.profile();
    if (a === null || a.type !== "Bot") fail(404, "no such agent");
    const SET = "this agent's grant is set; its creator makes a new agent";
    const was = a!.grant;
    if (
      was === null ||
      was.repositories === "all" ||
      was.repositories.length > 0 ||
      Object.keys(was.permissions).length > 0
    )
      fail(409, SET);
    const v = (await body(req)).grant;
    if (v === null || v === undefined)
      fail(422, "grant: required (an agent's grant can't be removed)");
    const got = await resolveGrant(env, v);
    const g =
      typeof got === "string"
        ? fail(422, got)
        : (got ??
          fail(422, "grant: required (an agent's grant can't be removed)"));
    const parent =
      a!.creator !== null && a!.chain[0]?.type === "Bot"
        ? ((await accountStub(env, a!.creator).profile())?.grant ?? null)
        : null;
    const excess = exceeds(
      g.grant,
      parent,
      (id) => g.names.get(id) ?? `repository ${id}`,
    );
    if (excess !== null)
      fail(422, `the grant exceeds its creator's: ${excess}`);
    const r = await stub.setGrant(g.grant);
    if (r === "not agent") fail(404, "no such agent");
    if (r === "set already") fail(409, SET);
    return json({ login: a!.login, grant: grantJson(g.grant, g.names) });
  }

  if (
    parts[0] === "principals" &&
    parts[1] !== undefined &&
    parts.length === 3 &&
    parts[2] === "token"
  ) {
    const name = parts[1];
    if (m === "POST") {
      if (!p.admin && p.name.toLowerCase() !== name.toLowerCase())
        fail(403, "administrators, or the principal itself");
      // Rotation mints a full-access token: a fine-grained one may not widen itself (as api/tokens.ts).
      if (auth.subject.token !== null)
        fail(
          403,
          "fine-grained tokens can't rotate; use a session or a full-access token",
        );
      if (auth.actor.session !== undefined)
        fail(
          403,
          "a session token can't rotate: it lives only as long as its session",
        );
      const stub = accountStubByLogin(env, name);
      // Rotation ends every credential, then (an explicit administrator's or the principal's own
      // act) restores the account so the new token works: the one documented way an
      // administrator un-revokes a principal.
      const by = actorOf(auth.actor.name, auth.actor.kind, auth.subject.id);
      if ((await stub.revokeAll(by)) === false) fail(404, "not found");
      const a = await stub.restore(by, p.admin);
      if (a === "outranked")
        return fail(
          403,
          "a site administrator revoked it: only one restores it",
        );
      const t = await stub.createToken({ name: "rotated", full: true });
      if (t === null) fail(404, "not found");
      const listing = a === null ? undefined : listingOwner(a.owner);
      await Promise.all([
        setRevoked(env, name, false),
        listing !== undefined
          ? accountStubByLogin(env, listing).markAgent(name, false)
          : null,
      ]);
      return json({ name, token: t!.token }, 201);
    }
    if (m === "DELETE") {
      if (!p.admin) fail(403, "administrators only");
      const stub = accountStubByLogin(env, name);
      // V2-2: and everything below it (accounts/cascade.ts); the first few before this answers.
      const r = await stub.revokeTree(
        actorOf(auth.actor.name, auth.actor.kind, auth.subject.id),
        CASCADE_BUDGET,
        true,
        true,
      );
      if (r === false) fail(404, "not found");
      // The owner's list says so too, as when the owner revokes it (api/agents.ts revokeAgent).
      const listing = r !== false ? listingOwner(r.owner) : undefined;
      await Promise.all([
        setRevoked(env, name, true),
        listing !== undefined
          ? accountStubByLogin(env, listing).markAgent(name, true)
          : null,
      ]);
      return new Response(null, { status: 204 });
    }
  }

  // An instance's accounts, for its backup (docs/selfhost/backup.md): every account by login, then one
  // account's profile. Never a token, session or secret. Restore goes through the ordinary
  // create, member and team calls, so their events and indexes follow.
  // The accounts export's pages come from D1, the source of truth (exportAccounts in
  // directory/accounts-d1.ts): one query a page.
  if (
    parts[0] === "admin" &&
    parts[1] === "export" &&
    parts[2] === "accounts" &&
    parts.length === 3 &&
    m === "GET"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const limit = limitParam(url, PAGE, PAGE);
    return namePage(
      url,
      await exportAccounts(env, url.searchParams.get("after") ?? "", limit),
      limit,
    );
  }
  // Every repository on the instance, by name: the directory's (the instance backup pages it). One D1 query.
  if (
    parts[0] === "admin" &&
    parts[1] === "repos" &&
    parts.length === 2 &&
    m === "GET"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const limit = limitParam(url, PAGE, PAGE);
    return namePage(
      url,
      await directoryRepoPage(
        env,
        url.searchParams.get("after") ?? "",
        limit,
        reader.repos,
      ),
      limit,
    );
  }
  if (parts[0] === "admin" && parts[1] === "accounts" && m === "GET") {
    if (!p.admin) fail(403, "administrators only");
    if (parts.length === 2) {
      const limit = limitParam(url, PAGE, PAGE);
      return namePage(
        url,
        await accountPage(env, url.searchParams.get("after") ?? "", limit),
        limit,
      );
    }
    if (parts[2] !== undefined && parts.length === 3) {
      if (parts[2].toLowerCase() === ACCEPTANCE_ORG)
        await ensureAcceptanceOrg(env);
      const stub = accountStubByLogin(env, parts[2]);
      const a = await stub.profile();
      if (a === null) fail(404, "not found");
      return json({
        login: a!.login,
        id: a!.id,
        type: a!.type,
        name: a!.name,
        bio: a!.bio,
        owner: a!.owner,
        siteAdmin: a!.siteAdmin,
        baseRole: a!.type === "Organization" ? (a!.baseRole ?? "none") : null,
        rateLimit: a!.type === "Organization" ? null : await stub.rateLimit(),
        revoked: a!.revokedAt !== null,
        createdAt: a!.createdAt,
        // V2 (accounts format 2): an agent's creator, and its grant with repositories by name, so a
        // restore rebuilds the tree no wider than it was (scripts/backup.ts). One D1 query for names.
        ...(a!.type === "Bot" ? await agentTreeExport(env, a!) : {}),
        // A person's sign-in identities (provider, issuer, subject, email, times): no secret is stored.
        identities:
          a!.type === "User"
            ? (await signinIdentities(env, a!.login)).map((i) => ({
                provider: i.provider,
                issuer: i.issuer,
                subject: i.subject,
                email: i.email,
                createdAt: i.createdAt,
                lastUsedAt: i.lastUsedAt,
              }))
            : [],
      });
    }
  }
  // Restore a person's sign-in identity from a backup (scripts/backup.ts): they sign in through
  // their provider as before, with no token or session carried over. 1 call.
  if (
    parts[0] === "admin" &&
    parts[1] === "accounts" &&
    parts[2] !== undefined &&
    parts[3] === "identities" &&
    parts.length === 4 &&
    m === "POST"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const login = parts[2];
    const v = await body(req);
    const time = (x: unknown, what: string) =>
      x === undefined || x === null
        ? undefined
        : Number.isSafeInteger(x) && (x as number) >= 0
          ? (x as number)
          : fail(400, `${what} must be milliseconds since 1970`);
    const email =
      v.email === undefined || v.email === null
        ? null
        : (normalizeEmail(str(v.email, "email", 254)) ??
          fail(400, "not an email address"));
    const ref = {
      provider: str(v.provider, "provider", 40),
      issuer: str(v.issuer, "issuer", 500),
      subject: str(v.subject, "subject", 255),
    };
    const createdAt = time(v.createdAt, "createdAt");
    const lastUsedAt = time(v.lastUsedAt, "lastUsedAt");
    const r = await signinLink(env, login, ref, email, {
      at: {
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
      },
      person: true,
    });
    if (r === "missing") fail(404, "no person has that login here");
    if (r === "other")
      fail(409, "that identity signs in as another account here");
    if (r === "full")
      fail(409, "that person has as many linked identities as they may");
    return json(
      {
        provider: v.provider,
        subject: v.subject,
        status: r === "ok" ? "linked" : "already",
      },
      r === "ok" ? 201 : 200,
    );
  }

  // Restore an org's member or a repository's collaborator from a backup (scripts/backup.ts):
  // added as they were, not invited (threat review H6 invites everyone else), since a restore puts
  // back what existed. Administrators only; each add's event carries restore: true. 3 calls (tests/api/budget.ts).
  if (
    parts[0] === "admin" &&
    parts[1] === "orgs" &&
    parts[2] !== undefined &&
    parts[3] === "members" &&
    parts[4] !== undefined &&
    parts.length === 5 &&
    m === "PUT"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const orgLogin = parts[2];
    const memberLogin = parts[4];
    const v = await body(req);
    const role =
      v.role === "member" || v.role === "owner"
        ? v.role
        : fail(400, "role must be member or owner");
    const both = await accountsForWrite(env, [orgLogin, memberLogin]);
    const org = both.find(
      (a) =>
        a.login.toLowerCase() === orgLogin.toLowerCase() &&
        a.type === "Organization",
    );
    const acct = both.find(
      (a) =>
        a.login.toLowerCase() === memberLogin.toLowerCase() &&
        a.type !== "Organization",
    );
    if (org === undefined) fail(404, "no such organization");
    if (acct === undefined) fail(404, "no such user or agent");
    await setMembership(
      env,
      org!.login,
      acct!.login,
      role,
      actorOf(auth.actor.name, auth.actor.kind, auth.subject.id),
      true,
    );
    return json({ login: acct!.login, role, restore: true });
  }
  if (
    parts[0] === "admin" &&
    parts[1] === "repos" &&
    parts[2] !== undefined &&
    parts[3] === "grants" &&
    parts[4] !== undefined &&
    parts.length === 5 &&
    m === "PUT"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const c = await repoCtx(env, req, url, parts[2]);
    const v = await body(req);
    const role = parseRole(v.role);
    const refs =
      v.refs === undefined || v.refs === null ? null : patterns(v.refs, "refs");
    const paths = pathsField(v.paths);
    const [acct] = await accountsForWrite(env, [parts[4]]);
    if (acct === undefined || acct.type === "Organization")
      fail(404, "no such user or agent");
    await c.stub.setCollaborator(
      {
        login: acct!.login,
        type: acct!.type,
        role,
        refs,
        paths,
        id: acct!.id,
      },
      actor(c),
      true,
    );
    return json({
      name: acct!.login,
      role: legacyRole(role),
      permission: role,
      refs,
      paths,
      restore: true,
    });
  }
  // The tree mirror's state (src/treemirror.ts): which commit it describes, and its size. For the
  // API tests and measurements; administrators only.
  if (
    parts[0] === "admin" &&
    parts[1] === "repos" &&
    parts[2] !== undefined &&
    parts[3] === "tree-mirror" &&
    parts.length === 4 &&
    m === "GET"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const c = await repoCtx(env, req, url, parts[2]);
    return json(await c.stub.treeMirror());
  }

  // Reclaim's state (Repo.reclaimState): what the repository stores against what it holds, and why
  // reclaim does what it does next, or nothing. For measurements; administrators only. 1 call
  // besides authorization.
  if (
    parts[0] === "admin" &&
    parts[1] === "repos" &&
    parts[2] !== undefined &&
    parts[3] === "reclaim" &&
    parts.length === 4 &&
    m === "GET"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const c = await repoCtx(env, req, url, parts[2]);
    return json(await c.stub.reclaimState());
  }

  // A read-only connectivity check (Repo.checkObjects, engine reclaim.rs `check`): every object the
  // repository's refs and kept tips reach, and each one no stored pack holds, named by id with the
  // root it hangs from, so whoever holds it can push it back. A job: without `id` it starts one
  // (202 `{id, running}` while it runs), with `?id=` it collects it. Administrators only. 1 call
  // besides authorization.
  if (
    parts[0] === "admin" &&
    parts[1] === "repos" &&
    parts[2] !== undefined &&
    parts[3] === "check" &&
    parts.length === 4 &&
    m === "GET"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const asked = url.searchParams.get("id");
    if (asked !== null && !/^[A-Za-z0-9-]{1,64}$/.test(asked))
      fail(400, "id is a check's id");
    const c = await repoCtx(env, req, url, parts[2]);
    const out = await c.stub.checkObjects(asked ?? undefined);
    return json(out, out.running === true ? 202 : 200);
  }

  // Expire a repository's kept tips now (Repo.expireKept): all of them, or those archived at or
  // before `before` (ISO 8601); the frozen-pack rewrite then releases packs only they reached.
  // Administrators only: it ends the restore window the kept tips promised. 202: the Repo DO's
  // alarm does the work, a page a turn. 1 call besides authorization.
  if (
    parts[0] === "admin" &&
    parts[1] === "repos" &&
    parts[2] !== undefined &&
    parts[3] === "kept" &&
    parts[4] === "expire" &&
    parts.length === 5 &&
    m === "POST"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const c = await repoCtx(env, req, url, parts[2]);
    const v = await body(req);
    const before =
      v.before === undefined || v.before === null
        ? Date.now()
        : typeof v.before === "string" && !Number.isNaN(Date.parse(v.before))
          ? Date.parse(v.before)
          : fail(400, "before must be an ISO 8601 time");
    const r = await c.stub.expireKept(Math.min(before, Date.now()));
    return json(
      {
        before: new Date(Math.min(before, Date.now())).toISOString(),
        kept: r.kept,
      },
      202,
    );
  }

  // Point-in-time recovery of one repository's or account's Durable Object (src/pitr.ts,
  // docs/selfhost/backup.md): 3 calls. The directory is D1, which recovers with D1's own Time
  // Travel (`wrangler d1 time-travel restore`), outside the host. The answer's `undo` recovers to just before.
  if (
    parts[0] === "admin" &&
    parts[1] === "pitr" &&
    parts.length === 2 &&
    m === "POST"
  ) {
    if (!p.admin) fail(403, "administrators only");
    const v = await body(req);
    const object =
      v.object === "repo" || v.object === "account"
        ? v.object
        : v.object === "registry"
          ? fail(
              400,
              "the directory is D1 now: recover it with wrangler d1 time-travel restore",
            )
          : fail(400, "object must be repo or account");
    const to =
      typeof v.bookmark === "string" && v.bookmark !== ""
        ? { bookmark: v.bookmark }
        : typeof v.at === "string" && !Number.isNaN(Date.parse(v.at))
          ? { at: Date.parse(v.at) }
          : fail(
              400,
              "give at (an ISO 8601 time in the last 30 days) or bookmark",
            );
    let name: string;
    let stub: {
      pitr(t: typeof to): Promise<{ bookmark: string; undo: string }>;
      restart(): Promise<void>;
    };
    if (object === "repo") {
      const r =
        parseRepo(str(v.name, "name", 200)) ??
        fail(400, "name must be owner/name");
      name = r.full;
      stub = repoStub(env, r.full);
    } else {
      name = str(v.name, "name", 100);
      stub = accountStubByLogin(env, name);
    }
    let done: { bookmark: string; undo: string };
    try {
      done = await stub.pitr(to);
    } catch (e) {
      // workerd keeps no history; Cloudflare refuses times outside the last 30 days.
      return json(
        { error: `point-in-time recovery refused: ${(e as Error).message}` },
        422,
      );
    }
    await stub.restart().catch(() => {}); // the object ends its session: this call always fails
    const after =
      object === "repo" ? await repoStub(env, name).recovered() : null;
    return json({
      object,
      name,
      bookmark: done.bookmark,
      undo: done.undo,
      ...(after !== null
        ? { packs: after.packs, missing_packs: after.missing }
        : {}),
    });
  }

  if (parts[0] === "orgs")
    return orgRoutes(req, env, url, auth, parts.slice(1));

  if (parts[0] === "repos" && parts.length === 1) {
    if (m === "GET") {
      const limit = limitParam(url, PAGE, PAGE);
      const after = url.searchParams.get("after") ?? "";
      const t = await TenantReads.homeTenant(env, reader);
      return namePage(
        url,
        t === undefined
          ? []
          : await tenantStub(env, t).repoPage(reader, after, limit),
        limit,
      );
    }
    if (m === "POST") {
      const v = await body(req);
      const name = str(v.name, "name", 100);
      if (!validRepoName(name)) fail(400, "invalid name");
      const owner = optStr(v.owner, "owner", 100) ?? ACCEPTANCE_ORG;
      // Site admins create anywhere; people in their own namespace; org owners in their org.
      if (!p.admin && owner.toLowerCase() !== p.name.toLowerCase()) {
        const view = await accountStubByLogin(env, owner).ownerView(p.name);
        if (view?.membership?.role !== "owner")
          fail(403, "only administrators, the owner, or the org's owners");
      }
      const writers = (v.writers ?? []) as unknown[];
      const readers = (v.readers ?? []) as unknown[];
      const collab = (v.collaborators ?? []) as unknown[];
      if (
        !Array.isArray(writers) ||
        !Array.isArray(readers) ||
        !Array.isArray(collab) ||
        !readers.every((x) => typeof x === "string")
      )
        fail(400, "bad writers/readers/collaborators");
      const grants = new Map<string, NewGrant>();
      for (const r of readers as string[])
        grants.set(r.toLowerCase(), {
          login: r,
          role: "read",
          refs: null,
          paths: null,
        });
      for (const w of writers) {
        const g: NewGrant =
          typeof w === "string"
            ? { login: w, role: "write", refs: null, paths: null }
            : typeof w === "object" &&
                w !== null &&
                typeof (w as { name?: unknown }).name === "string"
              ? {
                  login: (w as { name: string }).name,
                  role: "write",
                  refs:
                    (w as { refs?: unknown }).refs == null
                      ? null
                      : patterns((w as { refs: unknown }).refs, "refs"),
                  paths: pathsField((w as { paths?: unknown }).paths),
                }
              : fail(400, "bad writer");
        grants.set(g.login.toLowerCase(), g);
      }
      for (const x of collab) {
        const o = (x ?? {}) as Record<string, unknown>;
        const login = str(o.login ?? o.name, "collaborators[].login", 100);
        grants.set(login.toLowerCase(), {
          login,
          role: parseRole(o.role ?? o.permission),
          refs: o.refs == null ? null : patterns(o.refs, "refs"),
          paths: pathsField(o.paths),
        });
      }
      const visibility =
        v.visibility === undefined
          ? "private"
          : v.visibility === "private" || v.visibility === "public"
            ? v.visibility
            : fail(400, "visibility must be private or public");
      if (visibility === "public" && owner.toLowerCase() === ACCEPTANCE_ORG)
        fail(422, "acceptance repositories are always private");
      const prot =
        v.protected === undefined
          ? []
          : protectedList(v.protected, "protected");
      // Threat review H6: grants are added at once, so they may name only agents the creator or the
      // owner owns (checked in the directory's write); others are invited once it exists. A site
      // admin's repository in the acceptance org is POST /acceptance/repos (docs/API.md), whose
      // grants are direct like that endpoint's.
      const acceptancePath =
        !!p.admin && owner.toLowerCase() === ACCEPTANCE_ORG;
      const r = await createRepo(env, owner, name, {
        grants: [...grants.values()],
        visibility: visibility,
        protected: prot,
        by: auth.actor,
        ...(acceptancePath
          ? {}
          : { ownedBy: { logins: [p.name, owner], ownerless: !!p.admin } }),
      });
      if (typeof r === "object" && "notOwned" in r)
        fail(
          422,
          `${r.notOwned.join(", ")} can't be added when the repository is made: only agents you or ${owner} own can. Invite them once it exists (PUT /api/v3/repos/${owner}/${name}/collaborators/:username).`,
        );
      if (r === "exists") fail(409, "repo exists");
      if (r === "no owner") fail(422, `no account ${owner}`);
      if (typeof r === "object" && "refused" in r)
        fail(403, gitLine(r.refused, publicOrigin(env, url)));
      const ref = r as RepoRef;
      return json(
        {
          name: ref.handle,
          full_name: ref.full,
          owner: ref.owner,
          id: ref.id,
          visibility,
          url: `${publicOrigin(env, url)}${gitPath(ref)}`,
        },
        201,
      );
    }
  }

  if (parts[0] === "events" && parts.length === 1 && m === "GET")
    return events(env, url, reader, null, null);

  // Pull requests across every repository the caller reads (the Tenant's index; its rows keep the
  // internal `reviews` key and refs/reviews `source`, renamed here).
  if (parts[0] === "pulls" && parts.length === 1 && m === "GET") {
    const q = url.searchParams;
    const st = queryParam(q, "state");
    const order = q.get("order") ?? "recent";
    if (order !== "recent" && order !== "waiting")
      fail(400, "order must be recent or waiting");
    const repo = queryParam(q, "repo");
    // One repository's: its tenant's (public ones for anyone); otherwise the reader's home.
    const t =
      repo !== undefined
        ? await TenantReads.tenantOfRepo(env, repo)
        : await TenantReads.homeTenant(env, reader);
    const page = (
      t === undefined
        ? { reviews: [], cursor: null }
        : await tenantStub(env, t).reviewPage(reader, {
            kind: queryParam(q, "kind"),
            states:
              st !== undefined && st !== "all" ? st.split(",") : undefined,
            repo,
            order: order as "recent" | "waiting",
            after: queryParam(q, "after"),
            limit: limitParam(url, 50, 100),
          })
    ) as { reviews: Record<string, unknown>[]; cursor: string | null };
    const pulls = page.reviews.map((r) =>
      typeof r.source === "string" && r.source.startsWith("refs/reviews/")
        ? { ...r, source: `refs/pull/${r.id as number}/head` }
        : r,
    );
    return json({ pulls, cursor: page.cursor });
  }

  if (parts[0] === "agents" && m === "GET") {
    if (parts.length === 1) {
      const limit = limitParam(url, PAGE, PAGE);
      const pg = await TenantReads.principalsPage(
        env,
        reader,
        url.searchParams.get("after") ?? "",
        limit,
        null,
        url.searchParams.get("org"),
      );
      if (pg === null) return fail(404, "not found");
      const res = json(pg.items);
      if (pg.next !== null) {
        const next = new URL(url);
        next.searchParams.set("after", pg.next);
        res.headers.set("link", `<${next.pathname}${next.search}>; rel="next"`);
      }
      return res;
    }
    // Activity is the feed filtered by agent: visibility comes from the repositories, so an
    // unknown or invisible name just has no events.
    if (parts[1] !== undefined && parts[2] === "activity" && parts.length === 3)
      return events(env, url, reader, null, parts[1]);
    const one = (await TenantReads.principalsPage(env, reader, "", 1, parts[1]))
      ?.items[0];
    if (one === undefined) fail(404, "not found");
    if (parts.length === 2) return json(one);
  }
  return fail(404, "not found");
}

function me(p: Principal) {
  return { name: p.name, kind: p.kind, admin: p.admin };
}

export async function api(req: Request, env: Env, url: URL): Promise<Response> {
  return routeOrError(req, env, url);
}

async function routeOrError(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  try {
    return await route(req, env, url);
  } catch (e) {
    if (e instanceof HttpError)
      return json({ error: e.message, ...e.extra }, e.status);
    // A rate-limit refusal is the meter's to answer (index.ts limited()).
    if (e instanceof RateLimited) throw e;
    // A Repo store's refusal a method let escape: by name, since it crossed the stub without its class.
    if (isNamed(e, "StoreError") || isNamed(e, "NotFound")) {
      const status = statusOf(e);
      if (status !== undefined) return json({ error: e.message }, status);
    }
    console.error(e);
    return json({ error: "internal error" }, 500);
  }
}

// can(): who may do what to a repository (MODEL.md §2). Pure and synchronous: no I/O. The
// caller loads the Subject and the RepoPolicy once per request (auth/authorize.ts).
import { parseRepo } from "../accounts/names";
import { matchesAny, mostSpecific } from "../patterns";
import { inside } from "./paths";
import {
  ACTIONS,
  type Action,
  type ActionRule,
  maxRole,
  rank,
  type Role,
} from "./actions";

export type { Action, Role } from "./actions";

export interface TokenLimits {
  id: string;
  /** Fine-grained permissions by GitHub name: `{contents: "write", issues: "read"}`. */
  permissions: Record<string, "read" | "write">;
  /** `owner/name` list (any case), or every repository the account can reach. */
  repositories: string[] | "all";
  expiresAt: number | null;
  /** Ref patterns narrowing writes further (our addition); absent: none. */
  refs?: string[] | undefined;
  /** Folders and files narrowing writes further (auth/paths.ts); absent: every path. */
  paths?: string[] | undefined;
}

/**
 * An agent's grant (V2, program agents-tree.md): what it may do at most, the fine-grained token's
 * shape with repositories by id (renames never change what it covers). Every credential of the
 * agent carries it; a token narrows it further. Immutable: narrowing it means a new agent.
 */
export interface AgentGrant {
  permissions: Record<string, "read" | "write">;
  /** Repository ids, or every repository its roles reach. */
  repositories: number[] | "all";
  expiresAt: number | null;
  /**
   * Ref patterns narrowing its writes; undefined: no ref restriction. An empty list allows no ref
   * at all: parseGrant refuses one, but a stored grant may hold it (storedGrant keeps it), and it
   * must never read as unrestricted.
   */
  refs?: string[] | undefined;
  /**
   * Folders and files narrowing its writes (auth/paths.ts); undefined: every path. Its children's
   * must each lie inside one of these (accounts/grant.ts exceeds).
   */
  paths?: string[] | undefined;
}

/** One link of an agent's chain: its creator, the creator's creator, ... ending at a person. */
export interface ChainLink {
  id: number;
  login: string;
  type: "User" | "Bot";
}

/** An org membership as the owner's Account DO reports it (OwnerView.membership). */
export type Membership = {
  role: "member" | "owner";
  teams: string[];
  slugs?: string[];
};

/** Who is asking, from the credential (Account DO). */
export interface Subject {
  /** The account's id; null for a caller with no account: anonymous, the site administrator's token, a job. */
  id: number | null;
  login: string;
  type: "User" | "Bot" | "Anonymous";
  siteAdmin: boolean;
  /** A Bot's owner login. */
  owner: string | null;
  /** That owner's account id, when known (the author rule matches by it). */
  ownerId?: number | undefined;
  /** That owner's type, when known (`agent_owner.type`). */
  ownerType?: "User" | "Bot" | "Organization" | null;
  /** Memberships; only the repository owner's org needs to be loaded. Keyed by org login (any case). */
  orgs: Record<string, Membership>;
  /** An agent's grant (V2); absent for none: a person, or an agent made before V2 or by an administrator. */
  grant?: AgentGrant | undefined;
  /** An agent's chain (V2): its creator first, ending at a person; [] for a root and for a person. */
  chain: ChainLink[];
  /** V2-2: an org's agent whose creator left the org (its refusals say so, and how to adopt it). */
  stopped?: { reason: "creator_left"; org: string } | undefined;
  /** null: a session or full-access credential. */
  token: TokenLimits | null;
  /**
   * A job's GITHUB_TOKEN (auth/jobtoken.ts): the github-actions Bot with the write role on the
   * one repository the token names (by key r<id>, never by name) and no role anywhere else.
   * `token` carries its permissions, which cap that role.
   */
  job?: { repoKey: string } | undefined;
}

/** The repository's access table (Repo DO), plus the owner org's base role. */
export interface RepoPolicy {
  id: number;
  owner: string;
  /** The owner's account id; absent on repositories from before it was kept. */
  ownerId?: number | undefined;
  ownerType: "User" | "Organization";
  name: string;
  visibility: "private" | "public";
  /** The owner org's base role for its members (null: none, or a user-owned repo). */
  baseRole: Role | null;
  /** Direct grants, by login lowercased. */
  /** By lowercased login: a Map, so a login like `constructor` finds only its own grant. */
  collaborators: ReadonlyMap<
    string,
    { role: Role; refs: string[] | undefined; paths?: string[] | undefined }
  >;
  /**
   * The grants of the caller's teams in the owner org (and, asked with a chain, its ancestors'
   * teams), by the team's id (never reused; a recreated slug is a new team): not every team the
   * repository grants. Read once the owner's view says which teams those are (repo.ts access(),
   * subjectHere); empty where no membership is in play.
   */
  teams: Record<string, Role>;
  /** Protected ref patterns. */
  protected: string[];
  /**
   * Each protected pattern's rule, as far as pushes need it (collab's pulls/protection.ts; at
   * most 100). Absent, or a pattern missing here: the migrated rule (a pull request, no bypass,
   * admins included), which is what `protected` always meant.
   */
  protection?: ProtectionSummary[] | undefined;
  /** When the owner is a Bot: the Bot's owner login, who administers it (our addition). */
  botOwner?: string | undefined;
  /**
   * The subject's chain's memberships in the owner org, by login lowercased (V2): present when the
   * policy was asked with the chain (authorize()), and then each ancestor's role caps the subject's.
   * Their direct grants are in `collaborators`. Absent (a listing's policy): no cap is computed.
   */
  chainOrgs?: Record<string, Membership | null> | undefined;
}

/** A branch protection rule as can() sees it (data only: it crosses the RPC boundary). */
export interface ProtectionSummary {
  pattern: string;
  /** Changes go through a pull request (direct pushes refused, except for `bypass`). */
  pr: boolean;
  /** Logins who may push directly anyway. */
  bypass: string[];
  /** Teams of the owner org (by its id for each) whose members may too. Absent: none. */
  bypassTeams?: string[] | undefined;
  /** Off: repository admins bypass too. */
  enforceAdmins: boolean;
  /** Nothing changes the ref. */
  lock: boolean;
  /** Deleting the ref is allowed. */
  deletions: boolean;
  /** Read by the push hook (pulls/push.ts), not by can(). */
  forcePushes: boolean;
  linearHistory: boolean;
  /** The branch has a merge queue: its refs/heads/gh-readonly-queue/<branch>/* are the queue's alone. */
  queue?: boolean | undefined;
}

/** `delete`: the write deletes the ref (its own check: allow_deletions). */
export interface CanOpts {
  delete?: boolean | undefined;
  /** The ref doesn't exist yet (a push's old id is zero): what `refs/heads/ended/*` takes. */
  create?: boolean | undefined;
}

/**
 * An agent's ended work (program projects/runner/notebooks/server.md): when its session stops,
 * the runner keeps what wasn't pushed at `refs/heads/ended/<login>/<time>`, with a time such as
 * `20261213T2315Z` or `20261213T231507Z`. An agent may only create its own there, never update,
 * force or delete one, and only where it may write at all; there its grant's and chain's ref
 * limits don't apply (a fine-grained token's own refs, branch protection and path grants do).
 */
const ENDED = "refs/heads/ended/";
const ENDED_TIME = /^\d{8}T\d{4}(?:\d{2})?Z$/;

/** For an agent's write under refs/heads/ended/: null when it may, else why not. */
function endedRefusal(s: Subject, ref: string, opts: CanOpts): Decision | null {
  const rest = ref.slice(ENDED.length);
  const cut = rest.lastIndexOf("/");
  const login = rest.slice(0, cut);
  const time = rest.slice(cut + 1);
  const hint = `push to ${ENDED}${s.login}/<yyyymmddThhmmssZ>, a new ref`;
  if (cut <= 0 || lc(login) !== lc(s.login) || !ENDED_TIME.test(time))
    return deny(403, `${ENDED}* takes only an agent's own ended work`, hint);
  if (opts.create !== true || opts.delete === true)
    return deny(
      403,
      `ended work is kept as it was: ${ENDED}* is never updated or deleted`,
      hint,
    );
  return null;
}

export type Decision =
  | { ok: true; role: Role; bypass?: string | undefined }
  | {
      ok: false;
      status: 401 | 403 | 404;
      reason: string;
      hint?: string | undefined;
      readOnly?: true | undefined;
    };

const lc = (s: string) => s.toLowerCase();

function orgMembership(s: Subject, owner: string) {
  const want = lc(owner);
  for (const [k, v] of Object.entries(s.orgs)) if (lc(k) === want) return v;
  return undefined;
}

/** The highest role from every source except the direct collaborator grant. */
function inheritedRole(s: Subject, r: RepoPolicy): Role | null {
  if (s.siteAdmin) return "admin";
  if (s.type === "Anonymous") return r.visibility === "public" ? "read" : null;
  const me = lc(s.login);
  if (me === lc(r.owner)) return "admin";
  if (r.botOwner !== undefined && me === lc(r.botOwner)) return "admin";
  let role: Role | null = r.visibility === "public" ? "read" : null;
  if (r.ownerType === "Organization") {
    const m = orgMembership(s, r.owner);
    if (m?.role === "owner") return "admin";
    if (m !== undefined) {
      role = maxRole(role, r.baseRole);
      for (const t of m.teams) role = maxRole(role, r.teams[t] ?? null);
    }
  }
  return role;
}

/** The subject's role on the repository from its own sources: the highest of each (MODEL.md §2), or null. */
export function ownRole(s: Subject, r: RepoPolicy): Role | null {
  if (s.job !== undefined) return s.job.repoKey === `r${r.id}` ? "write" : null;
  const direct =
    s.type === "Anonymous"
      ? null
      : (r.collaborators.get(lc(s.login))?.role ?? null);
  return maxRole(inheritedRole(s, r), direct);
}

/**
 * Whether the subject is in the repository: it would hold a role there were the repository
 * private (an owner, a site administrator, a grant, an org's base role or a team, a job for it).
 * Anyone else reads it only because it's public, and sees its owner but not who else has access
 * (githost-product, 2026-12-12).
 */
export function inRepository(s: Subject, r: RepoPolicy): boolean {
  return roleOf(s, { ...r, visibility: "private" }) !== null;
}

/** An ancestor as a subject of its own (V2): its login, its membership here; never a site administrator's reach. */
function ancestorSubject(a: ChainLink, r: RepoPolicy): Subject {
  const m = r.chainOrgs?.[lc(a.login)] ?? undefined;
  return {
    id: a.id,
    login: a.login,
    type: a.type,
    siteAdmin: false,
    owner: null,
    orgs: m !== undefined ? { [r.owner]: m } : {},
    chain: [],
    token: null,
  };
}

/**
 * The lowest ancestor's role, when it is below `own` (V2: grants only narrow): `{login, role}`, or
 * null when nothing caps. Asked only with the chain's facts (r.chainOrgs).
 */
export function chainCap(
  s: Subject,
  r: RepoPolicy,
  own: Role | null,
): { login: string; role: Role | null } | null {
  if (s.chain.length === 0 || r.chainOrgs === undefined || own === null)
    return null;
  let cap: { login: string; role: Role | null } | null = null;
  for (const a of s.chain) {
    const role = ownRole(ancestorSubject(a, r), r);
    if (rank(role) < rank(cap !== null ? cap.role : own))
      cap = { login: a.login, role };
  }
  return cap;
}

/** The subject's role on the repository: its own, capped by its chain's (V2), or null. */
export function roleOf(s: Subject, r: RepoPolicy): Role | null {
  const own = ownRole(s, r);
  const cap = chainCap(s, r, own);
  return cap !== null ? cap.role : own;
}

/**
 * GitHub's author_association, as stored when a pull request opens (pulls/store.ts): as-of-open,
 * for display and payloads only. Trust decisions (CI's fork-run approval) check can() live. OWNER: the repository's owner;
 * COLLABORATOR: a direct grant of write or more; MEMBER: write or more from any other source (the
 * owner org's base role or ownership, a team, a Bot's owner, a site admin). Ours, unlike GitHub's:
 * an org member without write is not MEMBER. CONTRIBUTOR (merged here before) is decided in the
 * Repo DO, which sees the history; here it is NONE.
 */
export type Association =
  | "OWNER"
  | "MEMBER"
  | "COLLABORATOR"
  | "CONTRIBUTOR"
  | "NONE";
export function association(s: Subject, r: RepoPolicy | null): Association {
  if (r === null || s.type === "Anonymous") return "NONE";
  if (lc(s.login) === lc(r.owner)) return "OWNER";
  if (rank(r.collaborators.get(lc(s.login))?.role ?? null) >= rank("write"))
    return "COLLABORATOR";
  return rank(inheritedRole(s, r)) >= rank("write") ? "MEMBER" : "NONE";
}

/**
 * Ref pattern lists that limit the subject's writes; a ref must match every one. The
 * collaborator grant's patterns apply unless another source already gives write without
 * them; a token's patterns always narrow further.
 */
export function refScopes(s: Subject, r: RepoPolicy): string[][] {
  const out: string[][] = [];
  const g =
    s.type === "Anonymous" || s.job !== undefined
      ? undefined
      : r.collaborators.get(lc(s.login));
  if (g?.refs !== undefined && rank(inheritedRole(s, r)) < rank("write"))
    out.push(g.refs);
  if (s.token?.refs !== undefined) out.push(s.token.refs);
  if (s.grant?.refs !== undefined) out.push(s.grant.refs);
  // V2: an ancestor's own ref-scoped grant scopes its agents too.
  if (r.chainOrgs !== undefined)
    for (const a of s.chain) {
      const ag = ancestorSubject(a, r);
      const ga = r.collaborators.get(lc(a.login));
      if (ga?.refs !== undefined && rank(inheritedRole(ag, r)) < rank("write"))
        out.push(ga.refs);
    }
  return out;
}

/** A limit on the folders and files a subject may change, and whose it is (for the refusal). */
export interface PathScope {
  /** Whose limit this is: "builder-7's grant", "this token", "lead-2's grant (builder-7's creator)". */
  source: string;
  /** Folders (`projects/geocoding/`) and files (`AGENTS.md`): auth/paths.ts. */
  paths: string[];
}

/**
 * The path limits on the subject's writes to this repository; a change must lie inside every one.
 * [] when it isn't path-limited: no check, and nothing to pay. Sources as refScopes: the direct
 * grant's paths unless another source already gives write without them, the token's and the
 * agent's grant's always, and an ancestor's own path-limited grant.
 */
export function pathScopes(s: Subject, r: RepoPolicy): PathScope[] {
  const out: PathScope[] = [];
  if (s.type === "Anonymous" || s.job !== undefined) return out;
  const g = r.collaborators.get(lc(s.login));
  if (g?.paths !== undefined && rank(inheritedRole(s, r)) < rank("write"))
    out.push({ source: `${s.login}'s grant`, paths: g.paths });
  if (s.token?.paths !== undefined)
    out.push({ source: "this token", paths: s.token.paths });
  if (s.grant?.paths !== undefined)
    out.push({ source: `${s.login}'s agent grant`, paths: s.grant.paths });
  if (r.chainOrgs !== undefined)
    for (const a of s.chain) {
      const ga = r.collaborators.get(lc(a.login));
      if (
        ga?.paths !== undefined &&
        rank(inheritedRole(ancestorSubject(a, r), r)) < rank("write")
      )
        out.push({
          source: `${a.login}'s grant (${s.login}'s creator)`,
          paths: ga.paths,
        });
    }
  return out;
}

/** A path write's refusal. */
export type PathRefusal = {
  ok: false;
  status: 403;
  reason: string;
  /** The first path outside, or null when the change couldn't be read whole. */
  path: string | null;
  source: string;
};

/**
 * Whether every changed path lies inside every scope; the first refusal names the path and the
 * scope. `complete` false: the list was capped, so a path-limited writer fails closed.
 */
export function pathsAllowed(
  scopes: readonly PathScope[],
  changed: readonly string[],
  complete: boolean,
): { ok: true } | PathRefusal {
  if (scopes.length === 0) return { ok: true };
  for (const p of changed)
    for (const sc of scopes)
      if (!sc.paths.some((e) => inside(p, e)))
        return {
          ok: false,
          status: 403,
          reason: `${sc.source} allows writing ${sc.paths.join(", ")} only; this changes ${p}`,
          path: p,
          source: sc.source,
        };
  if (!complete)
    return {
      ok: false,
      status: 403,
      reason: `this change is larger than githost checks against ${scopes[0]!.source} at once; make it smaller`,
      path: null,
      source: scopes[0]!.source,
    };
  return { ok: true };
}

/** What judges pushes: an admin's to change, or a path grant's that names it (pushhooks/push.ts). */
export const HOOKS_PATH = ".githost/register.ts";

/**
 * A write's paths (a merge's, a server-side commit's): pathsAllowed with the subject's scopes, and,
 * on the default branch, `.githost/register.ts` an admin's or a path grant's that names it, as
 * pushes are (pushhooks/push.ts). Pure: no I/O.
 */
export function pathsWritable(
  s: Subject,
  r: RepoPolicy,
  role: Role,
  changed: readonly string[],
  opts: { complete: boolean; toDefault: boolean },
): { ok: true } | PathRefusal {
  const scopes = pathScopes(s, r);
  if (scopes.length > 0) return pathsAllowed(scopes, changed, opts.complete);
  if (opts.toDefault && role !== "admin" && changed.includes(HOOKS_PATH))
    return {
      ok: false,
      status: 403,
      reason: `only a repository admin, or a grant naming .githost/, can change the hooks (${HOOKS_PATH})`,
      path: HOOKS_PATH,
      source: "the repository's hooks",
    };
  return { ok: true };
}

/**
 * A caller's path check for writes whose paths are read only when they matter (a merge's, an
 * enqueue's, a queue landing's: the engine lists them). `needed`: whether this write must read
 * its paths at all (a path grant, or the hooks rule on the default branch for a non-admin);
 * `check`: pathsWritable on them.
 */
export interface PathGate {
  /**
   * The subject's write is path-limited: a write its check let through changes only paths its
   * grants name, so a change to the hooks is one a grant naming .githost/ allows (pushhooks/push.ts
   * `hooksGranted`, as git.ts passes it).
   */
  limited: boolean;
  needed(toDefault: boolean): boolean;
  check(
    changed: readonly string[],
    complete: boolean,
    toDefault: boolean,
  ): { ok: true } | PathRefusal;
}

/** The PathGate for `s` on `r` (none to check without a policy). */
export function pathGate(
  s: Subject,
  r: RepoPolicy | null,
  role: Role | null,
): PathGate {
  if (r === null)
    return { limited: false, needed: () => false, check: () => ({ ok: true }) };
  const limited = pathScopes(s, r).length > 0;
  const at = role ?? "read";
  return {
    limited,
    needed: (toDefault) => limited || (toDefault && at !== "admin"),
    check: (changed, complete, toDefault) =>
      pathsWritable(s, r, at, changed, { complete, toDefault }),
  };
}

function tokenCoversRepo(t: TokenLimits, r: RepoPolicy): boolean {
  if (t.repositories === "all") return true;
  const full = lc(`${r.owner}/${r.name}`);
  return t.repositories.some((x) => lc(x) === full);
}

/**
 * The account-level writes a fine-grained token may make, when the route opts in: creating a
 * repository (GitHub's rule), and "own-inbox": acknowledging or reading what the caller's own
 * Inbox showed it (events/notifications.ts). Those change no account or organization setting,
 * only the caller's read state, so a token narrowed to one repository may still make them.
 */
export type FineGrainedOptIn = "create-repository" | "own-inbox";

/**
 * A fine-grained token on an account- or org-level write: the refusal's message, or null if
 * allowed. Its repositories and permissions describe repositories, so these writes are refused
 * unless the route opts in. The one opt-in is GitHub's rule: creating a repository, with every
 * repository (not a list) and administration: write. The account's own role still decides where.
 */
export function fineGrainedWrite(
  t: TokenLimits,
  optIn?: FineGrainedOptIn,
): string | null {
  if (optIn === "own-inbox") return null;
  if (optIn !== "create-repository")
    return "fine-grained tokens can't change accounts or organizations; use a session or a full-access token";
  if (t.repositories === "all" && t.permissions.administration === "write")
    return null;
  return 'fine-grained tokens can\'t create repositories without repositories "all" and administration: write; use a session or a full-access token';
}

/**
 * What a fine-grained token limited to some repositories may see of an account's own lists (its
 * inbox, watches, mutes, an org team's repositories): their full names (`owner/name`, lowercased,
 * as those lists keep them; events/slots.ts inScope); undefined for every repository (a session, a
 * full-access token, a token for "all").
 */
export function tokenScope(t: TokenLimits | null): string[] | undefined {
  if (t === null || t.repositories === "all") return undefined;
  return t.repositories.flatMap((x) => {
    const rn = parseRepo(x);
    return rn !== undefined ? [rn.full.toLowerCase()] : [];
  });
}

/** A token's repository list as the Tenants name repositories (lowercased handles); "all" without a limit. */
export function tokenHandles(t: TokenLimits | null): string[] | "all" {
  if (t === null || t.repositories === "all") return "all";
  return t.repositories.flatMap((x) => {
    const rn = parseRepo(x);
    return rn !== undefined ? [lc(rn.handle)] : [];
  });
}

const deny = (
  status: 401 | 403 | 404,
  reason: string,
  hint?: string,
): Decision =>
  hint !== undefined
    ? { ok: false, status, reason, hint }
    : { ok: false, status, reason };

/** May `s` do `action` on `r` (at `ref`, for actions that name one)? */
export function can(
  s: Subject,
  r: RepoPolicy,
  action: Action,
  ref?: string,
  opts: CanOpts = {},
): Decision {
  // Own keys only: a cast string ("constructor", say) is no action and finds no rule.
  const rule: ActionRule | undefined = Object.hasOwn(ACTIONS, action)
    ? ACTIONS[action]
    : undefined;
  if (rule === undefined) return deny(403, `unknown action ${action}`);
  const own = ownRole(s, r);
  const cap = chainCap(s, r, own);
  const role = cap !== null ? cap.role : own;
  // Narrowing is never silent (V2): an agent capped by its chain hears by whom.
  const left =
    cap !== null && s.stopped !== undefined && s.chain[0]?.login === cap.login
      ? s.stopped.org
      : undefined;
  const limited =
    left !== undefined
      ? `its creator left ${left}; an org owner can adopt it (POST /api/v3/users/${s.login}/adopt)`
      : cap !== null
        ? `limited to what ${cap.login} can do (${cap.role ?? "no access"} here)`
        : null;
  if (own === null)
    return s.type === "Anonymous"
      ? deny(401, "authentication required")
      : deny(404, "repository not found");
  // An agent's grant bounds what it reaches before its chain does: outside it, the repository isn't there.
  if (s.grant !== undefined) {
    if (s.grant.expiresAt !== null && s.grant.expiresAt <= Date.now())
      return deny(
        401,
        "this agent's grant has expired",
        "its creator makes a new agent",
      );
    if (s.grant.repositories !== "all" && !s.grant.repositories.includes(r.id))
      return deny(
        404,
        "repository not found",
        "this agent's grant doesn't include this repository",
      );
  }
  if (role === null)
    return deny(
      403,
      limited!,
      `${cap!.login} needs a role on ${r.owner}/${r.name} first`,
    );
  // Anonymous callers (public repositories) only read.
  if (s.type === "Anonymous" && !action.endsWith(":read"))
    return deny(401, "authentication required");
  if (s.token !== null) {
    if (s.token.expiresAt !== null && s.token.expiresAt <= Date.now())
      return deny(401, "token expired");
    if (!tokenCoversRepo(s.token, r))
      return deny(
        404,
        "repository not found",
        "this token is not granted this repository",
      );
    for (const [perm, level] of rule.token) {
      const have = s.token.permissions[perm];
      if (have === undefined || (level === "write" && have !== "write"))
        return deny(
          403,
          `token lacks ${perm}:${level}`,
          `create a token with ${perm}: ${level} for ${r.owner}/${r.name}`,
        );
    }
  }
  if (s.grant !== undefined) {
    const g = s.grant;
    for (const [perm, level] of rule.token) {
      const have = g.permissions[perm];
      if (have === undefined || (level === "write" && have !== "write"))
        return deny(
          403,
          `outside this agent's grant: ${perm}:${level}`,
          "its creator makes a new agent with a grant that includes it",
        );
    }
  }
  if (rank(role) < rank(rule.min)) {
    // What was tried and the role it needs, in plain words (never the action's internal name).
    const ro = rank(role) < rank("write") && rank(rule.min) >= rank("write");
    const reason = `${rule.does} needs the ${rule.min} role (you have ${role}${limited !== null && rank(own) >= rank(rule.min) ? `, ${limited}` : ""})`;
    // `readOnly`: git's refusal keeps its old words in front (index.ts), for clients that match them.
    return ro
      ? {
          ok: false,
          status: 403,
          reason,
          hint: "open a pull request or ask an admin for write access",
          readOnly: true,
        }
      : deny(403, reason);
  }
  if (rule.ref === undefined) return { ok: true, role };
  // Without a ref this is the coarse check (may the subject do it to some ref?); callers
  // check each ref they touch again.
  if (ref === undefined) return { ok: true, role };
  if (rule.ref === "write") {
    // Review refs: any writer may propose a change to any branch (policy.ts validates the ref).
    if (ref.startsWith("refs/for/")) return { ok: true, role };
    if (ref.startsWith("refs/reviews/"))
      return deny(403, "refs/reviews/* is managed by the server");
    // Kept tips (repo.ts ARCHIVE_PREFIX): written only when an update replaces a tip.
    if (ref.startsWith("refs/archive/"))
      return deny(
        403,
        "refs/archive/* is kept by the server",
        "restore a kept tip with POST /api/v3/repos/{owner}/{repo}/archived-refs/restore",
      );
  }
  // An agent's ended work, beside its ref scope: its own new ref only, wherever it may write.
  const ended =
    rule.ref === "write" && s.type === "Bot" && ref.startsWith(ENDED);
  if (ended) {
    const no = endedRefusal(s, ref, opts);
    if (no !== null) return no;
  }
  // There, a fine-grained token's own refs still narrow it (its holder chose them); the grant's,
  // the collaborator's and the chain's ref limits don't.
  const outside = (
    ended
      ? s.token?.refs !== undefined
        ? [s.token.refs]
        : []
      : refScopes(s, r)
  ).find((scope) => !matchesAny(ref, scope));
  if (outside !== undefined)
    return deny(
      403,
      "not permitted: outside this agent's ref scope",
      `push to ${outside.join(" or ")}, or open a pull request (git push origin HEAD:refs/for/<branch>)`,
    );
  if (rule.ref === "write") {
    // A merge queue's temporary branches (pulls/queue.ts) are written by the queue only, as on GitHub.
    if (queueOwns(r, ref))
      return deny(
        403,
        "refs/heads/gh-readonly-queue/* is managed by the merge queue",
        "add the pull request to the merge queue instead (gh pr merge --auto)",
      );
    // Branch protection, last: it never widens a token's or an agent's ref scope (above).
    const p = protectionOf(r, ref);
    if (p !== null) {
      const short = ref.replace(/^refs\/heads\//, "");
      if (p.lock)
        return deny(
          403,
          "protected: the branch is locked",
          "a maintainer unlocks it in its protection rule (lock_branch)",
        );
      if (opts.delete === true)
        return p.deletions
          ? { ok: true, role }
          : deny(
              403,
              "protected: deleting it is not allowed",
              "a maintainer allows it in its protection rule (allow_deletions)",
            );
      if (p.pr) {
        const bypass =
          p.bypass.some((b) => lc(b) === lc(s.login)) ||
          (p.bypassTeams !== undefined &&
            p.bypassTeams.length > 0 &&
            (orgMembership(s, r.owner)?.teams ?? []).some((t) =>
              p.bypassTeams!.includes(t),
            )) ||
          (role === "admin" && !p.enforceAdmins);
        if (!bypass)
          return deny(
            403,
            `protected: merge a pull request instead (git push origin HEAD:refs/for/${short})`,
            `git push origin HEAD:refs/for/${short}`,
          );
        return { ok: true, role, bypass: p.pattern };
      }
    }
  }
  return { ok: true, role };
}

const MIGRATED = {
  pr: true,
  bypass: [],
  enforceAdmins: true,
  lock: false,
  deletions: false,
  forcePushes: false,
  linearHistory: false,
};

/** The protection rule for `ref` (most specific pattern first), or null if unprotected. */
export function protectionOf(
  r: RepoPolicy,
  ref: string,
): ProtectionSummary | null {
  const p = mostSpecific(
    ref,
    r.protected.map((pattern) => ({ pattern })),
  );
  if (p === null) return null;
  const n = (x: string) => (x.startsWith("refs/") ? x : `refs/heads/${x}`);
  return (
    r.protection?.find((x) => n(x.pattern) === n(p.pattern)) ?? {
      pattern: p.pattern,
      ...MIGRATED,
    }
  );
}

const QUEUE_PREFIX = "refs/heads/gh-readonly-queue/";

/**
 * Is `ref` under refs/heads/gh-readonly-queue/<base>/ for a base whose rule has a merge queue?
 * A base may hold slashes, so each split point is tried (bounded by the ref's slashes). Without
 * a merge queue on the base, such a ref is an ordinary branch, as it always was.
 */
export function queueOwns(r: RepoPolicy, ref: string): boolean {
  if (
    !ref.startsWith(QUEUE_PREFIX) ||
    r.protection?.some((p) => p.queue === true) !== true
  )
    return false;
  const rest = ref.slice(QUEUE_PREFIX.length);
  for (let i = rest.indexOf("/"); i > 0; i = rest.indexOf("/", i + 1))
    if (protectionOf(r, `refs/heads/${rest.slice(0, i)}`)?.queue === true)
      return true;
  return false;
}

// ---- delegation (program projects/platform/notebooks/delegation.md) ----

/** A principal as delegation records it: the stable id first; the login for display. */
export interface PrincipalRef {
  /** null: not known by id yet (matched by login), as for an ask of a login with no account. */
  id: number | null;
  login: string;
  type?: "User" | "Bot";
}

/** Two ids name the same account: both known and equal (two missing ids name nobody in common). */
export const sameId = (a: number | null, b: number | null): boolean =>
  a !== null && a === b;

/** The same principal: by id when either is known, else by login (any case). */
export const samePrincipal = (
  a: Pick<PrincipalRef, "id" | "login">,
  b: Pick<PrincipalRef, "id" | "login">,
): boolean =>
  a.id !== null || b.id !== null
    ? sameId(a.id, b.id)
    : a.login.toLowerCase() === b.login.toLowerCase();

export type DecisionKind = "review" | "merge" | "run_approval" | "ask";
export type DecisionAct = "approve" | "feedback" | "delegate" | "take_back";

/** What canDecide needs to know about a Decision (repo/decisions.ts loads it). */
export interface DecisionFacts {
  kind: DecisionKind;
  /** The ref the decision is about (a pull request's base, a run's head ref), or null. */
  ref: string | null;
  state: "open" | "approved" | "feedback" | "taken_back";
  asked_of: PrincipalRef;
  /** Who decides now: asked_of, or the last hop's delegate. */
  holder: PrincipalRef;
  /** Delegators in order (asked_of first); ≤ MAX_CHAIN hops. */
  chain: { from: PrincipalRef; to: PrincipalRef }[];
  /** The change's author (null for an ask). */
  author: { login: string; id: number | null } | null;
}

/** Who is acting: from authorize() (role from roleOf, so a delegation never raises it). */
export interface Decider {
  /** null: a caller with no account (anonymous, the site administrator's token, a job). */
  id: number | null;
  login: string;
  type: "User" | "Bot" | "Anonymous";
  /** A Bot's owner login. */
  owner: string | null;
  /** That owner's account id, when known; the author rule matches by it before the login. */
  ownerId?: number | null;
  /** V2: an agent's chain ids (its creators up to a person); an agent whose chain holds the author is the author's side. */
  chainIds?: number[] | undefined;
  role: Role | null;
  siteAdmin?: boolean | undefined;
}

export const MAX_CHAIN = 3;

export type DecideResult =
  | { ok: true; counts: boolean; reason?: string | undefined }
  | { ok: false; status: 403 | 409 | 422; reason: string };

/** The role a decision kind's "yes" needs to count (and, for merge and run approval, to be given at all). */
export const DECISION_ROLE: Record<DecisionKind, Role | null> = {
  review: "write",
  merge: "write",
  run_approval: "write",
  ask: null,
};

/**
 * Is `who` the change's author for approval's purposes: the author itself, or a Bot the author
 * owns (a person doesn't approve their own work through their own agent). An agent's owner is
 * not: a person's review of their agent's work counts, and agents with one owner may review
 * each other; whether more is needed is the repository's policy. By id where both ids are
 * known (a re-registered login is someone else); by login, case-insensitively, only for rows
 * from before ids were kept.
 */
export function isAuthorish(
  who: Pick<
    Decider,
    "id" | "login" | "type" | "owner" | "ownerId" | "chainIds"
  >,
  author: DecisionFacts["author"],
): boolean {
  if (author === null) return false;
  if (
    lc(who.login) === lc(author.login) &&
    (author.id == null || author.id === who.id)
  )
    return true;
  if (who.type !== "Bot") return false;
  // V2: any agent whose chain includes the author (its creator, or theirs), by id.
  if (author.id != null && who.chainIds?.includes(author.id) === true)
    return true;
  if (author.id != null && who.ownerId != null)
    return who.ownerId === author.id;
  return who.owner !== null && lc(who.owner) === lc(author.login);
}

/**
 * May `who` take `act` on the decision `d`? Pure. Delegation transfers the decision, never a
 * bypass: the final decider is checked against the author rule whatever the chain was, and
 * its own role decides whether a "yes" counts.
 */
export function canDecide(
  d: DecisionFacts,
  who: Decider,
  act: DecisionAct,
  opts: { to?: PrincipalRef | undefined } = {},
): DecideResult {
  const no = (status: 403 | 409 | 422, reason: string): DecideResult => ({
    ok: false,
    status,
    reason,
  });
  // An actor without an account id (the site administrator's token, a job) may act where its
  // role lets it. It is matched as a principal is (samePrincipal): by id when either side has
  // one, so it never matches an account's place in a decision, and by login only against a place
  // that has no id either (its own; "admin" is a reserved login no account takes). The
  // /decisions routes refuse a caller without one first (api/decisions.ts needUser).
  if (who.type === "Anonymous") return no(403, "sign in to decide");
  if (d.state !== "open")
    return no(409, `this decision is already ${d.state.replace("_", " ")}`);
  if (act === "take_back") {
    // Anyone earlier in the chain (whoever delegated it) takes it back while it is open.
    if (!d.chain.some((h) => samePrincipal(h.from, who)))
      return no(
        403,
        "only someone who delegated this decision can take it back",
      );
    return { ok: true, counts: false };
  }
  if (!samePrincipal(who, d.holder))
    return no(403, `this decision is ${d.holder.login}'s to make`);
  if (act === "delegate") {
    const to = opts.to;
    if (to === undefined) return no(422, "delegate: name who decides (to)");
    if (samePrincipal(to, who))
      return no(422, "delegate: you already decide this");
    if (d.chain.length >= MAX_CHAIN)
      return no(
        422,
        `delegate: a decision is delegated at most ${MAX_CHAIN} times`,
      );
    if (
      samePrincipal(to, d.asked_of) ||
      d.chain.some((h) => samePrincipal(h.from, to) || samePrincipal(h.to, to))
    )
      return no(422, `delegate: ${to.login} already had this decision`);
    return { ok: true, counts: false };
  }
  if (act === "feedback") return { ok: true, counts: false };
  // approve
  if (isAuthorish(who, d.author))
    return no(
      403,
      d.chain.length > 0
        ? "the author's side can't approve its own change, even when delegated"
        : "the author can't approve its own change",
    );
  const need = DECISION_ROLE[d.kind];
  if (need !== null && rank(who.role) < rank(need) && who.siteAdmin !== true) {
    // Never raised by delegation: a review approval without write is recorded but doesn't count.
    if (d.kind === "review")
      return {
        ok: true,
        counts: false,
        reason: `${who.login} doesn't have write access, so the approval doesn't count toward required reviews`,
      };
    return no(
      403,
      `${d.kind === "merge" ? "merging" : "approving a run"} needs the ${need} role (${who.login} has ${who.role ?? "none"})`,
    );
  }
  return { ok: true, counts: true };
}

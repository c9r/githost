// can(): who may do what to a repository (MODEL.md §2). Pure and synchronous: no I/O. The
// caller loads the Subject and the RepoPolicy once per request (auth/authorize.ts).
import { matchesAny, mostSpecific } from "../patterns";
import { ACTIONS, type Action, type ActionRule, maxRole, rank, type Role } from "./actions";

export type { Action, Role } from "./actions";

export interface TokenLimits {
  id: string;
  /** Fine-grained permissions by GitHub name: `{contents: "write", issues: "read"}`. */
  permissions: Record<string, "read" | "write">;
  /** `owner/name` list (any case), or every repository the account can reach. */
  repositories: string[] | "all";
  expiresAt: number | null;
  /** Ref patterns narrowing writes further (our addition), or null. */
  refs?: string[] | null;
}

/** Who is asking, from the credential (Account DO). */
export interface Subject {
  id: number;
  login: string;
  type: "User" | "Bot" | "Anonymous";
  siteAdmin: boolean;
  /** A Bot's owner login. */
  owner: string | null;
  /** Memberships; only the repository owner's org needs to be loaded. Keyed by org login (any case). */
  orgs: Record<string, { role: "member" | "owner"; teams: string[]; slugs?: string[] }>;
  /** null: a session or full-access credential. */
  token: TokenLimits | null;
  /**
   * A job's GITHUB_TOKEN (auth/jobtoken.ts): the github-actions Bot with the write role on the
   * one repository the token names (by key r<id>, never by name) and no role anywhere else.
   * `token` carries its permissions, which cap that role.
   */
  job?: { repoKey: string };
}

/** The repository's access table (Repo DO), plus the owner org's base role. */
export interface RepoPolicy {
  id: number;
  owner: string;
  /** The owner's account id (null on repositories from before it was kept). */
  ownerId?: number | null;
  ownerType: "User" | "Organization";
  name: string;
  visibility: "private" | "public";
  /** The owner org's base role for its members (null: none, or a user-owned repo). */
  baseRole: Role | null;
  /** Direct grants, by login lowercased. */
  collaborators: Record<string, { role: Role; refs: string[] | null }>;
  /** Team grants, by the team's id (never reused; a recreated slug is a new team). */
  teams: Record<string, Role>;
  /** Protected ref patterns. */
  protected: string[];
  /**
   * Each protected pattern's rule, as far as pushes need it (collab's pulls/protection.ts; at
   * most 100). Absent, or a pattern missing here: the migrated rule (a pull request, no bypass,
   * admins included), which is what `protected` always meant.
   */
  protection?: ProtectionSummary[];
  /** When the owner is a Bot: the Bot's owner login, who administers it (our addition). */
  botOwner?: string | null;
}

/** A branch protection rule as can() sees it (data only: it crosses the RPC boundary). */
export interface ProtectionSummary {
  pattern: string;
  /** Changes go through a pull request (direct pushes refused, except for `bypass`). */
  pr: boolean;
  /** Logins who may push directly anyway. */
  bypass: string[];
  /** Off: repository admins bypass too. */
  enforceAdmins: boolean;
  /** Nothing changes the ref. */
  lock: boolean;
  /** Deleting the ref is allowed. */
  deletions: boolean;
  /** Read by the push hook (pulls/push.ts), not by can(). */
  forcePushes: boolean;
  linearHistory: boolean;
}

/** `delete`: the write deletes the ref (its own check: allow_deletions). */
export interface CanOpts {
  delete?: boolean;
}

export type Decision =
  | { ok: true; role: Role; bypass?: string }
  | { ok: false; status: 401 | 403 | 404; reason: string; hint?: string };

const lc = (s: string) => s.toLowerCase();

function orgMembership(s: Subject, owner: string) {
  const want = lc(owner);
  for (const [k, v] of Object.entries(s.orgs)) if (lc(k) === want) return v;
  return null;
}

/** The highest role from every source except the direct collaborator grant. */
function inheritedRole(s: Subject, r: RepoPolicy): Role | null {
  if (s.siteAdmin) return "admin";
  if (s.type === "Anonymous") return r.visibility === "public" ? "read" : null;
  const me = lc(s.login);
  if (me === lc(r.owner)) return "admin";
  if (r.botOwner && me === lc(r.botOwner)) return "admin";
  let role: Role | null = r.visibility === "public" ? "read" : null;
  if (r.ownerType === "Organization") {
    const m = orgMembership(s, r.owner);
    if (m?.role === "owner") return "admin";
    if (m) {
      role = maxRole(role, r.baseRole);
      for (const t of m.teams) role = maxRole(role, r.teams[t] ?? null);
    }
  }
  return role;
}

/** The subject's role on the repository: the highest of every source (MODEL.md §2), or null. */
export function roleOf(s: Subject, r: RepoPolicy): Role | null {
  if (s.job) return s.job.repoKey === `r${r.id}` ? "write" : null;
  const direct = s.type === "Anonymous" ? null : (r.collaborators[lc(s.login)]?.role ?? null);
  return maxRole(inheritedRole(s, r), direct);
}

/**
 * GitHub's author_association, as stored when a pull request opens (pulls/store.ts): as-of-open,
 * for display and payloads only. Trust decisions (CI's fork-run approval) check can() live. OWNER: the repository's owner;
 * COLLABORATOR: a direct grant of write or more; MEMBER: write or more from any other source (the
 * owner org's base role or ownership, a team, a Bot's owner, a site admin). Ours, unlike GitHub's:
 * an org member without write is not MEMBER. CONTRIBUTOR (merged here before) is decided in the
 * Repo DO, which sees the history; here it is NONE.
 */
export type Association = "OWNER" | "MEMBER" | "COLLABORATOR" | "CONTRIBUTOR" | "NONE";
export function association(s: Subject, r: RepoPolicy | null): Association {
  if (!r || s.type === "Anonymous") return "NONE";
  if (lc(s.login) === lc(r.owner)) return "OWNER";
  if (rank(r.collaborators[lc(s.login)]?.role ?? null) >= rank("write")) return "COLLABORATOR";
  return rank(inheritedRole(s, r)) >= rank("write") ? "MEMBER" : "NONE";
}

/**
 * Ref pattern lists that limit the subject's writes; a ref must match every one. The
 * collaborator grant's patterns apply unless another source already gives write without
 * them; a token's patterns always narrow further.
 */
export function refScopes(s: Subject, r: RepoPolicy): string[][] {
  const out: string[][] = [];
  const g = s.type === "Anonymous" || s.job ? undefined : r.collaborators[lc(s.login)];
  if (g?.refs && rank(inheritedRole(s, r)) < rank("write")) out.push(g.refs);
  if (s.token?.refs) out.push(s.token.refs);
  return out;
}

function tokenCoversRepo(t: TokenLimits, r: RepoPolicy): boolean {
  if (t.repositories === "all") return true;
  const full = lc(`${r.owner}/${r.name}`);
  return t.repositories.some((x) => lc(x) === full);
}

const deny = (status: 401 | 403 | 404, reason: string, hint?: string): Decision => (hint ? { ok: false, status, reason, hint } : { ok: false, status, reason });

/** May `s` do `action` on `r` (at `ref`, for actions that name one)? */
export function can(s: Subject, r: RepoPolicy, action: Action, ref?: string, opts: CanOpts = {}): Decision {
  const rule: ActionRule = ACTIONS[action];
  if (!rule) return deny(403, `unknown action ${action}`);
  const role = roleOf(s, r);
  if (!role) return s.type === "Anonymous" ? deny(401, "authentication required") : deny(404, "repository not found");
  // Anonymous callers (public repositories) only read.
  if (s.type === "Anonymous" && !action.endsWith(":read")) return deny(401, "authentication required");
  if (s.token) {
    if (s.token.expiresAt !== null && s.token.expiresAt <= Date.now()) return deny(401, "token expired");
    if (!tokenCoversRepo(s.token, r)) return deny(404, "repository not found", "this token is not granted this repository");
    for (const [perm, level] of rule.token) {
      const have = s.token.permissions[perm];
      if (!have || (level === "write" && have !== "write"))
        return deny(403, `token lacks ${perm}:${level}`, `create a token with ${perm}: ${level} for ${r.owner}/${r.name}`);
    }
  }
  if (rank(role) < rank(rule.min)) {
    const ro = rank(role) < rank("write") && rank(rule.min) >= rank("write");
    return deny(403, ro ? "forbidden: read-only access" : `${action} needs the ${rule.min} role (you have ${role})`, ro ? "open a review or ask an admin for write access" : undefined);
  }
  if (!rule.ref) return { ok: true, role };
  // Without a ref this is the coarse check (may the subject do it to some ref?); callers
  // check each ref they touch again.
  if (ref === undefined) return { ok: true, role };
  if (rule.ref === "write") {
    // Review refs: any writer may propose a change to any branch (policy.ts validates the ref).
    if (ref.startsWith("refs/for/")) return { ok: true, role };
    if (ref.startsWith("refs/reviews/")) return deny(403, "refs/reviews/* is managed by the server");
  }
  const outside = refScopes(s, r).find((scope) => !matchesAny(ref, scope));
  if (outside)
    return deny(403, "not permitted: outside this agent's ref scope", `push to ${outside.join(" or ")}, or open a review (git push origin HEAD:refs/for/<branch>)`);
  if (rule.ref === "write") {
    // Branch protection, last: it never widens a token's or an agent's ref scope (above).
    const p = protectionOf(r, ref);
    if (p) {
      const short = ref.replace(/^refs\/heads\//, "");
      if (p.lock) return deny(403, "protected: the branch is locked", "a maintainer unlocks it in its protection rule (lock_branch)");
      if (opts.delete)
        return p.deletions ? { ok: true, role } : deny(403, "protected: deleting it is not allowed", "a maintainer allows it in its protection rule (allow_deletions)");
      if (p.pr) {
        const bypass = p.bypass.some((b) => lc(b) === lc(s.login)) || (role === "admin" && !p.enforceAdmins);
        if (!bypass) return deny(403, `protected: merge a review instead (git push origin HEAD:refs/for/${short})`, `git push origin HEAD:refs/for/${short}`);
        return { ok: true, role, bypass: p.pattern };
      }
    }
  }
  return { ok: true, role };
}

const MIGRATED = { pr: true, bypass: [], enforceAdmins: true, lock: false, deletions: false, forcePushes: false, linearHistory: false };

/** The protection rule for `ref` (most specific pattern first), or null if unprotected. */
export function protectionOf(r: RepoPolicy, ref: string): ProtectionSummary | null {
  const p = mostSpecific(ref, r.protected.map((pattern) => ({ pattern })));
  if (!p) return null;
  const n = (x: string) => (x.startsWith("refs/") ? x : `refs/heads/${x}`);
  return r.protection?.find((x) => n(x.pattern) === n(p.pattern)) ?? { pattern: p.pattern, ...MIGRATED };
}

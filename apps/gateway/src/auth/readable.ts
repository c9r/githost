// readableRepos(): the repositories the caller of `req` may `action` on, a page at a time, for
// cross-repository views (search). Bounded: the credential check and one call to the caller's home
// Tenant DO (program reads.md "Tenants"): their own tenant's repositories they reach, and those
// other tenants feed them (direct grants, org membership and base role, teams, ownership; MODEL.md
// §5), fed by events; can() then decides each row from its role, so the listing never grants more
// than authorize() would. Its rank orders and filters only.
import { parseRepo } from "../accounts/names";
import { type Env } from "../env";
import type { Action, Role } from "./actions";
import { ACCEPTANCE_ORG, type Authenticated, authenticate, readerOf } from "./authorize";
import type { RepoRow as MetaRepoRow, Search as MetaSearchInput } from "../search/meta";
import { can, type RepoPolicy, type Subject } from "./can";
import { tenantStub } from "../env";
import { homeOf, homeTenant } from "../events/tenant-reads";

export const MAX_READABLE_PAGE = 500;

export interface ReadablePage {
  subject: Subject;
  /** `owner/name`, by name, with the caller's role on each. */
  repos: { full_name: string; role: Role }[];
  /** Pass as `after` for the next page; null when this page wasn't full. */
  next: string | null;
}

const ROLES: Role[] = ["read", "triage", "write", "maintain", "admin"];
/** The index's grant role: GitHub's names, or the old reader/writer. */
const toRole = (r: string | null): Role | null =>
  r === "writer" ? "write" : r === "reader" ? "read" : ROLES.includes(r as Role) ? (r as Role) : null;

export async function readableRepos(env: Env, req: Request, opts: { action?: Action; after?: string; limit?: number } = {}): Promise<ReadablePage> {
  const action = opts.action ?? "metadata:read";
  const page = await readableEach(env, req, [action], opts);
  return { subject: page.subject, repos: page.repos[action] ?? [], next: page.next };
}

/** readableRepos for several actions from the same credential check and query: each action's repositories. */
export async function readableEach(
  env: Env, req: Request, actions: Action[], opts: { after?: string; limit?: number } = {},
): Promise<{ subject: Subject; repos: Partial<Record<Action, ReadablePage["repos"]>>; next: string | null }> {
  const limit = Math.max(1, Math.min(opts.limit ?? MAX_READABLE_PAGE, MAX_READABLE_PAGE));
  const after = (opts.after ?? "").replace(new RegExp(`^${ACCEPTANCE_ORG}/`, "i"), "");
  const auth = await authenticate(env, req);
  const p = auth.principal;
  const subject = auth.subject;
  if (!p || subject.type === "Anonymous") return { subject, repos: {}, next: null };
  const reader = { name: p.name, admin: p.admin, home: homeOf(subject) };
  const t = await homeTenant(env, reader);
  const rows = t === null ? [] : await tenantStub(env, t).repoPage(reader, after, limit);
  const repos: Partial<Record<Action, ReadablePage["repos"]>> = {};
  for (const a of actions) repos[a] = [];
  for (const r of rows) {
    const role = toRole(r.role);
    const repo = parseRepo(r.name);
    if (!repo) continue;
    const policy: RepoPolicy = {
      id: 0,
      owner: repo.owner,
      ownerType: repo.owner.toLowerCase() === ACCEPTANCE_ORG ? "Organization" : "User",
      name: repo.name,
      visibility: "private",
      baseRole: null,
      collaborators: role ? { [subject.login.toLowerCase()]: { role, refs: null } } : {},
      teams: {},
      protected: [],
    };
    for (const a of actions) {
      const d = can(subject, policy, a);
      if (d.ok) repos[a]!.push({ full_name: repo.full, role: d.role });
    }
  }
  return { subject, repos, next: rows.length === limit ? rows[rows.length - 1].name : null };
}

/**
 * Repository search over the caller's home Tenant (step 4, search facts): every repository the
 * caller holds a role on is there, its own and those fed to it, so one call answers with an exact
 * best match and total. `anonymous` without a credential; `admin` for a site administrator, who
 * searches the directory instead (every repository's facts, while the directory has them). `known`:
 * the caller already authenticated in this request (repo:'s authorizeAll), so it isn't asked twice.
 */
export async function searchHome(
  env: Env,
  req: Request,
  s: MetaSearchInput,
  known?: Authenticated,
): Promise<{ anonymous: true } | { admin: true } | { total: number; rows: (MetaRepoRow & { score: number })[] }> {
  const auth = known ?? (await authenticate(env, req));
  const p = auth.principal;
  if (!p || auth.subject.type === "Anonymous") return { anonymous: true };
  if (p.admin) return { admin: true };
  const reader = readerOf(p, auth.subject);
  const t = await homeTenant(env, reader);
  if (t === null) return { total: 0, rows: [] };
  return tenantStub(env, t).searchRepos(reader, s);
}

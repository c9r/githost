// readableRepos(): the repositories the caller of `req` may `action` on, a page at a time, for
// cross-repository views (search). Bounded: the credential check and one DB_INDEX query.
// The index's rows (DB_INDEX, mirrored from the Index DO) carry the caller's reach (direct grants, org membership and base role,
// teams, ownership; MODEL.md §5), fed by events; can() then decides each row from its role, so
// the listing never grants more than authorize() would. Its rank orders and filters only.
import { parseRepo } from "../accounts/names";
import { type Env } from "../env";
import type { Action, Role } from "./actions";
import { ACCEPTANCE_ORG, authenticate } from "./authorize";
import { can, type RepoPolicy, type Subject } from "./can";
import * as IndexReads from "../events/index-reads";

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
  const limit = Math.max(1, Math.min(opts.limit ?? MAX_READABLE_PAGE, MAX_READABLE_PAGE));
  const after = (opts.after ?? "").replace(new RegExp(`^${ACCEPTANCE_ORG}/`, "i"), "");
  const auth = await authenticate(env, req);
  const p = auth.principal;
  const subject = auth.subject;
  if (!p || subject.type === "Anonymous") return { subject, repos: [], next: null };
  const rows = await IndexReads.repoPage(env, { name: p.name, admin: p.admin }, after, limit);
  const repos: ReadablePage["repos"] = [];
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
    const d = can(subject, policy, action);
    if (d.ok) repos.push({ full_name: repo.full, role: d.role });
  }
  return { subject, repos, next: rows.length === limit ? rows[rows.length - 1].name : null };
}

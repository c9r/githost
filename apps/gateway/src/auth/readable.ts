// readableRepos(): the repositories the caller of `req` may `action` on, a page at a time, for
// cross-repository views (search). Bounded: the credential check and one call to the caller's home
// Tenant DO (program reads.md "Tenants"): their own tenant's repositories they reach, and those
// other tenants feed them (direct grants, org membership and base role, teams, ownership; MODEL.md
// §5), fed by events; can() then decides each row from its role, so the listing never grants more
// than authorize() would. Its rank orders and filters only.
import { parseRepo } from "../accounts/names";
import { type Env } from "../env";
import type { Action, Role } from "./actions";
import {
  ACCEPTANCE_ORG,
  type Authenticated,
  authenticate,
  readerOf,
} from "./authorize";
import type {
  RepoRow as MetaRepoRow,
  Search as MetaSearchInput,
} from "../search/meta";
import { can, type RepoPolicy, type Subject } from "./can";
import { tenantStub } from "../env";
import { query } from "../d1";
import { homeTenant } from "../events/tenant-reads";
import type { Reader } from "../events/feed";

export const MAX_READABLE_PAGE = 500;

export interface ReadablePage {
  subject: Subject;
  /** `owner/name`, by name, with the caller's role on each, and its id (undefined until an event carrying it reached the index). */
  repos: { full_name: string; role: Role; id: number | undefined }[];
  /** Pass as `after` for the next page; null when this page wasn't full. */
  next: string | null;
}

const ROLES: Role[] = ["read", "triage", "write", "maintain", "admin"];
/** The index's grant role: GitHub's names, or the old reader/writer. */
const toRole = (r: string | null): Role | null =>
  r === "writer"
    ? "write"
    : r === "reader"
      ? "read"
      : ROLES.includes(r as Role)
        ? (r as Role)
        : null;

export async function readableRepos(
  env: Env,
  req: Request,
  opts: { action?: Action; after?: string; limit?: number } = {},
): Promise<ReadablePage> {
  const action = opts.action ?? "metadata:read";
  const page = await readableEach(env, req, [action], opts);
  return {
    subject: page.subject,
    repos: page.repos[action] ?? [],
    next: page.next,
  };
}

/** readableRepos for several actions from the same credential check and query: each action's repositories. */
export async function readableEach(
  env: Env,
  req: Request,
  actions: Action[],
  opts: {
    after?: string;
    limit?: number;
    /** Only these repositories: asked once the caller is known (they may depend on who it is). */
    ids?: (subject: Subject) => Promise<readonly number[]>;
  } = {},
): Promise<{
  subject: Subject;
  repos: Partial<Record<Action, ReadablePage["repos"]>>;
  next: string | null;
}> {
  const limit = Math.max(
    1,
    Math.min(opts.limit ?? MAX_READABLE_PAGE, MAX_READABLE_PAGE),
  );
  const after = (opts.after ?? "").replace(
    new RegExp(`^${ACCEPTANCE_ORG}/`, "i"),
    "",
  );
  const auth = await authenticate(env, req);
  const p = auth.principal;
  const subject = auth.subject;
  if (p === null || subject.type === "Anonymous")
    return { subject, repos: {}, next: null };
  const own = readerOf(p, subject);
  // `ids`: only these repositories (within an agent's grant, if it has one), in the same one call.
  const ids = opts.ids === undefined ? undefined : await opts.ids(subject);
  const reader =
    ids === undefined
      ? own
      : {
          ...own,
          grant:
            own.grant === "all"
              ? [...ids]
              : own.grant.filter((g) => ids.includes(g)),
        };
  const t = await homeTenant(env, reader);
  const rows =
    t === undefined
      ? []
      : await tenantStub(env, t).repoPage(reader, after, limit);
  const repos: Partial<Record<Action, ReadablePage["repos"]>> = {};
  for (const a of actions) repos[a] = [];
  for (const r of rows) {
    const role = toRole(r.role);
    const repo = parseRepo(r.name);
    if (repo === undefined) continue;
    // The id matters for an agent's grant (V2: repositories by id). No chain facts here: a listing
    // only narrows by role and grant; authorize() caps by the chain on every use.
    const policy: RepoPolicy = {
      id: r.id ?? 0,
      owner: repo.owner,
      ownerType:
        repo.owner.toLowerCase() === ACCEPTANCE_ORG ? "Organization" : "User",
      name: repo.name,
      visibility: "private",
      baseRole: null,
      collaborators:
        role !== null
          ? new Map([[subject.login.toLowerCase(), { role, refs: undefined }]])
          : new Map(),
      teams: {},
      protected: [],
    };
    for (const a of actions) {
      const d = can(subject, policy, a);
      if (d.ok)
        repos[a]!.push({
          full_name: repo.full,
          role: d.role,
          id: r.id ?? undefined,
        });
    }
  }
  const last = rows.at(-1);
  return {
    subject,
    repos,
    next: rows.length === limit && last !== undefined ? last.name : null,
  };
}

/**
 * Repository search over the caller's home Tenant (step 4, search facts): every repository the
 * caller holds a role on is there, its own and those fed to it, so one call answers with an exact
 * best match and total. `anonymous` without a credential. A site administrator (`admin`) reads
 * every repository, but only public ones' facts are in the directory (v0.3.0): without repo:,
 * this is their home's private repositories, the first `offset + limit` (the caller merges the
 * directory's public ones, a disjoint set); with repo: (`s.readable`, ≤ 5), each named
 * repository from its own tenant (one D1 query, then one call per tenant). `known`: the caller
 * already authenticated in this request (repo:'s authorizeAll), so it isn't asked twice.
 */
export async function searchHome(
  env: Env,
  req: Request,
  s: MetaSearchInput,
  known?: Authenticated,
): Promise<
  | { anonymous: true }
  | { admin?: true; total: number; rows: (MetaRepoRow & { score: number })[] }
> {
  const auth = known ?? (await authenticate(env, req));
  const p = auth.principal;
  if (p === null || auth.subject.type === "Anonymous")
    return { anonymous: true };
  const reader = readerOf(p, auth.subject);
  if (p.admin && s.readable !== "all")
    return { admin: true, ...(await searchNamed(env, reader, s, s.readable)) };
  const t = await homeTenant(env, reader);
  if (p.admin) {
    if (t === undefined) return { admin: true, total: 0, rows: [] };
    return {
      admin: true,
      ...(await tenantStub(env, t).searchRepos(
        reader,
        { ...s, offset: 0, limit: s.offset + s.limit },
        true,
      )),
    };
  }
  if (t === undefined) return { total: 0, rows: [] };
  return tenantStub(env, t).searchRepos(reader, s);
}

/** Named repositories and their tenants, by the lowercased-handle index (test/d1-plans.test.ts): (json list of handles). */
export const NAMED_REPOS =
  "SELECT r.handle, t.tenant FROM repos r JOIN repo_tenants t ON t.id = r.id WHERE lower(r.handle) IN (SELECT lower(value) FROM json_each(?))";

/** The named repositories (≤ 5 handles), each searched in its own tenant, as a site administrator reads them. */
async function searchNamed(
  env: Env,
  reader: Reader,
  s: MetaSearchInput,
  named: string[],
): Promise<{ total: number; rows: (MetaRepoRow & { score: number })[] }> {
  const names = named.slice(0, 5);
  // Through the request's session (src/d1.ts): it honors the caller's bookmark, so a repository
  // created a moment ago is found.
  const results = await query<{ handle: string; tenant: number }>(
    env,
    "accounts",
    { sql: NAMED_REPOS, params: [JSON.stringify(names)] },
  );
  const by = new Map<number, string[]>();
  for (const r of results)
    by.set(r.tenant, [...(by.get(r.tenant) ?? []), r.handle]);
  const parts = await Promise.all(
    [...by].map(([t, hs]) =>
      tenantStub(env, t).searchRepos(reader, {
        ...s,
        readable: hs,
        offset: 0,
        limit: 5,
      }),
    ),
  );
  const rows = parts.flatMap((x) => x.rows);
  return { total: rows.length, rows };
}

// /api/graphql's objects (main's apps/gateway/src/api/graphql/resolvers.ts, on the system's values):
// each GraphQL type is a class whose methods are its fields (graphql-js calls a property that is a
// function with (args, context, info)). Data comes only through GraphqlData (graphql-data.ts): the
// repositories opened before execution, and one Domain call per source on the caller's seal. What
// each field may load is fixed in graphql-sources.ts, which graphql-plan.ts charges. Nothing here
// decides access or changes state on its own: every Domain decides on the seal.
import { JOB_ID } from "@githost/directory/read";
import { JOB_USER } from "@githost/github-shapes/users";
import { Kind, type GraphQLResolveInfo, type SelectionSetNode } from "graphql";
import {
  accountNodeId,
  type Account,
  type AccountType,
} from "@githost/github-shapes/users";
import {
  issueId,
  issueTypeNodeId,
  nodeId,
  parseIssueTypeNodeId,
  parseNodeId,
  type NodeType,
} from "@githost/github-shapes/ids";
import { repoHtmlUrl } from "@githost/github-shapes/repos";
import { releaseNodeId } from "@githost/github-shapes/releases";
import { iso } from "@githost/github-shapes/time";
import type { Principal } from "@githost/lib/claims";
import type * as Ci from "@githost/repo/ci";
import type * as Issues from "@githost/repo/issues";
import type * as MergeQueue from "@githost/repo/merge-queue";
import type * as Pulls from "@githost/repo/pulls";
import type * as Releases from "@githost/repo/releases";
import type * as Repo from "@githost/repo/repo";
import type { Directory } from "@githost/repo/tenant";
import type { Names } from "@githost/rest/names";
import type { RepoCreate } from "@githost/rest/repos";
import {
  GqlFail,
  accountOf,
  nameKey,
  searchKey,
  type GraphqlData,
  type GraphqlOtherRepo,
  type GraphqlPullCommit,
  type GraphqlRepo,
  type GraphqlScopes,
  type Named,
} from "./graphql-data.ts";
import type { GraphqlPlan } from "./graphql-plan.ts";
import * as GraphqlProjects from "./graphql-projects.ts";
import { FORK_VIEW_FIELDS } from "./graphql-sources.ts";

/** What every resolver reads: the request's data, its plan, and who is asking. */
interface GraphqlContext {
  readonly origin: string;
  /** The account asking; null for a CI job's token, which acts as github-actions[bot]. */
  readonly viewer: Principal | null;
  readonly scopes: GraphqlScopes;
  readonly data: GraphqlData;
  readonly plan: GraphqlPlan;
  /** repo's create on the caller's seal (createRepository), as REST's POST /user/repos makes it. */
  readonly createRepo: RepoCreate;
  /** The Projects it reaches (graphql-projects.ts), on the caller's seal. */
  readonly projects: GraphqlProjects.ProjectData;
}

// Field arguments, as the schema (graphql-schema.ts) declares them: graphql-js has coerced and
// validated them before a resolver runs. An optional argument is absent or null.

/** A connection's paging arguments. */
interface PageArgs {
  readonly first: number | null | undefined;
  readonly after: string | null | undefined;
  readonly last: number | null | undefined;
  readonly before: string | null | undefined;
}
interface IssueOrderArgs {
  readonly field: string;
  readonly direction: string;
}
interface IssueFiltersArgs {
  readonly assignee: string | null | undefined;
  readonly createdBy: string | null | undefined;
  readonly mentioned: string | null | undefined;
  readonly labels: readonly string[] | null | undefined;
  readonly milestone: string | null | undefined;
  readonly since: string | null | undefined;
}
interface IssuesArgs extends PageArgs {
  readonly orderBy: IssueOrderArgs | null | undefined;
  readonly states: readonly string[] | null | undefined;
  readonly labels: readonly string[] | null | undefined;
  readonly filterBy: IssueFiltersArgs | null | undefined;
}
interface PullsArgs extends PageArgs {
  readonly orderBy: IssueOrderArgs | null | undefined;
  readonly states: readonly string[] | null | undefined;
  readonly headRefName: string | null | undefined;
  readonly baseRefName: string | null | undefined;
}
interface LabelsArgs extends PageArgs {
  readonly orderBy: IssueOrderArgs | null | undefined;
  readonly query: string | null | undefined;
}
interface RepositoriesArgs extends PageArgs {
  readonly privacy: string | null | undefined;
  readonly isFork: boolean | null | undefined;
  readonly ownerAffiliations: readonly string[] | null | undefined;
  readonly orderBy: IssueOrderArgs | null | undefined;
}
interface MilestonesArgs extends PageArgs {
  readonly states: readonly string[] | null | undefined;
}
interface IsRequiredArgs {
  readonly pullRequestId: string | null | undefined;
  readonly pullRequestNumber: number | null | undefined;
}
interface NumberArgs {
  readonly number: number;
}
/** A mutation's one argument, `input`. */
interface Input<T> {
  readonly input: T & { readonly clientMutationId: string | null | undefined };
}

/**
 * A client's string argument, decided once where a resolver reads it: graphql-js leaves an
 * omitted one absent and passes an explicit one as null, and a client can send "". All three mean
 * "not given", as they always have.
 */
const given = <T extends string | boolean>(
  v: T | null | undefined,
): T | undefined => (v === undefined || v === null || v === "" ? undefined : v);
/** A number argument: absent and null alike are not given. */
const givenNumber = (n: number | null | undefined): number | undefined =>
  n === undefined || n === null ? undefined : n;
const enc = encodeURIComponent;

// ---- cursors and connections ----

/**
 * A list cursor: where the next items start, as a page read from the Domain's cursor `from` ("" for
 * the first page) with `skip` items passed over. Opaque to clients.
 */
interface ListCursor {
  readonly from: string;
  readonly skip: number;
}

const b64u = (s: string): string =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function unb64u(s: string): string | undefined {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
    );
  } catch {
    return undefined;
  }
}

const encodeCursor = (c: ListCursor): string =>
  b64u("L" + String(c.skip) + ":" + c.from);

const badCursor = (c: string): GqlFail =>
  new GqlFail(
    "UNPROCESSABLE",
    "`" + c + "` does not appear to be a valid cursor.",
  );

/** The place `after` names: the first page's start when none is given. */
function cursorAfter(after: string | null | undefined): ListCursor {
  const c = given(after);
  if (c === undefined) return { from: "", skip: 0 };
  const m = /^L(\d{1,4}):(.*)$/s.exec(unb64u(c) ?? "");
  const skip = m?.[1];
  const from = m?.[2];
  if (skip === undefined || from === undefined) throw badCursor(c);
  return { from, skip: Number(skip) };
}

/** A connection, as GitHub answers one. */
interface Connection<T> {
  readonly nodes: readonly T[];
  readonly edges: readonly { readonly cursor: string; readonly node: T }[];
  readonly totalCount: number;
  readonly pageInfo: {
    readonly hasNextPage: boolean;
    readonly hasPreviousPage: boolean;
    readonly startCursor: string | null;
    readonly endCursor: string | null;
  };
}

/** A connection over items each with its own cursor (the cursor after it). */
function connection<T>(
  items: readonly { readonly node: T; readonly cursor: string }[],
  total: number,
  hasNext: boolean,
  hasPrevious: boolean,
): Connection<T> {
  const first = items[0];
  const last = items[items.length - 1];
  return {
    nodes: items.map((i) => i.node),
    edges: items,
    totalCount: total,
    pageInfo: {
      hasNextPage: hasNext,
      hasPreviousPage: hasPrevious,
      startCursor: first === undefined ? null : first.cursor,
      endCursor: last === undefined ? null : last.cursor,
    },
  };
}

const emptyConnection = <T>(): Connection<T> =>
  connection<T>([], 0, false, false);

/** A connection over items already in hand (labels, assignees, review requests). */
function sliceConnection<T>(all: readonly T[], a: PageArgs): Connection<T> {
  const at = cursorAfter(a.after);
  if (at.from !== "") throw badCursor(given(a.after) ?? "");
  let from = Math.min(at.skip, all.length);
  let to = all.length;
  const first = givenNumber(a.first);
  const last = givenNumber(a.last);
  if (first !== undefined) to = Math.min(to, from + first);
  else if (last !== undefined) from = Math.max(from, to - last);
  return connection(
    all.slice(from, to).map((node, i) => ({
      node,
      cursor: encodeCursor({ from: "", skip: from + i + 1 }),
    })),
    all.length,
    to < all.length,
    from > 0,
  );
}

/** How many items a page asks for: `first`, else `last`, else 30 (GitHub's default). */
const wanted = (a: PageArgs): number =>
  Math.max(0, Math.min(100, givenNumber(a.first) ?? givenNumber(a.last) ?? 30));

/**
 * A connection over one page the Domain read from `at.from`: the items after `at.skip`, at most
 * `n`. The page's own `next` continues it once every item in it has been given.
 */
function pageConnection<V, T>(
  page: Repo.Page<V>,
  at: ListCursor,
  n: number,
  total: number,
  make: (v: V) => T,
): Connection<T> {
  const items = page.items.slice(at.skip, at.skip + n);
  const end = at.skip + items.length;
  const rest = end < page.items.length;
  const out = items.map((v, i) => {
    const after: ListCursor =
      at.skip + i + 1 === page.items.length && page.next !== null
        ? { from: page.next, skip: 0 }
        : { from: at.from, skip: at.skip + i + 1 };
    return { node: make(v), cursor: encodeCursor(after) };
  });
  return connection(
    out,
    total,
    rest || page.next !== null,
    at.from !== "" || at.skip > 0,
  );
}

/** A connection whose total is read only when asked for (a list whose page has no count). */
type LaterCountConnection<T> = Omit<Connection<T>, "totalCount"> & {
  totalCount(): number | Promise<number>;
};

/**
 * One page of a list the Domain pages without a count (labels, milestones): its total is the page's
 * own length when the page is the whole list, else `count()`, read only if `totalCount` is asked.
 */
function laterCount<T>(
  c: Connection<T>,
  whole: boolean,
  wholeCount: number,
  count: () => Promise<number>,
): LaterCountConnection<T> {
  return {
    nodes: c.nodes,
    edges: c.edges,
    pageInfo: c.pageInfo,
    totalCount: () => (whole ? wholeCount : count()),
  };
}

/** An owner's node id (GitHub's REST node_id, `U_<id>` or `O_<id>` in base64) as its id. */
function ownerIdOf(id: string): number {
  let decoded: string | undefined;
  try {
    decoded = atob(id);
  } catch {
    decoded = undefined;
  }
  const n = /^(?:U|O)_(\d{1,15})$/.exec(decoded ?? "")?.[1];
  if (n === undefined) throw notFoundNode(id);
  return Number(n);
}

/** An account's node id (GitHub's REST node_id, `U_<id>` or `BOT_<id>` in base64) as its id. */
function assigneeIdOf(id: string): number {
  let decoded: string | undefined;
  try {
    decoded = atob(id);
  } catch {
    decoded = undefined;
  }
  const n = /^(?:U|BOT)_(\d{1,15})$/.exec(decoded ?? "")?.[1];
  if (n === undefined) throw notFoundNode(id);
  return Number(n);
}

// ---- accounts ----

/** An Actor (User, Bot or Organization) as the directory names it. */
class ActorNode {
  readonly __typename: AccountType;
  private readonly ctx: GraphqlContext;
  private readonly a: Account;
  constructor(ctx: GraphqlContext, a: Account) {
    this.ctx = ctx;
    this.a = a;
    this.__typename = a.type;
  }
  id(): string {
    return accountNodeId(this.a.type, this.a.id);
  }
  /**
   * GraphQL's `Int` is 32-bit and a value past it fails the whole query (`gh issue view` asks it of
   * every assignee). Agents' ids are made under 2^31 (directory AGENT_IDS); one from before that
   * answers null, which the nullable field allows, so the rest of the answer stands.
   */
  databaseId(): number | null {
    return this.a.id <= 2 ** 31 - 1 ? this.a.id : null;
  }
  login(): string {
    return this.a.login;
  }
  name(): string | null {
    const n = this.a.name;
    return n === undefined || n === null || n === "" ? null : n;
  }
  avatarUrl(): string {
    return this.ctx.origin + "/avatars/" + enc(this.a.login);
  }
  url(): string {
    return this.ctx.origin + "/" + enc(this.a.login);
  }
  resourcePath(): string {
    return "/" + this.a.login;
  }
  /** Its Project by number (a User's or an Organization's): the directory and the Project's GET /. */
  projectV2(a: NumberArgs): Promise<GraphqlProjects.ProjectNode> {
    return GraphqlProjects.ownerProject(this.ctx, this.a.login, a.number);
  }
  /**
   * Its Projects, open and closed, those the caller may see, in `orderBy`'s order (newest number
   * first by default): its Tenant, then the directory's page.
   */
  projectsV2(a: GraphqlProjects.ProjectsArgs) {
    return GraphqlProjects.ownerProjects(this.ctx, this.a.id, a);
  }
  /**
   * The repositories it owns that the caller reaches (`ownerRepos`: its Tenant's list, 1 call), in
   * GitHub's orders, narrowed by privacy and fork; totalCount is the owner's count as the caller may
   * count them, which bounds a narrowed list. Only what it owns: `ownerAffiliations` beyond OWNER
   * (a collaborator's or member's repositories elsewhere) are other owners' lists. An agent owns
   * none: what it makes is its owner's.
   */
  async repositories(a: RepositoriesArgs) {
    if (this.a.type === "Bot") return emptyConnection<RepositoryNode>();
    const o = a.orderBy;
    if (o?.field === "STARGAZERS")
      throw new GqlFail(
        "UNPROCESSABLE",
        "githost has no stars to order repositories by: order by NAME, CREATED_AT, UPDATED_AT or PUSHED_AT",
      );
    const sort =
      o?.field === "CREATED_AT"
        ? ("created" as const)
        : o?.field === "UPDATED_AT"
          ? ("updated" as const)
          : o?.field === "PUSHED_AT"
            ? ("pushed" as const)
            : ("name" as const);
    const direction =
      o === null || o === undefined
        ? null
        : o.direction === "DESC"
          ? ("desc" as const)
          : ("asc" as const);
    const privacy =
      a.privacy === "PUBLIC"
        ? ("public" as const)
        : a.privacy === "PRIVATE"
          ? ("private" as const)
          : undefined;
    const fork = a.isFork ?? undefined;
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const answer = await this.ctx.data.ownerRepos(this.a.id, {
      sort,
      direction,
      cursor: at.from === "" ? null : at.from,
      limit: Math.min(100, at.skip + Math.max(1, n)),
      ...(privacy === undefined ? {} : { privacy }),
      ...(fork === undefined ? {} : { fork }),
    });
    const listed =
      at.from === "" && answer.next === null ? answer.repos.length : undefined;
    const owner: Account = {
      id: this.a.id,
      login: this.a.login,
      type: this.a.type,
    };
    return pageConnection(
      { items: answer.repos, next: answer.next },
      at,
      n,
      // A narrowed list read whole is its own count; else the owner's, which bounds it.
      privacy !== undefined || fork !== undefined
        ? (listed ?? answer.count?.n ?? answer.repos.length)
        : (answer.count?.n ?? answer.repos.length),
      (e) => new RepositoryNode(this.ctx, undefined, entryFactsOf(e, owner)),
    );
  }
  /** Whether the viewer may make Projects here: the Tenant decides when one is made. */
  viewerCanCreateProjects(): boolean {
    return this.ctx.viewer !== null;
  }
  /** githost, on a Bot: who it acts for, as the directory names it (0 calls). */
  agentOwner(): ActorNode | null {
    const o = this.a.owner;
    if (o === undefined || o === null) return null;
    return new ActorNode(this.ctx, {
      id: 0,
      login: o.login,
      type: o.type ?? "User",
    });
  }
}

/** An actor's account from a read's names (an agent with the owner it acted for). */
function actorOf(
  ctx: GraphqlContext,
  names: Names,
  a: Repo.Actor | null,
): ActorNode | null {
  if (a === null) return null;
  const account = accountOf(names, a.accountId);
  if (account.type !== "Bot" || a.ownerId === null)
    return new ActorNode(ctx, account);
  const owner = accountOf(names, a.ownerId);
  return new ActorNode(ctx, {
    ...account,
    owner: { login: owner.login, type: owner.type },
  });
}

/** The caller, from the seal it verified with: no further call. */
function viewerOf(ctx: GraphqlContext): ActorNode {
  const p = ctx.viewer;
  if (p === null) return new ActorNode(ctx, JOB_USER);
  return new ActorNode(ctx, {
    id: p.id,
    login: p.login,
    type: p.kind === "agent" ? "Bot" : "User",
  });
}

/** Whether `a` is the caller (an agent's own account, not its owner's). */
const isViewer = (ctx: GraphqlContext, a: Repo.Actor | null): boolean =>
  a !== null && a.accountId === (ctx.viewer?.id ?? JOB_ID);

// ---- repositories ----

const notFoundRepo = (full: string): GqlFail =>
  new GqlFail(
    "NOT_FOUND",
    "Could not resolve to a Repository with the name '" + full + "'.",
  );

const notFoundNode = (id: string): GqlFail =>
  new GqlFail(
    "NOT_FOUND",
    "Could not resolve to a node with the global id of '" + id + "'",
  );

/** The opened repository `owner/name`, or NOT_FOUND (as for an outsider: no existence leak). */
function scopeOf(
  ctx: GraphqlContext,
  owner: string,
  name: string,
): GraphqlRepo {
  const r = ctx.scopes.byName.get(nameKey(owner, name));
  if (r === undefined) throw notFoundRepo(owner + "/" + name);
  return r;
}

/** The repository a node id names, by the repository id it carries, and the object within it. */
function scopeOfNode(
  ctx: GraphqlContext,
  id: string,
  want: readonly NodeType[] | undefined,
): {
  readonly scope: GraphqlRepo;
  readonly type: NodeType;
  readonly key: string;
} {
  const n = parseNodeId(id);
  if (n === undefined || (want !== undefined && !want.includes(n.type)))
    throw notFoundNode(id);
  const scope = ctx.scopes.byId.get(n.repoId);
  if (scope === undefined) throw notFoundNode(id);
  return { scope, type: n.type, key: n.key };
}

const naming = (r: GraphqlRepo) => ({
  id: r.dir.id,
  owner: r.dir.owner,
  name: r.dir.name,
});

const PERMISSION = {
  admin: "ADMIN",
  maintain: "MAINTAIN",
  write: "WRITE",
  triage: "TRIAGE",
  read: "READ",
} as const;

/** What a Repository answers from: an opened repository, a fork head's names, or one just made. */
interface RepoFacts {
  readonly id: number;
  readonly owner: Account;
  readonly name: string;
  /** null: not known here (a fork head's), answered as private. */
  readonly visibility: Repo.Visibility | null;
  readonly description: string | null;
  readonly defaultBranch: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly pushedAt: string | null;
  readonly permission: Repo.Permission | null;
  readonly settings: Repo.Settings | null;
  /** The repository it's a fork of; null when it isn't one, or isn't known here. */
  readonly parentId: number | null;
}

function factsOf(r: GraphqlRepo): RepoFacts {
  const v = r.view.repo;
  return {
    id: r.dir.id,
    owner: { id: r.dir.ownerId, login: r.dir.owner, type: r.dir.ownerType },
    name: r.dir.name,
    visibility: v.visibility,
    description: v.description,
    defaultBranch: r.view.empty
      ? null
      : v.defaultBranch.replace(/^refs\/heads\//, ""),
    createdAt: iso(v.createdAt),
    updatedAt: iso(v.updatedAt),
    pushedAt: iso(v.pushedAt),
    permission: r.view.permission,
    settings: v.settings,
    parentId: v.parentId,
  };
}

/** A repository its owner's list gives, from its Tenant entry. */
function entryFactsOf(e: Directory.RepoEntry, owner: Account): RepoFacts {
  return {
    id: e.repoId,
    owner,
    name: e.name,
    visibility: e.visibility,
    description: e.description,
    defaultBranch: e.defaultBranch,
    createdAt: iso(e.createdAt),
    updatedAt: iso(e.updatedAt),
    pushedAt: iso(e.pushedAt),
    permission: e.role,
    settings: null,
    parentId: e.parentId,
  };
}

/** A repository read beside the opened ones (a parent), from its Tenant entry and its names. */
function otherFactsOf(o: GraphqlOtherRepo): RepoFacts {
  const e = o.entry;
  return {
    id: e.repoId,
    owner: { id: o.dir.ownerId, login: o.dir.owner, type: o.dir.ownerType },
    name: o.dir.name,
    visibility: e.visibility,
    description: e.description,
    defaultBranch: e.defaultBranch,
    createdAt: iso(e.createdAt),
    updatedAt: iso(e.updatedAt),
    pushedAt: iso(e.pushedAt),
    permission: e.role,
    settings: null,
    parentId: e.parentId,
  };
}

/** A branch. */
class RefNode {
  readonly prefix = "refs/heads/";
  readonly name: string;
  private readonly ctx: GraphqlContext;
  private readonly repo: {
    readonly id: number;
    readonly owner: string;
    readonly name: string;
  };
  private readonly rule: () => Promise<Pulls.Standing["rule"]>;
  constructor(
    ctx: GraphqlContext,
    repo: RefNode["repo"],
    name: string,
    /** The rule that protects it: known of a pull request's base (graphql-plan.ts refuses the rest). */
    rule: () => Promise<Pulls.Standing["rule"]> = () => Promise.resolve(null),
  ) {
    this.ctx = ctx;
    this.repo = repo;
    this.name = name;
    this.rule = rule;
  }
  id(): string {
    return nodeId("Ref", this.repo, this.prefix + this.name);
  }
  async branchProtectionRule() {
    const rule = await this.rule();
    return rule === null
      ? null
      : {
          requiresStrictStatusChecks: rule.strict,
          requiredApprovingReviewCount: rule.approvals,
        };
  }
  /** `compare`: this branch as the base, against another of the repository's branches. */
  async compare({ headRef }: { readonly headRef: string }) {
    const at = headRef.indexOf(":");
    if (
      at >= 0 &&
      headRef.slice(0, at).toLowerCase() !== this.repo.owner.toLowerCase()
    )
      throw new GqlFail(
        "UNPROCESSABLE",
        "comparing with a branch of another repository isn't served",
      );
    const c = await this.ctx.data.compare(
      this.repo,
      this.name,
      headRef.slice(at + 1),
    );
    return {
      aheadBy: c.ahead_by,
      behindBy: c.behind_by,
      status: c.status.toUpperCase(),
    };
  }
}

class RepositoryNode {
  readonly __typename = "Repository";
  private readonly ctx: GraphqlContext;
  /** The opened repository, when it is one; a fork head or a new one answers from its facts. */
  readonly scope: GraphqlRepo | undefined;
  private readonly f: RepoFacts;
  constructor(
    ctx: GraphqlContext,
    scope: GraphqlRepo | undefined,
    f: RepoFacts,
  ) {
    this.ctx = ctx;
    this.scope = scope;
    this.f = f;
  }
  private opened(): GraphqlRepo {
    if (this.scope === undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        "query " +
          this.f.owner.login +
          "/" +
          this.f.name +
          " with repository(owner:, name:) for its issues and pull requests",
      );
    return this.scope;
  }
  id(): string {
    return nodeId("Repository", {
      id: this.f.id,
      owner: this.f.owner.login,
      name: this.f.name,
    });
  }
  databaseId(): number {
    return this.f.id;
  }
  /**
   * The Projects linked to it, open and closed, those the caller may see, in `orderBy`'s order: its
   * owner's Tenant, then the directory's page.
   */
  projectsV2(a: GraphqlProjects.ProjectsArgs) {
    return GraphqlProjects.repoProjects(
      this.ctx,
      { id: this.f.id, ownerId: this.f.owner.id },
      a,
    );
  }
  name(): string {
    return this.f.name;
  }
  nameWithOwner(): string {
    return this.f.owner.login + "/" + this.f.name;
  }
  url(): string {
    return repoHtmlUrl(this.ctx.origin, this.f.owner.login, this.f.name);
  }
  resourcePath(): string {
    return "/" + this.f.owner.login + "/" + this.f.name;
  }
  sshUrl(): string {
    return this.url() + ".git";
  }
  isPrivate(): boolean {
    return this.f.visibility !== "public";
  }
  visibility(): string {
    return (this.f.visibility ?? "private").toUpperCase();
  }
  isFork(): boolean {
    return this.f.parentId !== null;
  }
  isArchived(): boolean {
    return this.f.settings?.archived === true;
  }
  hasIssuesEnabled(): boolean {
    return this.f.settings?.hasIssues !== false;
  }
  hasWikiEnabled(): boolean {
    return this.f.settings?.hasWiki === true;
  }
  hasProjectsEnabled(): boolean {
    return this.f.settings?.hasProjects === true;
  }
  mergeCommitAllowed(): boolean {
    return this.f.settings?.allowMergeCommit !== false;
  }
  rebaseMergeAllowed(): boolean {
    return this.f.settings?.allowRebaseMerge !== false;
  }
  squashMergeAllowed(): boolean {
    return this.f.settings?.allowSquashMerge !== false;
  }
  viewerPermission(): string | null {
    return this.f.permission === null ? null : PERMISSION[this.f.permission];
  }
  /** The repository it's a fork of, as the caller reads it (the `repoParent` read); null for none. */
  async parent(): Promise<RepositoryNode | null> {
    const id = this.f.parentId;
    if (id === null) return null;
    const o = await this.ctx.data.otherRepo(id);
    return o === null
      ? null
      : new RepositoryNode(this.ctx, undefined, otherFactsOf(o));
  }
  description(): string | null {
    return this.f.description;
  }
  defaultBranchRef(): RefNode | null {
    const b = this.f.defaultBranch;
    return b === null
      ? null
      : new RefNode(
          this.ctx,
          { id: this.f.id, owner: this.f.owner.login, name: this.f.name },
          b,
        );
  }
  createdAt(): string | null {
    return this.f.createdAt;
  }
  updatedAt(): string | null {
    return this.f.updatedAt ?? this.f.createdAt;
  }
  pushedAt(): string | null {
    return this.f.pushedAt;
  }
  owner(): ActorNode {
    return new ActorNode(this.ctx, this.f.owner);
  }

  // Issues and pull requests (the Repo's issues and pulls aspects).
  async issue(a: NumberArgs): Promise<IssueNode> {
    const r = this.opened();
    const j = await this.ctx.data
      .issue(r, a.number)
      .catch(
        notFound(
          "Could not resolve to an Issue with the number of " +
            String(a.number) +
            ".",
        ),
      );
    if (j.value.isPull)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to an Issue with the number of " +
          String(a.number) +
          ".",
      );
    return new IssueNode(this.ctx, r, a.number, j);
  }
  async issueOrPullRequest(
    a: NumberArgs,
  ): Promise<IssueNode | PullRequestNode> {
    const r = this.opened();
    const j = await this.ctx.data
      .issue(r, a.number)
      .catch(
        notFound(
          "Could not resolve to an issue or pull request with the number of " +
            String(a.number) +
            ".",
        ),
      );
    return j.value.isPull
      ? new PullRequestNode(this.ctx, r, a.number, { issue: j })
      : new IssueNode(this.ctx, r, a.number, j);
  }
  /** A branch's merge queue (the default branch's without `branch`): no call until a field needs its data. */
  mergeQueue(a: {
    readonly branch: string | null | undefined;
  }): MergeQueueNode {
    const r = this.opened();
    return new MergeQueueNode(
      this.ctx,
      r,
      given(a.branch) ??
        r.view.repo.defaultBranch.replace(/^refs\/heads\//, ""),
    );
  }
  async pullRequest(a: NumberArgs): Promise<PullRequestNode> {
    const pr = new PullRequestNode(this.ctx, this.opened(), a.number, {});
    await pr
      .view()
      .catch(
        notFound(
          "Could not resolve to a PullRequest with the number of " +
            String(a.number) +
            ".",
        ),
      );
    return pr;
  }
  async issues(a: IssuesArgs): Promise<Connection<IssueNode>> {
    const r = this.opened();
    const states = a.states ?? [];
    const [one, ...others] = states;
    const f = a.filterBy;
    const people = [f?.assignee, f?.createdBy, f?.mentioned].flatMap((l) => {
      const g = given(l);
      return g === undefined || g === "*" || g === "none" ? [] : [g];
    });
    const ids =
      people.length === 0
        ? new Map<string, number>()
        : await this.ctx.data.accounts(people);
    /** An account filter: undefined when not given, null for a login no account has. */
    const who = (l: string | null | undefined): number | undefined | null => {
      const g = given(l);
      if (g === undefined) return undefined;
      return ids.get(g.toLowerCase()) ?? null;
    };
    const assigneeArg = given(f?.assignee);
    const assignee =
      assigneeArg === "*"
        ? ("any" as const)
        : assigneeArg === "none"
          ? ("none" as const)
          : who(assigneeArg);
    const author = who(f?.createdBy);
    const mentioned = who(f?.mentioned);
    const milestoneArg = given(f?.milestone);
    const since = given(f?.since);
    // A login no account has: GitHub answers no issues.
    if (assignee === null || author === null || mentioned === null)
      return emptyConnection();
    const labels = a.labels ?? f?.labels ?? [];
    const order = orderOf(
      a.orderBy,
      givenNumber(a.first) === undefined && givenNumber(a.last) !== undefined,
    );
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const q: Issues.Query = {
      pulls: false,
      files: true,
      state:
        one !== undefined && others.length === 0
          ? one === "CLOSED"
            ? "closed"
            : "open"
          : "all",
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee === undefined ? {} : { assignee }),
      ...(author === undefined ? {} : { author }),
      ...(mentioned === undefined ? {} : { mentioned }),
      ...(milestoneArg === undefined
        ? {}
        : {
            milestone:
              milestoneArg === "*"
                ? ("any" as const)
                : milestoneArg === "none"
                  ? ("none" as const)
                  : Number(milestoneArg),
          }),
      ...(since === undefined ? {} : { since: Date.parse(since) }),
      ...order,
      ...(at.from === "" ? {} : { cursor: at.from }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
    };
    const list = await this.ctx.data.issues(r, q);
    const c = list.value.counts;
    const total =
      q.state === "open"
        ? c.open
        : q.state === "closed"
          ? c.closed
          : c.open + c.closed;
    return pageConnection(
      list.value,
      at,
      n,
      total,
      (v) =>
        new IssueNode(this.ctx, r, v.number, { value: v, names: list.names }),
    );
  }
  /**
   * The repository's labels (`labelList`): a page by name or by when each was made, either way up,
   * its total only when asked; with `query`, those whose name holds it, by name whatever `orderBy`
   * says (gh sends its default order with a search, and tells people a search can't be ordered), with
   * their count (at most 100: a picker, so a page past them is refused).
   */
  /**
   * Who may be assigned (gh on an Enterprise host reads it for --add-assignee): the people and agents
   * with triage or more, by login; `query` keeps those whose login starts with it, on the page read.
   */
  async assignableUsers(
    a: PageArgs & { readonly query?: string | null | undefined },
  ): Promise<Connection<ActorNode>> {
    const r = this.opened();
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const page = await this.ctx.data.assignable(
      r,
      at.from === "" ? null : at.from,
      Math.min(100, at.skip + Math.max(1, n)),
    );
    const q = (given(a.query) ?? "").toLowerCase();
    const items =
      q === ""
        ? page.items
        : page.items.filter((p) => p.login.toLowerCase().startsWith(q));
    return pageConnection(
      { items, next: page.next },
      at,
      n,
      items.length,
      (p) => new ActorNode(this.ctx, p),
    );
  }
  async labels(a: LabelsArgs) {
    const r = this.opened();
    const o = a.orderBy;
    const order = {
      sort:
        o?.field === "CREATED_AT" ? ("created" as const) : ("name" as const),
      direction: o?.direction === "DESC" ? ("desc" as const) : ("asc" as const),
    };
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const q = given(a.query) ?? "";
    if (q !== "") {
      if (at.from !== "") throw badCursor(given(a.after) ?? "");
      const limit = Math.min(100, at.skip + Math.max(1, n));
      const found = await this.ctx.data.labelSearch(r, q, limit);
      const all = found.items.map((l) => labelOf(r, l));
      const c = sliceConnection(all, a);
      return {
        ...c,
        totalCount: found.total,
        pageInfo: {
          ...c.pageInfo,
          hasNextPage:
            c.pageInfo.hasNextPage || (found.total > all.length && limit < 100),
        },
      };
    }
    const page = await this.ctx.data.labels(
      r,
      {
        ...(at.from === "" ? {} : { cursor: at.from }),
        limit: Math.min(100, at.skip + Math.max(1, n)),
      },
      order,
    );
    return laterCount(
      pageConnection(page, at, n, 0, (l) => labelOf(r, l)),
      at.from === "" && page.next === null,
      page.items.length,
      async () => await this.ctx.data.labelTotal(r),
    );
  }
  /**
   * Its releases, newest first (`releaseList`: one page, which also says which is the latest);
   * drafts only to a writer. The Repo keeps them in the order they were made: CREATED_AT DESC is
   * that order; any other is refused, as a count past one page is.
   */
  async releases(
    a: PageArgs & { readonly orderBy: IssueOrderArgs | null | undefined },
  ) {
    const r = this.opened();
    const o = a.orderBy;
    if (
      o !== null &&
      o !== undefined &&
      (o.field !== "CREATED_AT" || o.direction !== "DESC")
    )
      throw new GqlFail(
        "UNPROCESSABLE",
        "releases are listed newest first here (orderBy: {field: CREATED_AT, direction: DESC})",
      );
    const at = cursorAfter(a.after);
    if (at.from !== "" && !/^\d{1,15}$/.test(at.from))
      throw badCursor(given(a.after) ?? "");
    const n = wanted(a);
    const list = await this.ctx.data.releases(r, {
      ...(at.from === "" ? {} : { before: Number(at.from) }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
    });
    const whole = at.from === "" && list.next === null;
    const c = pageConnection(list, at, n, list.items.length, (v) =>
      releaseNodeOf(this.ctx, r, v, list.latest === v.releaseId),
    );
    return {
      ...c,
      totalCount: () => {
        if (whole) return list.items.length;
        throw new GqlFail(
          "UNPROCESSABLE",
          "releases are counted here only when one page holds them all",
        );
      },
    };
  }
  /** A release by its tag (`release`); null for none, or a draft the caller can't see. */
  async release(a: { readonly tagName: string }) {
    const r = this.opened();
    const v = await this.ctx.data.release(r, { kind: "tag", tag: a.tagName });
    return v === null ? null : releaseNodeOf(this.ctx, r, v, undefined);
  }
  /** The latest release (`release`); null for none. */
  async latestRelease() {
    const r = this.opened();
    const v = await this.ctx.data.release(r, { kind: "latest" });
    return v === null ? null : releaseNodeOf(this.ctx, r, v, true);
  }
  /** The repository's milestones in `states` (both when none or both): a page (`milestoneList`). */
  async milestones(a: MilestonesArgs) {
    const r = this.opened();
    const states = a.states ?? [];
    const open = states.includes("OPEN");
    const closed = states.includes("CLOSED");
    const state = open === closed ? "all" : open ? "open" : "closed";
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const page = await this.ctx.data.milestones(r, state, {
      ...(at.from === "" ? {} : { cursor: at.from }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
    });
    return laterCount(
      pageConnection(page, at, n, 0, (m) => milestoneOf(r, m)),
      at.from === "" && page.next === null,
      page.items.length,
      async () => await this.ctx.data.milestoneTotal(r, state),
    );
  }
  async pullRequests(a: PullsArgs): Promise<Connection<PullRequestNode>> {
    const r = this.opened();
    const states = a.states ?? [];
    const open = states.includes("OPEN");
    const closed = states.includes("CLOSED");
    const merged = states.includes("MERGED");
    const state =
      states.length === 0 || (open && (closed || merged))
        ? ("all" as const)
        : open
          ? ("open" as const)
          : ("closed" as const);
    // Closed and merged are both "closed" to the Repo: one without the other is kept here.
    const keep = (p: Pulls.Listed): boolean =>
      p.issue.state === "open"
        ? open || states.length === 0
        : p.merged !== null
          ? merged || states.length === 0
          : closed || states.length === 0;
    const head = given(a.headRefName);
    const base = given(a.baseRefName);
    const order = orderOf(
      a.orderBy,
      givenNumber(a.first) === undefined && givenNumber(a.last) !== undefined,
    );
    const at = cursorAfter(a.after);
    // By branch, asked what only a pull's own reads answer: the one pull gh takes (graphql-plan.ts).
    const one = head !== undefined && this.ctx.plan.headOne;
    const n = one ? Math.min(1, wanted(a)) : wanted(a);
    const q: Pulls.Query = {
      state,
      ...(head === undefined ? {} : { head: { repoId: r.dir.id, ref: head } }),
      ...(base === undefined ? {} : { base }),
      ...(order.sort === "comments"
        ? {}
        : { sort: order.sort, direction: order.direction }),
      ...(at.from === "" ? {} : { cursor: at.from }),
      // The one pull is chosen from the whole page asked.
      limit: Math.min(100, at.skip + Math.max(1, wanted(a))),
      // Asked of one pull alone, its view answers (graphql-plan.ts has it so).
      ...(this.ctx.plan.pullStatus && wanted(a) > 1 ? { status: true } : {}),
    };
    const list = await this.ctx.data.pulls(r, q);
    const c = list.value.counts;
    const total =
      state === "open"
        ? c.open
        : state === "closed"
          ? c.closed
          : c.open + c.closed;
    const listed = list.value.items.filter(keep);
    // gh prefers an open pull, then the newest: the order it sorts what it finds in.
    const kept = one
      ? [...listed].sort(
          (x, y) =>
            Number(y.issue.state === "open") - Number(x.issue.state === "open"),
        )
      : listed;
    return pageConnection(
      { items: kept, next: list.value.next },
      at,
      n,
      kept.length === list.value.items.length ? total : kept.length,
      (p) =>
        new PullRequestNode(this.ctx, r, p.issue.number, {
          base: { value: p, names: list.names },
          status: p.status,
        }),
    );
  }
}

/** The order an IssueOrder asks: `last` without `first` reads the other way, and is turned back. */
function orderOf(
  o: IssueOrderArgs | null | undefined,
  reversed: boolean,
): {
  readonly sort: "created" | "updated" | "comments";
  readonly direction: "asc" | "desc";
} {
  const sort =
    o?.field === "UPDATED_AT"
      ? ("updated" as const)
      : o?.field === "COMMENTS"
        ? ("comments" as const)
        : ("created" as const);
  const asc = o?.direction === "ASC";
  return { sort, direction: asc !== reversed ? "asc" : "desc" };
}

/** A NOT_FOUND from a read, with the message GitHub gives for what wasn't found. */
const notFound =
  (message: string) =>
  (e: unknown): never => {
    if (e instanceof GqlFail && e.type === "NOT_FOUND")
      throw new GqlFail("NOT_FOUND", message);
    throw e;
  };

// ---- issues and pull requests: what they share ----

const REACTIONS = [
  ["+1", "THUMBS_UP"],
  ["-1", "THUMBS_DOWN"],
  ["laugh", "LAUGH"],
  ["hooray", "HOORAY"],
  ["confused", "CONFUSED"],
  ["heart", "HEART"],
  ["rocket", "ROCKET"],
  ["eyes", "EYES"],
] as const;

function reactionGroups(r: Issues.ReactionCounts) {
  return REACTIONS.map(([k, content]) => ({
    content,
    users: { totalCount: r.counts[k] },
    viewerHasReacted: false,
  }));
}

const ASSOCIATION = {
  owner: "OWNER",
  member: "MEMBER",
  collaborator: "COLLABORATOR",
  contributor: "CONTRIBUTOR",
  "first-time": "FIRST_TIME_CONTRIBUTOR",
  none: "NONE",
} as const;

function labelOf(r: GraphqlRepo, l: Issues.LabelVal) {
  return {
    id: nodeId("Label", naming(r), l.name),
    name: l.name,
    description: l.description,
    color: l.color,
  };
}

/**
 * A release as GitHub's Release. `latest`: whether it's the latest, when the read that gave it says
 * so; undefined asks (the `release` source's latest).
 */
function releaseNodeOf(
  ctx: GraphqlContext,
  r: GraphqlRepo,
  v: Releases.Val,
  latest: boolean | undefined,
) {
  const path =
    "/" +
    r.dir.owner +
    "/" +
    r.dir.name +
    "/releases/tag/" +
    v.tag.split("/").map(enc).join("/");
  return {
    id: releaseNodeId(v.releaseId),
    databaseId: v.releaseId,
    name: v.name,
    tagName: v.tag,
    description: v.body,
    isDraft: v.draft,
    isPrerelease: v.prerelease,
    isLatest: async (): Promise<boolean> =>
      latest ??
      (await ctx.data.release(r, { kind: "latest" }))?.releaseId ===
        v.releaseId,
    createdAt: iso(v.createdAt),
    publishedAt: iso(v.publishedAt),
    url: ctx.origin + path,
    resourcePath: path,
  };
}

function milestoneOf(r: GraphqlRepo, m: Issues.MilestoneVal | null) {
  if (m === null) return null;
  return {
    id: nodeId("Milestone", naming(r), m.number),
    number: m.number,
    title: m.title,
    description: m.description,
    dueOn: iso(m.dueOn),
    state: m.state.toUpperCase(),
    url:
      repoHtmlUrl("", r.dir.owner, r.dir.name) +
      "/milestone/" +
      String(m.number),
  };
}

class CommentNode {
  readonly __typename = "IssueComment";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly c: Issues.CommentVal;
  private readonly names: Names;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    c: Issues.CommentVal,
    names: Names,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.c = c;
    this.names = names;
  }
  id(): string {
    return nodeId("IssueComment", naming(this.r), this.c.commentId);
  }
  databaseId(): number {
    return this.c.commentId;
  }
  author(): ActorNode | null {
    return actorOf(this.ctx, this.names, this.c.author);
  }
  authorAssociation(): string {
    return ASSOCIATION[this.c.authorRelation];
  }
  body(): string {
    return this.c.body;
  }
  bodyText(): string {
    return this.c.body;
  }
  createdAt(): string | null {
    return iso(this.c.createdAt);
  }
  updatedAt(): string | null {
    return iso(this.c.updatedAt ?? this.c.createdAt);
  }
  includesCreatedEdit(): boolean {
    return false;
  }
  isMinimized(): boolean {
    return false;
  }
  minimizedReason(): null {
    return null;
  }
  reactionGroups() {
    return reactionGroups(this.c.reactions);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/issues/" +
      String(this.c.issue) +
      "#issuecomment-" +
      String(this.c.commentId)
    );
  }
  viewerDidAuthor(): boolean {
    return isViewer(this.ctx, this.c.author);
  }
}

/** The issue part (title, body, people, labels, comments): an issue's, or a pull's. */
abstract class Conversation {
  protected readonly ctx: GraphqlContext;
  readonly scope: GraphqlRepo;
  readonly number: number;
  constructor(ctx: GraphqlContext, scope: GraphqlRepo, number: number) {
    this.ctx = ctx;
    this.scope = scope;
    this.number = number;
  }
  /** The issue part and its names. */
  protected abstract shared(): Promise<Named<Issues.Val>>;
  protected abstract readonly kind: "Issue" | "PullRequest";
  id(): string {
    return nodeId(this.kind, naming(this.scope), this.number);
  }
  /** REST's `id`, where GraphQL's 32-bit `Int` holds it, else null; `fullDatabaseId` is never null. */
  async databaseId(): Promise<number | null> {
    const id = Number(await this.fullDatabaseId());
    return id <= 2 ** 31 - 1 ? id : null;
  }
  async fullDatabaseId(): Promise<string> {
    const { number } = (await this.shared()).value;
    return String(issueId(this.scope.dir.id, number));
  }
  async title(): Promise<string> {
    return (await this.shared()).value.title;
  }
  async body(): Promise<string> {
    return (await this.shared()).value.body;
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.scope.dir.owner, this.scope.dir.name) +
      (this.kind === "PullRequest" ? "/pull/" : "/issues/") +
      String(this.number)
    );
  }
  resourcePath(): string {
    return new URL(this.url()).pathname;
  }
  async closed(): Promise<boolean> {
    return (await this.shared()).value.state === "closed";
  }
  async closedAt(): Promise<string | null> {
    return iso((await this.shared()).value.closedAt);
  }
  async createdAt(): Promise<string | null> {
    return iso((await this.shared()).value.createdAt);
  }
  async updatedAt(): Promise<string | null> {
    return iso((await this.shared()).value.updatedAt);
  }
  async author(): Promise<ActorNode | null> {
    const s = await this.shared();
    return actorOf(this.ctx, s.names, s.value.author);
  }
  async authorAssociation(): Promise<string> {
    return ASSOCIATION[(await this.shared()).value.authorRelation];
  }
  async locked(): Promise<boolean> {
    return (await this.shared()).value.locked;
  }
  /** GitHub's LockReason for why it's locked; null when it isn't, or was locked with none. */
  async activeLockReason(): Promise<string | null> {
    const { locked, lockReason } = (await this.shared()).value;
    return locked && lockReason !== null ? LOCK_REASONS[lockReason] : null;
  }
  async milestone() {
    return milestoneOf(this.scope, (await this.shared()).value.milestone);
  }
  async assignees(a: PageArgs): Promise<Connection<ActorNode>> {
    const s = await this.shared();
    return sliceConnection(
      s.value.assignees.map(
        (id) => new ActorNode(this.ctx, accountOf(s.names, id)),
      ),
      a,
    );
  }
  /** GitHub's newer name for the assignees, Users and Bots alike. */
  async assignedActors(a: PageArgs): Promise<Connection<ActorNode>> {
    return await this.assignees(a);
  }
  async labels(a: PageArgs) {
    const s = await this.shared();
    return sliceConnection(
      s.value.labels.map((l) => labelOf(this.scope, l)),
      a,
    );
  }
  async reactionGroups() {
    return reactionGroups((await this.shared()).value.reactions);
  }
  async viewerDidAuthor(): Promise<boolean> {
    return isViewer(this.ctx, (await this.shared()).value.author);
  }
  repository(): RepositoryNode {
    return new RepositoryNode(this.ctx, this.scope, factsOf(this.scope));
  }
  /**
   * The comments: `last` with no cursor is the `commentsLast` read; anything else one page of the
   * `comments` read, from the cursor. The total is the conversation's own count.
   */
  async comments(a: PageArgs): Promise<Connection<CommentNode>> {
    const total = (await this.shared()).value.comments;
    const last = givenNumber(a.last);
    const at = cursorAfter(a.after);
    if (
      last !== undefined &&
      givenNumber(a.first) === undefined &&
      given(a.after) === undefined
    ) {
      const tail = await this.ctx.data.lastComments(
        this.scope,
        this.number,
        Math.max(1, Math.min(100, last)),
      );
      return tailConnection(this.ctx, this.scope, tail, last, total);
    }
    const n = wanted(a);
    const page = await this.ctx.data.comments(this.scope, this.number, {
      ...(at.from === "" ? {} : { cursor: at.from }),
      limit: Math.min(100, at.skip + Math.max(1, n)),
    });
    return pageConnection(
      page.value,
      at,
      n,
      total,
      (c) => new CommentNode(this.ctx, this.scope, c, page.names),
    );
  }
  /** The Projects it's an item of (graphql-projects.ts issueProjectItems). */
  projectItems(a: PageArgs) {
    return GraphqlProjects.issueProjectItems(
      this.ctx,
      this.scope.dir,
      this.number,
      a,
    );
  }
}

/** The last comments of a conversation, oldest first: no cursor pages back from them. */
function tailConnection(
  ctx: GraphqlContext,
  r: GraphqlRepo,
  tail: Named<readonly Issues.CommentVal[]>,
  last: number,
  total: number,
): Connection<CommentNode> {
  const items = tail.value.slice(Math.max(0, tail.value.length - last));
  return connection(
    items.map((c) => ({
      node: new CommentNode(ctx, r, c, tail.names),
      // The cursor after a comment: the Domain's own (its id), the page read from there.
      cursor: encodeCursor({ from: String(c.commentId), skip: 0 }),
    })),
    Math.max(total, items.length),
    false,
    items.length < total,
  );
}

/** An issue reached as a parent or a sub-issue: its title and state are in hand, the rest loads when asked. */
function headNode(
  ctx: GraphqlContext,
  scope: GraphqlRepo,
  head: Issues.Head,
): IssueNode {
  return new IssueNode(ctx, scope, head.number, undefined, head);
}

/** GitHub's IssueDependencyOrder, which blockedBy and blocking take. */
interface DependencyOrder {
  readonly orderBy?:
    | {
        readonly field: "CREATED_AT" | "DEPENDENCY_ADDED_AT";
        readonly direction: "ASC" | "DESC";
      }
    | null
    | undefined;
}
const LATEST_LINKED = {
  field: "DEPENDENCY_ADDED_AT",
  direction: "DESC",
} as const;

class IssueNode extends Conversation {
  readonly __typename = "Issue";
  protected readonly kind = "Issue";
  private loaded: Named<Issues.Val> | undefined;
  /** What a link to it showed, when it was reached as a parent or a sub-issue (the plan's issueHead). */
  private readonly head: Issues.Head | undefined;
  constructor(
    ctx: GraphqlContext,
    scope: GraphqlRepo,
    number: number,
    loaded: Named<Issues.Val> | undefined,
    head?: Issues.Head,
  ) {
    super(ctx, scope, number);
    this.loaded = loaded;
    this.head = head;
  }
  protected async shared(): Promise<Named<Issues.Val>> {
    this.loaded ??= await this.ctx.data.issue(this.scope, this.number);
    return this.loaded;
  }
  /** Its title and state: from the link it was reached by, else the issue itself. */
  private async headOf(): Promise<Issues.Head> {
    return this.head ?? (await this.shared()).value;
  }
  /** Its parent, sub-issues and dependencies (issueFamily). */
  private family(): Promise<Issues.Family> {
    return this.ctx.data.family(this.scope, this.number);
  }
  override async title(): Promise<string> {
    return (await this.headOf()).title;
  }
  override async closed(): Promise<boolean> {
    return (await this.headOf()).state === "closed";
  }
  async state(): Promise<string> {
    return (await this.headOf()).state === "closed" ? "CLOSED" : "OPEN";
  }
  async stateReason(): Promise<string | null> {
    const r = (await this.headOf()).stateReason;
    return r === null ? null : r.toUpperCase();
  }
  /** Its issue type, as this repository holds its owner's types (issues-types.ts). */
  async issueType() {
    const t = (await this.shared()).value.type;
    return t === null
      ? null
      : {
          id: issueTypeNodeId(this.scope.dir.owner, t.typeId),
          name: t.name,
          description: t.description,
          // GitHub's IssueTypeColor: one of its eight, upper case.
          color: (t.color ?? "gray").toUpperCase(),
          isEnabled: t.isEnabled,
        };
  }
  /** Its parent, as a link shows it (issueFamily); the rest of it loads only when asked. */
  async parent(): Promise<IssueNode | null> {
    const p = (await this.family()).parent;
    return p === null ? null : headNode(this.ctx, this.scope, p);
  }
  /** Its sub-issues in their order, as links show them: all of them in the one family read, at most 100. */
  async subIssues(a: PageArgs): Promise<Connection<IssueNode>> {
    const all = (await this.family()).subIssues;
    return pageConnection(
      { items: all, next: null },
      cursorAfter(a.after),
      wanted(a),
      all.length,
      (h) => headNode(this.ctx, this.scope, h),
    );
  }
  async subIssuesSummary() {
    const all = (await this.family()).subIssues;
    const total = all.length;
    const completed = all.filter((h) => h.state === "closed").length;
    return {
      total,
      completed,
      percentCompleted: total === 0 ? 0 : Math.floor((completed * 100) / total),
    };
  }
  /** What blocks it, as links show them: all of them in the one family read, at most 50. */
  async blockedBy(
    a: PageArgs & DependencyOrder,
  ): Promise<Connection<IssueNode>> {
    return this.linked(a, (await this.family()).blockedBy);
  }
  /** What it blocks, the same way. */
  async blocking(
    a: PageArgs & DependencyOrder,
  ): Promise<Connection<IssueNode>> {
    return this.linked(a, (await this.family()).blocking);
  }
  async issueDependenciesSummary(): Promise<Issues.DependencyCounts> {
    return (await this.shared()).value.dependencies;
  }
  private linked(
    a: PageArgs & DependencyOrder,
    found: readonly Issues.Dependency[],
  ): Connection<IssueNode> {
    const { field, direction } = a.orderBy ?? LATEST_LINKED;
    const at = (d: Issues.Dependency): number =>
      field === "CREATED_AT" ? d.createdAt : d.addedAt;
    const sign = direction === "ASC" ? 1 : -1;
    const items = [...found].sort((x, y) => {
      const apart = at(x) - at(y);
      return sign * (apart === 0 ? x.number - y.number : apart);
    });
    return pageConnection(
      { items, next: null },
      cursorAfter(a.after),
      wanted(a),
      items.length,
      (d) => headNode(this.ctx, this.scope, d),
    );
  }
}

// ---- pull requests ----

const REVIEW_STATE = {
  APPROVED: "APPROVED",
  CHANGES_REQUESTED: "CHANGES_REQUESTED",
  COMMENTED: "COMMENTED",
  DISMISSED: "DISMISSED",
  PENDING: "PENDING",
} as const;

/** What a pull request was reached with: its issue part (issueOrPullRequest), or its stored pull. */
interface PullReached {
  readonly issue?: Named<Issues.Val>;
  readonly base?: Named<Pulls.Stored>;
  /** Its status, when the list it came in read it (the plan's pullStatus). */
  readonly status?: Pulls.ListedStatus | undefined;
}

/** A file's REST status as GitHub's PatchStatus. */
const CHANGE_TYPE: Readonly<Record<string, string>> = {
  added: "ADDED",
  removed: "DELETED",
  modified: "MODIFIED",
  renamed: "RENAMED",
  copied: "COPIED",
  changed: "CHANGED",
};

class PullRequestNode extends Conversation {
  readonly __typename = "PullRequest";
  protected readonly kind = "PullRequest";
  private loadedView: Promise<Named<Pulls.View>> | undefined = undefined;
  private readonly issue: Named<Issues.Val> | undefined;
  private base: Named<Pulls.Stored> | undefined;
  /** Asked for by number or id (its view is read): comments come from the view, as the plan has it. */
  private readonly byNumber: boolean;
  private readonly status: Named<Pulls.ListedStatus> | undefined;
  constructor(
    ctx: GraphqlContext,
    scope: GraphqlRepo,
    number: number,
    reached: PullReached,
  ) {
    super(ctx, scope, number);
    this.issue = reached.issue;
    this.base = reached.base;
    this.byNumber = reached.issue === undefined && reached.base === undefined;
    this.status =
      reached.status === undefined || reached.base === undefined
        ? undefined
        : { value: reached.status, names: reached.base.names };
  }
  /**
   * The Repo's GET /pulls/:n/view: the pull, its first reviews and comments, its last comments, its
   * head's checks rolled up from the request's one contexts cursor (graphql-plan.ts), and its base's
   * required contexts, in one read.
   */
  view(): Promise<Named<Pulls.View>> {
    this.loadedView ??= this.ctx.data.pullView(
      this.scope,
      this.number,
      rollupCursorOf(this.ctx.plan.contextsAfter),
    );
    return this.loadedView;
  }
  private async pull(): Promise<Named<Pulls.Stored>> {
    if (this.base !== undefined) return this.base;
    const v = await this.view();
    this.base = { value: v.value.pull, names: v.names };
    return this.base;
  }
  private async full(): Promise<Named<Pulls.Val>> {
    const v = await this.view();
    return { value: v.value.pull, names: v.names };
  }
  protected async shared(): Promise<Named<Issues.Val>> {
    if (this.issue !== undefined) return this.issue;
    const p = await this.pull();
    return { value: p.value.issue, names: p.names };
  }
  async state(): Promise<string> {
    if (this.base === undefined && this.issue !== undefined)
      return this.issue.value.mergedAt !== null
        ? "MERGED"
        : this.issue.value.state === "closed"
          ? "CLOSED"
          : "OPEN";
    const p = (await this.pull()).value;
    if (p.merged !== null) return "MERGED";
    return p.issue.state === "closed" ? "CLOSED" : "OPEN";
  }
  async merged(): Promise<boolean> {
    return (await this.pull()).value.merged !== null;
  }
  async mergedAt(): Promise<string | null> {
    return iso((await this.pull()).value.merged?.at);
  }
  async mergedBy(): Promise<ActorNode | null> {
    const p = await this.pull();
    return actorOf(this.ctx, p.names, p.value.merged?.by ?? null);
  }
  async isDraft(): Promise<boolean> {
    return (await this.pull()).value.draft;
  }
  async maintainerCanModify(): Promise<boolean> {
    return (await this.pull()).value.maintainerCanModify;
  }
  async baseRef(): Promise<RefNode> {
    return new RefNode(
      this.ctx,
      this.scope.dir,
      await this.baseRefName(),
      async () => (await this.standing()).rule,
    );
  }
  async baseRefName(): Promise<string> {
    return short((await this.pull()).value.base.ref);
  }
  async headRefName(): Promise<string> {
    return short((await this.pull()).value.head.ref);
  }
  async headRefOid(): Promise<string> {
    return (await this.pull()).value.head.oid;
  }
  async baseRefOid(): Promise<string> {
    return (await this.pull()).value.base.oid;
  }
  async isCrossRepository(): Promise<boolean> {
    return (await this.pull()).value.head.repoId !== this.scope.dir.id;
  }
  async headRepository(
    _a: unknown,
    _ctx: unknown,
    info: GraphQLResolveInfo,
  ): Promise<RepositoryNode | null> {
    const p = await this.pull();
    const head = p.value.head;
    // A pull request opened by a refs/for push has no head branch, only refs/pull/<n>/head: null,
    // as GitHub answers for a head with no branch to fetch, so `gh pr checkout` fetches
    // refs/pull/<n>/head instead of looking for a branch named pull/<n>/head.
    if (short(head.ref) === "pull/" + String(this.number) + "/head")
      return null;
    if (head.repoId === this.scope.dir.id)
      return new RepositoryNode(this.ctx, this.scope, factsOf(this.scope));
    const fork = p.names.repos.get(head.repoId);
    if (fork === undefined || head.goneAt !== null) return null;
    // Fields past its names need the fork's own view (the plan's `forkRepo`): read it, on the
    // caller's seal, exactly when one is selected. A fork the caller can't see answers null.
    if (selectsAny(info, FORK_VIEW_FIELDS)) {
      const view = await this.ctx.data.forkView(fork.id);
      return view === null
        ? null
        : new RepositoryNode(this.ctx, undefined, factsOf({ dir: fork, view }));
    }
    return new RepositoryNode(this.ctx, undefined, {
      id: fork.id,
      owner: { id: fork.ownerId, login: fork.owner, type: fork.ownerType },
      name: fork.name,
      visibility: null,
      description: null,
      defaultBranch: null,
      createdAt: iso(fork.createdAt),
      updatedAt: null,
      pushedAt: null,
      permission: null,
      settings: null,
      parentId: null,
    });
  }
  async headRepositoryOwner(): Promise<ActorNode | null> {
    const p = await this.pull();
    const head = p.value.head;
    if (head.repoId === this.scope.dir.id)
      return new ActorNode(this.ctx, {
        id: this.scope.dir.ownerId,
        login: this.scope.dir.owner,
        type: this.scope.dir.ownerType,
      });
    const fork = p.names.repos.get(head.repoId);
    return fork === undefined
      ? null
      : new ActorNode(this.ctx, {
          id: fork.ownerId,
          login: fork.owner,
          type: fork.ownerType,
        });
  }
  async autoMergeRequest() {
    const { am, names } =
      this.status === undefined
        ? await this.full().then((f) => ({
            am: f.value.autoMerge,
            names: f.names,
          }))
        : { am: this.status.value.autoMerge, names: this.status.names };
    if (am === null) return null;
    return {
      authorEmail: null,
      commitBody: am.commitMessage,
      commitHeadline: am.commitTitle,
      mergeMethod: am.method.toUpperCase(),
      enabledAt: null,
      enabledBy: actorOf(this.ctx, names, am.enabledBy),
      pullRequest: this,
    };
  }
  async mergeable(): Promise<string> {
    const p = (await this.pull()).value;
    return p.mergeable === "clean"
      ? "MERGEABLE"
      : p.mergeable === "conflicting"
        ? "CONFLICTING"
        : "UNKNOWN";
  }
  /**
   * How it stands against its base's rule: its list's status, else its view's. The same for every
   * reader, with no bypass applied, as GitHub's.
   */
  private async standing(): Promise<Pulls.Standing> {
    return this.status?.value ?? (await this.view()).value.standing;
  }
  /**
   * GitHub's mergeStateStatus: the merge gate's mergeable_state, so BLOCKED means a protection rule
   * isn't met (not that a review was merely requested).
   */
  async mergeStateStatus(): Promise<string> {
    return (await this.standing()).mergeableState.toUpperCase();
  }
  // The merge queue (the Repo's merge-queue aspect): the view's queueRequired and queueEntry.
  async isInMergeQueue(): Promise<boolean> {
    return (await this.full()).value.queueEntry !== null;
  }
  async isMergeQueueEnabled(): Promise<boolean> {
    return (await this.full()).value.queueRequired;
  }
  async mergeQueue(): Promise<MergeQueueNode | null> {
    const p = (await this.full()).value;
    return p.queueRequired
      ? new MergeQueueNode(this.ctx, this.scope, short(p.base.ref))
      : null;
  }
  async mergeQueueEntry(): Promise<MergeQueueEntryNode | null> {
    const p = await this.full();
    const e = p.value.queueEntry;
    return e === null
      ? null
      : new MergeQueueEntryNode(this.ctx, this.scope, e, p.names, this);
  }
  async additions(): Promise<number | null> {
    return (await this.pull()).value.additions;
  }
  async deletions(): Promise<number | null> {
    return (await this.pull()).value.deletions;
  }
  async changedFiles(): Promise<number | null> {
    return (await this.pull()).value.changedFiles;
  }
  /** What its reviews come to where its base's rule requires some; null where it requires none. */
  async reviewDecision(): Promise<string | null> {
    return (await this.standing()).decision?.toUpperCase() ?? null;
  }
  /**
   * Its commits, oldest first. `commits(last: 1)` is its head, from its view (gh's checks and
   * status ask that); anything else is its list of commits (graphql-plan.ts commitList), every one
   * in one read, at most 250 as its Commits tab and REST list them.
   */
  async commits(a: PageArgs) {
    const cursor =
      given(a.after) !== undefined || given(a.before) !== undefined;
    const headOnly =
      givenNumber(a.first) === undefined &&
      (givenNumber(a.last) ?? 2) <= 1 &&
      !cursor;
    if (!headOnly) {
      const list = await this.ctx.data.pullCommits(this.scope, this.number);
      const c = sliceConnection(
        list.items.map((x) => ({
          __typename: "PullRequestCommit",
          id: nodeId(
            "Commit",
            naming(this.scope),
            "pr" + String(this.number) + ":" + x.sha,
          ),
          url: this.url() + "/commits/" + x.sha,
          commit: new CommitNode(this.ctx, this.scope, x.sha, undefined, x),
        })),
        a,
      );
      return { ...c, totalCount: list.total };
    }
    const p = (
      this.status === undefined ? await this.full() : await this.pull()
    ).value;
    const total = Math.max(1, p.commits ?? 1);
    const head = {
      __typename: "PullRequestCommit",
      id: nodeId(
        "Commit",
        naming(this.scope),
        "pr" + String(this.number) + ":" + p.head.oid,
      ),
      url: this.url() + "/commits/" + p.head.oid,
      commit: new CommitNode(this.ctx, this.scope, p.head.oid, this),
    };
    const last = givenNumber(a.last);
    const first = givenNumber(a.first);
    const wantsHead =
      last !== undefined
        ? last >= 1
        : first !== undefined
          ? total <= first
          : true;
    const items =
      wantsHead && given(a.after) === undefined
        ? [{ node: head, cursor: encodeCursor({ from: "", skip: total }) }]
        : [];
    return {
      ...connection(items, total, false, total > 1),
      // Not counted yet: null, never the one commit known of.
      totalCount: p.commits === null ? null : total,
    };
  }
  async reviewRequests(a: PageArgs) {
    const p = await this.pull();
    const people = p.value.requestedReviewers.map((id) => {
      const u = accountOf(p.names, id);
      return {
        id: nodeId(
          "PullRequestReview",
          naming(this.scope),
          "rq:" + String(this.number) + ":" + u.login,
        ),
        asCodeOwner: false,
        requestedReviewer: new ActorNode(this.ctx, u),
      };
    });
    const teams = p.value.requestedTeams.map((t) => ({
      id: nodeId(
        "PullRequestReview",
        naming(this.scope),
        "rqt:" + String(this.number) + ":" + String(t),
      ),
      asCodeOwner: false,
      requestedReviewer: {
        __typename: "Team",
        id: btoa("T_" + String(t)),
        name: String(t),
        slug: String(t),
        organization: new ActorNode(this.ctx, {
          id: this.scope.dir.ownerId,
          login: this.scope.dir.owner,
          type: "Organization",
        }),
      },
    }));
    return sliceConnection([...people, ...teams], a);
  }
  /** The view's first reviews; with a cursor, the `reviewsPage` read from it. */
  async reviews(a: PageArgs): Promise<Connection<ReviewNode>> {
    const v = await this.view();
    const at = cursorAfter(a.after);
    const n = wanted(a);
    const make = (names: Names) => (x: Pulls.ReviewVal) =>
      new ReviewNode(this.ctx, this.scope, x, names);
    const first = v.value.reviews;
    if (at.from === "") {
      const total = first.items.length + (first.next === null ? 0 : 1);
      return pageConnection(first, at, n, total, make(v.names));
    }
    const page = await this.ctx.data.reviews(this.scope, this.number, {
      cursor: at.from,
      limit: Math.min(100, at.skip + Math.max(1, n)),
    });
    return pageConnection(
      page.value,
      at,
      n,
      first.items.length + page.value.items.length,
      make(page.names),
    );
  }
  /**
   * Its files, head against the merge base (`pullFiles`: the engine's page of 100 holding this one),
   * at most 3,000; a cursor names the page and the place in it.
   */
  async files(a: PageArgs) {
    const at = cursorAfter(a.after);
    if (at.from !== "" && !/^\d{1,3}$/.test(at.from))
      throw badCursor(given(a.after) ?? "");
    const page = at.from === "" ? 1 : Number(at.from);
    const got = await this.ctx.data.pullFiles(this.scope, this.number, page);
    return pageConnection(
      { items: got.items, next: got.more ? String(page + 1) : null },
      at,
      wanted(a),
      got.total,
      (f) => ({
        path: f.filename,
        additions: f.additions,
        deletions: f.deletions,
        changeType: CHANGE_TYPE[f.status] ?? "MODIFIED",
      }),
    );
  }
  async latestReviews(a: PageArgs): Promise<Connection<ReviewNode>> {
    const s = this.status;
    if (s !== undefined)
      return sliceConnection(
        s.value.verdicts.items
          .filter((r) => r.state !== "COMMENTED")
          .map((x) => new ReviewNode(this.ctx, this.scope, x, s.names)),
        a,
      );
    const v = await this.view();
    const latest = new Map<number, Pulls.ReviewVal>();
    for (const r of v.value.reviews.items)
      if (r.state !== "COMMENTED") latest.set(r.author.accountId, r);
    return sliceConnection(
      [...latest.values()].map(
        (x) => new ReviewNode(this.ctx, this.scope, x, v.names),
      ),
      a,
    );
  }
  /**
   * By number, the view's comments: `first` (no cursor) from its first 100, `last` (no cursor)
   * from its last 100; with a cursor, the `comments` read from it.
   */
  override async comments(a: PageArgs): Promise<Connection<CommentNode>> {
    if (!this.byNumber || given(a.after) !== undefined)
      return await super.comments(a);
    const v = await this.view();
    const total = v.value.pull.issue.comments;
    const last = givenNumber(a.last);
    if (last !== undefined && givenNumber(a.first) === undefined)
      return tailConnection(
        this.ctx,
        this.scope,
        { value: v.value.commentsLast, names: v.names },
        last,
        total,
      );
    return pageConnection(
      v.value.comments,
      { from: "", skip: 0 },
      wanted(a),
      total,
      (c) => new CommentNode(this.ctx, this.scope, c, v.names),
    );
  }
  /** The base branch's required contexts (the view's, from its rule). */
  async requiredChecks(): Promise<ReadonlySet<string>> {
    return new Set((await this.view()).value.required);
  }
  /**
   * The head commit's checks rolled up (its list's counts, or the view's), or undefined without
   * checks:read.
   */
  async headChecks(): Promise<Ci.Rollup | undefined> {
    if (this.status !== undefined) return this.status.value.rollup ?? undefined;
    return (await this.view()).value.rollup ?? undefined;
  }
}

/** Whether a field's selection asks any of `names`, through inline fragments and fragment spreads. */
function selectsAny(
  info: GraphQLResolveInfo,
  names: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>();
  const within = (set: SelectionSetNode | undefined): boolean =>
    set !== undefined &&
    set.selections.some((sel) => {
      if (sel.kind === Kind.FIELD) return names.has(sel.name.value);
      if (sel.kind === Kind.INLINE_FRAGMENT) return within(sel.selectionSet);
      const name = sel.name.value;
      if (seen.has(name)) return false;
      seen.add(name);
      return within(info.fragments[name]?.selectionSet);
    });
  return info.fieldNodes.some((f) => within(f.selectionSet));
}

const short = (ref: string): string => ref.replace(/^refs\/heads\//, "");

class ReviewNode {
  readonly __typename = "PullRequestReview";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly x: Pulls.ReviewVal;
  private readonly names: Names;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    x: Pulls.ReviewVal,
    names: Names,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.x = x;
    this.names = names;
  }
  id(): string {
    return nodeId("PullRequestReview", naming(this.r), this.x.reviewId);
  }
  databaseId(): number {
    return this.x.reviewId;
  }
  author(): ActorNode | null {
    return actorOf(this.ctx, this.names, this.x.author);
  }
  authorAssociation(): string {
    return ASSOCIATION[this.x.authorRelation];
  }
  body(): string {
    return this.x.body;
  }
  state(): string {
    return REVIEW_STATE[this.x.state];
  }
  submittedAt(): string | null {
    return iso(this.x.submittedAt);
  }
  createdAt(): string | null {
    return iso(this.x.submittedAt);
  }
  commit(): CommitNode {
    return new CommitNode(this.ctx, this.r, this.x.commitOid, undefined);
  }
  includesCreatedEdit(): boolean {
    return false;
  }
  reactionGroups() {
    return reactionGroups({
      total: 0,
      counts: {
        "+1": 0,
        "-1": 0,
        laugh: 0,
        confused: 0,
        heart: 0,
        hooray: 0,
        rocket: 0,
        eyes: 0,
      },
    });
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/pull/" +
      String(this.x.pull) +
      "#pullrequestreview-" +
      String(this.x.reviewId)
    );
  }
  delegatedBy(): ActorNode[] {
    return this.x.delegatedBy.map(
      (id) => new ActorNode(this.ctx, accountOf(this.names, id)),
    );
  }
}

// ---- the merge queue ----

/** A branch's merge queue: the Repo's GET /merge-queue?branch= once a field needs it. */
class MergeQueueNode {
  readonly __typename = "MergeQueue";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  /** The branch (short name). */
  private readonly branch: string;
  constructor(ctx: GraphqlContext, r: GraphqlRepo, branch: string) {
    this.ctx = ctx;
    this.r = r;
    this.branch = branch;
  }
  private load(): Promise<Named<MergeQueue.QueueVal>> {
    return this.ctx.data.mergeQueue(this.r, this.branch);
  }
  id(): string {
    return nodeId("MergeQueue", naming(this.r), this.branch);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/queue/" +
      enc(this.branch)
    );
  }
  resourcePath(): string {
    return new URL(this.url()).pathname;
  }
  repository(): RepositoryNode {
    return new RepositoryNode(this.ctx, this.r, factsOf(this.r));
  }
  nextEntryEstimatedTimeToMerge(): null {
    return null;
  }
  async configuration() {
    const c = (await this.load()).value.configuration;
    if (c === null) return null;
    return {
      checkResponseTimeout: c.timeout,
      maximumEntriesToBuild: c.maxBuild,
      maximumEntriesToMerge: c.maxMerge,
      mergeMethod: c.method,
      mergingStrategy: c.grouping,
      minimumEntriesToMerge: c.minMerge,
      minimumEntriesToMergeWaitTime: c.minWait,
    };
  }
  async entries(a: PageArgs): Promise<Connection<MergeQueueEntryNode>> {
    const q = await this.load();
    return sliceConnection(
      q.value.entries.map(
        (e) => new MergeQueueEntryNode(this.ctx, this.r, e, q.names, undefined),
      ),
      a,
    );
  }
}

/** A merge queue entry, as the Repo's merge queue answers it. */
class MergeQueueEntryNode {
  readonly __typename = "MergeQueueEntry";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly e: MergeQueue.EntryVal;
  private readonly names: Names;
  private readonly pr: PullRequestNode | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    e: MergeQueue.EntryVal,
    names: Names,
    pr: PullRequestNode | undefined,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.e = e;
    this.names = names;
    this.pr = pr;
  }
  id(): string {
    return nodeId("MergeQueueEntry", naming(this.r), this.e.number);
  }
  position(): number {
    return this.e.position;
  }
  state(): string {
    return this.e.state;
  }
  enqueuedAt(): string | null {
    return iso(this.e.enqueuedAt);
  }
  enqueuer(): ActorNode | null {
    return actorOf(this.ctx, this.names, this.e.enqueuer);
  }
  jump(): boolean {
    return this.e.jump;
  }
  solo(): boolean {
    return false;
  }
  estimatedTimeToMerge(): null {
    return null;
  }
  /** The group's commit, once built (what will land). */
  headCommit(): CommitNode | null {
    const g = this.e.group;
    return g === null
      ? null
      : new CommitNode(this.ctx, this.r, g.head, undefined);
  }
  baseCommit(): CommitNode | null {
    const g = this.e.group;
    return g === null
      ? null
      : new CommitNode(this.ctx, this.r, g.base, undefined);
  }
  pullRequest(): PullRequestNode {
    return this.pr ?? new PullRequestNode(this.ctx, this.r, this.e.number, {});
  }
  mergeQueue(): MergeQueueNode {
    return new MergeQueueNode(this.ctx, this.r, short(this.e.base));
  }
}

// ---- commits and checks (the Repo's ci aspect) ----

/** The rollup's cursor a GraphQL contexts cursor carries (graphql-plan.ts contextsAfter). */
function rollupCursorOf(after: string | null): string | null {
  if (after === null) return null;
  const c = unb64u(after);
  if (c === undefined || !/^[cs]:/.test(c)) throw badCursor(after);
  return c;
}

/** A commit's author or committer, or a co-author its message names (GitHub's GitActor). */
interface GitActorNode {
  readonly name: string;
  readonly email: string;
  readonly date: string | null;
  readonly user: ActorNode | null;
  avatarUrl(): string;
}

function gitActor(
  ctx: GraphqlContext,
  sig: {
    readonly name: string;
    readonly email: string;
    readonly date: string | null;
  },
  who: GraphqlPullCommit["author"],
): GitActorNode {
  // `user` is a User: an agent's commit (a Bot) answers none, as GitHub's does for an app.
  const user =
    who === null || who.type !== "User"
      ? null
      : new ActorNode(ctx, { id: who.id, login: who.login, type: "User" });
  return {
    name: sig.name,
    email: sig.email,
    date: sig.date,
    user,
    avatarUrl: () =>
      ctx.origin + "/avatars/" + enc(who === null ? "ghost" : who.login),
  };
}

/** A commit message's first line. */
function headlineOf(message: string): string {
  const end = message.indexOf("\n");
  return (end === -1 ? message : message.slice(0, end)).trimEnd();
}

/** A commit message past its first line and the blank lines after it. */
function bodyOf(message: string): string {
  const end = message.indexOf("\n");
  if (end === -1) return "";
  const rest = message.slice(end + 1);
  return rest.replace(/^\s*\n/, "").trimEnd();
}

/** A `Co-authored-by: Name <email>` trailer, GitHub's way of naming a commit's other authors. */
const CO_AUTHOR = /^co-authored-by:\s*(.+?)\s*<([^<>\s]+)>\s*$/gim;

/** The people a message's `Co-authored-by: Name <email>` trailers name, in order, each once. */
function coAuthorsOf(
  message: string,
): { readonly name: string; readonly email: string }[] {
  const out: { name: string; email: string }[] = [];
  const seen = new Set<string>();
  for (const m of message.matchAll(CO_AUTHOR)) {
    const name = m[1] ?? "";
    const email = m[2] ?? "";
    if (email === "" || seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    out.push({ name, email });
  }
  return out;
}

class CommitNode {
  readonly __typename = "Commit";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  readonly sha: string;
  /** The pull request this commit was reached from (its head: the rollup and isRequired). */
  readonly pr: PullRequestNode | undefined;
  /** Its message, dates and authors, where its pull request's list of commits made it. */
  private readonly listed: GraphqlPullCommit | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    sha: string,
    pr: PullRequestNode | undefined,
    listed?: GraphqlPullCommit,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.sha = sha;
    this.pr = pr;
    this.listed = listed;
  }
  private async info(): Promise<GraphqlPullCommit> {
    if (this.listed !== undefined) return this.listed;
    // A pull request's head commit (graphql-plan.ts answers these only on a pull's commits).
    if (this.pr === undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        "A commit's message, dates and authors are answered on a pull request's `commits` here.",
      );
    const list = await this.ctx.data.pullCommits(this.r, this.pr.number);
    const found = list.items.find((x) => x.sha === this.sha);
    if (found === undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        "This pull request has more commits than the 250 listed, so its head's message isn't answered here.",
      );
    return found;
  }
  async message(): Promise<string> {
    return (await this.info()).commit.message;
  }
  /** Its message's first line. */
  async messageHeadline(): Promise<string> {
    return headlineOf((await this.info()).commit.message);
  }
  /** Its message past the first line, without the blank lines between. */
  async messageBody(): Promise<string> {
    return bodyOf((await this.info()).commit.message);
  }
  async committedDate(): Promise<string | null> {
    return (await this.info()).commit.committer.date;
  }
  async authoredDate(): Promise<string | null> {
    return (await this.info()).commit.author.date;
  }
  async author(): Promise<GitActorNode> {
    const c = await this.info();
    return gitActor(this.ctx, c.commit.author, c.author);
  }
  async committer(): Promise<GitActorNode> {
    const c = await this.info();
    return gitActor(this.ctx, c.commit.committer, c.committer);
  }
  /** Its author, then each `Co-authored-by:` trailer's, as GitHub's `authors` lists them. */
  async authors(a: PageArgs): Promise<Connection<GitActorNode>> {
    const c = await this.info();
    const known = new Map<string, GraphqlPullCommit["author"]>();
    for (const [sig, who] of [
      [c.commit.author, c.author],
      [c.commit.committer, c.committer],
    ] as const)
      if (who !== null) known.set(sig.email.toLowerCase(), who);
    const all = [
      gitActor(this.ctx, c.commit.author, c.author),
      ...coAuthorsOf(c.commit.message).map((p) =>
        gitActor(
          this.ctx,
          { ...p, date: c.commit.author.date },
          known.get(p.email.toLowerCase()) ?? null,
        ),
      ),
    ];
    return sliceConnection(all, a);
  }
  id(): string {
    return nodeId("Commit", naming(this.r), this.sha);
  }
  oid(): string {
    return this.sha;
  }
  abbreviatedOid(): string {
    return this.sha.slice(0, 7);
  }
  url(): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/commit/" +
      this.sha
    );
  }
  /**
   * The commit's checks rolled up: state and counts over every check run and status, and the page
   * of contexts the request's cursor asks for. A pull request's head commit has it in the pull's
   * view; another commit is the `checks` read.
   */
  async statusCheckRollup(): Promise<RollupNode> {
    let r: Ci.Rollup;
    if (this.pr !== undefined) {
      const fromView = await this.pr.headChecks();
      if (fromView === undefined)
        throw new GqlFail(
          "FORBIDDEN",
          "Resource not accessible by integration",
        );
      r = fromView;
    } else
      r = await this.ctx.data.rollup(
        this.r,
        this.sha,
        rollupCursorOf(this.ctx.plan.contextsAfter),
      );
    return new RollupNode(this.ctx, this.r, this.sha, r, this.pr);
  }
}

const CHECK_BAD: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "stale",
]);

/** The schema's CheckRunState: a run with no state of these is in the total alone. */
const CHECK_STATES: ReadonlySet<string> = new Set([
  "ACTION_REQUIRED",
  "CANCELLED",
  "COMPLETED",
  "FAILURE",
  "IN_PROGRESS",
  "NEUTRAL",
  "PENDING",
  "QUEUED",
  "SKIPPED",
  "STALE",
  "STARTUP_FAILURE",
  "SUCCESS",
  "TIMED_OUT",
  "WAITING",
]);

/** Counts summed by state, in first-seen order. */
function byState(
  xs: readonly { readonly state: string; readonly count: number }[],
): { readonly state: string; readonly count: number }[] {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x.state, (m.get(x.state) ?? 0) + x.count);
  return [...m].map(([state, count]) => ({ state, count }));
}

class RollupNode {
  readonly __typename = "StatusCheckRollup";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly sha: string;
  private readonly rollup: Ci.Rollup;
  private readonly pr: PullRequestNode | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    sha: string,
    rollup: Ci.Rollup,
    pr: PullRequestNode | undefined,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.sha = sha;
    this.rollup = rollup;
    this.pr = pr;
  }
  id(): string {
    return nodeId("Commit", naming(this.r), "rollup:" + this.sha);
  }
  /** Over every check run and status, from their counts: never only the page's. */
  state(): string {
    const checks = this.rollup.checkCounts.filter((c) => c.count > 0);
    const statuses = this.rollup.statusCounts.filter((s) => s.count > 0);
    const failed = checks.some(
      (c) => c.status === "completed" && CHECK_BAD.has(c.conclusion ?? ""),
    );
    const bad =
      failed ||
      statuses.some((s) => s.state === "failure" || s.state === "error");
    if (bad)
      return statuses.some((s) => s.state === "error") &&
        !checks.some((c) => CHECK_BAD.has(c.conclusion ?? ""))
        ? "ERROR"
        : "FAILURE";
    const pending =
      checks.some((c) => c.status !== "completed") ||
      statuses.some((s) => s.state === "pending");
    return pending ? "PENDING" : "SUCCESS";
  }
  contexts(a: PageArgs) {
    const r = this.rollup;
    const total = r.checkRunsTotal + r.statusesTotal;
    const page: {
      readonly node: CheckRunNode | StatusContextNode;
      readonly cursor: string;
    }[] = [
      ...r.checks.map((c) => ({
        node: new CheckRunNode(this.ctx, this.r, c, this.pr),
        cursor: b64u("c:" + c.name),
      })),
      ...r.statuses.map((s) => ({
        node: new StatusContextNode(this.r, s, this.pr),
        cursor: b64u("s:" + s.context),
      })),
    ];
    if (
      rollupCursorOf(given(a.after) ?? null) !==
      rollupCursorOf(this.ctx.plan.contextsAfter)
    )
      throw new GqlFail(
        "UNPROCESSABLE",
        "Every `contexts` in a request must ask from the same cursor; split the query.",
      );
    const first = givenNumber(a.first);
    const last = givenNumber(a.last);
    let items = page;
    if (first !== undefined) items = page.slice(0, first);
    else if (last !== undefined) {
      // The last N, when the page in hand reaches the end; past it, page forward with `after`.
      if (r.next !== null)
        throw new GqlFail(
          "UNPROCESSABLE",
          "This commit has " +
            String(total) +
            " check contexts: page them with `first` and `after`.",
        );
      items = page.slice(Math.max(0, page.length - last));
    }
    const conn = connection(
      items,
      total,
      items.length < page.length || r.next !== null,
      given(a.after) !== undefined || items.length < page.length,
    );
    return {
      ...conn,
      checkRunCount: r.checkRunsTotal,
      checkRunCountsByState: byState(
        r.checkCounts.map((c) => ({
          state:
            c.status === "completed"
              ? (c.conclusion ?? "completed").toUpperCase()
              : c.status.toUpperCase(),
          count: c.count,
        })),
      ).filter((x) => CHECK_STATES.has(x.state)),
      statusContextCount: r.statusesTotal,
      statusContextCountsByState: byState(
        r.statusCounts.map((s) => ({
          state: s.state.toUpperCase(),
          count: s.count,
        })),
      ),
    };
  }
}

/** isRequired(pullRequestId): only for the pull request the commit was reached from (its view's rule). */
async function isRequired(
  pr: PullRequestNode | undefined,
  name: string,
  a: IsRequiredArgs,
): Promise<boolean> {
  if (pr === undefined) return false;
  const id = given(a.pullRequestId);
  const number = givenNumber(a.pullRequestNumber);
  if (
    (id !== undefined && id !== pr.id()) ||
    (number !== undefined && number !== pr.number)
  )
    throw new GqlFail(
      "UNPROCESSABLE",
      "isRequired answers for the pull request this commit was reached from",
    );
  return (await pr.requiredChecks()).has(name);
}

class CheckRunNode {
  readonly __typename = "CheckRun";
  private readonly ctx: GraphqlContext;
  private readonly r: GraphqlRepo;
  private readonly c: Ci.CheckVal;
  private readonly pr: PullRequestNode | undefined;
  constructor(
    ctx: GraphqlContext,
    r: GraphqlRepo,
    c: Ci.CheckVal,
    pr: PullRequestNode | undefined,
  ) {
    this.ctx = ctx;
    this.r = r;
    this.c = c;
    this.pr = pr;
  }
  id(): string {
    return nodeId("CheckRun", naming(this.r), this.c.checkId);
  }
  databaseId(): number {
    return this.c.checkId;
  }
  name(): string {
    return this.c.name;
  }
  status(): string {
    return this.c.status.toUpperCase();
  }
  conclusion(): string | null {
    return this.c.conclusion === null ? null : this.c.conclusion.toUpperCase();
  }
  startedAt(): string | null {
    return iso(this.c.startedAt);
  }
  completedAt(): string | null {
    return iso(this.c.completedAt);
  }
  private runUrl(run: number): string {
    return (
      repoHtmlUrl(this.ctx.origin, this.r.dir.owner, this.r.dir.name) +
      "/actions/runs/" +
      String(run)
    );
  }
  detailsUrl(): string | null {
    if (this.c.detailsUrl !== null) return this.c.detailsUrl;
    const run = this.c.runId;
    return run === null
      ? null
      : this.runUrl(run) + "/job/" + String(this.c.checkId);
  }
  checkSuite() {
    const run = this.c.runId;
    return {
      id: nodeId("CheckSuite", naming(this.r), this.c.suiteId),
      workflowRun:
        run === null
          ? null
          : {
              id: nodeId("WorkflowRun", naming(this.r), run),
              databaseId: run,
              event: this.c.runEvent ?? "",
              runNumber: 0,
              url: this.runUrl(run),
              workflow: {
                id: nodeId(
                  "Workflow",
                  naming(this.r),
                  this.c.workflowName ?? "",
                ),
                name: this.c.workflowName ?? "",
              },
            },
    };
  }
  isRequired(a: IsRequiredArgs): Promise<boolean> {
    return isRequired(this.pr, this.c.name, a);
  }
}

class StatusContextNode {
  readonly __typename = "StatusContext";
  private readonly r: GraphqlRepo;
  private readonly s: Ci.StatusVal;
  private readonly pr: PullRequestNode | undefined;
  constructor(
    r: GraphqlRepo,
    s: Ci.StatusVal,
    pr: PullRequestNode | undefined,
  ) {
    this.r = r;
    this.s = s;
    this.pr = pr;
  }
  id(): string {
    return nodeId("StatusContext", naming(this.r), this.s.statusId);
  }
  context(): string {
    return this.s.context;
  }
  state(): string {
    return this.s.state.toUpperCase();
  }
  targetUrl(): string | null {
    return this.s.targetUrl;
  }
  description(): string | null {
    return this.s.description;
  }
  createdAt(): string | null {
    return iso(this.s.createdAt);
  }
  isRequired(a: IsRequiredArgs): Promise<boolean> {
    return isRequired(this.pr, this.s.context, a);
  }
}

// ---- roots ----

/** The Issue or PullRequest an id names (no call until a field needs data). */
function conversationOf(
  ctx: GraphqlContext,
  id: string,
  want: readonly ("Issue" | "PullRequest")[],
): IssueNode | PullRequestNode {
  const { scope, type, key } = scopeOfNode(ctx, id, want);
  const n = Number(key);
  if (!/^[1-9]\d{0,15}$/.test(key) || !Number.isSafeInteger(n))
    throw notFoundNode(id);
  return type === "PullRequest"
    ? new PullRequestNode(ctx, scope, n, {})
    : new IssueNode(ctx, scope, n, undefined);
}

/** GitHub's LockReason for each of the Repo's lock reasons. */
const LOCK_REASONS: Readonly<Record<Issues.LockReason, string>> = {
  "off-topic": "OFF_TOPIC",
  "too heated": "TOO_HEATED",
  resolved: "RESOLVED",
  spam: "SPAM",
};

/** The Repo's lock reason a LockReason names; undefined for none. */
function lockReasonOf(
  v: string | null | undefined,
): Issues.LockReason | undefined {
  if (v === null || v === undefined) return undefined;
  const found = (Object.keys(LOCK_REASONS) as Issues.LockReason[]).find(
    (k) => LOCK_REASONS[k] === v,
  );
  if (found === undefined)
    throw new GqlFail("UNPROCESSABLE", "lockReason must be a LockReason");
  return found;
}

interface BlockedByInput {
  readonly issueId: string;
  readonly blockingIssueId: string;
}

/**
 * addBlockedBy and removeBlockedBy: a write on the blocked issue, and for a blocker in another
 * repository (another owner's only where it's public), on the blocker's too. One the caller can't
 * read, or another owner's private one, fails alike.
 */
async function changeBlockedBy(
  ctx: GraphqlContext,
  i: Input<BlockedByInput>["input"],
  how: "add" | "remove",
) {
  const s = conversationOf(ctx, i.issueId, ["Issue"]);
  const by = conversationOf(ctx, i.blockingIssueId, ["Issue"]);
  const j = await ctx.data
    .changeBlockedBy(s.scope, s.number, by, how)
    .catch(
      mutationFail(
        how === "add" ? "add the dependency" : "remove the dependency",
      ),
    );
  return {
    clientMutationId: mutationId(i),
    issue: new IssueNode(ctx, s.scope, s.number, j),
    blockingIssue: new IssueNode(ctx, by.scope, by.number, undefined),
  };
}

/**
 * A sub-issue by its id: in `parent`'s repository, or in another of the same owner, as GitHub allows.
 * One of another owner gets the words one that isn't there would.
 */
function subIssueOf(
  ctx: GraphqlContext,
  parent: IssueNode | PullRequestNode,
  id: string,
): IssueNode | PullRequestNode {
  const sub = conversationOf(ctx, id, ["Issue"]);
  if (sub.scope.dir.ownerId !== parent.scope.dir.ownerId)
    throw new GqlFail(
      "UNPROCESSABLE",
      "subIssueId names no issue you can read in a repository of this owner",
    );
  return sub;
}

const elsewhere = (): GqlFail =>
  new GqlFail(
    "UNPROCESSABLE",
    "githost names a sibling, or a sub-issue by its URL, in the parent's repository only, so far",
  );

/** The issue a `subIssueUrl` names, in `parent`'s repository. */
function subIssueAt(
  ctx: GraphqlContext,
  parent: IssueNode | PullRequestNode,
  url: string,
): IssueNode {
  const path = URL.canParse(url) ? new URL(url).pathname : "";
  const [, owner, name, n] =
    /^\/([^/]+)\/([^/]+)\/issues\/([1-9]\d{0,14})\/?$/.exec(path) ?? [];
  if (owner === undefined || name === undefined || n === undefined)
    throw new GqlFail("UNPROCESSABLE", "subIssueUrl isn't an issue's URL");
  const { dir } = parent.scope;
  if (
    owner.toLowerCase() !== dir.owner.toLowerCase() ||
    name.toLowerCase() !== dir.name.toLowerCase()
  )
    throw elsewhere();
  return new IssueNode(ctx, parent.scope, Number(n), undefined);
}

/** The pull request an id names. */
function pullOf(ctx: GraphqlContext, id: string): PullRequestNode {
  const { scope, key } = scopeOfNode(ctx, id, ["PullRequest"]);
  const n = Number(key);
  if (!/^[1-9]\d{0,15}$/.test(key) || !Number.isSafeInteger(n))
    throw notFoundNode(id);
  return new PullRequestNode(ctx, scope, n, {});
}

/** An issue or pull request as a write answered it: its issue part in hand. */
function afterWrite(
  ctx: GraphqlContext,
  subject: IssueNode | PullRequestNode,
  j: Named<Issues.Val>,
): IssueNode | PullRequestNode {
  return subject instanceof PullRequestNode
    ? new PullRequestNode(ctx, subject.scope, subject.number, { issue: j })
    : new IssueNode(ctx, subject.scope, subject.number, j);
}

/** A failed mutation: NOT_FOUND as it came, others with their message (or what couldn't be done). */
const mutationFail =
  (op: string) =>
  (e: unknown): never => {
    if (e instanceof GqlFail && e.type !== "NOT_FOUND")
      throw new GqlFail(
        e.type,
        e.message !== "" ? e.message : "could not " + op,
      );
    throw e;
  };

const MERGE_METHOD = (m: string | null | undefined): Pulls.MergeMethod =>
  m === "SQUASH" ? "squash" : m === "REBASE" ? "rebase" : "merge";

const mutationId = (i: {
  readonly clientMutationId: string | null | undefined;
}) => i.clientMutationId ?? null;

interface CreateRepositoryArgs {
  readonly name: string;
  readonly ownerId: string | null | undefined;
  readonly description: string | null | undefined;
  readonly visibility: string;
  readonly template: boolean | null | undefined;
  readonly homepageUrl: string | null | undefined;
  readonly hasWikiEnabled: boolean | null | undefined;
  readonly hasIssuesEnabled: boolean | null | undefined;
  readonly teamId: string | null | undefined;
}
interface CreateIssueArgs {
  readonly repositoryId: string;
  readonly title: string;
  readonly body: string | null | undefined;
  readonly assigneeIds: readonly string[] | null | undefined;
  readonly milestoneId: string | null | undefined;
  readonly labelIds: readonly string[] | null | undefined;
  readonly projectIds: readonly string[] | null | undefined;
  readonly issueTypeId: string | null | undefined;
}
interface UpdateIssueArgs {
  readonly id: string;
  readonly title: string | null | undefined;
  readonly body: string | null | undefined;
  readonly assigneeIds: readonly string[] | null | undefined;
  readonly milestoneId: string | null | undefined;
  readonly labelIds: readonly string[] | null | undefined;
  readonly state: string | null | undefined;
  readonly projectIds: readonly string[] | null | undefined;
  readonly issueTypeId: string | null | undefined;
}

/** A label of `scope` by its node id: its name (the id carries it), or NOT_FOUND for another repository's. */
function labelNameOf(
  ctx: GraphqlContext,
  scope: GraphqlRepo,
  id: string,
): string {
  const n = scopeOfNode(ctx, id, ["Label"]);
  if (n.scope.dir.id !== scope.dir.id || n.key === "") throw notFoundNode(id);
  return n.key;
}

/** A milestone of `scope` by its node id: its number, or NOT_FOUND for another repository's. */
function milestoneNumberOf(
  ctx: GraphqlContext,
  scope: GraphqlRepo,
  id: string,
): number {
  const n = scopeOfNode(ctx, id, ["Milestone"]);
  const number = Number(n.key);
  if (
    n.scope.dir.id !== scope.dir.id ||
    !Number.isSafeInteger(number) ||
    number <= 0
  )
    throw notFoundNode(id);
  return number;
}

/** An issue comment by its node id: its repository and id. */
function commentOf(
  ctx: GraphqlContext,
  id: string,
): { readonly scope: GraphqlRepo; readonly commentId: number } {
  const n = scopeOfNode(ctx, id, ["IssueComment"]);
  const commentId = Number(n.key);
  if (!Number.isSafeInteger(commentId) || commentId <= 0)
    throw notFoundNode(id);
  return { scope: n.scope, commentId };
}

/** An issue type of `scope`'s owner by its node id: its id there, or NOT_FOUND for another owner's. */
function issueTypeIdOf(scope: GraphqlRepo, id: string): number {
  const t = parseIssueTypeNodeId(id);
  if (
    t === undefined ||
    t.owner.toLowerCase() !== scope.dir.owner.toLowerCase() ||
    !Number.isSafeInteger(t.typeId) ||
    t.typeId <= 0
  )
    throw notFoundNode(id);
  return t.typeId;
}

const unsupportedIssueFields = (i: {
  readonly projectIds: readonly string[] | null | undefined;
}): void => {
  if ((i.projectIds ?? []).length > 0)
    throw new GqlFail(
      "UNPROCESSABLE",
      "projectIds are not supported: githost has no projects",
    );
};

interface UpdatePullRequestArgs {
  readonly pullRequestId: string;
  readonly baseRefName: string | null | undefined;
  readonly title: string | null | undefined;
  readonly body: string | null | undefined;
  readonly state: string | null | undefined;
  readonly maintainerCanModify: boolean | null | undefined;
  readonly assigneeIds: readonly string[] | null | undefined;
  readonly milestoneId: string | null | undefined;
  readonly labelIds: readonly string[] | null | undefined;
  readonly projectIds: readonly string[] | null | undefined;
}
interface RequestReviewsArgs {
  readonly pullRequestId: string;
  readonly userLogins: readonly string[] | null | undefined;
  readonly botLogins: readonly string[] | null | undefined;
  readonly teamSlugs: readonly string[] | null | undefined;
  readonly union: boolean | null | undefined;
}

/** A write's answer as a pull request: the pull as stored, or only its issue part. */
function pullAfter(
  ctx: GraphqlContext,
  s: PullRequestNode,
  j: Named<Pulls.Stored> | Named<Issues.Val>,
): PullRequestNode {
  const v = j.value;
  return "head" in v
    ? new PullRequestNode(ctx, s.scope, s.number, {
        base: { value: v, names: j.names },
      })
    : new PullRequestNode(ctx, s.scope, s.number, {
        issue: { value: v, names: j.names },
      });
}

/** The ids of the accounts `logins` name (one directory batch), or NOT_FOUND for one nobody has. */
async function accountIdsOf(
  ctx: GraphqlContext,
  logins: readonly string[],
): Promise<number[]> {
  const found =
    logins.length === 0 ? undefined : await ctx.data.accounts(logins);
  return logins.map((l) => {
    const id = found?.get(l.toLowerCase());
    if (id === undefined)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to an Actor with the login of '" + l + "'.",
      );
    return id;
  });
}

interface CreatePullRequestArgs {
  readonly repositoryId: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headRepositoryId: string | null | undefined;
  readonly title: string;
  readonly body: string | null | undefined;
  readonly draft: boolean | null | undefined;
  readonly maintainerCanModify: boolean | null | undefined;
}
interface ReviewThreadArgs {
  readonly path: string;
  readonly line: number;
  readonly side: string | null | undefined;
  readonly startLine: number | null | undefined;
  readonly startSide: string | null | undefined;
  readonly body: string;
}
interface AddReviewArgs {
  readonly pullRequestId: string;
  readonly commitOID: string | null | undefined;
  readonly body: string | null | undefined;
  readonly event: string | null | undefined;
  readonly comments: readonly unknown[] | null | undefined;
  readonly threads: readonly (ReviewThreadArgs | null)[] | null | undefined;
}
interface MergeArgs {
  readonly pullRequestId: string;
  readonly commitHeadline: string | null | undefined;
  readonly commitBody: string | null | undefined;
  readonly expectedHeadOid: string | null | undefined;
  readonly mergeMethod: string | null | undefined;
}

const side = (s: string | null | undefined): "LEFT" | "RIGHT" | undefined =>
  s === "LEFT" || s === "RIGHT" ? s : undefined;

const VERDICTS = {
  APPROVE: "APPROVE",
  REQUEST_CHANGES: "REQUEST_CHANGES",
  COMMENT: "COMMENT",
} as const;

/** `node(id:)` for a repository's node: the repository, an issue or a pull request in it. */
function repoNode(
  a: { readonly id: string },
  ctx: GraphqlContext,
): RepositoryNode | IssueNode | PullRequestNode {
  const { scope, type } = scopeOfNode(ctx, a.id, undefined);
  if (type === "Repository")
    return new RepositoryNode(ctx, scope, factsOf(scope));
  if (type === "Issue" || type === "PullRequest")
    return conversationOf(ctx, a.id, [type]);
  throw notFoundNode(a.id);
}

/** An issue's or a pull request's URL: `/<owner>/<name>/(issues|pull)/<n>`, or undefined. */
function resourceOf(
  url: string,
):
  | { readonly owner: string; readonly name: string; readonly number: number }
  | undefined {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return undefined;
  }
  const m = /^\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d{1,9})\/?$/.exec(path);
  const [, owner, name, n] = m ?? [];
  return owner === undefined || name === undefined || n === undefined
    ? undefined
    : {
        owner: decodeURIComponent(owner),
        name: decodeURIComponent(name),
        number: Number(n),
      };
}

const rootValue = {
  repository(
    a: { readonly owner: string; readonly name: string },
    ctx: GraphqlContext,
  ): RepositoryNode {
    const r = scopeOf(ctx, a.owner, a.name);
    return new RepositoryNode(ctx, r, factsOf(r));
  },
  viewer(_a: unknown, ctx: GraphqlContext): ActorNode {
    return viewerOf(ctx);
  },
  async user(
    a: { readonly login: string },
    ctx: GraphqlContext,
  ): Promise<ActorNode> {
    return new ActorNode(
      ctx,
      await GraphqlProjects.accountNamed(ctx, a.login, "User"),
    );
  },
  /** gh repo list's owner: a person or an organization (an agent too, which owns none). */
  async repositoryOwner(
    a: { readonly login: string },
    ctx: GraphqlContext,
  ): Promise<ActorNode> {
    const found = await ctx.projects.account(a.login);
    if (found === undefined)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a RepositoryOwner with the login of '" +
          a.login +
          "'.",
      );
    return new ActorNode(ctx, found);
  },
  async organization(
    a: { readonly login: string },
    ctx: GraphqlContext,
  ): Promise<ActorNode> {
    return new ActorNode(
      ctx,
      await GraphqlProjects.accountNamed(ctx, a.login, "Organization"),
    );
  },
  /**
   * A page of the issues and pull requests a search of one repository finds. A `first: 0` asks the
   * count alone. The request's searches are read together (GraphqlData.searches).
   */
  async search(a: PageArgs & { readonly query: string }, ctx: GraphqlContext) {
    const asked = {
      query: a.query,
      first: givenNumber(a.first) ?? givenNumber(a.last) ?? 0,
      after: given(a.after) ?? null,
    };
    const { pages, names } = await ctx.data.searches(
      ctx.plan.searches,
      ctx.scopes,
      ctx.plan.pullStatus,
    );
    const ask = ctx.plan.searches.find(
      (s) => searchKey(s) === searchKey(asked),
    );
    const page = pages.get(searchKey(asked));
    if (ask === undefined || page === undefined)
      throw new Error("graphql: a search the plan didn't hold");
    const scope = ctx.scopes.byName.get(nameKey(ask.owner, ask.name));
    const nodes =
      scope === undefined
        ? []
        : page.items.map((f) =>
            f.kind === "issue"
              ? new IssueNode(ctx, scope, f.issue.number, {
                  value: f.issue,
                  names,
                })
              : new PullRequestNode(ctx, scope, f.pull.issue.number, {
                  base: { value: f.pull, names },
                  status: ask.first > 1 ? f.pull.status : undefined,
                }),
          );
    const end =
      page.next === null ? null : "S" + String(page.total) + ":" + page.next;
    return {
      issueCount: page.total,
      nodes,
      edges: nodes.map((node) => ({ node, cursor: end ?? "" })),
      pageInfo: {
        hasNextPage: end !== null,
        hasPreviousPage: asked.after !== null,
        startCursor: null,
        endCursor: end,
      },
    };
  },
  /** An issue's or pull request's URL here: its repository opened by the plan, the issue read once. */
  async resource(
    a: { readonly url: string },
    ctx: GraphqlContext,
  ): Promise<IssueNode | PullRequestNode> {
    const at = resourceOf(a.url);
    if (at === undefined || new URL(a.url).origin !== ctx.origin)
      throw new GqlFail(
        "NOT_FOUND",
        "Could not resolve to a resource with the url '" + a.url + "'.",
      );
    const scope = scopeOf(ctx, at.owner, at.name);
    const j = await ctx.data.issue(scope, at.number);
    return j.value.isPull
      ? new PullRequestNode(ctx, scope, at.number, { issue: j })
      : new IssueNode(ctx, scope, at.number, j);
  },
  node(a: { readonly id: string }, ctx: GraphqlContext) {
    if (GraphqlProjects.isProjectId(a.id))
      return GraphqlProjects.projectNode(ctx, a.id);
    return repoNode(a, ctx);
  },
  ...GraphqlProjects.projectMutations,
  async linkProjectV2ToRepository(
    {
      input: i,
    }: Input<{ readonly projectId: string; readonly repositoryId: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    await GraphqlProjects.linkRepository(ctx, i.projectId, scope.dir.id, true);
    return {
      clientMutationId: mutationId(i),
      repository: new RepositoryNode(ctx, scope, factsOf(scope)),
    };
  },
  async unlinkProjectV2FromRepository(
    {
      input: i,
    }: Input<{ readonly projectId: string; readonly repositoryId: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    await GraphqlProjects.linkRepository(ctx, i.projectId, scope.dir.id, false);
    return {
      clientMutationId: mutationId(i),
      repository: new RepositoryNode(ctx, scope, factsOf(scope)),
    };
  },

  // ---- mutations: each one Domain write ----
  async createRepository(
    { input: i }: Input<CreateRepositoryArgs>,
    ctx: GraphqlContext,
  ) {
    // gh names the owner by its REST node_id (GET /users/:login): the caller, an agent's owner, or
    // an organization, whose Tenant decides whether the caller may create there.
    const ownerNode = given(i.ownerId);
    const ownerId =
      ownerNode === undefined || ownerNode === viewerOf(ctx).id()
        ? undefined
        : ownerIdOf(ownerNode);
    if (i.template === true)
      throw new GqlFail(
        "UNPROCESSABLE",
        "template repositories are not supported",
      );
    if (given(i.teamId) !== undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        "teamId gives a team access to an organization's repository; this creates one for the viewer",
      );
    const description = given(i.description);
    const homepage = given(i.homepageUrl);
    const wiki = given(i.hasWikiEnabled);
    const issues = given(i.hasIssuesEnabled);
    const made = await ctx.data
      .createRepository(
        {
          name: i.name,
          ...(description === undefined ? {} : { description }),
          ...(homepage === undefined ? {} : { homepage }),
          ...(wiki === undefined ? {} : { has_wiki: wiki }),
          ...(issues === undefined ? {} : { has_issues: issues }),
          visibility: i.visibility === "PUBLIC" ? "public" : "private",
        },
        ctx.createRepo,
        ownerId,
      )
      .catch(mutationFail("create the repository"));
    const m = made.repository;
    return {
      clientMutationId: mutationId(i),
      repository: new RepositoryNode(ctx, undefined, {
        id: m.id,
        owner: { id: m.owner.id, login: m.owner.login, type: m.owner.type },
        name: m.name,
        visibility: m.visibility,
        description: m.description,
        defaultBranch: m.default_branch,
        createdAt: m.created_at,
        updatedAt: m.updated_at,
        pushedAt: m.pushed_at,
        permission: m.role_name,
        settings: null,
        parentId: null,
      }),
    };
  },
  async createIssue({ input: i }: Input<CreateIssueArgs>, ctx: GraphqlContext) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    unsupportedIssueFields(i);
    const labels = (i.labelIds ?? []).map((id) => labelNameOf(ctx, scope, id));
    const assignees = (i.assigneeIds ?? []).map(assigneeIdOf);
    const milestoneId = given(i.milestoneId);
    const issueTypeId = given(i.issueTypeId);
    const j = await ctx.data
      .createIssue(scope, {
        title: i.title,
        body: i.body ?? "",
        ...(labels.length > 0 ? { labels } : {}),
        ...(assignees.length > 0 ? { assignees } : {}),
        ...(milestoneId === undefined
          ? {}
          : { milestone: milestoneNumberOf(ctx, scope, milestoneId) }),
        ...(issueTypeId === undefined
          ? {}
          : { type: issueTypeIdOf(scope, issueTypeId) }),
      })
      .catch(mutationFail("create the issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, scope, j.value.number, j),
    };
  },
  async addComment(
    { input: i }: Input<{ readonly subjectId: string; readonly body: string }>,
    ctx: GraphqlContext,
  ) {
    const subject = conversationOf(ctx, i.subjectId, ["Issue", "PullRequest"]);
    const c = await ctx.data
      .addComment(subject.scope, subject.number, i.body)
      .catch(mutationFail("add the comment"));
    return {
      clientMutationId: mutationId(i),
      commentEdge: {
        cursor: encodeCursor({ from: String(c.value.commentId), skip: 0 }),
        node: new CommentNode(ctx, subject.scope, c.value, c.names),
      },
      subject,
    };
  },
  async closeIssue(
    {
      input: i,
    }: Input<{
      readonly issueId: string;
      readonly stateReason: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const reason =
      i.stateReason === "NOT_PLANNED"
        ? ("not_planned" as const)
        : i.stateReason === "DUPLICATE"
          ? ("duplicate" as const)
          : i.stateReason === "COMPLETED"
            ? ("completed" as const)
            : undefined;
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        state: "closed",
        ...(reason === undefined ? {} : { stateReason: reason }),
      })
      .catch(mutationFail("close the issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  async reopenIssue(
    { input: i }: Input<{ readonly issueId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const j = await ctx.data
      .editIssue(s.scope, s.number, { state: "open" })
      .catch(mutationFail("reopen the issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  /**
   * GitHub's updateIssue: each field given replaces it (labels, assignees and the milestone whole;
   * a null milestoneId clears it), one PATCH on the caller's seal.
   */
  async updateIssue({ input: i }: Input<UpdateIssueArgs>, ctx: GraphqlContext) {
    const s = conversationOf(ctx, i.id, ["Issue"]);
    unsupportedIssueFields(i);
    const issueTypeId = i.issueTypeId;
    const title = i.title ?? undefined;
    const body = i.body ?? undefined;
    const labelIds = i.labelIds ?? undefined;
    const assigneeIds = i.assigneeIds ?? undefined;
    const milestoneId = i.milestoneId;
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        ...(title === undefined ? {} : { title }),
        ...(body === undefined ? {} : { body }),
        ...(i.state === "OPEN"
          ? { state: "open" as const }
          : i.state === "CLOSED"
            ? { state: "closed" as const }
            : {}),
        ...(labelIds === undefined
          ? {}
          : { labels: labelIds.map((id) => labelNameOf(ctx, s.scope, id)) }),
        ...(assigneeIds === undefined
          ? {}
          : { assignees: assigneeIds.map(assigneeIdOf) }),
        ...(milestoneId === undefined
          ? {}
          : {
              milestone:
                milestoneId === null
                  ? null
                  : milestoneNumberOf(ctx, s.scope, milestoneId),
            }),
        ...(issueTypeId === undefined
          ? {}
          : {
              type:
                issueTypeId === null
                  ? null
                  : issueTypeIdOf(s.scope, issueTypeId),
            }),
      })
      .catch(mutationFail("update the issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  /** GitHub's addBlockedBy: `blockingIssueId` blocks `issueId`. */
  addBlockedBy({ input }: Input<BlockedByInput>, ctx: GraphqlContext) {
    return changeBlockedBy(ctx, input, "add");
  },
  /** GitHub's removeBlockedBy: it no longer does. */
  removeBlockedBy({ input }: Input<BlockedByInput>, ctx: GraphqlContext) {
    return changeBlockedBy(ctx, input, "remove");
  },
  /** GitHub's addSubIssue: the sub-issue, by its id or its URL, made the issue's last. */
  async addSubIssue(
    {
      input: i,
    }: Input<{
      readonly issueId: string;
      readonly subIssueId: string | null | undefined;
      readonly subIssueUrl: string | null | undefined;
      readonly replaceParent: boolean | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const id = given(i.subIssueId);
    const url = given(i.subIssueUrl);
    if ((id === undefined) === (url === undefined))
      throw new GqlFail(
        "UNPROCESSABLE",
        "give one of subIssueId and subIssueUrl",
      );
    const sub =
      id !== undefined ? subIssueOf(ctx, s, id) : subIssueAt(ctx, s, url ?? "");
    const replaceParent = given(i.replaceParent) ?? false;
    const j = await ctx.data
      .changeSubIssues(
        s.scope,
        s.number,
        sub.scope.dir.id === s.scope.dir.id
          ? { how: "add", add: { subIssue: sub.number, replaceParent } }
          : {
              how: "add-elsewhere",
              sub: sub.scope,
              number: sub.number,
              replaceParent,
            },
      )
      .catch(mutationFail("add the sub-issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
      subIssue: new IssueNode(ctx, sub.scope, sub.number, undefined),
    };
  },
  /** GitHub's removeSubIssue: the sub-issue keeps its place in the repository, with no parent. */
  async removeSubIssue(
    {
      input: i,
    }: Input<{ readonly issueId: string; readonly subIssueId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const sub = subIssueOf(ctx, s, i.subIssueId);
    const j = await ctx.data
      .changeSubIssues(
        s.scope,
        s.number,
        sub.scope.dir.id === s.scope.dir.id
          ? { how: "remove", subIssue: sub.number }
          : {
              how: "remove-elsewhere",
              sub: { repoId: sub.scope.dir.id, number: sub.number },
            },
      )
      .catch(mutationFail("remove the sub-issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
      subIssue: new IssueNode(ctx, sub.scope, sub.number, undefined),
    };
  },
  /** GitHub's reprioritizeSubIssue: the sub-issue moved just after or just before a sibling. */
  async reprioritizeSubIssue(
    {
      input: i,
    }: Input<{
      readonly issueId: string;
      readonly subIssueId: string;
      readonly afterId: string | null | undefined;
      readonly beforeId: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const after = given(i.afterId);
    const before = given(i.beforeId);
    if ((after === undefined) === (before === undefined))
      throw new GqlFail("UNPROCESSABLE", "give one of afterId and beforeId");
    const key = (id: string): Issues.SubIssueKey => {
      const n = subIssueOf(ctx, s, id);
      return {
        repoId: n.scope.dir.id === s.scope.dir.id ? null : n.scope.dir.id,
        number: n.number,
      };
    };
    const j = await ctx.data
      .changeSubIssues(s.scope, s.number, {
        how: "move",
        move: {
          subIssue: key(i.subIssueId),
          after: after === undefined ? undefined : key(after),
          before: before === undefined ? undefined : key(before),
        },
      })
      .catch(mutationFail("move the sub-issue"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  /** GitHub's updateIssueIssueType: the type set, or taken off with a null id; one PATCH. */
  async updateIssueIssueType(
    {
      input: i,
    }: Input<{
      readonly issueId: string;
      readonly issueTypeId: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const typeId = given(i.issueTypeId);
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        type: typeId === undefined ? null : issueTypeIdOf(s.scope, typeId),
      })
      .catch(mutationFail("set the issue's type"));
    return {
      clientMutationId: mutationId(i),
      issue: new IssueNode(ctx, s.scope, s.number, j),
    };
  },
  async updateIssueComment(
    { input: i }: Input<{ readonly id: string; readonly body: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope, commentId } = commentOf(ctx, i.id);
    const c = await ctx.data
      .editComment(scope, commentId, i.body)
      .catch(mutationFail("update the comment"));
    return {
      clientMutationId: mutationId(i),
      issueComment: new CommentNode(ctx, scope, c.value, c.names),
    };
  },
  async deleteIssueComment(
    { input: i }: Input<{ readonly id: string }>,
    ctx: GraphqlContext,
  ) {
    const { scope, commentId } = commentOf(ctx, i.id);
    await ctx.data
      .deleteComment(scope, commentId)
      .catch(mutationFail("delete the comment"));
    return { clientMutationId: mutationId(i) };
  },
  /** GitHub's lockLockable: the issue or pull request locked, with a reason or none. */
  async lockLockable(
    {
      input: i,
    }: Input<{
      readonly lockableId: string;
      readonly lockReason: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.lockableId, ["Issue", "PullRequest"]);
    const j = await ctx.data
      .lock(s.scope, s.number, {
        locked: true,
        reason: lockReasonOf(i.lockReason),
      })
      .catch(mutationFail("lock the conversation"));
    return {
      clientMutationId: mutationId(i),
      lockedRecord: afterWrite(ctx, s, j),
    };
  },
  /** GitHub's unlockLockable. */
  async unlockLockable(
    { input: i }: Input<{ readonly lockableId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.lockableId, ["Issue", "PullRequest"]);
    const j = await ctx.data
      .lock(s.scope, s.number, { locked: false })
      .catch(mutationFail("unlock the conversation"));
    return {
      clientMutationId: mutationId(i),
      unlockedRecord: afterWrite(ctx, s, j),
    };
  },
  async addLabelsToLabelable(
    {
      input: i,
    }: Input<{
      readonly labelableId: string;
      readonly labelIds: readonly string[];
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.labelableId, ["Issue", "PullRequest"]);
    const names = i.labelIds.map((id) => labelNameOf(ctx, s.scope, id));
    const j = await ctx.data
      .addLabels(s.scope, s.number, names)
      .catch(mutationFail("add the labels"));
    return {
      clientMutationId: mutationId(i),
      labelable: afterWrite(ctx, s, j),
    };
  },
  /** Read, then replace with what's left: one write, however many labels go. */
  async removeLabelsFromLabelable(
    {
      input: i,
    }: Input<{
      readonly labelableId: string;
      readonly labelIds: readonly string[];
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.labelableId, ["Issue", "PullRequest"]);
    const gone = new Set(i.labelIds.map((id) => labelNameOf(ctx, s.scope, id)));
    const now = await ctx.data
      .issue(s.scope, s.number)
      .catch(mutationFail("remove the labels"));
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        labels: now.value.labels.map((l) => l.name).filter((n) => !gone.has(n)),
      })
      .catch(mutationFail("remove the labels"));
    return {
      clientMutationId: mutationId(i),
      labelable: afterWrite(ctx, s, j),
    };
  },
  /** The assignees replaced by account ids or by logins (one directory batch for logins). */
  async replaceActorsForAssignable(
    {
      input: i,
    }: Input<{
      readonly assignableId: string;
      readonly actorIds: readonly string[] | null | undefined;
      readonly actorLogins: readonly string[] | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = conversationOf(ctx, i.assignableId, ["Issue", "PullRequest"]);
    const byId = (i.actorIds ?? []).map(assigneeIdOf);
    const byLogin = await accountIdsOf(ctx, i.actorLogins ?? []);
    const j = await ctx.data
      .editIssue(s.scope, s.number, {
        assignees: [...new Set([...byId, ...byLogin])],
      })
      .catch(mutationFail("replace the assignees"));
    return {
      clientMutationId: mutationId(i),
      assignable: afterWrite(ctx, s, j),
    };
  },
  async reopenPullRequest(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const j = await ctx.data
      .editPull(s.scope, s.number, { state: "open" })
      .catch(mutationFail("reopen the pull request"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  async convertPullRequestToDraft(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const j = await ctx.data
      .editPull(s.scope, s.number, { draft: true })
      .catch(mutationFail("convert the pull request to a draft"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  async markPullRequestReadyForReview(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const j = await ctx.data
      .editPull(s.scope, s.number, { draft: false })
      .catch(mutationFail("mark the pull request ready for review"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  /**
   * GitHub's updatePullRequest: each field given replaces it. gh sends baseRefName with every edit,
   * unchanged or not.
   */
  async updatePullRequest(
    { input: i }: Input<UpdatePullRequestArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    unsupportedIssueFields(i);
    const title = i.title ?? undefined;
    const body = i.body ?? undefined;
    const labelIds = i.labelIds ?? undefined;
    const assigneeIds = i.assigneeIds ?? undefined;
    const milestoneId = i.milestoneId;
    const issue: Issues.Patch = {
      ...(title === undefined ? {} : { title }),
      ...(body === undefined ? {} : { body }),
      ...(labelIds === undefined
        ? {}
        : { labels: labelIds.map((id) => labelNameOf(ctx, s.scope, id)) }),
      ...(assigneeIds === undefined
        ? {}
        : { assignees: assigneeIds.map(assigneeIdOf) }),
      ...(milestoneId === undefined
        ? {}
        : {
            milestone:
              milestoneId === null
                ? null
                : milestoneNumberOf(ctx, s.scope, milestoneId),
          }),
    };
    const mcm = i.maintainerCanModify ?? undefined;
    const pull: Pulls.Patch = {
      ...(i.state === "OPEN"
        ? { state: "open" as const }
        : i.state === "CLOSED"
          ? { state: "closed" as const }
          : {}),
      ...(mcm === undefined ? {} : { maintainerCanModify: mcm }),
    };
    const j = await ctx.data
      .updatePull(s.scope, s.number, {
        base: given(i.baseRefName),
        issue: Object.keys(issue).length === 0 ? undefined : issue,
        pull: Object.keys(pull).length === 0 ? undefined : pull,
      })
      .catch(mutationFail("update the pull request"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  /** Reviewers by login (people's, and agents' as owner/name); union adds, otherwise replaces. */
  async requestReviewsByLogin(
    { input: i }: Input<RequestReviewsArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    // gh sends any reviewer with a slash as a team (`org/team`), and an agent's login is
    // `owner/name`: a slug that names an agent is that agent; one that doesn't is a team, which
    // isn't served here. One directory batch either way.
    const slugs = i.teamSlugs ?? [];
    const logins = [...(i.userLogins ?? []), ...(i.botLogins ?? [])];
    const found =
      logins.length + slugs.length === 0
        ? undefined
        : await ctx.data.accounts([...logins, ...slugs]);
    const team = slugs.find((t) => found?.get(t.toLowerCase()) === undefined);
    if (team !== undefined)
      throw new GqlFail(
        "UNPROCESSABLE",
        "teamSlugs name agents (owner/name) here; '" +
          team +
          "' names none, and teams aren't served (request one with POST /repos/{owner}/{repo}/pulls/{n}/requested_reviewers)",
      );
    const ids = [...logins, ...slugs].map((l) => {
      const id = found?.get(l.toLowerCase());
      if (id === undefined)
        throw new GqlFail(
          "NOT_FOUND",
          "Could not resolve to an Actor with the login of '" + l + "'.",
        );
      return id;
    });
    const j = await ctx.data
      .requestReviews(s.scope, s.number, [...new Set(ids)], i.union === true)
      .catch(mutationFail("request the reviews"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: pullAfter(ctx, s, j),
    };
  },
  async closePullRequest(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const j = await ctx.data
      .editPull(s.scope, s.number, { state: "closed" })
      .catch(mutationFail("close the pull request"));
    return {
      clientMutationId: mutationId(i),
      pullRequest: new PullRequestNode(ctx, s.scope, s.number, { base: j }),
    };
  },
  async createPullRequest(
    { input: i }: Input<CreatePullRequestArgs>,
    ctx: GraphqlContext,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    const branch = i.headRefName.replace(/^[^:]*:/, "");
    // From a fork: rest createPull's fork path (head "owner:branch", head_repo naming the fork),
    // which reads the fork's head on the caller's seal itself. The id need only parse.
    const headRepo = given(i.headRepositoryId);
    let fork: { readonly head: string; readonly head_repo?: string } | null =
      null;
    if (headRepo !== undefined && headRepo !== i.repositoryId) {
      const h = parseNodeId(headRepo);
      if (h === undefined || h.type !== "Repository")
        throw notFoundNode(headRepo);
      fork = {
        head: h.owner + ":" + branch,
        head_repo: h.owner + "/" + h.name,
      };
    } else if (i.headRefName.includes(":"))
      // "owner:branch" alone: the owner's repository of the base's name, as REST takes it.
      fork = { head: i.headRefName };
    const made = await ctx.data
      .createPull(scope, {
        title: i.title,
        body: i.body ?? "",
        head: branch,
        ...fork,
        base: i.baseRefName,
        draft: i.draft === true,
        ...(i.maintainerCanModify === undefined ||
        i.maintainerCanModify === null
          ? {}
          : { maintainer_can_modify: i.maintainerCanModify }),
      })
      .catch(mutationFail("create the pull request"));
    return {
      clientMutationId: mutationId(i),
      // Its fields read its view (the plan charges it): the answer's shape is REST's.
      pullRequest: new PullRequestNode(ctx, scope, made.issue.number, {}),
    };
  },
  async addPullRequestReview(
    { input: i }: Input<AddReviewArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    if ((i.comments ?? []).length > 0)
      throw new GqlFail(
        "UNPROCESSABLE",
        "comments (by diff position) are not supported; use threads",
      );
    const comments = (i.threads ?? []).map((t) => {
      if (t === null)
        throw new GqlFail("UNPROCESSABLE", "a review thread is null");
      const start = givenNumber(t.startLine);
      return {
        path: t.path,
        body: t.body,
        line: t.line,
        side: side(t.side),
        // A startLine of 0 is none (as before).
        startLine: start === undefined || start === 0 ? undefined : start,
        startSide: side(t.startSide),
        inReplyTo: undefined,
      };
    });
    const event =
      i.event === "APPROVE" ||
      i.event === "REQUEST_CHANGES" ||
      i.event === "COMMENT"
        ? VERDICTS[i.event]
        : undefined;
    const r = await ctx.data
      .addReview(s.scope, s.number, {
        event,
        body: i.body ?? "",
        commitOid: given(i.commitOID),
        comments: comments.length === 0 ? undefined : comments,
      })
      .catch(mutationFail("add the review"));
    return {
      clientMutationId: mutationId(i),
      pullRequestReview: new ReviewNode(ctx, s.scope, r.value, r.names),
    };
  },
  async mergePullRequest({ input: i }: Input<MergeArgs>, ctx: GraphqlContext) {
    const s = pullOf(ctx, i.pullRequestId);
    await ctx.data
      .merge(s.scope, s.number, {
        method: MERGE_METHOD(i.mergeMethod),
        sha: given(i.expectedHeadOid),
        commitTitle: given(i.commitHeadline),
        commitMessage: given(i.commitBody),
      })
      .catch(mutationFail("merge the pull request"));
    return { clientMutationId: mutationId(i), pullRequest: s };
  },
  async updatePullRequestBranch(
    {
      input: i,
    }: Input<{
      readonly pullRequestId: string;
      readonly expectedHeadOid: string | null | undefined;
      readonly updateMethod: string | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    await ctx.data
      .updateBranch(s.scope, s.number, {
        method: i.updateMethod === "REBASE" ? "rebase" : "merge",
        expected: given(i.expectedHeadOid),
      })
      .catch(mutationFail("update the pull request's branch"));
    return { clientMutationId: mutationId(i), pullRequest: s };
  },
  async enablePullRequestAutoMerge(
    { input: i }: Input<MergeArgs>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    await ctx.data
      .enableAutoMerge(s.scope, s.number, {
        method: MERGE_METHOD(i.mergeMethod),
        commitTitle: given(i.commitHeadline),
        commitMessage: given(i.commitBody),
      })
      .catch(mutationFail("enable auto-merge"));
    return { clientMutationId: mutationId(i), pullRequest: s };
  },
  async disablePullRequestAutoMerge(
    { input: i }: Input<{ readonly pullRequestId: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    await ctx.data
      .disableAutoMerge(s.scope, s.number)
      .catch(mutationFail("disable auto-merge"));
    return { clientMutationId: mutationId(i), pullRequest: s };
  },
  async enqueuePullRequest(
    {
      input: i,
    }: Input<{
      readonly pullRequestId: string;
      readonly expectedHeadOid: string | null | undefined;
      readonly jump: boolean | null | undefined;
    }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.pullRequestId);
    const e = await ctx.data
      .enqueue(s.scope, s.number, {
        expectedHead: given(i.expectedHeadOid),
        jump: i.jump === true,
      })
      .catch(mutationFail("add the pull request to the merge queue"));
    return {
      clientMutationId: mutationId(i),
      mergeQueueEntry: new MergeQueueEntryNode(
        ctx,
        s.scope,
        e.value,
        e.names,
        s,
      ),
    };
  },
  async dequeuePullRequest(
    { input: i }: Input<{ readonly id: string }>,
    ctx: GraphqlContext,
  ) {
    const s = pullOf(ctx, i.id);
    await ctx.data
      .dequeue(s.scope, s.number)
      .catch(mutationFail("remove the pull request from the merge queue"));
    // The entry is gone: GitHub answers the payload without it.
    return { clientMutationId: mutationId(i), mergeQueueEntry: null };
  },
};

export type { GraphqlContext };
export { resourceOf, rootValue };

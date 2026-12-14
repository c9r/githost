// /api/graphql's objects: each GraphQL type is a class whose methods are its fields (graphql-js
// calls a property that is a function with (args, ctx, info)). Data comes only through the
// Dispatcher (dispatch.ts): the /api/v3 route handlers, on repositories authorized before
// execution began. What each field may load is fixed in sources.ts, which plan.ts charges.
// REST JSON is reshaped here into GitHub's GraphQL shapes; nothing below decides access or
// changes state on its own.
import { repoHtmlUrl, parseRepo } from "../../accounts/names";
import type { Authenticated } from "../../auth/authorize";
import type { Env } from "../../env";
import { type Dispatcher, GqlFail, type RepoScope } from "./dispatch";
import { nodeId, parseNodeId, type NodeType } from "./ids";
import type { Plan } from "./plan";
import {
  type CheckRunJson,
  type CommentJson,
  commentJson,
  type ConversationJson,
  conversationJson,
  isObj,
  type LabelJson,
  list,
  type MergeQueueJson,
  mergeQueueJson,
  messageOf,
  type MilestoneJson,
  num,
  obj,
  type PullJson,
  pullJson,
  type PullView,
  pullView,
  type QueueEntryJson,
  queueEntryJson,
  type RepoJson,
  repoJson,
  type ReviewJson,
  reviewJson,
  type RollupJson,
  rollupJson,
  type StatusJson,
  str,
  type UserJson,
} from "./rest";

export interface GqlCtx {
  env: Env;
  origin: string;
  /** The caller (authorizeAll's first answer when repositories were planned). */
  auth: Authenticated;
  /** Every repository the plan named, authorized once, by lowercased full name. */
  scopes: Map<string, RepoScope>;
  dispatch: Dispatcher;
  plan: Plan;
}

// Field arguments, as the schema (schema.ts) declares them: graphql-js has coerced and validated
// them before a resolver runs. An optional argument is absent or null.

/** A connection's paging arguments. */
interface PageArgs {
  first?: number | null;
  after?: string | null;
  last?: number | null;
  before?: string | null;
}
interface IssueOrder {
  field: string;
  direction: string;
}
interface IssueFilters {
  assignee?: string | null;
  createdBy?: string | null;
  mentioned?: string | null;
  labels?: string[] | null;
  milestone?: string | null;
  since?: string | null;
}
interface IssuesArgs extends PageArgs {
  orderBy?: IssueOrder | null;
  states?: string[] | null;
  labels?: string[] | null;
  filterBy?: IssueFilters | null;
}
interface PullsArgs extends PageArgs {
  orderBy?: IssueOrder | null;
  states?: string[] | null;
  headRefName?: string | null;
  baseRefName?: string | null;
}
interface IsRequiredArgs {
  pullRequestId?: string | null;
  pullRequestNumber?: number | null;
}
/** A mutation's one argument, `input`. */
interface Input<T> {
  input: T & { clientMutationId?: string | null };
}

const enc = encodeURIComponent;
/**
 * A client's string argument, decided once where a resolver reads it: graphql-js leaves an
 * omitted one absent and passes an explicit one as null, and a client can send "" (String, ID, and
 * the unparsed scalars DateTime and GitObjectID all take it). All three mean "not given", as they
 * always have here. An enum argument can't be "", so it needs only `!= null`.
 */
const given = (s: string | null | undefined): string | undefined =>
  s === undefined || s === null || s === "" ? undefined : s;
/** A REST enum value (state, conclusion, merge method: never "") in GraphQL's case. */
const up = (s: string | null) => (s !== null ? s.toUpperCase() : null);

// ---- repositories ----

const notFoundRepo = (full: string) =>
  new GqlFail(
    "NOT_FOUND",
    `Could not resolve to a Repository with the name '${full}'.`,
  );

/** The authorized repository `owner/name`, or NOT_FOUND (as for an outsider: no existence leak). */
function scopeOf(ctx: GqlCtx, owner: string, name: string): RepoScope {
  const rn = parseRepo(`${owner}/${name}`);
  const s =
    rn !== undefined ? ctx.scopes.get(rn.full.toLowerCase()) : undefined;
  if (s === undefined) throw notFoundRepo(`${owner}/${name}`);
  if (s.auth.policy === null || !s.auth.can("metadata:read").ok)
    throw notFoundRepo(`${owner}/${name}`);
  return s;
}

/** The repository a node id names, checked against its id (a reused name is another repository). */
function scopeOfNode(
  ctx: GqlCtx,
  id: string,
  want?: NodeType[],
): { scope: RepoScope; type: NodeType; key: string } {
  const n = parseNodeId(id);
  const missing = new GqlFail(
    "NOT_FOUND",
    `Could not resolve to a node with the global id of '${id}'`,
  );
  if (n === null || (want !== undefined && !want.includes(n.type)))
    throw missing;
  let scope: RepoScope;
  try {
    scope = scopeOf(ctx, n.owner, n.name);
  } catch {
    throw missing;
  }
  if (scope.auth.policy!.id !== n.repoId) throw missing;
  return { scope, type: n.type, key: n.key };
}

const repoKey = (s: RepoScope) => ({
  id: s.auth.policy!.id,
  owner: s.auth.policy!.owner,
  name: s.auth.policy!.name,
});

const PERMISSION: Record<string, string> = {
  admin: "ADMIN",
  maintain: "MAINTAIN",
  write: "WRITE",
  triage: "TRIAGE",
  read: "READ",
};

export class RepositoryNode {
  readonly __typename = "Repository";
  constructor(
    private ctx: GqlCtx,
    readonly scope: RepoScope | undefined,
    /** The REST repository object, when the caller has it (required without `scope`). */
    private restData?: RepoJson | undefined,
  ) {}
  private rest(): Promise<RepoJson> {
    if (this.restData !== undefined) return Promise.resolve(this.restData);
    return this.ctx.dispatch
      .ok(this.scope!, "GET", "")
      .then((r) => (this.restData = repoJson(r)));
  }
  private get p() {
    if (this.scope !== undefined) {
      const p = this.scope.auth.policy!;
      return {
        id: p.id,
        owner: p.owner,
        name: p.name,
        visibility: p.visibility as string,
      };
    }
    const r = this.restData;
    if (r === undefined)
      throw new Error("graphql: a repository with neither scope nor data");
    const [o = "", n = ""] = (r.full_name ?? "/").split("/");
    return {
      id: r.id ?? 0,
      owner: r.owner?.login ?? o,
      name: r.name ?? n,
      visibility: r.visibility ?? (r.private ? "private" : "public"),
    };
  }
  id() {
    return nodeId("Repository", this.p);
  }
  databaseId() {
    return this.p.id;
  }
  name() {
    return this.p.name;
  }
  nameWithOwner() {
    return `${this.p.owner}/${this.p.name}`;
  }
  url() {
    return repoHtmlUrl(this.ctx.origin, this.p);
  }
  resourcePath() {
    return `/${this.p.owner}/${this.p.name}`;
  }
  sshUrl() {
    return `${this.url()}.git`;
  }
  isPrivate() {
    return this.p.visibility !== "public";
  }
  visibility() {
    return this.p.visibility.toUpperCase();
  }
  isFork() {
    return false;
  }
  isArchived() {
    return false;
  }
  hasIssuesEnabled() {
    return true;
  }
  hasWikiEnabled() {
    return false;
  }
  hasProjectsEnabled() {
    return false;
  }
  mergeCommitAllowed() {
    return true;
  }
  rebaseMergeAllowed() {
    return true;
  }
  squashMergeAllowed() {
    return true;
  }
  viewerPermission() {
    if (this.scope !== undefined)
      return PERMISSION[this.scope.auth.role() ?? ""] ?? null;
    return PERMISSION[this.restData?.role_name ?? ""] ?? null;
  }
  parent() {
    return null;
  }
  async description() {
    return (await this.rest()).description ?? null;
  }
  async defaultBranchRef() {
    const b = (await this.rest()).default_branch;
    return b !== null
      ? {
          id: nodeId("Ref", this.p, `refs/heads/${b}`),
          name: b,
          prefix: "refs/heads/",
        }
      : null;
  }
  async createdAt() {
    return (await this.rest()).created_at;
  }
  async updatedAt() {
    return (await this.rest()).updated_at;
  }
  async pushedAt() {
    return (await this.rest()).pushed_at ?? null;
  }
  async owner() {
    const o = (await this.rest()).owner;
    // userJson gives an owner only with a login.
    if (o !== null) return actor(this.ctx, o);
    // A pull's minimal repository object: the owner by name (its type from the access table).
    return actor(this.ctx, {
      login: this.p.owner,
      type: this.scope?.auth.policy?.ownerType ?? "User",
    });
  }

  // Issues and pull requests (collab's routes).
  async issue(a: { number: number }) {
    const j = conversationJson(
      await this.ctx.dispatch
        .ok(this.scope!, "GET", `/issues/${a.number}`)
        .catch(
          notFound(
            `Could not resolve to an Issue with the number of ${a.number}.`,
          ),
        ),
    );
    if (j.pull_request !== null)
      throw new GqlFail(
        "NOT_FOUND",
        `Could not resolve to an Issue with the number of ${a.number}.`,
      );
    return new IssueNode(this.ctx, this.scope!, a.number, j);
  }
  async issueOrPullRequest(a: { number: number }) {
    const j = conversationJson(
      await this.ctx.dispatch
        .ok(this.scope!, "GET", `/issues/${a.number}`)
        .catch(
          notFound(
            `Could not resolve to an issue or pull request with the number of ${a.number}.`,
          ),
        ),
    );
    return j.pull_request !== null
      ? new PullRequestNode(this.ctx, this.scope!, a.number, { issue: j })
      : new IssueNode(this.ctx, this.scope!, a.number, j);
  }
  /** A branch's merge queue (the default branch's without `branch`): no call until a field needs its data. */
  mergeQueue(a: { branch?: string | null }) {
    return new MergeQueueNode(this.ctx, this.scope!, given(a.branch));
  }
  async pullRequest(a: { number: number }) {
    const pr = new PullRequestNode(this.ctx, this.scope!, a.number, {});
    await pr
      .loadPage()
      .catch(
        notFound(
          `Could not resolve to a PullRequest with the number of ${a.number}.`,
        ),
      );
    return pr;
  }
  async issues(a: IssuesArgs) {
    const [state, ...others]: string[] = a.states ?? [];
    const q = new URLSearchParams({
      pulls: "false",
      state:
        state !== undefined && others.length === 0
          ? state.toLowerCase()
          : "all",
    });
    order(q, a.orderBy ?? undefined);
    const f: IssueFilters = a.filterBy ?? {};
    for (const [param, v] of [
      ["assignee", f.assignee],
      ["creator", f.createdBy],
      ["mentioned", f.mentioned],
      ["milestone", f.milestone],
      ["since", f.since],
    ] as const) {
      const s = given(v);
      if (s !== undefined) q.set(param, s);
    }
    const labels = a.labels ?? f.labels ?? [];
    if (labels.length > 0) q.set("labels", labels.join(","));
    return listConnection(
      this.ctx,
      this.scope!,
      "/issues",
      q,
      a,
      conversationJson,
      (j) => new IssueNode(this.ctx, this.scope!, j.number, j),
    );
  }
  async pullRequests(a: PullsArgs) {
    const states: string[] = a.states ?? [];
    const mergedOnly = states.length === 1 && states[0] === "MERGED";
    const closedOnly = states.length > 0 && states.every((s) => s !== "OPEN");
    const q = new URLSearchParams({
      state:
        states.length === 0 || states.length === 3
          ? "all"
          : states.includes("OPEN") && states.length === 1
            ? "open"
            : closedOnly
              ? "closed"
              : "all",
    });
    order(q, a.orderBy ?? undefined);
    const head = given(a.headRefName);
    const base = given(a.baseRefName);
    if (head !== undefined) q.set("head", head);
    if (base !== undefined) q.set("base", base);
    const keep = (j: PullJson) =>
      mergedOnly
        ? j.merged_at !== null
        : states.length === 2 && closedOnly
          ? true
          : states.includes("OPEN") &&
              states.includes("MERGED") &&
              states.length === 2
            ? j.state === "open" || j.merged_at !== null
            : true;
    return listConnection(
      this.ctx,
      this.scope!,
      "/pulls",
      q,
      a,
      pullJson,
      (j) => new PullRequestNode(this.ctx, this.scope!, j.number, { base: j }),
      keep,
    );
  }
}

function order(q: URLSearchParams, o: IssueOrder | undefined) {
  if (o === undefined) return;
  q.set(
    "sort",
    o.field === "UPDATED_AT"
      ? "updated"
      : o.field === "COMMENTS"
        ? "comments"
        : "created",
  );
  q.set("direction", o.direction === "ASC" ? "asc" : "desc");
}

const notFound = (message: string) => (e: unknown) => {
  if (e instanceof GqlFail && e.type === "NOT_FOUND")
    throw new GqlFail("NOT_FOUND", message);
  throw e;
};

// ---- cursors and connections ----

/** A cursor names an item by its offset in the list (opaque to clients). */
const cursor = (i: number) => btoa(`cursor:${i}`);
function offsetAfter(after: unknown): number {
  if (typeof after !== "string" || after === "") return 0;
  try {
    const m = /^cursor:(\d+)$/.exec(atob(after));
    if (m !== null) return Number(m[1]) + 1;
  } catch {
    /* fall through */
  }
  throw new GqlFail(
    "UNPROCESSABLE",
    `\`${after}\` does not appear to be a valid cursor.`,
  );
}

/** The page of REST items holding [offset, offset+n): per_page divides offset (GitHub pages are aligned). */
function alignedPage(
  offset: number,
  n: number,
): { page: number; perPage: number } {
  let per = Math.max(1, Math.min(100, n));
  while (offset % per !== 0) per--;
  return { page: offset / per + 1, perPage: per };
}

/** A list total from the answer: githost's x-total-count, else what the Link header proves. */
function totalOf(
  headers: Headers,
  offset: number,
  got: number,
  perPage: number,
): number {
  const t = headers.get("x-total-count");
  if (t !== null && /^\d+$/.test(t)) return Number(t);
  const link = headers.get("link") ?? "";
  if (!/rel="next"/.test(link)) return offset + got;
  const last = /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link);
  return last !== null ? Number(last[1]) * perPage : offset + got + 1;
}

export interface Connection<T> {
  nodes: T[];
  edges: { cursor: string; node: T }[];
  totalCount: number;
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
}

export function connection<T>(
  items: T[],
  offset: number,
  total: number,
): Connection<T> {
  return {
    nodes: items,
    edges: items.map((node, i) => ({ cursor: cursor(offset + i), node })),
    totalCount: total,
    pageInfo: {
      hasNextPage: offset + items.length < total,
      hasPreviousPage: offset > 0,
      startCursor: items.length > 0 ? cursor(offset) : null,
      endCursor: items.length > 0 ? cursor(offset + items.length - 1) : null,
    },
  };
}

/** A connection over items already in hand (labels, assignees, review requests). */
export function sliceConnection<T>(all: T[], a: PageArgs): Connection<T> {
  let offset = offsetAfter(a.after);
  let items = all.slice(offset);
  if (typeof a.first === "number") items = items.slice(0, a.first);
  if (typeof a.last === "number" && a.first == null) {
    const from = Math.max(offset, all.length - a.last);
    items = all.slice(from);
    offset = from;
  }
  return connection(items, offset, all.length);
}

/** A connection over one REST list call (one page; `first` or `last` decides which). */
async function listConnection<J, T>(
  ctx: GqlCtx,
  scope: RepoScope,
  path: string,
  q: URLSearchParams,
  a: PageArgs,
  /** Reads one REST item. */
  read: (v: unknown) => J,
  make: (j: J) => T,
  keep: (j: J) => boolean = () => true,
  knownTotal?: number,
): Promise<Connection<T>> {
  const n = a.first ?? a.last ?? 30;
  let offset = offsetAfter(a.after);
  if (a.first == null && typeof a.last === "number" && knownTotal !== undefined)
    offset = Math.max(0, knownTotal - a.last);
  const { page, perPage } = alignedPage(offset, n);
  q.set("per_page", String(perPage));
  q.set("page", String(page));
  const ans = await ctx.dispatch.call(scope, "GET", `${path}?${q.toString()}`);
  if (ans.status >= 400)
    throw new GqlFail(
      ans.status === 404
        ? "NOT_FOUND"
        : ans.status === 403
          ? "FORBIDDEN"
          : "UNPROCESSABLE",
      str(messageOf(ans.body)) ?? "error",
    );
  const items = list(ans.body, read);
  const total =
    knownTotal ?? totalOf(ans.headers, offset, items.length, perPage);
  return connection(items.filter(keep).map(make), offset, total);
}

// ---- accounts ----

/** An Actor (User, Bot or Organization) from a REST user object; null stays null. */
export function actor(ctx: GqlCtx, u: UserJson | null) {
  if (u === null || u.login === "") return null;
  return new ActorNode(ctx, u);
}

export class ActorNode {
  readonly __typename: "User" | "Bot" | "Organization";
  constructor(
    private ctx: GqlCtx,
    private u: UserJson,
  ) {
    this.__typename =
      u.type === "Bot"
        ? "Bot"
        : u.type === "Organization"
          ? "Organization"
          : "User";
  }
  id() {
    return this.u.node_id ?? btoa(`U_${this.u.id ?? 0}`).replace(/=+$/, "");
  }
  databaseId() {
    return this.u.id ?? null;
  }
  login() {
    return this.u.login;
  }
  name() {
    return this.u.name ?? null;
  }
  avatarUrl() {
    return (
      this.u.avatar_url ?? `${this.ctx.origin}/avatars/${enc(this.u.login)}`
    );
  }
  url() {
    return this.u.html_url ?? `${this.ctx.origin}/${enc(this.u.login)}`;
  }
  resourcePath() {
    return `/${this.u.login}`;
  }
  /** githost, on a Bot: who it acts for, as the REST answer carried it (0 calls). */
  agentOwner() {
    const o = this.u.agent_owner;
    if (o === undefined || o === null) return null;
    return new ActorNode(this.ctx, {
      login: o.login,
      type:
        o.type === "Organization"
          ? "Organization"
          : o.type === "Bot"
            ? "Bot"
            : "User",
    });
  }
}

/** The caller, from the credential authorize() verified: no further call. */
export function viewerOf(ctx: GqlCtx) {
  const a = ctx.auth.account;
  if (a === null)
    return new ActorNode(ctx, {
      // ANONYMOUS's login is "" (auth/authorize.ts).
      login: ctx.auth.subject.login !== "" ? ctx.auth.subject.login : "admin",
      id: ctx.auth.subject.id,
      type: "User",
    });
  const prefix =
    a.type === "Bot" ? "BOT" : a.type === "Organization" ? "O" : "U";
  return new ActorNode(ctx, {
    login: a.login,
    id: a.id,
    node_id: btoa(`${prefix}_${a.id}`).replace(/=+$/, ""),
    type: a.type === "Bot" ? "Bot" : "User",
    // An account without a display name keeps "" (accounts/account.ts); GitHub answers null.
    name: a.name !== "" ? a.name : null,
    agent_owner:
      a.type === "Bot" && a.owner !== null
        ? { login: a.owner, type: a.ownerType }
        : null,
  });
}

// ---- issues and pull requests: what they share ----

const REACTIONS: [string, string][] = [
  ["+1", "THUMBS_UP"],
  ["-1", "THUMBS_DOWN"],
  ["laugh", "LAUGH"],
  ["hooray", "HOORAY"],
  ["confused", "CONFUSED"],
  ["heart", "HEART"],
  ["rocket", "ROCKET"],
  ["eyes", "EYES"],
];
function reactionGroups(r: { readonly [k: string]: unknown } | null) {
  return REACTIONS.map(([k, content]) => ({
    content,
    users: { totalCount: num(r?.[k]) ?? 0 },
    viewerHasReacted: false,
  }));
}

const emptyConnection = () => connection([], 0, 0);

function label(scope: RepoScope, l: LabelJson) {
  return {
    id: nodeId("Label", repoKey(scope), l.name ?? ""),
    name: l.name,
    description: l.description ?? null,
    color: l.color ?? "ededed",
  };
}
function milestone(scope: RepoScope, m: MilestoneJson | null) {
  if (m === null) return null;
  return {
    id: nodeId("Milestone", repoKey(scope), m.number ?? ""),
    number: m.number,
    title: m.title,
    description: m.description ?? null,
    dueOn: m.due_on ?? null,
    state: up(m.state) ?? "OPEN",
    url: m.html_url ?? "",
  };
}

class CommentNode {
  readonly __typename = "IssueComment";
  constructor(
    private ctx: GqlCtx,
    private scope: RepoScope,
    private j: CommentJson,
  ) {}
  id() {
    return nodeId("IssueComment", repoKey(this.scope), this.j.id ?? "");
  }
  databaseId() {
    return this.j.id;
  }
  author() {
    return actor(this.ctx, this.j.user);
  }
  authorAssociation() {
    return this.j.author_association ?? "NONE";
  }
  body() {
    return this.j.body ?? "";
  }
  bodyText() {
    return this.j.body ?? "";
  }
  createdAt() {
    return this.j.created_at;
  }
  updatedAt() {
    return this.j.updated_at ?? this.j.created_at;
  }
  includesCreatedEdit() {
    return false;
  }
  isMinimized() {
    return false;
  }
  minimizedReason() {
    return null;
  }
  reactionGroups() {
    return reactionGroups(this.j.reactions);
  }
  url() {
    return this.j.html_url ?? "";
  }
  viewerDidAuthor() {
    return (
      this.j.user?.login.toLowerCase() ===
      this.ctx.auth.subject.login.toLowerCase()
    );
  }
}

/** The issue part (title, body, people, labels, comments): from an issue's or a pull's JSON. */
abstract class Conversation {
  constructor(
    protected ctx: GqlCtx,
    readonly scope: RepoScope,
    readonly number: number,
  ) {}
  /** The issue-level JSON (an issue's, or a pull's: the same names). */
  protected abstract shared(): Promise<ConversationJson>;
  protected abstract kind: NodeType;
  id() {
    return nodeId(this.kind, repoKey(this.scope), this.number);
  }
  async databaseId() {
    return (await this.shared()).id ?? this.number;
  }
  async title() {
    return (await this.shared()).title;
  }
  async body() {
    return (await this.shared()).body ?? "";
  }
  async url() {
    return (await this.shared()).html_url;
  }
  async closed() {
    return (await this.shared()).state === "closed";
  }
  async closedAt() {
    return (await this.shared()).closed_at ?? null;
  }
  async createdAt() {
    return (await this.shared()).created_at;
  }
  async updatedAt() {
    return (await this.shared()).updated_at;
  }
  async author() {
    return actor(this.ctx, (await this.shared()).user);
  }
  async authorAssociation() {
    return (await this.shared()).author_association ?? "NONE";
  }
  async locked() {
    return !!(await this.shared()).locked;
  }
  async milestone() {
    return milestone(this.scope, (await this.shared()).milestone);
  }
  async assignees(a: PageArgs) {
    return sliceConnection(
      (await this.shared()).assignees.map((u) => actor(this.ctx, u)),
      a,
    );
  }
  async labels(a: PageArgs) {
    return sliceConnection(
      (await this.shared()).labels.map((l) => label(this.scope, l)),
      a,
    );
  }
  async reactionGroups() {
    return reactionGroups((await this.shared()).reactions);
  }
  async viewerDidAuthor() {
    return (
      (await this.shared()).user?.login.toLowerCase() ===
      this.ctx.auth.subject.login.toLowerCase()
    );
  }
  repository() {
    return new RepositoryNode(this.ctx, this.scope);
  }
  /** One GET …/issues/:n/comments page; the total is the conversation's own count. */
  async comments(a: PageArgs) {
    const total = (await this.shared()).comments ?? 0;
    return listConnection(
      this.ctx,
      this.scope,
      `/issues/${this.number}/comments`,
      new URLSearchParams(),
      a,
      commentJson,
      (j) => new CommentNode(this.ctx, this.scope, j),
      undefined,
      total,
    );
  }
  projectItems() {
    return emptyConnection();
  }
}

export class IssueNode extends Conversation {
  readonly __typename = "Issue";
  protected kind: NodeType = "Issue";
  constructor(
    ctx: GqlCtx,
    scope: RepoScope,
    number: number,
    private j?: ConversationJson | undefined,
  ) {
    super(ctx, scope, number);
  }
  protected async shared() {
    if (this.j === undefined)
      this.j = conversationJson(
        await this.ctx.dispatch.ok(this.scope, "GET", `/issues/${this.number}`),
      );
    return this.j;
  }
  async state() {
    return (await this.shared()).state === "closed" ? "CLOSED" : "OPEN";
  }
  async stateReason() {
    return up((await this.shared()).state_reason);
  }
  issueType() {
    return null;
  }
  parent() {
    return null;
  }
  subIssues() {
    return emptyConnection();
  }
  subIssuesSummary() {
    return { total: 0, completed: 0, percentCompleted: 0 };
  }
  blockedBy() {
    return emptyConnection();
  }
  blocking() {
    return emptyConnection();
  }
}

// ---- pull requests ----

const MERGE_STATE: Record<string, string> = {
  clean: "CLEAN",
  dirty: "DIRTY",
  blocked: "BLOCKED",
  behind: "BEHIND",
  unstable: "UNSTABLE",
  draft: "DRAFT",
  has_hooks: "HAS_HOOKS",
  unknown: "UNKNOWN",
};
const REVIEW_STATE: Record<string, string> = {
  APPROVED: "APPROVED",
  CHANGES_REQUESTED: "CHANGES_REQUESTED",
  COMMENTED: "COMMENTED",
  DISMISSED: "DISMISSED",
  PENDING: "PENDING",
};

export class PullRequestNode extends Conversation {
  readonly __typename = "PullRequest";
  protected kind: NodeType = "PullRequest";
  private page: PullView | undefined = undefined;
  /** The issue JSON it was reached by. */
  private issue: ConversationJson | undefined;
  /** Its REST pull object, once known. */
  private base: PullJson | undefined;
  constructor(
    ctx: GqlCtx,
    scope: RepoScope,
    number: number,
    d: { issue?: ConversationJson | undefined; base?: PullJson | undefined },
  ) {
    super(ctx, scope, number);
    this.issue = d.issue;
    this.base = d.base;
    this.byNumber = d.issue === undefined && d.base === undefined;
  }
  /** Asked for by number or id (its view will be read): comments come from the view, as the plan has it. */
  private byNumber: boolean;
  /**
   * GET …/pulls/:n/view: the pull as GET pull answers it, its first 100 reviews and comments (and
   * the last 100), its head's checks and its base's required contexts (one Repo DO read).
   */
  async loadPage() {
    if (this.page !== undefined) return this.page;
    // The rollup's contexts from the request's one contexts cursor (plan.ts), in the same call.
    const after = this.ctx.plan.contextsAfter;
    const b = await this.ctx.dispatch.ok(
      this.scope,
      "GET",
      `/pulls/${this.number}/view${typeof after === "string" ? `?checks_offset=${offsetAfter(after)}` : ""}`,
    );
    const v = isObj(b) ? b : {};
    // The pull part: `{status, body}`, as GET pull answers.
    const part = obj(v.pull);
    const status = num(part?.status);
    if (part === null || (status !== null && status >= 400))
      throw new GqlFail(
        status === 404 ? "NOT_FOUND" : "UNPROCESSABLE",
        str(messageOf(part?.body)) ?? "pull request not found",
      );
    this.page = pullView(v, pullJson(part.body));
    this.base = this.page.pull;
    return this.page;
  }
  protected async shared() {
    return this.base ?? this.issue ?? (await this.loadPage()).pull;
  }
  private async pull() {
    return this.base ?? (await this.loadPage()).pull;
  }
  async state() {
    const s = await this.shared();
    if (
      s.merged ||
      s.merged_at !== null ||
      (s.pull_request !== null && s.pull_request.merged_at !== null)
    )
      return "MERGED";
    return s.state === "closed" ? "CLOSED" : "OPEN";
  }
  async merged() {
    const p = await this.pull();
    return p.merged || p.merged_at !== null;
  }
  async mergedAt() {
    return (await this.pull()).merged_at ?? null;
  }
  async mergedBy() {
    return actor(this.ctx, (await this.pull()).merged_by);
  }
  async isDraft() {
    return !!(await this.pull()).draft;
  }
  async maintainerCanModify() {
    return !!(await this.pull()).maintainer_can_modify;
  }
  async baseRefName() {
    return (await this.pull()).base.ref;
  }
  async headRefName() {
    return (await this.pull()).head.ref;
  }
  async headRefOid() {
    return (await this.pull()).head.sha;
  }
  async baseRefOid() {
    return (await this.pull()).base.sha;
  }
  async isCrossRepository() {
    const p = await this.pull();
    return (
      p.head.repo !== null &&
      p.head.repo.full_name?.toLowerCase() !==
        p.base.repo?.full_name?.toLowerCase()
    );
  }
  async headRepository() {
    const p = await this.pull();
    if (p.head.repo === null) return null;
    // A pull request opened by a refs/for push has no head branch, only refs/pull/<n>/head: null,
    // as GitHub answers for a head with no branch to fetch, so `gh pr checkout` fetches
    // refs/pull/<n>/head instead of looking for a branch named pull/<n>/head.
    if (p.head.ref === `pull/${p.number}/head`) return null;
    const own =
      p.head.repo.full_name?.toLowerCase() ===
      p.base.repo?.full_name?.toLowerCase();
    return new RepositoryNode(
      this.ctx,
      own ? this.scope : undefined,
      p.head.repo,
    );
  }
  async headRepositoryOwner() {
    const p = await this.pull();
    return actor(this.ctx, p.head.repo?.owner ?? p.head.user);
  }
  async autoMergeRequest() {
    const am = (await this.pull()).auto_merge;
    if (am === null) return null;
    return {
      authorEmail: null,
      commitBody: am.commit_message ?? null,
      commitHeadline: am.commit_title ?? null,
      mergeMethod: up(am.merge_method) ?? "MERGE",
      enabledAt: am.enabled_at ?? null,
      enabledBy: actor(this.ctx, am.enabled_by),
      pullRequest: this,
    };
  }
  async mergeable() {
    const m = (await this.loadPage()).pull.mergeable;
    return m === true ? "MERGEABLE" : m === false ? "CONFLICTING" : "UNKNOWN";
  }
  async mergeStateStatus() {
    const p = (await this.loadPage()).pull;
    if (p.merged) return "UNKNOWN";
    return MERGE_STATE[p.mergeable_state ?? ""] ?? "UNKNOWN";
  }
  // The merge queue (pulls/queue.ts): REST's merge_queue_required and merge_queue_entry.
  async isInMergeQueue() {
    return (await this.pull()).merge_queue_entry !== null;
  }
  async isMergeQueueEnabled() {
    return !!(await this.pull()).merge_queue_required;
  }
  async mergeQueue() {
    const p = await this.pull();
    return p.merge_queue_required
      ? new MergeQueueNode(this.ctx, this.scope, p.base.ref)
      : null;
  }
  async mergeQueueEntry() {
    const e = (await this.pull()).merge_queue_entry;
    return e !== null
      ? new MergeQueueEntryNode(this.ctx, this.scope, e, this)
      : null;
  }
  async additions() {
    return (await this.loadPage()).pull.additions ?? 0;
  }
  async deletions() {
    return (await this.loadPage()).pull.deletions ?? 0;
  }
  async changedFiles() {
    return (await this.loadPage()).pull.changed_files ?? 0;
  }
  reviewDecision() {
    return null;
  }
  /**
   * The head commit only: gh asks `commits(last: 1)` for the head and `commits { totalCount }`.
   * Listing every commit is …/pulls/:n/commits (REST), not here.
   */
  async commits(a: PageArgs) {
    const p = (await this.loadPage()).pull;
    const total = p.commits ?? 1;
    const head = {
      __typename: "PullRequestCommit",
      id: nodeId(
        "Commit",
        repoKey(this.scope),
        `pr${this.number}:${p.head.sha}`,
      ),
      url: `${p.html_url}/commits/${p.head.sha}`,
      commit: new CommitNode(this.ctx, this.scope, p.head.sha, this),
    };
    const wantsHead =
      typeof a.last === "number"
        ? a.last >= 1
        : typeof a.first === "number"
          ? total <= a.first
          : true;
    return connection(
      wantsHead && given(a.after) === undefined ? [head] : [],
      Math.max(0, total - 1),
      total,
    );
  }
  async reviewRequests(a: PageArgs) {
    const p = (await this.loadPage()).pull;
    const people = p.requested_reviewers.map((u) => ({
      id: nodeId(
        "PullRequestReview",
        repoKey(this.scope),
        `rq:${this.number}:${u?.login}`,
      ),
      asCodeOwner: false,
      requestedReviewer: actor(this.ctx, u),
    }));
    const teams = p.requested_teams.map((t) => ({
      id: nodeId(
        "PullRequestReview",
        repoKey(this.scope),
        `rqt:${this.number}:${t.slug}`,
      ),
      asCodeOwner: false,
      requestedReviewer: {
        __typename: "Team",
        id: btoa(`T_${t.id ?? 0}`),
        name: t.name ?? t.slug,
        slug: t.slug,
        organization: actor(this.ctx, {
          login: this.scope.auth.policy!.owner,
          type: "Organization",
        }),
      },
    }));
    return sliceConnection([...people, ...teams], a);
  }
  /** The page's first 100 reviews; past them (`after` beyond 100), GET …/reviews by page. */
  async reviews(a: PageArgs) {
    const page = await this.loadPage();
    const items = page.reviews;
    const more = /rel="next"/.test(page.reviewsLink);
    const offset = offsetAfter(a.after);
    if (offset >= items.length && more) {
      return listConnection(
        this.ctx,
        this.scope,
        `/pulls/${this.number}/reviews`,
        new URLSearchParams(),
        a,
        reviewJson,
        (j) => new ReviewNode(this.ctx, this.scope, j),
      );
    }
    const conn = sliceConnection(
      items.map((j) => new ReviewNode(this.ctx, this.scope, j)),
      a,
    );
    if (more) {
      conn.totalCount = Math.max(conn.totalCount, items.length + 1);
      conn.pageInfo.hasNextPage =
        conn.pageInfo.hasNextPage || offset + conn.nodes.length >= items.length;
    }
    return conn;
  }
  async latestReviews(a: PageArgs) {
    const items = (await this.loadPage()).reviews;
    const latest = new Map<string, ReviewJson>();
    for (const r of items)
      // userJson gives a user only with a login.
      if (r.user !== null && r.state !== "COMMENTED")
        latest.set(r.user.login.toLowerCase(), r);
    return sliceConnection(
      [...latest.values()].map((j) => new ReviewNode(this.ctx, this.scope, j)),
      a,
    );
  }
  /**
   * By number, the view's comments: `first` (no cursor) from its first 100, `last` (no cursor) from its last
   * 100; past them (`after`/`before`), GET …/issues/:n/comments by page.
   */
  override async comments(a: PageArgs): Promise<Connection<CommentNode>> {
    if (!this.byNumber) return super.comments(a);
    const page = await this.loadPage();
    const head = page.comments;
    const tail = page.commentsLast;
    const total = page.pull.comments ?? head?.length ?? 0;
    const make = (j: CommentJson): CommentNode =>
      new CommentNode(this.ctx, this.scope, j);
    const paged = given(a.after) !== undefined || given(a.before) !== undefined;
    if (head !== null && !paged) {
      if (
        typeof a.last === "number" &&
        a.first == null &&
        tail !== null &&
        a.last <= tail.body.length
      ) {
        const items = tail.body.slice(tail.body.length - a.last);
        return connection(
          items.map(make),
          tail.offset + tail.body.length - items.length,
          Math.max(total, tail.offset + tail.body.length),
        );
      }
      const n = a.first ?? 30;
      if (a.last == null && (n <= head.length || head.length >= total))
        return connection(
          head.slice(0, n).map(make),
          0,
          Math.max(total, head.length),
        );
    }
    return listConnection(
      this.ctx,
      this.scope,
      `/issues/${this.number}/comments`,
      new URLSearchParams(),
      a,
      commentJson,
      make,
      undefined,
      total,
    );
  }
  /** The base branch's required check names (the view's, from its rule). */
  async requiredChecks(): Promise<Set<string>> {
    return new Set((await this.loadPage()).requiredChecks);
  }
  /** The head commit's checks rolled up (the view's), or none without checks:read. */
  async headChecks(): Promise<RollupJson | undefined> {
    return (await this.loadPage()).rollup ?? undefined;
  }
}

class ReviewNode {
  readonly __typename = "PullRequestReview";
  constructor(
    private ctx: GqlCtx,
    private scope: RepoScope,
    private j: ReviewJson,
  ) {}
  id() {
    return nodeId("PullRequestReview", repoKey(this.scope), this.j.id ?? "");
  }
  databaseId() {
    return this.j.id;
  }
  author() {
    return actor(this.ctx, this.j.user);
  }
  authorAssociation() {
    return this.j.author_association ?? "NONE";
  }
  body() {
    return this.j.body ?? "";
  }
  state() {
    return REVIEW_STATE[this.j.state ?? ""] ?? "COMMENTED";
  }
  submittedAt() {
    return this.j.submitted_at ?? null;
  }
  createdAt() {
    return this.j.submitted_at ?? this.j.created_at ?? null;
  }
  commit() {
    return this.j.commit_id !== null
      ? new CommitNode(this.ctx, this.scope, this.j.commit_id, undefined)
      : null;
  }
  includesCreatedEdit() {
    return false;
  }
  reactionGroups() {
    return reactionGroups(this.j.reactions);
  }
  url() {
    return this.j.html_url ?? "";
  }
  delegatedBy() {
    return this.j.delegated_by.map((u) => new ActorNode(this.ctx, u));
  }
}

// ---- commits and checks (CI's routes) ----

/** A branch's merge queue: GET …/merge-queue?branch= once a field needs it (sources.ts mergeQueue). */
export class MergeQueueNode {
  readonly __typename = "MergeQueue";
  private data: Promise<MergeQueueJson | undefined> | undefined = undefined;
  constructor(
    private ctx: GqlCtx,
    private scope: RepoScope,
    /** The branch (short name), or none for the default branch. */
    private branch: string | undefined,
  ) {}
  private load() {
    return (this.data ??= this.ctx.dispatch
      .ok(
        this.scope,
        "GET",
        `/merge-queue${this.branch !== undefined ? `?branch=${encodeURIComponent(this.branch)}` : ""}`,
      )
      .then(mergeQueueJson, () => undefined));
  }
  id() {
    return nodeId("MergeQueue", repoKey(this.scope), this.branch ?? "");
  }
  url() {
    return `${repoHtmlUrl(this.ctx.origin, this.scope.auth.policy!)}/queue/${encodeURIComponent(this.branch ?? "")}`;
  }
  resourcePath() {
    return new URL(this.url()).pathname;
  }
  repository() {
    return new RepositoryNode(this.ctx, this.scope);
  }
  nextEntryEstimatedTimeToMerge() {
    return null;
  }
  async configuration() {
    const c = (await this.load())?.configuration ?? null;
    if (c === null) return null;
    return {
      checkResponseTimeout: c.check_response_timeout_minutes,
      maximumEntriesToBuild: c.max_entries_to_build,
      maximumEntriesToMerge: c.max_entries_to_merge,
      mergeMethod: c.merge_method,
      mergingStrategy: c.grouping_strategy,
      minimumEntriesToMerge: c.min_entries_to_merge,
      minimumEntriesToMergeWaitTime: c.min_entries_to_merge_wait_minutes,
    };
  }
  async entries(a: PageArgs) {
    const q = await this.load();
    const all = (q?.entries ?? []).map(
      (e) => new MergeQueueEntryNode(this.ctx, this.scope, e, undefined),
    );
    return sliceConnection(all, a);
  }
}

/** A merge queue entry, from REST's merge_queue_entry (pulls/shape.ts queueEntryJson). */
export class MergeQueueEntryNode {
  readonly __typename = "MergeQueueEntry";
  constructor(
    private ctx: GqlCtx,
    private scope: RepoScope,
    private e: QueueEntryJson,
    private pr: PullRequestNode | undefined,
  ) {}
  id() {
    return nodeId("MergeQueueEntry", repoKey(this.scope), this.e.pull_number);
  }
  position() {
    return this.e.position;
  }
  state() {
    return this.e.state;
  }
  enqueuedAt() {
    return this.e.enqueued_at;
  }
  enqueuer() {
    return actor(this.ctx, this.e.enqueuer);
  }
  jump() {
    return !!this.e.jump;
  }
  solo() {
    return !!this.e.solo;
  }
  estimatedTimeToMerge() {
    return null;
  }
  /** The group's commit, once built (what will land). */
  headCommit() {
    const sha = this.e.merge_group?.head_sha ?? null;
    return sha !== null
      ? new CommitNode(this.ctx, this.scope, sha, undefined)
      : null;
  }
  baseCommit() {
    const sha = this.e.merge_group?.base_sha ?? null;
    return sha !== null
      ? new CommitNode(this.ctx, this.scope, sha, undefined)
      : null;
  }
  pullRequest() {
    return (
      this.pr ??
      new PullRequestNode(this.ctx, this.scope, this.e.pull_number, {})
    );
  }
  mergeQueue() {
    return new MergeQueueNode(
      this.ctx,
      this.scope,
      this.e.base_ref ?? undefined,
    );
  }
}

export class CommitNode {
  readonly __typename = "Commit";
  constructor(
    private ctx: GqlCtx,
    private scope: RepoScope,
    readonly sha: string,
    /** The pull request this commit was reached from (for isRequired). */
    readonly pr: PullRequestNode | undefined,
  ) {}
  id() {
    return nodeId("Commit", repoKey(this.scope), this.sha);
  }
  oid() {
    return this.sha;
  }
  abbreviatedOid() {
    return this.sha.slice(0, 7);
  }
  url() {
    return `${repoHtmlUrl(this.ctx.origin, this.scope.auth.policy!)}/commit/${this.sha}`;
  }
  /**
   * The commit's checks rolled up: state and counts over every check run and status, and the
   * page of contexts the request's cursor asks for (plan.ts contextsAfter). A pull request's head
   * commit has it in the pull's view; another commit is GET …/commits/:sha/rollup, one call.
   */
  async statusCheckRollup() {
    const fromView =
      this.pr !== undefined ? await this.pr.headChecks() : undefined;
    if (this.pr !== undefined && fromView === undefined)
      throw new GqlFail("FORBIDDEN", "Resource not accessible by integration");
    const after = this.ctx.plan.contextsAfter;
    const r =
      fromView ??
      rollupJson(
        await this.ctx.dispatch.ok(
          this.scope,
          "GET",
          `/commits/${this.sha}/rollup?per_page=100&offset=${typeof after === "string" ? offsetAfter(after) : 0}`,
        ),
      );
    if (r === null)
      throw new GqlFail("UNPROCESSABLE", "the commit's checks didn't load");
    return new RollupNode(this.scope, this.sha, r, [
      ...r.checkRuns.map(
        (c) => new CheckRunNode(this.ctx, this.scope, c, this.pr),
      ),
      ...r.statuses.map((s) => new StatusContextNode(this.scope, s, this.pr)),
    ]);
  }
}

const CHECK_BAD = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "stale",
]);

class RollupNode {
  readonly __typename = "StatusCheckRollup";
  constructor(
    private scope: RepoScope,
    private sha: string,
    private r: RollupJson,
    /** The page of contexts from `r.offset`: check runs, then statuses. */
    private page: (CheckRunNode | StatusContextNode)[],
  ) {}
  id() {
    return nodeId("Commit", repoKey(this.scope), `rollup:${this.sha}`);
  }
  /** Over every check run and status, from their counts: never only the first page's. */
  state() {
    const checks = this.r.checkCounts.filter((c) => c.count > 0);
    const statuses = this.r.statusCounts.filter((s) => s.count > 0);
    const bad =
      checks.some(
        (c) => c.status === "completed" && CHECK_BAD.has(c.conclusion ?? ""),
      ) || statuses.some((s) => s.state === "failure" || s.state === "error");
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
    const total = this.r.checkRunsTotal + this.r.statusesTotal;
    let offset = offsetAfter(a.after);
    let items = this.page;
    if (offset !== this.r.offset)
      throw new GqlFail(
        "UNPROCESSABLE",
        "Every `contexts` in a request must ask from the same cursor; split the query.",
      );
    if (typeof a.first === "number") items = items.slice(0, a.first);
    else if (typeof a.last === "number") {
      // The last N, when the page in hand reaches the end; past it, page forward with `after`.
      if (offset + items.length < total)
        throw new GqlFail(
          "UNPROCESSABLE",
          `This commit has ${total} check contexts: page them with \`first\` and \`after\`.`,
        );
      const from = Math.max(0, items.length - a.last);
      items = items.slice(from);
      offset += from;
    }
    const conn = connection(items, offset, total) as Connection<unknown> &
      Record<string, unknown>;
    const by = (xs: { state: string; count: number }[]) =>
      [
        ...xs.reduce(
          (m, x) => m.set(x.state, (m.get(x.state) ?? 0) + x.count),
          new Map<string, number>(),
        ),
      ].map(([state, count]) => ({ state, count }));
    return {
      ...conn,
      checkRunCount: this.r.checkRunsTotal,
      checkRunCountsByState: by(
        this.r.checkCounts.map((c) => ({
          state:
            c.status === "completed"
              ? (up(c.conclusion) ?? "COMPLETED")
              : (up(c.status) ?? "QUEUED"),
          count: c.count,
        })),
      ).filter((x) =>
        [
          "REQUESTED",
          "QUEUED",
          "IN_PROGRESS",
          "COMPLETED",
          "WAITING",
          "PENDING",
        ].includes(x.state),
      ),
      statusContextCount: this.r.statusesTotal,
      statusContextCountsByState: by(
        this.r.statusCounts.map((s) => ({
          state: up(s.state) ?? "PENDING",
          count: s.count,
        })),
      ),
    };
  }
}

/** isRequired(pullRequestId): only for the pull request the commit was reached from (its base's rules, one call). */
async function isRequired(
  pr: PullRequestNode | undefined,
  name: string | null,
  a: IsRequiredArgs,
): Promise<boolean> {
  if (pr === undefined) return false;
  if (a.pullRequestId != null && a.pullRequestId !== pr.id())
    throw new GqlFail(
      "UNPROCESSABLE",
      "isRequired answers for the pull request this commit was reached from",
    );
  if (a.pullRequestNumber != null && a.pullRequestNumber !== pr.number)
    throw new GqlFail(
      "UNPROCESSABLE",
      "isRequired answers for the pull request this commit was reached from",
    );
  return name !== null && (await pr.requiredChecks()).has(name);
}

class CheckRunNode {
  readonly __typename = "CheckRun";
  constructor(
    private ctx: GqlCtx,
    private scope: RepoScope,
    private j: CheckRunJson,
    private pr: PullRequestNode | undefined,
  ) {}
  id() {
    return nodeId("CheckRun", repoKey(this.scope), this.j.id ?? "");
  }
  databaseId() {
    return this.j.id;
  }
  name() {
    return this.j.name;
  }
  status() {
    return up(this.j.status) ?? "QUEUED";
  }
  conclusion() {
    return up(this.j.conclusion);
  }
  startedAt() {
    return this.j.started_at ?? null;
  }
  completedAt() {
    return this.j.completed_at ?? null;
  }
  detailsUrl() {
    return this.j.details_url ?? this.j.html_url ?? null;
  }
  checkSuite() {
    const run = this.j.workflow_run_id;
    return {
      id: nodeId(
        "CheckSuite",
        repoKey(this.scope),
        this.j.check_suite?.id ?? 0,
      ),
      workflowRun:
        run !== null && run !== 0
          ? {
              id: nodeId("WorkflowRun", repoKey(this.scope), run),
              databaseId: run,
              event: this.j.event ?? "",
              runNumber: 0,
              url: `${repoHtmlUrl(this.ctx.origin, this.scope.auth.policy!)}/actions/runs/${run}`,
              workflow: {
                id: nodeId(
                  "Workflow",
                  repoKey(this.scope),
                  this.j.workflow_name ?? "",
                ),
                name: this.j.workflow_name ?? "",
              },
            }
          : null,
    };
  }
  isRequired(a: IsRequiredArgs) {
    return isRequired(this.pr, this.j.name, a);
  }
}

class StatusContextNode {
  readonly __typename = "StatusContext";
  constructor(
    private scope: RepoScope,
    private j: StatusJson,
    private pr: PullRequestNode | undefined,
  ) {}
  id() {
    return nodeId("StatusContext", repoKey(this.scope), this.j.id ?? "");
  }
  context() {
    return this.j.context;
  }
  state() {
    return up(this.j.state) ?? "PENDING";
  }
  targetUrl() {
    return this.j.target_url ?? null;
  }
  description() {
    return this.j.description ?? null;
  }
  createdAt() {
    return this.j.created_at;
  }
  isRequired(a: IsRequiredArgs) {
    return isRequired(this.pr, this.j.context, a);
  }
}

// ---- roots ----

/** The Issue or PullRequest an id names (no call until a field needs data). */
function conversationOf(ctx: GqlCtx, id: string, want: NodeType[]) {
  const { scope, type, key } = scopeOfNode(ctx, id, want);
  const n = Number(key);
  if (!Number.isInteger(n) || n < 1)
    throw new GqlFail(
      "NOT_FOUND",
      `Could not resolve to a node with the global id of '${id}'`,
    );
  return type === "PullRequest"
    ? new PullRequestNode(ctx, scope, n, {})
    : new IssueNode(ctx, scope, n);
}

const mutationFail = (op: string) => (e: unknown) => {
  if (e instanceof GqlFail && e.type === "NOT_FOUND") throw e;
  if (e instanceof GqlFail)
    throw new GqlFail(e.type, e.message !== "" ? e.message : `could not ${op}`);
  throw e;
};

const MERGE_METHOD = (m: string | null | undefined) =>
  m === "SQUASH" ? "squash" : m === "REBASE" ? "rebase" : "merge";

export const rootValue = {
  repository(a: { owner: string; name: string }, ctx: GqlCtx) {
    return new RepositoryNode(ctx, scopeOf(ctx, a.owner, a.name));
  },
  viewer(_a: unknown, ctx: GqlCtx) {
    return viewerOf(ctx);
  },
  node(a: { id: string }, ctx: GqlCtx) {
    const { scope, type } = scopeOfNode(ctx, a.id);
    if (type === "Repository") return new RepositoryNode(ctx, scope);
    if (type === "Issue" || type === "PullRequest")
      return conversationOf(ctx, a.id, [type]);
    throw new GqlFail(
      "NOT_FOUND",
      `Could not resolve to a node with the global id of '${a.id}'`,
    );
  },

  // ---- mutations: each one v3 route ----
  async createRepository(
    {
      input: i,
    }: Input<{
      name: string;
      ownerId?: string | null;
      description?: string | null;
      visibility: string;
      template?: boolean | null;
    }>,
    ctx: GqlCtx,
  ) {
    const ownerId = given(i.ownerId);
    if (ownerId !== undefined && ownerId !== viewerOf(ctx).id())
      throw new GqlFail(
        "UNPROCESSABLE",
        "createRepository creates repositories for the viewer; for an organization use POST /orgs/{org}/repos",
      );
    if (i.template === true)
      throw new GqlFail(
        "UNPROCESSABLE",
        "template repositories are not supported",
      );
    const r = await ctx.dispatch.user(ctx.auth, "POST", "/user/repos", {
      name: i.name,
      ...(i.description != null ? { description: i.description } : {}),
      visibility:
        String(i.visibility).toLowerCase() === "public" ? "public" : "private",
      private: String(i.visibility) !== "PUBLIC",
    });
    return {
      clientMutationId: i.clientMutationId ?? null,
      repository: new RepositoryNode(ctx, undefined, repoJson(r)),
    };
  },
  async createIssue(
    {
      input: i,
    }: Input<{
      repositoryId: string;
      title: string;
      body?: string | null;
      assigneeIds?: string[] | null;
      milestoneId?: string | null;
      labelIds?: string[] | null;
      projectIds?: string[] | null;
    }>,
    ctx: GqlCtx,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    if ((i.assigneeIds?.length ?? 0) > 0 || (i.projectIds?.length ?? 0) > 0)
      throw new GqlFail(
        "UNPROCESSABLE",
        "assigneeIds and projectIds are not supported here; set assignees with POST /repos/{owner}/{repo}/issues/{n}/assignees",
      );
    const labels = (i.labelIds ?? []).map(
      (id) => scopeOfNode(ctx, id, ["Label"]).key,
    );
    const milestoneId = given(i.milestoneId);
    const milestone =
      milestoneId !== undefined
        ? Number(scopeOfNode(ctx, milestoneId, ["Milestone"]).key)
        : undefined;
    const j = conversationJson(
      await ctx.dispatch
        .ok(scope, "POST", "/issues", {
          title: i.title,
          body: i.body ?? "",
          ...(labels.length > 0 ? { labels } : {}),
          // A key that is 0 or not a number names no milestone (as before).
          ...(milestone !== undefined &&
          milestone !== 0 &&
          !Number.isNaN(milestone)
            ? { milestone }
            : {}),
        })
        .catch(mutationFail("create the issue")),
    );
    return {
      clientMutationId: i.clientMutationId ?? null,
      issue: new IssueNode(ctx, scope, j.number, j),
    };
  },
  async addComment(
    { input: i }: Input<{ subjectId: string; body: string }>,
    ctx: GqlCtx,
  ) {
    const subject = conversationOf(ctx, i.subjectId, ["Issue", "PullRequest"]);
    const j = await ctx.dispatch
      .ok(subject.scope, "POST", `/issues/${subject.number}/comments`, {
        body: i.body,
      })
      .catch(mutationFail("add the comment"));
    const node = new CommentNode(ctx, subject.scope, commentJson(j));
    return {
      clientMutationId: i.clientMutationId ?? null,
      commentEdge: { cursor: cursor(0), node },
      subject,
    };
  },
  async closeIssue(
    { input: i }: Input<{ issueId: string; stateReason?: string | null }>,
    ctx: GqlCtx,
  ) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const j = await ctx.dispatch
      .ok(s.scope, "PATCH", `/issues/${s.number}`, {
        state: "closed",
        ...(i.stateReason != null
          ? { state_reason: String(i.stateReason).toLowerCase() }
          : {}),
      })
      .catch(mutationFail("close the issue"));
    return {
      clientMutationId: i.clientMutationId ?? null,
      issue: new IssueNode(ctx, s.scope, s.number, conversationJson(j)),
    };
  },
  async reopenIssue({ input: i }: Input<{ issueId: string }>, ctx: GqlCtx) {
    const s = conversationOf(ctx, i.issueId, ["Issue"]);
    const j = await ctx.dispatch
      .ok(s.scope, "PATCH", `/issues/${s.number}`, { state: "open" })
      .catch(mutationFail("reopen the issue"));
    return {
      clientMutationId: i.clientMutationId ?? null,
      issue: new IssueNode(ctx, s.scope, s.number, conversationJson(j)),
    };
  },
  async closePullRequest(
    { input: i }: Input<{ pullRequestId: string }>,
    ctx: GqlCtx,
  ) {
    const s = conversationOf(ctx, i.pullRequestId, ["PullRequest"]);
    const j = await ctx.dispatch
      .ok(s.scope, "PATCH", `/pulls/${s.number}`, { state: "closed" })
      .catch(mutationFail("close the pull request"));
    return {
      clientMutationId: i.clientMutationId ?? null,
      pullRequest: new PullRequestNode(ctx, s.scope, s.number, {
        base: pullJson(j),
      }),
    };
  },
  async createPullRequest(
    {
      input: i,
    }: Input<{
      repositoryId: string;
      baseRefName: string;
      headRefName: string;
      headRepositoryId?: string | null;
      title: string;
      body?: string | null;
      draft?: boolean | null;
    }>,
    ctx: GqlCtx,
  ) {
    const { scope } = scopeOfNode(ctx, i.repositoryId, ["Repository"]);
    const branch = String(i.headRefName).replace(/^[^:]*:/, "");
    // From a fork: POST …/pulls' fork path (head "owner:branch", head_repo naming the fork), which
    // authorizes the fork itself. The id need only parse: the route answers for what it names.
    let fork: { head: string; head_repo?: string } | null = null;
    if (i.headRepositoryId != null && i.headRepositoryId !== i.repositoryId) {
      const h = parseNodeId(String(i.headRepositoryId));
      if (h === null || h.type !== "Repository")
        throw new GqlFail(
          "NOT_FOUND",
          `Could not resolve to a node with the global id of '${i.headRepositoryId}'`,
        );
      fork = {
        head: `${h.owner}:${branch}`,
        head_repo: `${h.owner}/${h.name}`,
      };
    } else if (String(i.headRefName).includes(":")) {
      // "owner:branch" alone: the owner's repository of the base's name, as REST takes it.
      fork = { head: String(i.headRefName) };
    }
    const j = pullJson(
      await ctx.dispatch
        .ok(scope, "POST", "/pulls", {
          title: i.title,
          body: i.body ?? "",
          head: branch,
          ...fork,
          base: i.baseRefName,
          draft: i.draft === true,
        })
        .catch(mutationFail("create the pull request")),
    );
    return {
      clientMutationId: i.clientMutationId ?? null,
      pullRequest: new PullRequestNode(ctx, scope, j.number, { base: j }),
    };
  },
  async addPullRequestReview(
    {
      input: i,
    }: Input<{
      pullRequestId: string;
      commitOID?: string | null;
      body?: string | null;
      event?: string | null;
      comments?: unknown[] | null;
      threads?:
        | ({
            path: string;
            line: number;
            side?: string | null;
            startLine?: number | null;
            body: string;
          } | null)[]
        | null;
    }>,
    ctx: GqlCtx,
  ) {
    const s = conversationOf(ctx, i.pullRequestId, ["PullRequest"]);
    if ((i.comments?.length ?? 0) > 0)
      throw new GqlFail(
        "UNPROCESSABLE",
        "comments (by diff position) are not supported; use threads",
      );
    const comments = (i.threads ?? []).map((t) => {
      if (t === null)
        throw new GqlFail("UNPROCESSABLE", "a review thread is null");
      const side = given(t.side);
      return {
        path: t.path,
        line: t.line,
        ...(side !== undefined ? { side } : {}),
        // A startLine of 0 is none (as before).
        ...((t.startLine ?? 0) !== 0 ? { start_line: t.startLine } : {}),
        body: t.body,
      };
    });
    const commitOID = given(i.commitOID);
    const j = await ctx.dispatch
      .ok(s.scope, "POST", `/pulls/${s.number}/reviews`, {
        body: i.body ?? "",
        ...(i.event != null ? { event: i.event } : {}),
        ...(commitOID !== undefined ? { commit_id: commitOID } : {}),
        ...(comments.length > 0 ? { comments } : {}),
      })
      .catch(mutationFail("add the review"));
    return {
      clientMutationId: i.clientMutationId ?? null,
      pullRequestReview: new ReviewNode(ctx, s.scope, reviewJson(j)),
    };
  },
  async mergePullRequest(
    {
      input: i,
    }: Input<{
      pullRequestId: string;
      commitHeadline?: string | null;
      commitBody?: string | null;
      expectedHeadOid?: string | null;
      mergeMethod?: string | null;
    }>,
    ctx: GqlCtx,
  ) {
    const s = conversationOf(ctx, i.pullRequestId, ["PullRequest"]);
    const expectedHeadOid = given(i.expectedHeadOid);
    await ctx.dispatch
      .ok(s.scope, "PUT", `/pulls/${s.number}/merge`, {
        merge_method: MERGE_METHOD(i.mergeMethod),
        ...(i.commitHeadline != null ? { commit_title: i.commitHeadline } : {}),
        ...(i.commitBody != null ? { commit_message: i.commitBody } : {}),
        ...(expectedHeadOid !== undefined ? { sha: expectedHeadOid } : {}),
      })
      .catch(mutationFail("merge the pull request"));
    return { clientMutationId: i.clientMutationId ?? null, pullRequest: s };
  },
  async enablePullRequestAutoMerge(
    {
      input: i,
    }: Input<{
      pullRequestId: string;
      commitHeadline?: string | null;
      commitBody?: string | null;
      mergeMethod?: string | null;
    }>,
    ctx: GqlCtx,
  ) {
    const s = conversationOf(ctx, i.pullRequestId, ["PullRequest"]);
    const j = await ctx.dispatch
      .ok(s.scope, "PUT", `/pulls/${s.number}/auto-merge`, {
        merge_method: MERGE_METHOD(i.mergeMethod),
        ...(i.commitHeadline != null ? { commit_title: i.commitHeadline } : {}),
        ...(i.commitBody != null ? { commit_message: i.commitBody } : {}),
      })
      .catch(mutationFail("enable auto-merge"));
    return {
      clientMutationId: i.clientMutationId ?? null,
      pullRequest: new PullRequestNode(ctx, s.scope, s.number, {
        base: pullJson(j),
      }),
    };
  },
  async enqueuePullRequest(
    {
      input: i,
    }: Input<{
      pullRequestId: string;
      expectedHeadOid?: string | null;
      jump?: boolean | null;
    }>,
    ctx: GqlCtx,
  ) {
    const s = conversationOf(ctx, i.pullRequestId, [
      "PullRequest",
    ]) as PullRequestNode;
    const expectedHeadOid = given(i.expectedHeadOid);
    const j = await ctx.dispatch
      .ok(s.scope, "PUT", `/pulls/${s.number}/queue`, {
        ...(expectedHeadOid !== undefined
          ? { expected_head_sha: expectedHeadOid }
          : {}),
        ...(i.jump === true ? { jump: true } : {}),
      })
      .catch(mutationFail("add the pull request to the merge queue"));
    return {
      clientMutationId: i.clientMutationId ?? null,
      mergeQueueEntry: new MergeQueueEntryNode(
        ctx,
        s.scope,
        queueEntryJson(j),
        s,
      ),
    };
  },
  async dequeuePullRequest({ input: i }: Input<{ id: string }>, ctx: GqlCtx) {
    const s = conversationOf(ctx, i.id, ["PullRequest"]) as PullRequestNode;
    const j = await ctx.dispatch
      .ok(s.scope, "DELETE", `/pulls/${s.number}/queue`)
      .catch(mutationFail("remove the pull request from the merge queue"));
    return {
      clientMutationId: i.clientMutationId ?? null,
      mergeQueueEntry: new MergeQueueEntryNode(
        ctx,
        s.scope,
        queueEntryJson(j),
        s,
      ),
    };
  },
  async disablePullRequestAutoMerge(
    { input: i }: Input<{ pullRequestId: string }>,
    ctx: GqlCtx,
  ) {
    const s = conversationOf(ctx, i.pullRequestId, ["PullRequest"]);
    await ctx.dispatch
      .ok(s.scope, "DELETE", `/pulls/${s.number}/auto-merge`)
      .catch(mutationFail("disable auto-merge"));
    return { clientMutationId: i.clientMutationId ?? null, pullRequest: s };
  },
};

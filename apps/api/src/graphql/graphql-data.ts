// /api/graphql's only way to data (graphql-ops.ts): the repositories a request names, opened once,
// and one typed read or write per source (graphql-sources.ts), each a fixed number of subrequests.
// Every call goes to a Domain on the caller's seal, which decides what the caller may read or do;
// nothing here decides access. Reads are memoized per request (a source runs at most once for the
// same arguments), writes always run, and the plan (graphql-plan.ts) bounds how many distinct
// calls a query can make before any of them runs.
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  reposNamesIdsAndLogins,
  type DirectoryRepo,
} from "@githost/directory/read";
import type { Account } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import type * as Ci from "@githost/repo/ci";
import * as CiClient from "@githost/repo/ci-client";
import type * as Issues from "@githost/repo/issues";
import * as IssuesClient from "@githost/repo/issues-client";
import * as MergeClient from "@githost/repo/merge-client";
import type * as MergeQueue from "@githost/repo/merge-queue";
import * as MergeQueueClient from "@githost/repo/merge-queue-client";
import type * as Pulls from "@githost/repo/pulls";
import * as PullsClient from "@githost/repo/pulls-client";
import type * as Repo from "@githost/repo/repo";
import {
  readable as readReadable,
  reviews as readReviews,
  type ReadableAnswer,
} from "@githost/repo/reads";
import * as RestCollaborators from "@githost/rest/collaborators";
import * as RestCommits from "@githost/rest/commits";
import type { Deps } from "@githost/rest/deps";
import {
  mentionsOf,
  namesOf,
  type MentionsIn,
  type Names,
} from "@githost/rest/names";
import * as RestPulls from "@githost/rest/pulls";
import * as RestRepos from "@githost/rest/repos";
import { narrowOf } from "@githost/rest/search";
import type { IssueQuery } from "@githost/rest/search-query";
import type * as Releases from "@githost/repo/releases";
import * as ReleasesClient from "@githost/repo/releases-client";
import {
  listRepos as listTenantRepos,
  type Directory,
} from "@githost/repo/tenant";

/** A repository the request reads: its directory row and the Repo's answer on the caller's seal. */
interface GraphqlRepo {
  readonly dir: DirectoryRepo;
  readonly view: Repo.View;
}

/** The order a page of labels is read in (GraphQL's LabelOrder). */
interface GraphqlLabelOrder {
  readonly sort: "name" | "created";
  readonly direction: "asc" | "desc";
}

/** A repository a request names: by `owner/name` (an argument, a `repo:` qualifier) or by id (a node id). */
type GraphqlRepoAsk =
  | { readonly kind: "name"; readonly owner: string; readonly name: string }
  | { readonly kind: "id"; readonly id: number };

/** The repositories a request named, opened: a name or id the caller can't read is absent. */
interface GraphqlScopes {
  readonly byName: ReadonlyMap<string, GraphqlRepo>;
  readonly byId: ReadonlyMap<number, GraphqlRepo>;
}

/** One `search` in a request: what it asks, and which of its repository's lists its results are in. */
interface GraphqlSearchAsk {
  readonly query: string;
  readonly q: IssueQuery;
  readonly owner: string;
  readonly name: string;
  readonly first: number;
  readonly after: string | null;
  readonly pulls: boolean;
  readonly issues: boolean;
}

/** What makes two searches one read: the same question, from the same place. */
const searchKey = (
  s: Pick<GraphqlSearchAsk, "query" | "first" | "after">,
): string => JSON.stringify([s.query, s.first, s.after]);

/** An issue or a pull request a search found, as its repository's lists give it. */
type GraphqlFound =
  | { readonly kind: "pull"; readonly pull: Pulls.Listed }
  | { readonly kind: "issue"; readonly issue: Issues.Val };

/** One search's page, newest update first. */
interface GraphqlSearchPage {
  readonly items: readonly GraphqlFound[];
  readonly next: string | null;
  /** The matches, counted on the first page (and carried in its cursors). */
  readonly total: number;
}

/** The request's searches, and the names all their results need. */
interface GraphqlSearches {
  readonly pages: ReadonlyMap<string, GraphqlSearchPage>;
  readonly names: Names;
}

/** A read's value and the names its ids resolve to (one directory batch with it). */
interface Named<T> {
  readonly value: T;
  readonly names: Names;
}

/** Why a field failed, in GitHub's GraphQL error types. */
type GqlFailType = "NOT_FOUND" | "FORBIDDEN" | "UNPROCESSABLE" | "INTERNAL";

/** Thrown into a resolver when a Domain refuses or fails: GraphQL errors carry `type`. */
class GqlFail extends Error {
  readonly type: GqlFailType;
  constructor(type: GqlFailType, message: string) {
    super(message);
    this.name = "GqlFail";
    this.type = type;
  }
}

/** A Domain's refusal as a GraphQL failure; anything but an HttpError is rethrown. */
function failOf(error: unknown): GqlFail {
  if (error instanceof GqlFail) return error;
  if (!(error instanceof HttpError)) throw error;
  const or = (fallback: string): string =>
    error.message === "" ? fallback : error.message;
  if (error.status === 404 || error.status === 401)
    return new GqlFail("NOT_FOUND", or("Not Found"));
  if (error.status === 403) return new GqlFail("FORBIDDEN", or("Forbidden"));
  if (error.status >= 400 && error.status < 500)
    return new GqlFail("UNPROCESSABLE", or("Unprocessable"));
  return new GqlFail(
    "INTERNAL",
    or("Something went wrong while executing your query."),
  );
}

/** `p`, its HttpError turned into a GqlFail. */
async function failing<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (error) {
    throw failOf(error);
  }
}

/** A name's map key: GitHub's names match without regard to case. */
const nameKey = (owner: string, name: string): string =>
  (owner + "/" + name).toLowerCase();

/** The ids an actor names: the account, and an agent's owner. */
const actorIds = (a: Repo.Actor | null): number[] =>
  a === null
    ? []
    : a.ownerId === null
      ? [a.accountId]
      : [a.accountId, a.ownerId];

/** The ids an issue (or a pull's issue part) names. */
const issueIds = (i: Issues.Val): number[] => [
  ...actorIds(i.author),
  ...actorIds(i.closedBy),
  ...i.assignees,
  ...(i.milestone === null ? [] : actorIds(i.milestone.creator)),
];

/** The ids a pull names: its issue part, who merged it, its reviewers, its auto-merge's enabler. */
const pullIds = (p: Pulls.Stored): number[] => [
  ...issueIds(p.issue),
  ...actorIds(p.merged?.by ?? null),
  ...p.requestedReviewers,
];

/** The ids a listed pull names: its own, and its status's auto-merge and reviewers. */
const listedIds = (p: Pulls.Listed): number[] => [
  ...pullIds(p),
  ...actorIds(p.status?.autoMerge?.enabledBy ?? null),
  ...(p.status?.verdicts.items ?? []).flatMap((v) => [
    ...actorIds(v.author),
    ...v.delegatedBy,
  ]),
];

/** The repository a pull's head is in, when it's another (a fork's). */
const forkIdsOf = (repoId: number, p: Pulls.Stored): number[] =>
  p.head.repoId === repoId ? [] : [p.head.repoId];

/**
 * A search's `after`: the reviews read's own cursor, with the total its first page counted (only a
 * first page counts). One that isn't ours is refused.
 */
function searchCursor(after: string | null): {
  readonly from: string | null;
  readonly total: number | undefined;
} {
  if (after === null) return { from: null, total: undefined };
  const m = /^S(\d+):(.+)$/.exec(after);
  if (m === null)
    throw new GqlFail(
      "UNPROCESSABLE",
      "`" + after + "` isn't a search's cursor.",
    );
  return { from: m[2] ?? null, total: Number(m[1]) };
}

/** At most this many repositories open per request (graphql-plan.ts MAX_REPOS keeps it so). */
const MAX_OPEN = 100;

/** One source's reads in a request, by their arguments' key: each runs once. */
class Memo<T> {
  private readonly reads = new Map<string, Promise<T>>();
  once(key: string, read: () => Promise<T>): Promise<T> {
    const had = this.reads.get(key);
    if (had !== undefined) return had;
    const p = failing(read());
    this.reads.set(key, p);
    return p;
  }
}

/** The request's data: its Deps on the caller's seal, the repositories opened once, reads memoized. */
class GraphqlData {
  private readonly issueReads = new Memo<Named<Issues.Val>>();
  private readonly issueLists = new Memo<Named<Issues.List<Issues.Val>>>();
  private readonly pullLists = new Memo<Named<Issues.List<Pulls.Listed>>>();
  private readonly commentPages = new Memo<
    Named<Repo.Page<Issues.CommentVal>>
  >();
  private readonly families = new Memo<Issues.Family>();
  private readonly commentTails = new Memo<
    Named<readonly Issues.CommentVal[]>
  >();
  private readonly pullViews = new Memo<Named<Pulls.View>>();
  private readonly reviewPages = new Memo<Named<Repo.Page<Pulls.ReviewVal>>>();
  private readonly rollups = new Memo<Ci.Rollup>();
  private readonly searchReads = new Memo<GraphqlSearches>();
  /** The accounts the searches name, by lower-cased login, from the batch that opened the repositories. */
  private searched: ReadonlyMap<string, number> = new Map();
  private readonly queues = new Memo<Named<MergeQueue.QueueVal>>();
  private readonly logins = new Memo<ReadonlyMap<string, number>>();
  private readonly forkViews = new Memo<Repo.View | null>();
  private readonly others = new Memo<GraphqlOtherRepo | null>();
  private readonly labelPages = new Memo<Repo.Page<Issues.LabelVal>>();
  private readonly assignablePages = new Memo<Repo.Page<Account>>();
  private readonly labelPicks = new Memo<Issues.Picker<Issues.LabelVal>>();
  private readonly milestonePages = new Memo<Repo.Page<Issues.MilestoneVal>>();
  private readonly totals = new Memo<number>();
  private readonly filePages = new Memo<
    Awaited<ReturnType<typeof RestCommits.listPullFiles>>
  >();
  private readonly commitLists = new Memo<GraphqlPullCommits>();
  private readonly releasePages = new Memo<Releases.List>();
  private readonly releaseReads = new Memo<Releases.Val | null>();
  private readonly ownerRepoPages = new Memo<Directory.ListReposAnswer>();
  readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  /**
   * The repositories asked, opened: one directory batch for every name and id (1), then each found
   * repository's Repo `GET /` on the caller's seal (1 each), in parallel. A repository the Repo
   * refuses (not found: it doesn't exist for the caller) is left out, so it answers NOT_FOUND as one
   * that doesn't exist. `logins`, the searches', resolve in the same batch. 0 calls when no
   * repository is asked (a search always names one).
   */
  async open(
    asked: readonly GraphqlRepoAsk[],
    logins: readonly string[],
  ): Promise<GraphqlScopes> {
    const names = asked.flatMap((a) => (a.kind === "name" ? [a] : []));
    const ids = asked.flatMap((a) => (a.kind === "id" ? [a.id] : []));
    if (names.length + ids.length === 0)
      return { byName: new Map(), byId: new Map() };
    if (names.length + ids.length > MAX_OPEN)
      throw new Error("graphql: the plan let through too many repositories");
    const found = await reposNamesIdsAndLogins(
      this.deps.directory,
      names,
      ids,
      logins,
    );
    this.searched = found.logins;
    const rows = new Map<number, DirectoryRepo>();
    for (const d of found.byName) if (d !== undefined) rows.set(d.id, d);
    for (const d of found.byId.values()) rows.set(d.id, d);
    const opened = new Map<number, GraphqlRepo>();
    await Promise.all(
      [...rows.values()].map(async (dir) => {
        try {
          opened.set(dir.id, {
            dir,
            view: await this.deps.repo.get({ repoId: dir.id }),
          });
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return;
          throw failOf(error);
        }
      }),
    );
    const byName = new Map<string, GraphqlRepo>();
    names.forEach((n, i) => {
      const d = found.byName[i];
      const r = d === undefined ? undefined : opened.get(d.id);
      if (r !== undefined) byName.set(nameKey(n.owner, n.name), r);
    });
    const byId = new Map<number, GraphqlRepo>();
    for (const r of opened.values()) byId.set(r.dir.id, r);
    return { byName, byId };
  }

  /** The names `accountIds` and `repoIds` resolve to: one directory batch, 0 calls for none. */
  private async named<T>(
    value: T,
    repoIds: readonly number[],
    accountIds: readonly number[],
  ): Promise<Named<T>> {
    return { value, names: await namesOf(this.deps, repoIds, accountIds) };
  }

  // ---- reads ----

  /**
   * A fork head's repository as the caller sees it: its Repo `GET /` on the caller's seal (the
   * `forkRepo` source, 1). null when the Repo refuses it (not found: the caller can't see it).
   */
  forkView(repoId: number): Promise<Repo.View | null> {
    return this.forkViews.once("fork " + String(repoId), async () => {
      try {
        return await this.deps.repo.get({ repoId });
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    });
  }

  /**
   * A repository not opened for the request (a fork's parent), as the caller reads it: its Tenant
   * entry from repo's merged `readable` on the caller's seal (1), and its owner from the
   * directory's names (1), in parallel (the `repoParent` source, 2). null when the caller can't
   * read it or the directory no longer names it.
   */
  otherRepo(repoId: number): Promise<GraphqlOtherRepo | null> {
    return this.others.once("other " + String(repoId), async () => {
      const [found, names] = await Promise.all([
        readReadable(this.deps.reads, { names: [], ids: [repoId] }),
        namesOf(this.deps, [repoId], []),
      ]);
      const entry = found.found.find((f) => f.repo.repoId === repoId)?.repo;
      const dir = names.repos.get(repoId);
      return entry === undefined || dir === undefined ? null : { entry, dir };
    });
  }

  /**
   * The account ids `logins` name, by lower-cased login: people and organizations, and owned
   * agents by their `owner/name`. One directory batch (part of `issueList` and
   * `replaceActorsForAssignable`).
   */
  accounts(logins: readonly string[]): Promise<ReadonlyMap<string, number>> {
    return this.logins.once("logins " + JSON.stringify(logins), async () => {
      const [people, owned] = await batch(this.deps.directory, [
        accountsByLoginsQuery(logins),
        agentsByLoginsQuery(logins),
      ] as const);
      return new Map([
        ...owned.map((x): [string, number] => [x.asked, x.id]),
        ...people.map((x): [string, number] => [x.asked, x.id]),
      ]);
    });
  }

  /** `issue` source: the Repo's GET /issues/:n (1) and its names (1). */
  issue(r: GraphqlRepo, number: number): Promise<Named<Issues.Val>> {
    return this.issueReads.once(
      "issue " + r.dir.id + " " + number,
      async () => {
        const v = await IssuesClient.get(this.deps.collab, r.dir.id, number);
        return await this.named(v, [], issueIds(v));
      },
    );
  }

  /**
   * `labelList` source, its page: the repository's labels by name or by when each was made, from
   * `page.cursor` (1).
   */
  labels(
    r: GraphqlRepo,
    page: Repo.PageParams,
    order: GraphqlLabelOrder,
  ): Promise<Repo.Page<Issues.LabelVal>> {
    return this.labelPages.once(
      "labels " + r.dir.id + " " + JSON.stringify([page, order]),
      async () =>
        await IssuesClient.listLabels(this.deps.collab, r.dir.id, page, order),
    );
  }

  /**
   * `assignableUsers` source: a page of the repository's people with triage or more, by login, as
   * REST's GET /assignees lists them (rest listCollaborators, 3). The page may be short, even
   * empty, with `next` to follow: the Tenant reads a window of logins at a time.
   */
  assignable(
    r: GraphqlRepo,
    after: string | null,
    limit: number,
  ): Promise<Repo.Page<Account>> {
    return this.assignablePages.once(
      "assignable " + r.dir.id + " " + JSON.stringify([after, limit]),
      async () => {
        const page = await RestCollaborators.listCollaborators(
          this.deps,
          r.dir.owner,
          r.dir.name,
          {
            ...(after === null ? {} : { cursor: after }),
            limit,
            affiliation: "all",
          },
        );
        return {
          items: page.items
            .filter((c) => c.permissions.triage)
            .map((c): Account => ({ id: c.id, login: c.login, type: c.type })),
          next: page.next,
        };
      },
    );
  }

  /**
   * `ownerRepos` source: a page of the repositories `ownerId` owns that the caller reaches, from its
   * Tenant (an organization's, or a person's), with the owner's count (1).
   */
  ownerRepos(
    ownerId: number,
    q: Omit<Directory.ListReposQuery, "ownerId">,
  ): Promise<Directory.ListReposAnswer> {
    return this.ownerRepoPages.once(
      "repos " + String(ownerId) + " " + JSON.stringify(q),
      async () =>
        await listTenantRepos(
          this.deps.tenant,
          { tenantId: ownerId },
          { ...q, ownerId },
        ),
    );
  }

  /** `pullFiles` source: a page of 100 of a pull request's files, by number from 1 (1). */
  pullFiles(r: GraphqlRepo, number: number, page: number) {
    return this.filePages.once(
      "files " + r.dir.id + " " + number + " " + page,
      async () =>
        await RestCommits.listPullFiles(
          this.deps,
          r.dir.owner,
          r.dir.name,
          number,
          { page, perPage: 100 },
        ),
    );
  }

  /**
   * `pullCommits` source: a pull request's commits, oldest first, every one its Commits tab lists
   * (at most RestCommits.PULL_COMMITS_MAX) in one page, with their authors' accounts (4).
   */
  pullCommits(r: GraphqlRepo, number: number): Promise<GraphqlPullCommits> {
    return this.commitLists.once(
      "commits " + r.dir.id + " " + number,
      async () =>
        await RestCommits.listPullCommits(
          this.deps,
          r.dir.owner,
          r.dir.name,
          number,
          { page: 1, perPage: RestCommits.PULL_COMMITS_MAX },
        ),
    );
  }

  /** `releaseList` source: a page of releases, newest first, before `before`'s id (1). */
  releases(r: GraphqlRepo, q: Releases.ListQuery): Promise<Releases.List> {
    return this.releasePages.once(
      "releases " + r.dir.id + " " + JSON.stringify(q),
      async () =>
        await ReleasesClient.listReleases(this.deps.collab, r.dir.id, q),
    );
  }

  /** `release` source: a release by its tag, or the latest; null for none (1). */
  release(r: GraphqlRepo, which: Releases.Which): Promise<Releases.Val | null> {
    return this.releaseReads.once(
      "release " + r.dir.id + " " + JSON.stringify(which),
      async () => {
        try {
          return await ReleasesClient.getRelease(
            this.deps.collab,
            r.dir.id,
            which,
          );
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return null;
          throw error;
        }
      },
    );
  }

  /** `labelList` source, searched: the first `limit` labels whose name holds `q`, by name, and how many do (1). */
  labelSearch(
    r: GraphqlRepo,
    q: string,
    limit: number,
  ): Promise<Issues.Picker<Issues.LabelVal>> {
    return this.labelPicks.once(
      "labels " + r.dir.id + " " + JSON.stringify([q, limit]),
      async () =>
        await IssuesClient.pickLabels(this.deps.collab, r.dir.id, q, limit),
    );
  }

  /** `labelList` source, its total: the label picker's count (1). */
  labelTotal(r: GraphqlRepo): Promise<number> {
    return this.totals.once(
      "labels " + r.dir.id,
      async () =>
        (await IssuesClient.pickLabels(this.deps.collab, r.dir.id, "", 1))
          .total,
    );
  }

  /** `milestoneList` source, its page: milestones in `state`, from `page.cursor` (1). */
  milestones(
    r: GraphqlRepo,
    state: Issues.State | "all",
    page: Repo.PageParams,
  ): Promise<Repo.Page<Issues.MilestoneVal>> {
    return this.milestonePages.once(
      "milestones " + r.dir.id + " " + state + " " + JSON.stringify(page),
      async () =>
        await IssuesClient.listMilestones(
          this.deps.collab,
          r.dir.id,
          state,
          page,
        ),
    );
  }

  /** `milestoneList` source, its total: the milestone picker's count in `state` (1). */
  milestoneTotal(r: GraphqlRepo, state: Issues.State | "all"): Promise<number> {
    return this.totals.once(
      "milestones " + r.dir.id + " " + state,
      async () =>
        (
          await IssuesClient.pickMilestones(
            this.deps.collab,
            r.dir.id,
            "",
            1,
            state,
          )
        ).total,
    );
  }

  /** `issueList` source: a page of issues (1) and its names (1). */
  issues(
    r: GraphqlRepo,
    q: Issues.Query,
  ): Promise<Named<Issues.List<Issues.Val>>> {
    return this.issueLists.once(
      "issues " + r.dir.id + " " + JSON.stringify(q),
      async () => {
        const list = await IssuesClient.list(this.deps.collab, r.dir.id, q);
        return await this.named(list, [], list.items.flatMap(issueIds));
      },
    );
  }

  /** `pullList` source: a page of pull requests (1) and its names and head forks (1). */
  pulls(
    r: GraphqlRepo,
    q: Pulls.Query,
  ): Promise<Named<Issues.List<Pulls.Listed>>> {
    return this.pullLists.once(
      "pulls " + r.dir.id + " " + JSON.stringify(q),
      async () => {
        const list = await PullsClient.list(this.deps.collab, r.dir.id, q);
        return await this.named(
          list,
          list.items.flatMap((p) => forkIdsOf(r.dir.id, p)),
          list.items.flatMap(listedIds),
        );
      },
    );
  }

  /** `issueFamily` source: an issue's parent, sub-issues and dependencies as links show them (1); they name nobody. */
  family(r: GraphqlRepo, number: number): Promise<Issues.Family> {
    return this.families.once(
      "family " + r.dir.id + " " + number,
      async () =>
        await IssuesClient.getFamily(this.deps.collab, r.dir.id, number),
    );
  }

  /**
   * `changeBlockedBy`: the Repo's POST or DELETE …/dependencies/blocked_by (1) and its names (1). A
   * blocker in another repository is written at both ends (the Repo's issues-deps-away.ts): the
   * blocker's end (1), then the blocked end (1), the first undone if the second refuses (1); removing
   * it is the blocked end alone, which tells the other.
   */
  async changeBlockedBy(
    r: GraphqlRepo,
    number: number,
    by: { readonly scope: GraphqlRepo; readonly number: number },
    how: "add" | "remove",
  ): Promise<Named<Issues.Val>> {
    const { collab } = this.deps;
    const blocker = { repoId: by.scope.dir.id, number: by.number };
    const write = (): Promise<Issues.Val> =>
      by.scope.dir.id === r.dir.id
        ? (how === "add"
            ? IssuesClient.addBlockedBy
            : IssuesClient.removeBlockedBy)(collab, r.dir.id, number, by.number)
        : how === "add"
          ? IssuesClient.addBlockedByElsewhere(
              collab,
              { repoId: r.dir.id, number },
              blocker,
              by.scope.dir.ownerId !== r.dir.ownerId,
            )
          : IssuesClient.dropDependencyElsewhere(
              collab,
              r.dir.id,
              number,
              "blocked_by",
              blocker,
            );
    const v = await failing(write());
    return await failing(this.named(v, [], issueIds(v)));
  }

  /**
   * `changeSubIssues`: one write on the parent (1), which answers it, and its names (1). A sub-issue in
   * another repository (`elsewhere`) is written at both ends (the Repo's issues-subs.ts): its own end
   * takes the parent (1), then the parent's end adds it (1), and the first is undone if the second
   * refuses (1); removing it is the parent's end alone, which tells the other.
   */
  async changeSubIssues(
    r: GraphqlRepo,
    parent: number,
    change:
      | { readonly how: "add"; readonly add: Issues.SubIssueAdd }
      | {
          readonly how: "add-elsewhere";
          readonly sub: GraphqlRepo;
          readonly number: number;
          readonly replaceParent: boolean;
        }
      | { readonly how: "remove"; readonly subIssue: number }
      | { readonly how: "remove-elsewhere"; readonly sub: Issues.Elsewhere }
      | { readonly how: "move"; readonly move: Issues.SubIssueMove },
  ): Promise<Named<Issues.Val>> {
    const { collab } = this.deps;
    const id = r.dir.id;
    const write = async (): Promise<Issues.Val> => {
      switch (change.how) {
        case "add":
          return IssuesClient.addSubIssue(collab, id, parent, change.add);
        case "remove":
          return IssuesClient.removeSubIssue(
            collab,
            id,
            parent,
            change.subIssue,
          );
        case "remove-elsewhere":
          return IssuesClient.removeSubIssueElsewhere(
            collab,
            id,
            parent,
            change.sub,
          );
        case "move":
          return IssuesClient.moveSubIssue(collab, id, parent, change.move);
        case "add-elsewhere": {
          const at = { repoId: id, number: parent };
          const { below } = await IssuesClient.takeParentElsewhere(
            collab,
            change.sub.dir.id,
            change.number,
            { parent: at, replaceParent: change.replaceParent },
          );
          try {
            return await IssuesClient.addSubIssueElsewhere(collab, id, parent, {
              sub: { repoId: change.sub.dir.id, number: change.number },
              below,
            });
          } catch (error) {
            await IssuesClient.dropParentElsewhere(
              collab,
              change.sub.dir.id,
              change.number,
              at,
            ).catch(() => undefined);
            throw error;
          }
        }
      }
    };
    const v = await failing(write());
    return await failing(this.named(v, [], issueIds(v)));
  }

  /** `comments` source: a page of a conversation's comments, oldest first (1), and its names (1). */
  comments(
    r: GraphqlRepo,
    number: number,
    page: Repo.PageParams,
  ): Promise<Named<Repo.Page<Issues.CommentVal>>> {
    return this.commentPages.once(
      "comments " + r.dir.id + " " + number + " " + JSON.stringify(page),
      async () => {
        const p = await IssuesClient.listComments(
          this.deps.collab,
          r.dir.id,
          number,
          page,
        );
        return await this.named(
          p,
          [],
          p.items.flatMap((c) => actorIds(c.author)),
        );
      },
    );
  }

  /** `commentsLast` source: a conversation's last `last` comments, oldest first (1), and names (1). */
  lastComments(
    r: GraphqlRepo,
    number: number,
    last: number,
  ): Promise<Named<readonly Issues.CommentVal[]>> {
    return this.commentTails.once(
      "last-comments " + r.dir.id + " " + number + " " + last,
      async () => {
        const { items } = await IssuesClient.listLastComments(
          this.deps.collab,
          r.dir.id,
          number,
          last,
        );
        return await this.named(
          items,
          [],
          items.flatMap((c) => actorIds(c.author)),
        );
      },
    );
  }

  /**
   * `pull` source: the Repo's GET /pulls/:n/view (1), the pull with its first reviews and comments,
   * its last comments, its head's checks rolled up (from `checksCursor`) and its base's required
   * contexts; and its names and head fork (1).
   */
  pullView(
    r: GraphqlRepo,
    number: number,
    checksCursor: string | null,
  ): Promise<Named<Pulls.View>> {
    return this.pullViews.once(
      "pull " + r.dir.id + " " + number + " " + (checksCursor ?? ""),
      async () => {
        const v = await PullsClient.view(
          this.deps.collab,
          r.dir.id,
          number,
          checksCursor,
        );
        return await this.named(v, forkIdsOf(r.dir.id, v.pull), [
          ...pullIds(v.pull),
          ...actorIds(v.pull.autoMerge?.enabledBy ?? null),
          ...v.reviews.items.flatMap((x) => [
            ...actorIds(x.author),
            ...x.delegatedBy,
          ]),
          ...v.comments.items.flatMap((c) => actorIds(c.author)),
          ...v.commentsLast.flatMap((c) => actorIds(c.author)),
        ]);
      },
    );
  }

  /** `reviewsPage` source: a page of a pull's submitted reviews (1) and its names (1). */
  reviews(
    r: GraphqlRepo,
    number: number,
    page: Repo.PageParams,
  ): Promise<Named<Repo.Page<Pulls.ReviewVal>>> {
    return this.reviewPages.once(
      "reviews " + r.dir.id + " " + number + " " + JSON.stringify(page),
      async () => {
        const p = await PullsClient.listReviews(
          this.deps.collab,
          r.dir.id,
          number,
          page,
        );
        return await this.named(
          p,
          [],
          p.items.flatMap((x) => [...actorIds(x.author), ...x.delegatedBy]),
        );
      },
    );
  }

  /** `checks` source: a commit's checks rolled up, a page of contexts from `cursor` (1). */
  rollup(
    r: GraphqlRepo,
    oid: string,
    cursor: string | null,
  ): Promise<Ci.Rollup> {
    return this.rollups.once(
      "rollup " + r.dir.id + " " + oid + " " + (cursor ?? ""),
      async () =>
        await CiClient.rollup(this.deps.collab, r.dir.id, oid, {
          cursor: cursor ?? undefined,
          limit: 100,
        }),
    );
  }

  /**
   * The request's searches, run together on the first one asked: each is one read of repo's merged
   * reviews (`search`), then each repository's pulls and issues they found are one read each by number
   * (`searchPulls`, with each pull's status when `status`; `searchIssues`), and one names batch
   * (`searchNames`). A login nobody has matches nothing; a repository the caller can't read has nothing.
   */
  searches(
    asks: readonly GraphqlSearchAsk[],
    scopes: GraphqlScopes,
    status: boolean,
  ): Promise<GraphqlSearches> {
    return this.searchReads.once("searches", async () => {
      const read = await Promise.all(
        asks.map(async (ask) => await this.searchOne(ask, scopes)),
      );
      const byRepo = new Map<
        GraphqlRepo,
        { readonly pulls: Set<number>; readonly issues: Set<number> }
      >();
      for (const r of read) {
        if (r.repo === undefined) continue;
        const of = byRepo.get(r.repo) ?? {
          pulls: new Set<number>(),
          issues: new Set<number>(),
        };
        byRepo.set(r.repo, of);
        for (const e of r.entries)
          (e.kind === "pull" ? of.pulls : of.issues).add(e.number);
      }
      const found = new Map<string, GraphqlFound>();
      const key = (repoId: number, number: number): string =>
        String(repoId) + "#" + String(number);
      const forks: number[] = [];
      const people: number[] = [];
      await Promise.all(
        [...byRepo].flatMap(([repo, of]) => [
          (async () => {
            if (of.pulls.size === 0) return;
            const list = await PullsClient.list(this.deps.collab, repo.dir.id, {
              numbers: [...of.pulls],
              state: "all",
              status,
              limit: of.pulls.size,
            });
            for (const pull of list.items) {
              found.set(key(repo.dir.id, pull.issue.number), {
                kind: "pull",
                pull,
              });
              forks.push(...forkIdsOf(repo.dir.id, pull));
              people.push(...listedIds(pull));
            }
          })(),
          (async () => {
            if (of.issues.size === 0) return;
            const list = await IssuesClient.list(
              this.deps.collab,
              repo.dir.id,
              { numbers: [...of.issues], state: "all", limit: of.issues.size },
            );
            for (const issue of list.items) {
              found.set(key(repo.dir.id, issue.number), {
                kind: "issue",
                issue,
              });
              people.push(...issueIds(issue));
            }
          })(),
        ]),
      );
      return {
        names: await namesOf(this.deps, forks, people),
        pages: new Map(
          read.map((r) => [
            searchKey(r.ask),
            {
              items: r.entries.flatMap((e) => {
                const at = found.get(key(r.repo?.dir.id ?? 0, e.number));
                return at === undefined ? [] : [at];
              }),
              next: r.next,
              total: r.total,
            },
          ]),
        ),
      };
    });
  }

  /** One search's read: what it found, by number, and how many match. */
  private async searchOne(
    ask: GraphqlSearchAsk,
    scopes: GraphqlScopes,
  ): Promise<{
    readonly ask: GraphqlSearchAsk;
    readonly repo: GraphqlRepo | undefined;
    readonly entries: readonly {
      readonly kind: "issue" | "pull";
      readonly number: number;
    }[];
    readonly next: string | null;
    readonly total: number;
  }> {
    const none = { ask, repo: undefined, entries: [], next: null, total: 0 };
    const repo = scopes.byName.get(nameKey(ask.owner, ask.name));
    const narrow = narrowOf(
      ask.q,
      this.deps.viewer?.accountId,
      (login) => this.searched.get(login.toLowerCase()) ?? null,
    );
    if (repo === undefined || narrow === undefined) return none;
    const at = searchCursor(ask.after);
    const got = await readReviews(this.deps.reads, {
      filter: ask.q.filter,
      state: ask.q.state,
      kind: ask.pulls && ask.issues ? null : ask.pulls ? "pull" : "issue",
      q: ask.q.words,
      repoId: repo.dir.id,
      narrow,
      cursor: at.from,
      limit: Math.max(1, ask.first),
    });
    // Finding nothing for want of a permission isn't taken for "none".
    if ((got.withheld ?? []).length > 0)
      throw new GqlFail("FORBIDDEN", "Resource not accessible by integration");
    return {
      ask,
      repo,
      entries: got.reviews.slice(0, ask.first),
      next: got.cursor,
      total: at.total ?? got.total?.count ?? got.reviews.length,
    };
  }

  /** `mergeQueue` source: a base's merge queue (1) and its names (1). */
  mergeQueue(
    r: GraphqlRepo,
    branch: string,
  ): Promise<Named<MergeQueue.QueueVal>> {
    return this.queues.once("queue " + r.dir.id + " " + branch, async () => {
      const q = await MergeQueueClient.readQueue(
        this.deps.collab,
        r.dir.id,
        branch,
      );
      return await this.named(
        q,
        [],
        q.entries.flatMap((e) => [
          ...actorIds(e.enqueuer),
          ...actorIds(e.author),
        ]),
      );
    });
  }

  // ---- writes: each runs every time it's asked ----

  /**
   * Who a write's texts @mention, as ids, resolved as REST does: the Repo tells only the ids it's
   * given. 1, or none when they name no one.
   */
  private mentioned(
    r: GraphqlRepo,
    texts: readonly (string | undefined)[],
  ): Promise<MentionsIn> {
    return failing(mentionsOf(this.deps, r.dir.owner, r.dir.name, texts));
  }

  /** `createIssue`: its @mentions (1), the Repo's POST /issues (1) and its names (1). */
  async createIssue(
    r: GraphqlRepo,
    create: Issues.Create,
  ): Promise<Named<Issues.Val>> {
    const mentionsIn = await this.mentioned(r, [create.body]);
    const v = await failing(
      IssuesClient.open(this.deps.collab, r.dir.id, {
        ...create,
        ...mentionsIn(create.body),
      }),
    );
    return await failing(this.named(v, [], issueIds(v)));
  }

  /** `addComment`: its @mentions (1), the Repo's POST /issues/:n/comments (1) and its names (1). */
  async addComment(
    r: GraphqlRepo,
    number: number,
    body: string,
  ): Promise<Named<Issues.CommentVal>> {
    const mentionsIn = await this.mentioned(r, [body]);
    const c = await failing(
      IssuesClient.commentOn(this.deps.collab, r.dir.id, number, {
        body,
        ...mentionsIn(body),
      }),
    );
    return await failing(this.named(c, [], actorIds(c.author)));
  }

  /**
   * `closeIssue`, `reopenIssue`, `updateIssue`: a new body's @mentions (1), the Repo's PATCH
   * /issues/:n (1) and its names (1).
   */
  async editIssue(
    r: GraphqlRepo,
    number: number,
    patch: Issues.Patch,
  ): Promise<Named<Issues.Val>> {
    const mentionsIn = await this.mentioned(r, [patch.body]);
    const v = await failing(
      IssuesClient.edit(this.deps.collab, r.dir.id, number, {
        ...patch,
        ...mentionsIn(patch.body),
      }),
    );
    return await failing(this.named(v, [], issueIds(v)));
  }

  /** `lockLockable` and `unlockLockable`: the Repo's PUT or DELETE /issues/:n/lock (1), then the issue (1) and its names (1). */
  async lock(
    r: GraphqlRepo,
    number: number,
    lock: Issues.Lock,
  ): Promise<Named<Issues.Val>> {
    const { collab } = this.deps;
    await failing(IssuesClient.lock(collab, r.dir.id, number, lock));
    const v = await failing(IssuesClient.get(collab, r.dir.id, number));
    return await failing(this.named(v, [], issueIds(v)));
  }

  /** `addLabelsToLabelable`: the Repo's POST /issues/:n/labels (1) and its names (1). */
  async addLabels(
    r: GraphqlRepo,
    number: number,
    labels: readonly string[],
  ): Promise<Named<Issues.Val>> {
    const v = await failing(
      IssuesClient.label(this.deps.collab, r.dir.id, number, labels, "add"),
    );
    return await failing(this.named(v, [], issueIds(v)));
  }

  /** `updateIssueComment`: its @mentions (1), the Repo's PATCH /issues/comments/:id (1) and its names (1). */
  async editComment(
    r: GraphqlRepo,
    commentId: number,
    body: string,
  ): Promise<Named<Issues.CommentVal>> {
    const mentionsIn = await this.mentioned(r, [body]);
    const c = await failing(
      IssuesClient.editComment(this.deps.collab, r.dir.id, commentId, {
        body,
        ...mentionsIn(body),
      }),
    );
    return await failing(this.named(c, [], actorIds(c.author)));
  }

  /** `deleteIssueComment`: the Repo's DELETE /issues/comments/:id (1). */
  async deleteComment(r: GraphqlRepo, commentId: number): Promise<void> {
    await failing(
      IssuesClient.deleteComment(this.deps.collab, r.dir.id, commentId),
    );
  }

  /** `closePullRequest`: the Repo's PATCH /pulls/:n (1) and its names and head fork (1). */
  async editPull(
    r: GraphqlRepo,
    number: number,
    patch: Pulls.Patch,
  ): Promise<Named<Pulls.Stored>> {
    const p = await failing(
      PullsClient.edit(this.deps.collab, r.dir.id, number, patch),
    );
    return await failing(this.named(p, forkIdsOf(r.dir.id, p), pullIds(p)));
  }

  /**
   * `updatePullRequest`: each part only when its fields are given, then one names batch (at most
   * 4). A new body's @mentions are read before any write; then the base, state and
   * maintainerCanModify are the pulls PATCH, so a base it refuses leaves nothing written; the issue
   * part (title, body, labels, assignees, milestone) the issues PATCH. With nothing to write, the
   * pull as read.
   */
  async updatePull(
    r: GraphqlRepo,
    number: number,
    u: {
      readonly base: string | undefined;
      readonly issue: Issues.Patch | undefined;
      readonly pull: Pulls.Patch | undefined;
    },
  ): Promise<Named<Pulls.Stored> | Named<Issues.Val>> {
    const { collab } = this.deps;
    const base =
      u.base === undefined
        ? {}
        : {
            base: {
              ref: u.base.replace(/^refs\/heads\//, ""),
              repoId: r.dir.id,
            },
          };
    const patch: Pulls.Patch = { ...u.pull, ...base };
    const mentionsIn = await this.mentioned(r, [u.issue?.body]);
    const stored =
      Object.keys(patch).length > 0
        ? await failing(PullsClient.edit(collab, r.dir.id, number, patch))
        : u.issue === undefined
          ? await failing(PullsClient.get(collab, r.dir.id, number))
          : undefined;
    const issue =
      u.issue === undefined
        ? undefined
        : await failing(
            IssuesClient.edit(collab, r.dir.id, number, {
              ...u.issue,
              ...mentionsIn(u.issue.body),
            }),
          );
    if (stored !== undefined) {
      const p = issue === undefined ? stored : { ...stored, issue };
      return await failing(this.named(p, forkIdsOf(r.dir.id, p), pullIds(p)));
    }
    if (issue === undefined)
      throw new Error("graphql: updatePull wrote nothing and read nothing");
    return await failing(this.named(issue, [], issueIds(issue)));
  }

  /**
   * `requestReviewsByLogin`: with `union`, the reviewers added (Repo POST
   * /pulls/:n/requested_reviewers); without it, the requested set replaced: the pull read (GET
   * /pulls/:n), then what goes withdrawn (DELETE) and what's new requested (POST). Then names.
   * At most 4 (the logins' directory batch is the resolver's).
   */
  async requestReviews(
    r: GraphqlRepo,
    number: number,
    reviewers: readonly number[],
    union: boolean,
  ): Promise<Named<Pulls.Stored>> {
    const c = this.deps.collab;
    const now =
      union && reviewers.length > 0
        ? undefined
        : await failing(PullsClient.get(c, r.dir.id, number));
    const have = new Set(now?.requestedReviewers ?? []);
    const want = new Set(reviewers);
    const gone = union ? [] : [...have].filter((id) => !want.has(id));
    const added = reviewers.filter((id) => !have.has(id));
    let last: Pulls.Stored | undefined = now;
    if (gone.length > 0)
      last = await failing(
        PullsClient.requestReviewers(
          c,
          r.dir.id,
          number,
          { reviewers: gone },
          "remove",
        ),
      );
    if (added.length > 0)
      last = await failing(
        PullsClient.requestReviewers(
          c,
          r.dir.id,
          number,
          { reviewers: added },
          "add",
        ),
      );
    if (last === undefined)
      throw new Error("graphql: requestReviews wrote nothing and read nothing");
    return await failing(
      this.named(last, forkIdsOf(r.dir.id, last), pullIds(last)),
    );
  }

  /**
   * `createPullRequest`: REST's openStoredPull (@githost/rest, its BOUNDS: 4 at most), which reads
   * a fork's head on the caller's seal itself, so a fork's repository is never opened here. The
   * answer's fields read the pull back through its view (the plan charges that).
   */
  async createPull(
    r: GraphqlRepo,
    body: RestPulls.PullCreateBody,
  ): Promise<Pulls.Stored> {
    const { stored } = await failing(
      RestPulls.openStoredPull(this.deps, r.dir.owner, r.dir.name, body),
    );
    return stored;
  }

  /** `addPullRequestReview`: its and its line comments' @mentions (1), the Repo's POST /pulls/:n/reviews (1) and its names (1). */
  async addReview(
    r: GraphqlRepo,
    number: number,
    review: PullsClient.WireReview,
  ): Promise<Named<Pulls.ReviewVal>> {
    // Without an event it's pending: it tells nobody yet, and the Repo refuses its mentions.
    const mentionsIn = await this.mentioned(
      r,
      review.event === undefined
        ? []
        : [review.body, ...(review.comments ?? []).map((c) => c.body)],
    );
    const v = await failing(
      PullsClient.submitReview(this.deps.collab, r.dir.id, number, {
        ...review,
        comments: review.comments?.map((c) => ({
          ...c,
          ...mentionsIn(c.body),
        })),
        ...mentionsIn(review.body),
      }),
    );
    return await failing(
      this.named(v, [], [...actorIds(v.author), ...v.delegatedBy]),
    );
  }

  /** `mergePullRequest`: the Repo's PUT /pulls/:n/merge (1). */
  async merge(
    r: GraphqlRepo,
    number: number,
    req: Parameters<typeof MergeClient.mergePull>[3],
  ): Promise<void> {
    await failing(
      MergeClient.mergePull(this.deps.collab, r.dir.id, number, req),
    );
  }

  /** `updatePullRequestBranch`: the Repo's PUT /pulls/:n/update-branch (1). */
  async updateBranch(
    r: GraphqlRepo,
    number: number,
    req: Parameters<typeof MergeClient.updateBranch>[3],
  ): Promise<void> {
    await failing(
      MergeClient.updateBranch(this.deps.collab, r.dir.id, number, req),
    );
  }

  /** `compare` source: how far `head` is ahead of and behind `base`, both branches here (1). */
  async compare(
    repo: { readonly owner: string; readonly name: string },
    base: string,
    head: string,
  ) {
    return await failing(
      RestCommits.compareBranches(this.deps, repo.owner, repo.name, base, head),
    );
  }

  /** `enablePullRequestAutoMerge`: the Repo's PUT /pulls/:n/auto-merge (1). */
  async enableAutoMerge(
    r: GraphqlRepo,
    number: number,
    enable: Parameters<typeof MergeClient.enableAutoMerge>[3],
  ): Promise<void> {
    await failing(
      MergeClient.enableAutoMerge(this.deps.collab, r.dir.id, number, enable),
    );
  }

  /** `disablePullRequestAutoMerge`: the Repo's DELETE /pulls/:n/auto-merge (1). */
  async disableAutoMerge(r: GraphqlRepo, number: number): Promise<void> {
    await failing(
      MergeClient.disableAutoMerge(this.deps.collab, r.dir.id, number),
    );
  }

  /** `enqueuePullRequest`: the Repo's PUT /pulls/:n/queue (1) and its names (1). */
  async enqueue(
    r: GraphqlRepo,
    number: number,
    ask: MergeQueue.Enqueue,
  ): Promise<Named<MergeQueue.EntryVal>> {
    const e = await failing(
      MergeQueueClient.enqueue(this.deps.collab, r.dir.id, number, ask),
    );
    return await failing(
      this.named(e, [], [...actorIds(e.enqueuer), ...actorIds(e.author)]),
    );
  }

  /** `dequeuePullRequest`: the Repo's DELETE /pulls/:n/queue (1). */
  async dequeue(r: GraphqlRepo, number: number): Promise<void> {
    await failing(MergeQueueClient.dequeue(this.deps.collab, r.dir.id, number));
  }

  /**
   * `createRepository`: REST's createUserRepo (@githost/rest, its BOUNDS: 4 at most), on the caller's
   * seal: repo's service and the Tenant decide who may create, the token's limits included.
   */
  /**
   * `createRepository` source: in the caller's account (an agent's owner's), or in `ownerId`'s
   * (the caller's own, or an organization's, which costs its directory row first).
   */
  async createRepository(
    body: Parameters<typeof RestRepos.createUserRepo>[2],
    create: Parameters<typeof RestRepos.createUserRepo>[1],
    ownerId?: number,
  ): Promise<RestRepos.RepoFound> {
    return await failing(
      ownerId === undefined
        ? RestRepos.createUserRepo(this.deps, create, body)
        : RestRepos.createOwnedRepo(this.deps, create, ownerId, body),
    );
  }
}

/** A repository read beside the opened ones: its Tenant entry as the caller reads it, and its names. */
/** A pull request's commits as REST's list has them (rest listPullCommits), and how many it has. */
type GraphqlPullCommits = Awaited<
  ReturnType<typeof RestCommits.listPullCommits>
>;
/** One of them. */
type GraphqlPullCommit = GraphqlPullCommits["items"][number];

interface GraphqlOtherRepo {
  readonly entry: ReadableAnswer["found"][number]["repo"];
  readonly dir: DirectoryRepo;
}

/** The account an id names, as the read's names have it ("ghost" for one the directory lost). */
function accountOf(names: Names, id: number): Account {
  return names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
}

export type {
  GraphqlFound,
  GraphqlPullCommit,
  GraphqlPullCommits,
  GraphqlSearchAsk,
  GraphqlSearchPage,
  GqlFailType,
  GraphqlLabelOrder,
  GraphqlOtherRepo,
  GraphqlRepo,
  GraphqlRepoAsk,
  GraphqlScopes,
  Named,
};
export { searchKey, GqlFail, GraphqlData, accountOf, failOf, failing, nameKey };

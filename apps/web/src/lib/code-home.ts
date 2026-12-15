import type { AstroGlobal } from "astro";
import * as PullsClient from "@githost/repo/pulls-client";
import type * as Pulls from "@githost/repo/pulls";
import type * as Repo from "@githost/repo/repo";
import type {
  Commit,
  LogEntry,
  Readme,
  Ref,
  RepoDetail,
  Tree,
  TreeCommits,
} from "./api";
import { ApiError } from "./api-error";
import type { ListPage, Pull } from "./collab";
import { load } from "./page";
import { onRepo, people, pullIds, pullOf, type People } from "./repo/collab";
import type { FoundRepo } from "./repo/page";
import { readRefs, type RefsCapped } from "./repo/read";
import { logEntryOf, logIds, readLog } from "./repo/ref-log";
import type { Services } from "./services/request";

/** The open pull requests a repository's front pages read: RepoPulls shows 5, RepoSide its 5. */
export const OPEN_PULLS_LISTED = 100;

/** The side column's reads, as repo answers them, before the directory names their people. */
export interface SideReads {
  refs: Ref[];
  capped: RefsCapped;
  log: readonly Repo.RefUpdate[];
  pulls: Repo.Page<Pulls.Stored>;
}

/**
 * What a repository's front pages (the Overview, /tree) read beside their own: the refs (2, and
 * their totals 1 more when a page is capped), the newest ref updates (1) and the open pull
 * requests, most recently updated first (1). 4 subrequests in parallel, then at most 1.
 */
export async function sideReads(
  s: Services,
  found: FoundRepo,
): Promise<SideReads> {
  const [{ refs, capped }, log, pulls] = await Promise.all([
    readRefs(s, found, { totals: true }),
    readLog(s, found.repoId),
    onRepo(s, "repo open pulls", (a) =>
      PullsClient.list(a, found.repoId, {
        state: "open",
        sort: "updated",
        direction: "desc",
        limit: OPEN_PULLS_LISTED,
      }),
    ),
  ]);
  return { refs, capped, log, pulls };
}

/** The account ids the side column names, for the page's one directory batch. */
export const sideIds = (r: SideReads): number[] => [
  ...logIds(r.log),
  ...r.pulls.items.flatMap(pullIds),
];

/** The side column as the pages draw it (RepoSide, RecentPushes, RepoPulls). */
export function sideOf(
  r: SideReads,
  who: People,
): {
  refs: Ref[];
  capped: RefsCapped;
  log: LogEntry[];
  openPulls: ListPage<Pull>;
} {
  return {
    refs: r.refs,
    capped: r.capped,
    log: r.log.map((u) => logEntryOf(u, who)),
    // One page of them: `next` says there are more than it holds.
    openPulls: {
      items: r.pulls.items.map((p) => pullOf(p, who)),
      page: 1,
      next: r.pulls.next === null ? null : 2,
      prev: null,
      last: r.pulls.next === null ? 1 : 2,
    },
  };
}

/** What Code's front page (CodeHome) shows: the tree at a ref, its latest commit and README, and the side column's reads. */
export interface CodeHomeData {
  repo: RepoDetail;
  /** Open pull requests, for the header's counter. */
  openCount: number;
  refs: Ref[];
  capped: RefsCapped;
  log: LogEntry[];
  openPulls: ListPage<Pull>;
  tree: Tree | null;
  latestList: Commit[] | null;
  /** Each entry's last commit (null: not read, and the list shows sizes instead). */
  entryCommits: TreeCommits | null;
  readme: Readme | null;
}

/**
 * Code's front page reads, for /tree at the root. `asked` is `?ref=`, if any. An empty repository
 * has no tree: null, and the page shows how to push the first branch instead.
 *
 * Calls: the side column's 4 (sideReads), and beside them the tree, the latest commit, the README
 * and each entry's last commit (1 each; none in an empty repository); then the people they name
 * (1); the side column's refs add their totals (1) when a page of them is capped. With the
 * repository's 2 (repoPage), at most 12.
 */
export async function codeHomeData(
  Astro: AstroGlobal,
  name: string,
  asked: string | undefined,
  found: FoundRepo,
): Promise<CodeHomeData | Response> {
  const s = Astro.locals.services;
  const empty = found.view.empty;
  const code = await s.code();
  // Asked for no ref, a 404 is a repository with nothing pushed yet: no tree.
  const orEmpty = <T>(p: Promise<T>): Promise<T | null> =>
    p.catch((e: unknown) => {
      if (asked === undefined && e instanceof ApiError && e.status === 404)
        return null;
      throw e;
    });
  const data = await load(Astro, () =>
    Promise.all([
      sideReads(s, found),
      empty ? null : orEmpty(code.tree(name, { ref: asked })),
      empty ? null : orEmpty(code.commits(name, { ref: asked, limit: 1 })),
      // A ref without a README has none to show: null (code.readme says so).
      empty ? null : code.readme(name, { ref: asked }),
      // Each entry's last commit, one bounded engine walk; the list does without it if it fails.
      empty ? null : code.treeCommits(name, { ref: asked }).catch(() => null),
    ]),
  );
  if (data instanceof Response) return data;
  const [side, tree, latestList, readme, entryCommits] = data;
  const who = await people(s, sideIds(side));
  return {
    repo: found.detail,
    openCount: found.openPulls,
    ...sideOf(side, who),
    tree,
    latestList,
    entryCommits,
    readme,
  };
}

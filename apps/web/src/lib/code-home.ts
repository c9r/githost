import type { AstroGlobal } from "astro";
import {
  ApiError,
  type Commit,
  type Readme,
  type LogEntry,
  type RefList,
  type RepoDetail,
  type Tree,
  type TreeCommits,
} from "./api";
import type { ListPage, Pull } from "./collab";
import { load } from "./page";

/** What Code's front page (CodeHome) shows: the tree at a ref, its latest commit and README, and the side column's reads. */
export interface CodeHomeData {
  repo: RepoDetail;
  refs: RefList;
  log: LogEntry[];
  openPulls: ListPage<Pull>;
  tree: Tree | null;
  latestList: Commit[] | null;
  /** Each entry's last commit (null: the read failed, and the list shows sizes instead). */
  entryCommits: TreeCommits | null;
  readme: Readme | null;
}

/**
 * Code's front page reads, for /tree and for the Overview (refs, ref log, pull requests, README).
 * `asked` is `?ref=`, if any; the
 * repository (and its refs) come in when the page has read them already, so nothing is read twice.
 * An empty repository has no tree: null, and the page shows how to push the first branch instead.
 */
export async function codeHomeData(
  Astro: AstroGlobal,
  name: string,
  asked: string | undefined,
  repo: RepoDetail,
  refs?: RefList,
): Promise<CodeHomeData | Response> {
  const { api } = Astro.locals;
  const orEmpty = <T>(p: Promise<T>): Promise<T | null> =>
    p.catch((e: unknown) => {
      if (asked === undefined && e instanceof ApiError && e.status === 404)
        return null;
      throw e;
    });
  const at = asked !== undefined ? { ref: asked } : {};
  const data = await load(Astro, () =>
    Promise.all([
      refs !== undefined
        ? Promise.resolve(refs)
        : api.refs(name, { include: [asked] }),
      // Recent activity shows 5; the rest finds the viewer's recently pushed branches (lib/propose.ts).
      api.log(name, { limit: 30 }),
      api.pulls(name, { state: "open", sort: "updated", per_page: 100 }),
      orEmpty(api.tree(name, at)),
      orEmpty(api.commits(name, { ...at, limit: 1 })),
      // Each entry's last commit, one bounded engine walk; the list does without it if it fails.
      api.treeCommits(name, at).catch(() => null),
      // A ref without a README has none to show: null, not the page's 404 (api.readme says so).
      api.readme(name, at).catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }),
    ]),
  );
  if (data instanceof Response) return data;
  const [refList, log, openPulls, tree, latestList, entryCommits, readme] =
    data;
  return {
    repo,
    refs: refList,
    log,
    openPulls,
    tree,
    latestList,
    entryCommits,
    readme,
  };
}

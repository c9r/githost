// The wiki aspect's routes within a repository's object `r<repoId>` (wiki.ts): in a parent, its wiki
// made; in a wiki, a page saved, and what it follows of its parent's row.
import {
  FRONTS,
  anonymous,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** The fronts' writes on the caller's seal. */
const COLLAB = service(FRONTS, "collab");
/** api for a site administrator restoring a backup (export.ts API_ADMIN). */
const ADMIN = service(["api"], "admin");
/** A parent telling its wiki what changed (wiki/sync), and a wiki asking (wiki/state). */
const SYNC = service(["repo"], "wiki");

const WIKI_ROUTES: readonly Route[] = [
  {
    aspect: "wiki",
    method: "POST",
    path: "/wiki",
    accepts: [principal, COLLAB, ADMIN],
    subrequests: 6,
    summary:
      "In a repository: its wiki ({} → Wiki.Made {wikiId, name, created}), made now if it has none, by a writer (contents:write), or by a site administrator restoring a backup (S(api, admin)), archived or turned off too. can() ≤2, then only when it's made: the directory's claim 1 (2 when another made it meanwhile), the wiki's construct 1, the directory's settle 1. 422 in a wiki; 409 while the repository, or another make of its wiki, isn't finished.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "wiki",
    method: "POST",
    path: "/wiki/pages",
    accepts: [principal, COLLAB],
    subrequests: 72,
    summary:
      "In a wiki: one page saved as one commit by the caller ({page, content, base, message?} → Wiki.Saved), on its default branch, through the commits path (commits-routes.ts's ≤32 a try). `page` is a name, found among the files (the engine's tree 1) or a new `<Name>.md` at the root, or a path ending `.md`. A page that moved since `base` is merged three ways with the edit that landed (contents 1, merge3 1, `base` listed for its read-by-id check) and committed once more; overlapping lines, or a page that moved again, answer saved: false with the page now, the draft and the passages. At most two tries: its repository asked 1 + can() ≤2 + tree 1 + 2 × (commit ≤32 + contents 1 + merge3 1). 422 a page that can't be one (`*.md`, no `..`; a name without `/`), content over 1 MiB, or a repository that isn't a wiki.",
    rows: { read: 150, written: 74 },
  },
  {
    aspect: "wiki",
    method: "GET",
    path: "/wiki/pages",
    accepts: [principal, COLLAB],
    subrequests: 4,
    summary:
      "In a wiki: its pages by name (Wiki.Pages: each page's name, file, blob and size; _Sidebar and _Footer), at the default branch's tip, for a reader (contents:read). Its repository asked 1, can() ≤2, the engine's tree 1 (recursive, at most MAX_WIKI_FILES files).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "wiki",
    method: "GET",
    path: "/wiki/search",
    // Signed out too, as a public repository's other reads: can() decides who reads it.
    accepts: [anonymous, principal, COLLAB],
    subrequests: 5,
    summary:
      "In a wiki: the pages that say ?q= (Wiki.Found), best first, each with the lines that do and where in them, for a reader (contents:read). ?page= from 1, ?per_page= 30 unless given, at most 50. Words in any of their forms, \"a phrase\", NOT, OR, a word's start with *. Its repository asked 1, can() ≤2, and when the index is behind the branch one step of it: the engine's tree 1, its blobs 1 (at most 100 pages). `state` says whether pages are left to read. 422 without a word to look for. Rows: the search reads its matches, at most a page of them, and their files; a step reads a row a page of the wiki (at most MAX_WIKI_FILES), deletes what changed and writes about 10 rows a page it indexes, FTS5's own included, at most 100 (on 400 pages, two changed: 417 read, 25 written; 100 pages of 16 KiB: 1,027 written, 4,053 before FTS5's pages were 64,000 bytes, 0002-page-size.sql). Declared for a step over a few changed pages of a small wiki, as the rows suite's is (21 written there, the marks to hand its repository and their wiki/share included, and a fifth): a change queues one 10 s on (wiki/index), so a search seldom takes one, and on a wiki of thousands of pages one that does reads thousands of rows, never more than MAX_WIKI_FILES and nothing of its history.",
    // FTS5's own rows count as written too (MECHANISMS.md rule 1): the rows suite's step wrote 14,
    // 8 of them FTS5's, where the cursors alone said 6.
    rows: { read: 40, written: 26 },
  },
  {
    aspect: "wiki",
    method: "GET",
    path: "/wiki/state",
    accepts: [SYNC],
    subrequests: 0,
    summary:
      "In a repository, asked by its wiki before the wiki answers anything: what the wiki follows, as it is now (Wiki.Sync), a deleted repository's too. 404 when the repository is gone.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "wiki",
    method: "POST",
    path: "/wiki/sync",
    accepts: [SYNC],
    subrequests: 0,
    summary:
      "In a wiki, from its parent (wiki/sync): its name, owner, payer, visibility and state follow the parent's row (Wiki.Sync), unless an older version than the last applied. 204. 422 in a repository that isn't this parent's wiki.",
  },
  {
    aspect: "wiki",
    method: "POST",
    path: "/wiki/purge",
    accepts: [SYNC],
    subrequests: 0,
    summary:
      "In a wiki, from its parent as the parent is purged ({parentId}): the wiki's own purge begins, its storage, packs and object going from its queue. 202, a repeat too, and 410 once it's gone. 422 in a repository that isn't this parent's wiki.",
  },
  {
    aspect: "wiki",
    method: "POST",
    path: "/wiki/shared",
    accepts: [SYNC],
    subrequests: 0,
    summary:
      "In a repository, from its wiki (Wiki.Shared, at most MAX_SHARED pages): each page as it stands now, or gone, recorded in the repository's stream to its Tenant (wiki/page, wiki/page-removed) for searches across wikis. 204; nothing is recorded for a repository that doesn't stream. 422 from a wiki that isn't this repository's. Rows: the cursor and an event a page, and the delivery's queue row.",
    rows: { read: 4, written: 24 },
  },
];

export { WIKI_ROUTES };

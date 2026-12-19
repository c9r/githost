// wiki_pages and save_wiki_page (program#395). wiki_pages: a wiki's pages by name, as its pages list
// them (the wiki's `GET /wiki/pages`). save_wiki_page: one wiki page saved as one commit by the caller. A repository's wiki
// is the repository `<owner>/<name>.wiki`, which read_file, list_tree, log and search read like any
// other; this is its write, through the parent's `POST /wiki` (the wiki, made on its first page) and
// the wiki's `POST /wiki/pages`, both on the caller's seal. A page that moved since `base` is
// merged with the other edit there; one whose lines overlap comes back unsaved, with the page as it
// is now, and nothing is written.
import { repoAndLogins } from "@githost/directory/read";
import * as WikiClient from "@githost/repo/wiki-client";
import {
  COLLAB_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  noRepository,
  reads,
  repoName,
  resolve,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
} from "./tool.ts";

const OID = /^[0-9a-f]{40}$/;

const saveWikiPage: Tool = {
  name: "save_wiki_page",
  title: "Save a wiki page",
  description:
    'One page of a repository\'s wiki saved as one commit by you. `repo` is the repository ("owner/name"); its wiki is the repository "owner/name.wiki", which read_file, list_tree, log and search read. A page is a Markdown file named for it, as on GitHub: the page `Product-Status` is `Product-Status.md`, at the root or in a folder. The first page makes the wiki. Give `base`, the page\'s blob as you read it (read_file\'s `sha`), or null for a new page: if someone saved it since, your edit is merged with theirs when you changed different lines, and when you changed the same lines nothing is saved: you get `draft`, the page merged as far as it goes with your version of each overlapping passage, and `passages`, each with their version beside yours, to settle and save again with `current.blob` as `base`.',
  inputSchema: object(
    {
      repo: S.repo,
      page: {
        type: "string",
        description:
          'The page\'s name ("Home", "Product-Status"), found wherever its file is (a new page\'s file goes at the root), or its file\'s path in the wiki, ending .md ("product/Product-Status.md"), to say exactly which file.',
      },
      content: {
        type: "string",
        description: "The page's whole new Markdown (at most 1 MiB).",
      },
      base: {
        type: ["string", "null"],
        description:
          "The page's blob as you read it (read_file's `sha` on owner/name.wiki), or null for a new page.",
      },
      message: {
        type: "string",
        description: 'What you changed, in a line. Default: "Update <page>".',
      },
    },
    ["repo", "page", "content", "base"],
  ),
  annotations: { title: "Save a wiki page", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the parent's wiki (made on the first page), the save.
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const page = str(a, "page");
    if (page === undefined) return badArguments("page is required");
    const content = a["content"];
    if (typeof content !== "string")
      return badArguments("content must be the page's Markdown");
    const base = a["base"];
    if (base !== null && !(typeof base === "string" && OID.test(base)))
      return badArguments(
        "base must be the page's blob as you read it (40 hex), or null for a new page",
      );
    const message = str(a, "message");
    // A name is found wherever its file is, by the wiki's own rules (apps/repo wiki-links.ts); a path
    // names the file exactly (product-head on #395: pages by name, folders only organize files).
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const made = await ctx.call("repo", (token) =>
      WikiClient.make(collab(ctx, token), names.repo.id),
    );
    const saved = await ctx.call("repo", (token) =>
      WikiClient.savePage(collab(ctx, token), made.wikiId, {
        page,
        content,
        base,
        ...(message !== undefined ? { message } : {}),
      }),
    );
    const wiki = names.repo.owner + "/" + made.name;
    const link =
      ctx.links +
      "/" +
      names.repo.owner +
      "/" +
      names.repo.name +
      "/wiki/" +
      encodeURIComponent(
        (saved.path.split("/").at(-1) ?? saved.path).replace(/\.md$/i, ""),
      );
    if (saved.saved)
      return toolResult(
        false,
        { ...saved, wiki, page: link },
        saved.unchanged
          ? "nothing to save: the page already says this, so there's no new commit"
          : (saved.merged
              ? "merged with an edit saved since, and saved "
              : "saved ") + saved.commit,
      );
    return toolResult(
      true,
      { ...saved, wiki, page: link },
      saved.current === null
        ? "not saved: the page was deleted since you read it"
        : saved.passages.length === 0
          ? "not saved: the page kept changing while this was saved. Nothing overlaps: `draft` is the page now with your changes in it, so save `draft` with base " +
            saved.current.blob
          : "not saved: someone changed the same lines since you read it. `draft` is the page with their other changes and yours, and your version of each passage in `passages` (with theirs beside it): settle each, then save `draft` with base " +
            saved.current.blob,
    );
  },
};

const wikiPages: Tool = {
  name: "wiki_pages",
  title: "A wiki's pages",
  description:
    "A repository's wiki, page by page: each page's name (what its URL and `[[links]]` say, as on GitHub), its file in the wiki's repository \"owner/name.wiki\", its blob (save_wiki_page's `base`) and size, and the wiki's _Sidebar and _Footer files. Read a page with read_file on \"owner/name.wiki\" at its `path`. A repository whose wiki has no page yet answers no pages.",
  inputSchema: object({ repo: S.repo }, ["repo"]),
  annotations: { title: "A wiki's pages", ...READ },
  purpose: COLLAB_PURPOSE,
  // The directory's batches for the repository and its wiki, then the wiki's index; or, with no wiki,
  // whether the caller reads the repository.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    // The wiki is a repository of its own, found by its name. None yet is a wiki with no page, which
    // only someone who reads its repository is told.
    const [names, { repo: found }] = await Promise.all([
      resolve(ctx, r.owner, r.name, []),
      repoAndLogins(ctx.directory, r.owner, r.name + ".wiki", []),
    ]);
    if (isResult(names)) return names;
    const wiki = r.owner + "/" + r.name + ".wiki";
    if (found === undefined) {
      if (!(await reads(ctx, names.repo.id)))
        return noRepository(r.owner + "/" + r.name);
      return toolResult(
        false,
        {
          wiki,
          commit: null,
          pages: [],
          sidebar: null,
          footer: null,
          truncated: false,
        },
        "no page yet: save_wiki_page makes the wiki with its first",
      );
    }
    const index = await ctx.call("repo", (token) =>
      WikiClient.pages(collab(ctx, token), found.id),
    );
    const at = ctx.links + "/" + r.owner + "/" + r.name + "/wiki/";
    return toolResult(false, {
      wiki,
      ...index,
      pages: index.pages.map((p) => ({
        ...p,
        page: at + encodeURIComponent(p.name),
      })),
    });
  },
};

export { saveWikiPage, wikiPages };

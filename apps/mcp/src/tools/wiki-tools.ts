// save_wiki_page (program#395): one wiki page saved as one commit by the caller. A repository's wiki
// is the repository `<owner>/<name>.wiki`, which read_file, list_tree, log and search read like any
// other; this is its write, through the parent's `POST /wiki` (the wiki, made on its first page) and
// the wiki's `POST /wiki/pages`, both on the caller's seal. A page that moved since `base` is
// merged with the other edit there; one whose lines overlap comes back unsaved, with the page as it
// is now, and nothing is written.
import * as WikiClient from "@githost/repo/wiki-client";
import {
  COLLAB_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

const OID = /^[0-9a-f]{40}$/;

const saveWikiPage: Tool = {
  name: "save_wiki_page",
  title: "Save a wiki page",
  description:
    'One page of a repository\'s wiki saved as one commit by you. `repo` is the repository ("owner/name"); its wiki is the repository "owner/name.wiki", which read_file, list_tree, log and search read. A page is a Markdown file named for it, as on GitHub: the page `Product-Status` is `Product-Status.md`, at the root or in a folder. The first page makes the wiki. Give `base`, the page\'s blob as you read it (read_file\'s `sha`), or null for a new page: if someone saved it since, your edit is merged with theirs when you changed different lines, and when you changed the same lines nothing is saved and you get the page as it is now to merge by hand and save again with its blob as `base`.',
  inputSchema: object(
    {
      repo: S.repo,
      page: {
        type: "string",
        description:
          'The page\'s name ("Home", "Product-Status"; a new page\'s file goes at the root), or its file\'s path in the wiki ("product/Product-Status.md") for a page kept in a folder.',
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
    // A name is its file at the root; a path names a file kept in a folder (product-head on #395:
    // pages are addressed by name, as GitHub's are, and folders only organize files).
    const path = page.endsWith(".md") ? page : page + ".md";
    if (!page.endsWith(".md") && page.includes("/"))
      return badArguments(
        "a page's name has no `/`: give its file's path, ending in .md, for a page in a folder",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const made = await ctx.call("repo", (token) =>
      WikiClient.make(collab(ctx, token), names.repo.id),
    );
    const saved = await ctx.call("repo", (token) =>
      WikiClient.savePage(collab(ctx, token), made.wikiId, {
        path,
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
      encodeURIComponent((path.split("/").at(-1) ?? path).slice(0, -3));
    if (saved.saved)
      return toolResult(
        false,
        { ...saved, wiki, path, page: link },
        (saved.merged
          ? "merged with an edit saved since, and saved "
          : "saved ") + saved.commit,
      );
    return toolResult(
      true,
      { ...saved, wiki, path, page: link },
      saved.current === null
        ? "not saved: the page was deleted since you read it"
        : "not saved: someone changed the same lines since you read it. Merge `current.content` with your edit and save again with base " +
            saved.current.blob,
    );
  },
};

export { saveWikiPage };

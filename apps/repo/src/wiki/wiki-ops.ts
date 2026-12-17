// The wiki aspect's ops (wiki.ts). In a parent: `make`, its wiki made on its first page, and
// `syncStep`, what the wiki follows of its row told (queued by RepoSql's writes of the row). In a
// wiki: `savePage`, a page as one commit through the commits path, and `sync`, its parent's row applied.
//
// A wiki is made in the parent's object, which holds the one fact that decides it (its wiki_id), so
// two first saves at once make one wiki: the directory's claim takes one of them (repos_wiki_of), and
// the other finds it held. A make that dies between the claim and the settle leaves a pending row,
// which the directory's sweep finishes or releases; the next make finds it held, ready or not.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { CodeGranted, CodeTreeEntry } from "@githost/engine/contract";
import * as CommitsOps from "../commits/commits-ops.ts";
import { codeGrant } from "../code/code-ops.ts";
import { can } from "../repo/can.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import { enqueueBeaconPurge } from "../repo/repo-ops.ts";
import { wikiPort, type Port as WikiPort } from "./wiki-port.ts";
import * as WikiTell from "./wiki-tell.ts";
import * as Wiki from "./wiki.ts";
import { nameOfTitle, WikiIndex } from "./wiki-links.ts";

/** wiki/sync: tell the wiki what changed in its parent's row, after the change commits. */
interface WikiSyncMessage {
  readonly type: "wiki/sync";
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const refuse = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/** The ports the wiki calls through: the context's when a test gave one, else the Worker's. */
function portOf(context: Repo.Context): WikiPort {
  return context.ports.wikis ?? wikiPort(context.env);
}

/** What construction gets for a wiki of `parent`: its parent's facts, and nothing of its own. */
function constructBody(
  parent: Repo.Val,
  wikiId: number,
  name: string,
): Record<string, unknown> {
  return {
    repoId: wikiId,
    ownerId: parent.ownerId,
    tenantId: parent.tenantId,
    name,
    visibility: parent.visibility,
    wikiOf: parent.repoId,
    settings: { hasIssues: false, hasProjects: false, hasWiki: false },
  };
}

/**
 * `POST /wiki` in a repository: its wiki, made now if it has none, by a writer. ≤6 subrequests: can()
 * ≤2, then for a make the directory's claim 1 (2 when it finds one held), construct 1, settle 1.
 */
async function make(access: Repo.ContextAccess): Promise<Wiki.Made> {
  await can(access, "contents:write");
  const { context } = access;
  const parent = context.entity;
  if (parent.wikiOf !== null)
    return refuse(422, "validation", "a wiki has no wiki of its own");
  const name = Wiki.wikiName(parent.name);
  if (parent.wikiId !== null)
    return { wikiId: parent.wikiId, name, created: false };
  const claim = await context.ports.directory.claimWiki(parent.repoId);
  if ("notReady" in claim)
    return refuse(409, "conflict", "the repository isn't ready: try again");
  if ("taken" in claim)
    return refuse(
      409,
      "conflict",
      `a repository by the name ${name} exists: rename it to give this one a wiki`,
    );
  let wikiId: number;
  let created: boolean;
  if ("held" in claim) {
    // Another make claimed it: done if it finished, else it's still going (or the sweep's).
    if (claim.held.state !== "ready")
      return refuse(409, "conflict", "the wiki is being made: try again");
    wikiId = claim.held.id;
    created = false;
  } else {
    wikiId = claim.claimed.id;
    created = true;
    await portOf(context).construct(
      wikiId,
      constructBody(parent, wikiId, claim.claimed.name),
    );
    await context.ports.directory.settle(wikiId);
  }
  // Its id, kept: what this repository's changes are told to (wiki/sync). A sync is queued too, in
  // case the row changed while the wiki was being made from the facts read before.
  context.storage.transactionSync(() => {
    RepoSql.setWikiId(context.sql, wikiId);
    enqueueSync(context, Date.now());
  });
  const after = RepoSql.select(context.sql);
  if (after !== undefined) context.entity = after;
  return { wikiId, name, created };
}

function enqueueSync(context: Repo.Context, now: number): void {
  QueueSql.enqueue(
    context.sql,
    { type: "wiki/sync" } satisfies WikiSyncMessage,
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/** wiki/sync: the parent's row as it is now, to its wiki. One call. */
async function syncStep(context: Repo.Context): Promise<void> {
  await WikiTell.tell(context);
}

/** `POST /wiki/sync` in a wiki: its parent's row applied, unless older than the last. */
function sync(context: Repo.Context, s: Wiki.Sync, now: number): void {
  const before = context.entity;
  if (before.wikiOf !== s.parentId)
    return refuse(422, "validation", "this isn't that repository's wiki");
  context.storage.transactionSync(() => {
    if (!RepoSql.syncWiki(context.sql, s, now)) return;
    // No longer public: the beacon may have kept it as public under its name (repo-ops.ts).
    if (before.visibility === "public" && s.visibility !== "public")
      enqueueBeaconPurge(context, now);
  });
  const after = RepoSql.select(context.sql);
  if (after !== undefined) context.entity = after;
}

/** A page's path: Markdown, relative, with no empty, `.` or `..` segment, at most 1024 bytes. */
function checkPath(path: string): void {
  const segments = path.split("/");
  if (
    !path.endsWith(".md") ||
    enc.encode(path).length > 1024 ||
    segments.some((s) => s === "" || s === "." || s === "..") ||
    path.includes("\0")
  )
    refuse(
      422,
      "validation",
      "path: a page is a `.md` file, as `product/Status.md`",
    );
}

/** The wiki's files at `tip`, at most MAX_WIKI_FILES: one call (the engine's tree, recursive). */
async function files(
  context: Repo.Context,
  grant: CodeGranted,
  tip: string,
): Promise<{
  readonly entries: readonly CodeTreeEntry[];
  readonly truncated: boolean;
}> {
  const r = await context.ports.engine.code<{
    readonly entries: readonly CodeTreeEntry[];
    readonly truncated: boolean;
  }>(grant, "tree", {
    ref: tip,
    recursive: true,
    limit: Wiki.MAX_WIKI_FILES,
  });
  if (!r.ok) return refuse(503, "unavailable", "engine: " + r.message);
  return {
    entries: r.value.entries.filter((e) => e.type === "blob"),
    truncated: r.value.truncated,
  };
}

/** The wiki's default branch: its name, and its tip if it has one. */
function headOf(context: Repo.Context): {
  readonly branch: string;
  readonly tip: string | undefined;
} {
  const wiki = context.entity;
  const branch =
    RefsSql.selectHead(context.sql, wiki.defaultBranch)?.slice(
      "refs/heads/".length,
    ) ?? wiki.defaultBranch;
  return {
    branch,
    tip: RefsSql.select(context.sql, "refs/heads/" + branch)?.oid,
  };
}

/** `GET /wiki/pages` in a wiki: its pages by name at the default branch's tip. can() ≤2, tree 1. */
async function pages(access: Repo.ContextAccess): Promise<Wiki.Pages> {
  const { context } = access;
  if (context.entity.wikiOf === null)
    return refuse(422, "validation", "this repository isn't a wiki");
  const answer = await can(access, "contents:read");
  const { tip } = headOf(context);
  if (tip === undefined)
    return {
      commit: null,
      pages: [],
      sidebar: null,
      footer: null,
      truncated: false,
    };
  const listed = await files(
    context,
    await codeGrant(context, answer.subject.accountId),
    tip,
  );
  const byPath = new Map(listed.entries.map((e) => [e.path, e]));
  const index = new WikiIndex([...byPath.keys()]);
  const list: Wiki.Page[] = [];
  for (const [name, path] of index.files) {
    const e = byPath.get(path);
    if (e !== undefined)
      list.push({ name, path, blob: e.oid, size: e.size ?? 0 });
  }
  return {
    commit: tip,
    pages: list,
    sidebar: index.own.get("_Sidebar") ?? null,
    footer: index.own.get("_Footer") ?? null,
    truncated: listed.truncated,
  };
}

/**
 * The file a save's `page` means: a path ending `.md` as given; a name, its page's file wherever it
 * is (wiki-links.ts), else `<Name>.md` at the root. One call for a name in a wiki with commits.
 */
async function fileOfPage(
  context: Repo.Context,
  grant: () => Promise<CodeGranted>,
  tip: string | undefined,
  page: string,
): Promise<string> {
  if (/\.md$/i.test(page)) return page;
  const name = nameOfTitle(page);
  if (page.includes("/") || name === "" || name.startsWith("_"))
    return refuse(
      422,
      "validation",
      "page: a page's name has no `/` and doesn't start with `_`; give its file's path, ending .md, for a page in a folder or the wiki's own files",
    );
  if (tip === undefined) return name + ".md";
  const listed = await files(context, await grant(), tip);
  const index = new WikiIndex(listed.entries.map((e) => e.path));
  const found = index.find(name);
  return found === undefined ? name + ".md" : index.fileOf(found);
}

/** The page at `path` on the wiki's default branch now: its blob and text, or null. One call. */
async function current(
  context: Repo.Context,
  grant: CodeGranted,
  tip: string,
  path: string,
): Promise<{ blob: Repo.Oid; content: string } | null> {
  const r = await context.ports.engine.code<{
    readonly type: string;
    readonly oid: string;
    readonly content?: string | undefined;
  }>(grant, "contents", { commit: tip, path });
  if (!r.ok) {
    if (r.status === 404) return null;
    return refuse(503, "unavailable", "engine: " + r.message);
  }
  if (r.value.type !== "file" || r.value.content === undefined) return null;
  const bytes = Uint8Array.from(atob(r.value.content), (c) => c.charCodeAt(0));
  let content: string;
  try {
    content = dec.decode(bytes);
  } catch {
    return null;
  }
  return { blob: r.value.oid, content };
}

/**
 * `POST /wiki/pages` in a wiki: the page as one commit by the caller on the default branch. A page
 * that moved since `base` answers saved: false with the page as it is now; the three-way merge
 * comes in its own change (program#395).
 */
async function savePage(
  access: Repo.ContextAccess,
  save: Wiki.Save,
): Promise<Wiki.Saved> {
  const { context } = access;
  const wiki = context.entity;
  if (wiki.wikiOf === null)
    return refuse(422, "validation", "this repository isn't a wiki");
  const content = enc.encode(save.content);
  if (content.length > Wiki.MAX_PAGE_BYTES)
    refuse(422, "validation", "content: a page is at most 1 MiB");
  const { branch, tip: before } = headOf(context);
  const answer = await can(access, "contents:write", {
    ref: "refs/heads/" + branch,
  });
  let granted: CodeGranted | undefined;
  const grant = async (): Promise<CodeGranted> =>
    (granted ??= await codeGrant(context, answer.subject.accountId));
  const path = await fileOfPage(context, grant, before, save.page);
  checkPath(path);
  const page = (path.split("/").at(-1) ?? path).slice(0, -".md".length);
  const message =
    save.message ?? (save.base === null ? "Create " : "Update ") + page;
  try {
    const committed = await CommitsOps.commitFiles(access, answer, {
      branch,
      message: message.endsWith("\n") ? message : message + "\n",
      edits: [{ path, content, base: save.base }],
    });
    const blob = committed.blobs[path];
    if (blob === undefined) throw new Error("commit answered no blob");
    return { saved: true, path, commit: committed.commit, blob, merged: false };
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      error.status !== 409 ||
      (error.type !== "changed" && error.type !== "gone")
    )
      throw error;
    const tip = RefsSql.select(context.sql, "refs/heads/" + branch)?.oid;
    const now =
      tip === undefined
        ? null
        : await current(context, await grant(), tip, path);
    return { saved: false, path, current: now, passages: [] };
  }
}

export type { WikiSyncMessage as SyncMessage };
export { make, pages, savePage, sync, syncStep };

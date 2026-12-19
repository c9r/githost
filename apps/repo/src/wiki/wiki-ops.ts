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
import type {
  CodeActions,
  CodeGranted,
  CodeTreeEntry,
} from "@githost/engine/contract";
import { readableFor } from "../packs/readable-ops.ts";
import * as CommitsOps from "../commits/commits-ops.ts";
import { codeGrant } from "../code/code-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as ExportOps from "../export/export-ops.ts";
import { API_ADMIN } from "../export/export.ts";
import { opened } from "../git/git.ts";
import { can } from "../repo/can.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoOps from "../repo/repo-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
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
    // In a wiki, hasWiki is its parent's has_wiki (follow): off only when a restore
    // makes the wiki of a repository that had turned it off.
    settings: {
      hasIssues: false,
      hasProjects: false,
      hasWiki: parent.settings.hasWiki,
    },
  };
}

/**
 * `POST /wiki` in a repository: its wiki, made now if it has none, by a writer. ≤6 subrequests: can()
 * ≤2, then for a make the directory's claim 1 (2 when it finds one held), construct 1, settle 1.
 *
 * A site administrator restoring a backup (S(api, admin), as the restore's own routes take) makes it
 * too, with no role here, for the wiki's export to be restored into: also where the repository is
 * archived or has its wiki turned off, as it was when the backup was taken.
 */
async function make(access: Repo.ContextAccess): Promise<Wiki.Made> {
  const claims = opened(access)?.claims;
  const restoring =
    claims?.kind === "service" && claims.purpose === API_ADMIN.purpose;
  if (restoring) await ExportOps.admin(access);
  else await can(access, "contents:write");
  const { context } = access;
  const parent = context.entity;
  if (parent.wikiOf !== null)
    return refuse(422, "validation", "a wiki has no wiki of its own");
  if (!restoring && !parent.settings.hasWiki)
    return refuse(
      403,
      "forbidden",
      "this repository's wiki is turned off (has_wiki): an admin can turn it on",
    );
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
  QueueSql.ensure(
    context.sql,
    { type: "wiki/sync" } satisfies WikiSyncMessage,
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/** wiki/sync: the parent's row as it is now, to its wiki. One call. */
async function syncStep(context: Repo.Context): Promise<void> {
  await WikiTell.tell(context);
}

/**
 * `POST /wiki/sync` in a wiki: its parent's row applied, unless older than the last. `asked`: the wiki
 * asked for it (follow), when the last applied was `asked.since`; then it's applied whatever its
 * version, a repository recovered to an earlier one included, unless another landed meanwhile.
 */
function sync(
  context: Repo.Context,
  s: Wiki.Sync,
  now: number,
  asked?: { readonly since: number | null },
): void {
  if (context.entity.wikiOf !== s.parentId)
    return refuse(422, "validation", "this isn't that repository's wiki");
  // Whose it is, who sees it and whether it's there are audited, so a change of them needs an act in
  // force (repo/0002-audit.sql): nobody's here, since the repository's own log says who made it.
  AuditActs.byNobody(
    context,
    {
      now,
      from: { act: null, why: "with-repository" },
      toTenant: s.tenantId,
    },
    () => {
      RepoSql.syncWiki(context.sql, s, now, asked);
    },
  );
  const after = RepoSql.select(context.sql);
  if (after !== undefined) context.entity = after;
}

/**
 * `POST /wiki/purge` in a wiki: its repository is being purged, so it is too: its storage stops
 * counting, its packs go, then this object. Its own deletion begins and ends here, with no window (the
 * repository's was it), and the rest drains as a repository's purge does (repo-actor.ts repo/delete).
 * Nothing streams a wiki and nobody's count has it, so those parts are done. A repeat changes nothing.
 */
function purge(context: Repo.Context, parentId: number, now: number): void {
  if (context.entity.wikiOf !== parentId)
    return refuse(422, "validation", "this isn't that repository's wiki");
  AuditActs.byNobody(
    context,
    { now, from: { act: null, why: "with-repository" } },
    () => {
      const job = RepoSql.selectDeletion(context.sql);
      if (job !== undefined && job.purgedAt !== null) return;
      // As told of its repository, its row may say anything by now: a purge begins from deleted.
      if (context.entity.state !== "deleted")
        RepoSql.setState(context.sql, "deleted", now);
      // It has one already if it was deleted by itself, when a wiki could be: that window ends here.
      if (job === undefined)
        RepoSql.insertDeletion(
          context.sql,
          {
            repoId: context.entity.repoId,
            byId: null,
            lastSeq: 0,
            restorableUntil: now,
          },
          now,
        );
      for (const part of ["marked", "drained", "uncounted"] as const)
        RepoSql.markDeletionPart(context.sql, part);
      RepoOps.beginPurge(context, null, now);
    },
  );
}

/** Whether a wiki's row already has all of what it follows. */
const follows = (wiki: Repo.Val, s: Wiki.Sync): boolean =>
  wiki.name === s.name &&
  wiki.ownerId === s.ownerId &&
  wiki.tenantId === s.tenantId &&
  wiki.visibility === s.visibility &&
  wiki.state === s.state &&
  wiki.settings.archived === s.archived &&
  wiki.settings.hasWiki === s.hasWiki;

/**
 * In a wiki, before it answers anything (repo-domain.ts route): what its repository is now, asked of
 * it and applied, so nobody reads or writes a wiki whose repository they no longer could, whatever
 * became of the sync. A repository that can't be asked leaves its wiki closed: 503. One that's gone:
 * 404. One call; a write only when the repository changed.
 */
async function follow(context: Repo.Context): Promise<void> {
  const { wikiOf } = context.entity;
  if (wikiOf === null) return;
  const since = RepoSql.selectWikiSynced(context.sql);
  let s: Wiki.Sync | null;
  try {
    s = await portOf(context).state(wikiOf);
  } catch (error) {
    console.error(
      `wiki follow r${String(context.entity.repoId)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return refuse(
      503,
      "unavailable",
      "the wiki's repository didn't answer: try again",
    );
  }
  if (s === null) return refuse(404, "not-found", "Not Found");
  if (!follows(context.entity, s)) sync(context, s, Date.now(), { since });
}

/**
 * A page's path: Markdown, relative, with no empty, `.` or `..` segment, at most 1024 bytes, and a
 * name before its `.md` (a file called `.md` is no page). How long each name may be is the commit's
 * to say (commits-ops.ts).
 */
function checkPath(path: string): void {
  const segments = path.split("/");
  if (
    !path.endsWith(".md") ||
    segments.at(-1) === ".md" ||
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
    // The engine's own params (code-ops.ts tree): a commit, where the surface takes a ref.
    commit: tip,
    path: "",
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

/** The blob id git gives `bytes`, in the hash `like` is written in. */
async function blobOid(
  bytes: Uint8Array<ArrayBuffer>,
  like: Repo.Oid,
): Promise<Repo.Oid> {
  const head = enc.encode("blob " + String(bytes.length) + "\0");
  const whole = new Uint8Array(head.length + bytes.length);
  whole.set(head);
  whole.set(bytes, head.length);
  const hash = await crypto.subtle.digest(
    like.length === 64 ? "SHA-256" : "SHA-1",
    whole,
  );
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * `POST /wiki/pages` in a wiki: the page as one commit by the caller on the default branch. A page
 * that moved since `base` is merged three ways with the edit that landed (merge3), and lands when
 * they changed different lines; where they overlap it answers saved: false, with the page now, the
 * draft (merged as far as it goes, ours in each overlap) and the passages (program#395). A save that
 * changes nothing makes no commit: it answers the page as it is, `unchanged`.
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
  // Two tries: as given, then once merged with the edit that landed since `base`. A page that moves
  // again in between answers unsaved, merged as far as it goes against the newest, never a third
  // commit, so the save's work stays fixed (≤2 commits, ≤2 reads and merges).
  let base = save.base;
  let bytes = content;
  let merged = false;
  for (let round = 0; ; round++) {
    // Nothing of its own to commit: the page as it is now is the answer, below.
    const same = base !== null && (await blobOid(bytes, base)) === base;
    if (!same)
      try {
        const committed = await CommitsOps.commitFiles(access, answer, {
          branch,
          message: message.endsWith("\n") ? message : message + "\n",
          edits: [{ path, content: bytes, base }],
        });
        const blob = committed.blobs[path];
        if (blob === undefined) throw new Error("commit answered no blob");
        return {
          saved: true,
          path,
          commit: committed.commit,
          blob,
          merged,
          unchanged: false,
        };
      } catch (error) {
        if (
          !(error instanceof HttpError) ||
          error.status !== 409 ||
          (error.type !== "changed" && error.type !== "gone")
        )
          throw error;
      }
    const tip = RefsSql.select(context.sql, "refs/heads/" + branch)?.oid;
    // Packs may have been listed since the grant above, the tip's among them, and the check names
    // packs by the list as it is now. So the round reads with a grant of its own, taken with the
    // check: no await lets a repack in between the two lists.
    const readable = base === null ? undefined : readableFor(context, [base]);
    const asOfNow = await codeGrant(context, answer.subject.accountId);
    const now =
      tip === undefined ? null : await current(context, asOfNow, tip, path);
    // Deleted since: nothing to merge with; the editor decides whether to make it again.
    if (now === null)
      return {
        saved: false,
        path,
        current: null,
        draft: save.content,
        passages: [],
      };
    if (same && tip !== undefined && now.blob === base)
      return {
        saved: true,
        path,
        commit: tip,
        blob: now.blob,
        merged,
        unchanged: true,
      };
    const m = await merge3(context, asOfNow, readable, base, now.blob, bytes);
    if ("passages" in m || round === 1)
      return {
        saved: false,
        path,
        current: now,
        draft: "passages" in m ? m.draft : dec.decode(m.merged),
        passages: "passages" in m ? m.passages : [],
      };
    base = now.blob;
    bytes = m.merged;
    merged = true;
  }
}

/**
 * The engine's three-way merge of one page (merge3.rs): `base` the blob the editor read (from the
 * client, so listed for the engine's read-by-id check: a blob the repository doesn't reach is never
 * read back: `readable`, as of `grant`), `theirs` the page now (read here), `ours` the save's bytes. One call.
 */
async function merge3(
  context: Repo.Context,
  grant: CodeGranted,
  readable: ReturnType<typeof readableFor>,
  base: Repo.Oid | null,
  theirs: Repo.Oid,
  ours: Uint8Array,
): Promise<
  | { readonly merged: Uint8Array<ArrayBuffer> }
  | { readonly draft: string; readonly passages: readonly Wiki.Passage[] }
> {
  const r = await context.ports.engine.code<CodeActions["merge3"]["answer"]>(
    grant,
    "merge3",
    {
      base,
      theirs,
      ours: toBase64(ours),
      ...(readable === undefined ? {} : { readable }),
    },
  );
  if (!r.ok) {
    // The base isn't a blob here (or not one the caller may read): saved over nothing it read.
    if (r.status === 404)
      return refuse(409, "changed", "base: not a blob of this wiki's pages");
    return refuse(503, "unavailable", "engine: " + r.message);
  }
  const v = r.value;
  if ("merged" in v) return { merged: fromBase64(v.merged) };
  return {
    draft: dec.decode(fromBase64(v.draft)),
    passages: v.passages.map((p) => ({
      line: p.line,
      draftLine: p.draftLine,
      draftLines: p.draftLines,
      base: p.base,
      theirs: p.theirs,
      ours: p.ours,
    })),
  };
}

// Uint8Array.fromBase64 and toBase64 are in workerd, but not yet in the lib this package types
// against (es2024): these until it moves to esnext.
const fromBase64 = (b64: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export type { WikiSyncMessage as SyncMessage };
export { follow, make, pages, purge, savePage, sync, syncStep };

// A wiki's pages by what they say (program#442; projects/platform/notebooks/wiki-search.md in the
// program repository): the index in the wiki's own object, brought up to its default branch a step at
// a time, and the search that reads it.
//
// - A step reads the branch's files (one engine call), forgets the pages that changed or went, then
//   reads and indexes at most STEP_PAGES of those missing (one more). What's left is the difference
//   between the files and the rows, so there's no list to keep: a step that fails, or never ran,
//   leaves the next one the same work.
// - A search takes a step itself when the index is behind. So a page saved a moment ago is found, and
//   so are the pages of a wiki from before the index, or just restored, with no backfill to run. A
//   wiki with more to read than that says so (`state`), and the queue finishes it.
// - A change to the branch queues a step INDEX_DELAY_MS on, so a burst takes one, and most searches
//   find nothing to do.
// - What a change took out of a page leaves the index before anything new is read for it.
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  CodeActions,
  CodeGranted,
  CodeTreeEntry,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { files, headOf } from "./wiki-files.ts";
import { titleOf, WikiIndex } from "./wiki-links.ts";
import * as WikiIndexSql from "./wiki-index-sql.ts";
import { noteShare } from "./wiki-index-note.ts";
import { wikiPort } from "./wiki-port.ts";
import * as Wiki from "./wiki.ts";
import { SEARCH_TEXT } from "../tenant/ingest/ingest.ts";
import { linesOf, matchOf, showing, unmarked } from "./wiki-query.ts";
import type { IndexMessage } from "./wiki-index-note.ts";

/** Pages one step reads, and their bytes: the engine's own limits for one read (code.rs MAX_BLOBS). */
const STEP_PAGES = 100;
const STEP_BYTES = 4 << 20;
/** A longer page is found by its title alone (code.rs MAX_BLOB_TEXT). */
const MAX_INDEXED_BYTES = 256 << 10;

const PER_PAGE = 30;
const MAX_PER_PAGE = 50;

/** The default branch's tip now. */
const tipOf = (context: Repo.Context): string | undefined =>
  headOf(context).tip;

/** A page as the branch has it. */
interface Wanted {
  readonly path: string;
  readonly title: string;
  readonly entry: CodeTreeEntry;
}

/** The pages among `entries`, as the wiki lists them: one a name, less the wiki's own files. */
function wantedOf(entries: readonly CodeTreeEntry[]): Map<string, Wanted> {
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const wanted = new Map<string, Wanted>();
  for (const [name, path] of new WikiIndex([...byPath.keys()]).files) {
    const entry = byPath.get(path);
    if (entry !== undefined)
      wanted.set(path, { path, title: titleOf(name), entry });
  }
  return wanted;
}

/** The first of `missing` one read can take. */
function batchOf(missing: readonly Wanted[]): Wanted[] {
  const batch: Wanted[] = [];
  let bytes = 0;
  for (const w of missing.slice(0, STEP_PAGES)) {
    const size = w.entry.size ?? 0;
    const read = size > MAX_INDEXED_BYTES ? 0 : size;
    if (batch.length > 0 && bytes + read > STEP_BYTES) break;
    bytes += read;
    batch.push(w);
  }
  return batch;
}

/**
 * One step toward the default branch's tip: ≤2 engine calls. Whether the index is whole at the tip
 * after it; not when pages are left, or when the branch moved meanwhile. Throws when the engine fails,
 * the index no further from the tip than it was.
 */
async function step(context: Repo.Context): Promise<boolean> {
  const { sql, storage } = context;
  const tip = tipOf(context);
  if (tip === undefined) {
    // No branch to read: a wiki before its first page, or one whose branch was deleted.
    storage.transactionSync(() => {
      WikiIndexSql.clear(sql);
    });
    return true;
  }
  if (WikiIndexSql.selectIndexed(sql)?.tip === tip) return true;
  const grant: CodeGranted = await codeGrant(context, null);
  const listed = await files(context, grant, tip);
  const wanted = wantedOf(listed.entries);
  const { truncated } = listed;
  const missing = storage.transactionSync(() => {
    // Moved meanwhile: the step for where it is now decides what stays.
    if (tipOf(context) !== tip) return undefined;
    const have = WikiIndexSql.selectBlobs(sql);
    const gone = [...have].filter(
      ([path, blob]) => wanted.get(path)?.entry.oid !== blob,
    );
    WikiIndexSql.deletePages(
      sql,
      gone.map(([path]) => path),
    );
    for (const [path] of gone) have.delete(path);
    const left = [...wanted.values()].filter((w) => !have.has(w.path));
    if (left.length === 0) WikiIndexSql.setIndexed(sql, { tip, truncated });
    return left;
  });
  if (missing === undefined) return false;
  if (missing.length === 0) return true;
  const batch = batchOf(missing);
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    grant,
    "blobs",
    { commit: tip, paths: batch.map((w) => w.path) },
  );
  if (!r.ok) throw new Error("the engine's blobs answered " + r.message);
  const read = new Map(r.value.files.map((f) => [f.path, f]));
  return storage.transactionSync(() => {
    if (tipOf(context) !== tip) return false;
    for (const { path, title, entry } of batch)
      WikiIndexSql.insertPage(sql, {
        path,
        blob: entry.oid,
        title,
        body: unmarked(read.get(path)?.text ?? ""),
      });
    if (batch.length < missing.length) return false;
    WikiIndexSql.setIndexed(sql, { tip, truncated });
    return true;
  });
}

/** Have a step run at `at`, or sooner if one waits for sooner. */
function enqueue(sql: SqlStorage, at: number): void {
  QueueSql.ensure<IndexMessage>(
    sql,
    { type: "wiki/index" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * A step, and another queued while there's more to read. An engine that fails is left to the next
 * change or search, which find the same work: a queued message that failed would hold up wiki/sync.
 */
async function advance(context: Repo.Context): Promise<void> {
  try {
    if (!(await step(context))) enqueue(context.sql, Date.now());
    else if (WikiIndexSql.selectToShare(context.sql, 1).length > 0)
      noteShare(context.sql, Date.now());
  } catch (error) {
    console.warn(
      `wiki index of r${String(context.entity.repoId)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** A share that failed tries again this long after. */
const SHARE_RETRY_MS = 60_000;

/**
 * wiki/share: at most MAX_SHARED pages the repository hasn't had, handed to it for its stream to its
 * Tenant (searches across wikis, program#442), and another queued while more are left. Never throws:
 * a failure leaves the marks, and tries again a minute on, so it never holds up wiki/sync or wiki/index.
 */
async function share(context: Repo.Context): Promise<void> {
  const { entity, sql, storage } = context;
  if (entity.state !== "live" || entity.wikiOf === null) return;
  const parentId = entity.wikiOf;
  const sending = WikiIndexSql.selectToShare(sql, Wiki.MAX_SHARED);
  if (sending.length === 0) return;
  try {
    await (context.ports.wikis ?? wikiPort(context.env)).share(parentId, {
      wikiId: entity.repoId,
      pages: sending.map(({ path, page }) => ({
        path,
        page:
          page === undefined
            ? null
            : {
                title: page.title,
                text: page.body.slice(0, SEARCH_TEXT),
                updatedAt: null,
                updatedBy: null,
              },
      })),
    });
  } catch (error) {
    console.warn(
      `wiki share of r${String(entity.repoId)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    noteShare(sql, Date.now() + SHARE_RETRY_MS);
    return;
  }
  storage.transactionSync(() => {
    WikiIndexSql.clearShared(sql, sending);
    if (sending.length === Wiki.MAX_SHARED) noteShare(sql, Date.now());
  });
}

/** wiki/index: one step. */
async function receive(context: Repo.Context): Promise<void> {
  if (context.entity.state !== "live" || context.entity.wikiOf === null) return;
  await advance(context);
}

/**
 * `GET /wiki/search` in a wiki: the pages that say `q`, best first, each with the lines that do. can()
 * ≤2, and a step's 2 when the index is behind.
 */
async function search(
  access: Repo.ContextAccess,
  ask: Wiki.Search,
): Promise<Wiki.Found> {
  const { context } = access;
  const refuse = (message: string): never => {
    throw new HttpError({ status: 422, type: "validation", message });
  };
  if (context.entity.wikiOf === null)
    return refuse("this repository isn't a wiki");
  await can(access, "contents:read");
  const q = matchOf(ask.q);
  if (!q.ok) return refuse(q.message);
  await advance(context);
  const { sql } = context;
  const tip = tipOf(context);
  const indexed = WikiIndexSql.selectIndexed(sql);
  const limit = Math.min(ask.perPage ?? PER_PAGE, MAX_PER_PAGE);
  const found = WikiIndexSql.selectFound(
    sql,
    q.match,
    limit,
    ((ask.page ?? 1) - 1) * limit,
  );
  const filed = WikiIndexSql.selectFiles(
    sql,
    found.map((f) => f.id),
  );
  return {
    state:
      tip === undefined || indexed?.tip === tip
        ? "current"
        : indexed === undefined
          ? "new"
          : "behind",
    truncated: indexed?.truncated ?? false,
    total: WikiIndexSql.countMatches(sql, q.match),
    pages: found.map((page) => {
      const file = filed.get(page.id);
      if (file === undefined) throw new Error("a matched page has no row");
      const [title] = linesOf(page.title);
      return {
        name: (file.path.split("/").at(-1) ?? file.path).slice(0, -3),
        path: file.path,
        blob: file.blob,
        title: title?.text ?? "",
        titleRanges: title?.ranges ?? [],
        lines: showing(page.body),
        score: page.score,
      };
    }),
  };
}

export { receive, search, share, step };

// What a thread may show of the repositories it names, asked as it's read. A thread was told to
// someone who read its repository then, and that can change. A thread whose repository its reader
// can't read now is left out, and done, so the count follows (GitHub drops it too). One whose
// repository couldn't be checked just then shows its type and nothing of what it says, and is asked
// about again on the next read. A public issue elsewhere that referenced it shows what it wrote only
// while its own repository can be read.
import * as AsksSql from "../asks/asks-sql.ts";
import type * as Ctx from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import { accessAmong, type Access } from "../readable-ops.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as ThreadsSql from "./threads-sql.ts";

/** Where a subject with no page to open is read (github-shapes' INBOX_PAGE). */
const NO_PAGE = "/notifications";

/**
 * The repositories a thread names, its own first. An invitation's isn't asked about: it's how
 * someone who can't read the repository yet is told of it.
 */
function reposOf(t: Inbox.Thread): number[] {
  const ids =
    t.repo === null || t.subject.type === "RepositoryInvitation"
      ? []
      : [t.repo.repoId];
  for (const c of t.change?.items ?? [])
    if (
      c.kind === "referenced" &&
      c.from === "public" &&
      c.repoId !== undefined
    )
      ids.push(c.repoId);
  return ids;
}

/** Why a repository isn't named; undefined where it is, or it's gone and has no name to give. */
const hiddenBy = (a: Access | undefined): Inbox.Hidden | undefined =>
  a === "read" ? undefined : a;

/**
 * The thread as its reader may see it now; null when its repository can't be read now. One that
 * couldn't be checked keeps only what says when and why it came: no title, words or actor.
 */
function hide(
  t: Inbox.Thread,
  access: ReadonlyMap<number, Access>,
): Inbox.Thread | null {
  const asked = new Set(reposOf(t));
  const why = (repoId: number): Inbox.Hidden | undefined =>
    asked.has(repoId) ? hiddenBy(access.get(repoId)) : undefined;
  const own = t.repo === null ? undefined : why(t.repo.repoId);
  if (own === "unreadable") return null;
  if (own === "unchecked")
    return {
      ...t,
      repo: null,
      hidden: own,
      subject: { type: t.subject.type, title: "", url: NO_PAGE },
      actor: null,
      relation: null,
      role: null,
      watch: null,
      change: null,
      text: null,
    };
  const items = t.change?.items.map((c): Inbox.Change => {
    if (
      c.kind !== "referenced" ||
      c.from !== "public" ||
      c.repoId === undefined
    )
      return c;
    const by = why(c.repoId);
    if (by === undefined) return c;
    return {
      kind: "referenced",
      from: by === "unreadable" ? "private" : "unchecked",
    };
  });
  const change =
    t.change === null || items === undefined
      ? null
      : { ...t.change, items, text: SlotsOps.lineOf(items) };
  return { ...t, change };
}

/**
 * Threads a read is done with at most: a thread's row, its slot and its asks, with their index entries,
 * are about 8 rows written, so a page's reads stay within the list's ceiling (GET /threads, 80 written).
 * The rest are left out all the same, and done by a later read.
 */
const FORGET_AT_ONCE = 10;

/** Done with the threads the reader can't read now, as a delivery is: they're never shown again. */
function forget(context: Ctx.Context, threadIds: readonly number[]): void {
  if (threadIds.length === 0) return;
  const { sql } = context;
  context.storage.transactionSync(() => {
    for (const threadId of threadIds.slice(0, FORGET_AT_ONCE)) {
      const key = ThreadsSql.done(sql, threadId);
      if (key === undefined) continue;
      SlotsSql.drop(sql, key);
      AsksSql.forget(sql, key);
    }
  });
}

/**
 * One thread, as its reader may see it now: the directory's Tenants, then at most ten calls. Null
 * when its repository can't be read now (and it's done).
 */
async function namedThread(
  context: Ctx.Context,
  t: Inbox.Thread,
): Promise<Inbox.Thread | null> {
  const { access } = await accessAmong(context, [reposOf(t)]);
  const shown = hide(t, access);
  if (shown === null) forget(context, [t.threadId]);
  return shown;
}

/**
 * A page of threads, each as its reader may see it now, without those it can't read now (and done
 * with them), so a page may be short. It ends before the thread that would take an eleventh Tenant
 * call, and `next` goes on from the last thread it looked at.
 */
async function namedPage(
  context: Ctx.Context,
  page: Inbox.ThreadsAnswer,
): Promise<Inbox.ThreadsAnswer> {
  const { access, taken } = await accessAmong(
    context,
    page.threads.map(reposOf),
  );
  const threads = page.threads.slice(0, taken);
  const last = threads.at(-1);
  const shown: Inbox.Thread[] = [];
  const gone: number[] = [];
  for (const t of threads) {
    const s = hide(t, access);
    if (s === null) gone.push(t.threadId);
    else shown.push(s);
  }
  forget(context, gone);
  return {
    ...page,
    threads: shown,
    next:
      threads.length < page.threads.length && last !== undefined
        ? String(last.updatedAt) + "." + String(last.threadId)
        : page.next,
  };
}

export { hide, namedPage, namedThread, reposOf };

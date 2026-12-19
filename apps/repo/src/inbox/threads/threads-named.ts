// What a thread may say of the repositories it names. It was told to someone who read them then; a
// front names them as the directory has them today. So as threads are read, each repository the
// reader no longer reads loses its name and its links, and the thread stays: what it's about and
// what was said are what its reader was told, and reading it or being done with it still works.
import type * as Ctx from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import { accessAmong, type Access } from "../readable-ops.ts";
import * as SlotsOps from "../slots/slots-ops.ts";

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

/** The thread as its reader may see it now. */
function hide(
  t: Inbox.Thread,
  access: ReadonlyMap<number, Access>,
): Inbox.Thread {
  const asked = new Set(reposOf(t));
  const why = (repoId: number): Inbox.Hidden | undefined =>
    asked.has(repoId) ? hiddenBy(access.get(repoId)) : undefined;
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
  const hidden = t.repo === null ? undefined : why(t.repo.repoId);
  if (hidden === undefined) return { ...t, change };
  return {
    ...t,
    change,
    repo: null,
    hidden,
    subject: { type: t.subject.type, title: t.subject.title, url: NO_PAGE },
  };
}

/** One thread, as its reader may see it now: the directory's Tenants, then at most ten calls. */
async function namedThread(
  context: Ctx.Context,
  t: Inbox.Thread,
): Promise<Inbox.Thread> {
  const { access } = await accessAmong(context, [reposOf(t)]);
  return hide(t, access);
}

/**
 * A page of threads, each as its reader may see it now. The page ends before the thread that would
 * take an eleventh Tenant call, and `next` goes on from there.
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
  return {
    ...page,
    threads: threads.map((t) => hide(t, access)),
    next:
      threads.length < page.threads.length && last !== undefined
        ? String(last.updatedAt) + "." + String(last.threadId)
        : page.next,
  };
}

export { hide, namedPage, namedThread, reposOf };

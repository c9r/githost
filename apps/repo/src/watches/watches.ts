// The watches aspect's types (program notebooks/watches.md, watches-port.md): a principal asks to
// hear when someone else changes paths it depends on (AGENTS.md, a plan, a status) on one ref of
// this repository. The Repo keeps the index and rings; the watcher's Inbox keeps the thread, which
// rings once and then holds until it's read (inbox/slots), and the principal's copy of its list.
import type * as Repo from "../repo/repo.ts";

/** Globs one watch holds at most. */
const WATCH_GLOBS = 10;
/** Globs one repository holds at most, over every watcher: the bound on one match's read. */
const REPO_GLOBS = 1000;
/** Watches one ring step tells at most (one outbox put each). */
const RING_PAGE = 50;
/** Matched paths one notification names; the rest are counted. */
const NAMED_PATHS = 5;
/** Changed paths an update carries at most (plat-actors' cap); past it the set is `truncated`. */
const CHANGED_MAX = 1000;
/** A watch's id, as the caller names it in the URL (the Inbox's own pattern). */
const WATCH_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Which watch: its watcher and the id they named it. */
interface WatchRef {
  readonly accountId: Repo.AccountId;
  readonly watchId: string;
}

/** What a caller sets: globs on a ref (null: the default branch). */
interface WatchDef {
  /** A full ref (`refs/heads/x`), or null for the default branch, whatever it's named. */
  readonly ref: string | null;
  readonly paths: readonly string[];
}

interface WatchVal extends WatchRef, WatchDef {
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** `PUT /watches/:id`'s answer: the watch, and whether this made it. */
interface WatchPutAnswer {
  readonly watch: WatchVal;
  readonly created: boolean;
}

/** `GET /watches`: the caller's watches here, by id. */
interface WatchesPage {
  readonly watches: readonly WatchVal[];
}

/** A watch matched by an update: who, which, and the changed paths its globs match. */
interface WatchMatched extends WatchRef {
  readonly paths: readonly string[];
  /** The update's paths weren't all known, and this watch is told wide, matched or not. */
  readonly wide: boolean;
}

export type {
  WatchRef as Ref,
  WatchDef as Def,
  WatchVal as Val,
  WatchPutAnswer as PutAnswer,
  WatchesPage as Page,
  WatchMatched as Matched,
};
export {
  WATCH_GLOBS,
  REPO_GLOBS,
  RING_PAGE,
  NAMED_PATHS,
  CHANGED_MAX,
  WATCH_ID,
};

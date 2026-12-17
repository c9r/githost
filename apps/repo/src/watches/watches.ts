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

/** A thing a watch can wait on, once, and its id: `run/41`, `commit/<sha>`, `issue/12`, `pull/7`. */
type WatchThingKind = "run" | "commit" | "issue" | "pull";
type WatchThing = `${WatchThingKind}/${string}`;
/** Characters of the watcher's reason at most. */
const WHY_MAX = 500;
/** Things one account waits on at once in a repository, and everyone together. */
const ONCE_EACH = 50;
const ONCE_REPO = 10_000;
/** How long a watch waits before it says the thing didn't happen: 30 days. */
const ONCE_MS = 30 * 86_400_000;

/** What makes a watch one that answers once, and is gone: the thing it waits on, in place of paths. */
interface WatchOnce {
  readonly thing: WatchThing;
  /** Why they asked, in their own words: they're told it with the answer. */
  readonly why: string;
  /** When they're told it didn't happen. */
  readonly expiresAt: number;
}

/** What came of a thing. */
interface WatchDone {
  /** What happened, in githost's words: "finished: failure", "merged". */
  readonly what: string;
  /** What `by` did where it isn't `what` itself ("started" a build); else "". */
  readonly how: string;
  /** Who did it, as the record has it. */
  readonly by: Repo.Actor | null;
}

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
  /** Set on a watch that answers once: its `ref` is null and its `paths` empty. */
  readonly once?: WatchOnce | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** `PUT /watches/:id`'s answer: the watch, and whether this made it. */
interface WatchPutAnswer {
  readonly watch: WatchVal;
  readonly created: boolean;
}

/**
 * `PUT /watches/:id/once`'s answer: the watch and what it waits for, in words; or, for a thing done
 * already, what came of it, and nothing is kept.
 */
type WatchOnceAnswer =
  | { readonly watch: WatchVal; readonly waitsFor: string }
  | { readonly done: WatchDone };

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
  WatchThing as Thing,
  WatchThingKind as ThingKind,
  WatchOnce as Once,
  WatchDone as Done,
  WatchOnceAnswer as OnceAnswer,
};
export {
  WATCH_GLOBS,
  REPO_GLOBS,
  RING_PAGE,
  NAMED_PATHS,
  CHANGED_MAX,
  WATCH_ID,
  WHY_MAX,
  ONCE_EACH,
  ONCE_REPO,
  ONCE_MS,
};

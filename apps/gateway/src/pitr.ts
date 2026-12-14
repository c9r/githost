// Point-in-time recovery of one Durable Object (docs/selfhost/backup.md, "On a bad day"): Cloudflare keeps
// 30 days of every SQLite-backed object's history. Recovery is two calls on the object, from an
// administrator's request: `pitr` names the moment (a time, or a bookmark such as an earlier
// recovery's `undo`) and has the next session start there; `restart` ends this session so the
// next request opens the recovered one. Local development (workerd) has no history, so there the
// first call fails, and the API says so.
import type { DurableObjectStorage } from "@cloudflare/workers-types";

/** Where to recover to: a time (ms since the epoch) or a bookmark. */
export type PitrTarget = { at: number } | { bookmark: string };

export interface PitrResult {
  /** The bookmark recovered to. */
  bookmark: string;
  /** The bookmark of the state just before recovery: recover to it to undo this one. */
  undo: string;
}

/** Arrange for the next session to start at `to`. Nothing changes until the object restarts. */
export async function pitrPrepare(
  storage: DurableObjectStorage,
  to: PitrTarget,
): Promise<PitrResult> {
  const bookmark =
    "bookmark" in to ? to.bookmark : await storage.getBookmarkForTime(to.at);
  const undo = await storage.onNextSessionRestoreBookmark(bookmark);
  return { bookmark, undo };
}

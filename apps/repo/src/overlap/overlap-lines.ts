// A push's overlap lines in words (program notebooks/overlap.md; main's overlap/store.ts remoteLines):
// "src/map.ts is also changed by scout for ines on scout/warm-tiles, pushed 20 min ago". The Repo
// answers the push's commit with ids (Overlap.Work); RepoService names them in one directory call
// and writes the lines here. A name it can't have in time is left out: a push never fails for one.
// Pure.
import type * as Overlap from "./overlap.ts";

/** Characters a line carries at most. */
const LINE_CHARS = 200;
/** Characters of its path a line keeps at least, however long the names beside it. */
const PATH_CHARS = 40;

/** `s`, at most `max` characters, "…" for what's cut from its end. */
const cut = (s: string, max: number = LINE_CHARS): string =>
  s.length <= max ? s : s.slice(0, max - 1) + "…";

/** How long ago `at` was. */
function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${String(Math.floor(s / 60))} min ago`;
  if (s < 86_400) return `${String(Math.floor(s / 3600))} h ago`;
  const d = Math.floor(s / 86_400);
  return `${String(d)} day${d === 1 ? "" : "s"} ago`;
}

/** Other work on a path, as the pusher reads it. `who`: "scout for ines", null when not known. */
function workLine(w: Overlap.Work, who: string | null, now: number): string {
  const rest =
    " is also changed" +
    (who === null ? "" : " by " + who) +
    ` on ${w.on}, pushed ${ago(w.pushedAt, now)}`;
  // A long path keeps its end, the file's name, so who and when still show.
  const room = Math.max(PATH_CHARS, LINE_CHARS - rest.length);
  const path =
    w.path.length <= room
      ? w.path
      : "…" + w.path.slice(w.path.length - room + 1);
  return cut(path + rest);
}

export { cut, workLine };

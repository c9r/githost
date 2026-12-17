// A transcript page read for people: the harness's lines parsed into the conversation's rows
// (lib/transcript.ts), and everything in it that's Markdown (what the agent said, its brief, the
// messages delivered to it) rendered by the one renderer issues use (lib/repo/collab.ts `bodies`),
// in the repository of the session's goal, so `#n`, `@name` and commit ids link as they do there.
//
// Bounds, in subrequests: the repository by name 1 (goalRepo), then bodies' 3 at most (rowsOf),
// and none when the page has no words or the session has no goal in a repository. A render that's refused (a goal in
// a repository the viewer can't read) leaves the words as text, never fails the page.
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import { bodies, onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import { readerOf } from "../harness/harnesses";
import { markdownOf, type Answer, type Row } from "../transcript";
import type { TranscriptChunk } from "./sessions";

/** A chunk of a transcript as the page and its tail show it. */
export interface TranscriptRows {
  readonly from: number;
  readonly rows: Row[];
  /** Answers to tools on earlier pages. */
  readonly answers: Answer[];
  /** The number of the first line of the next chunk. */
  readonly line: number;
  readonly next: number | null;
  readonly final: boolean;
  readonly end: number;
}

/** The calls `rowsOf` makes at most. */
export const ROWS_CALLS = 3;

/** The repository a session's goal is in, as the render and the goal's title need it. */
export interface GoalRepo {
  readonly repoId: number;
  readonly full: string;
}

/** `full` (`owner/name`) found in the directory, or null: 1 call. */
export async function goalRepo(
  s: Services,
  full: string | null,
): Promise<GoalRepo | null> {
  if (full === null || !/^[\w.-]+\/[\w.-]+$/.test(full)) return null;
  const [owner, name] = full.split("/");
  s.budget.spend("directory repo by name");
  const found = await repoByName(await s.directory(), owner ?? "", name ?? "");
  return found === undefined ? null : { repoId: found.id, full };
}

/** The title of issue `number` in `repo`, or null where the viewer can't read it: 1 call. */
export async function goalTitle(
  s: Services,
  repo: GoalRepo,
  number: number,
): Promise<string | null> {
  try {
    const issue = await onRepo(s, "repo issue", (a) =>
      IssuesClient.get(a, repo.repoId, number),
    );
    return issue.title;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return null;
  }
}

/**
 * `chunk`'s rows, read by `harness`'s adapter (the session's), its lines numbered from `line`, its
 * words rendered in `repo` (where its work is; null renders nothing, and the words read as text).
 */
export async function rowsOf(
  s: Services,
  chunk: TranscriptChunk,
  line: number,
  harness: string,
  repo: GoalRepo | null,
): Promise<TranscriptRows> {
  const parsed = readerOf(harness).parse(chunk.text, line);
  const words = markdownOf(parsed.rows);
  if (repo !== null && words.length > 0) {
    try {
      const html = await bodies(
        s,
        repo,
        words.map((w) => w.text),
      );
      words.forEach((w, i) => w.set(html[i]));
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
    }
  }
  return {
    from: chunk.from,
    rows: parsed.rows,
    answers: parsed.answers,
    // A chunk ends at a line's end (transcriptPage), so nothing waits for the next.
    line: parsed.next,
    next: chunk.next,
    final: chunk.final,
    end: chunk.end,
  };
}

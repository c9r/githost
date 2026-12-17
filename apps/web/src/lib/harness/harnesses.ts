// The harnesses githost can read a session's transcript from, by the run's `harness` (a session's
// `harness`, auth's HARNESS): the one table every reader of a transcript goes through, so a new
// harness is a row here and an adapter beside it, never a branch elsewhere.
import type { Parsed, TranscriptReader } from "../transcript.ts";
import { claudeCode } from "./claude-code.ts";

const HARNESSES: Readonly<Record<string, TranscriptReader>> = {
  "claude-code": claudeCode,
};

/** A harness githost has no adapter for: its transcript says so once, rather than showing its log raw. */
const unread = (harness: string): TranscriptReader => ({
  parse: (text: string, from = 1): Parsed => {
    const lines = text.split("\n");
    const rest = lines.pop() ?? "";
    return {
      rows:
        from === 1
          ? [
              {
                kind: "note",
                n: from,
                at: null,
                text: `githost can't read a ${harness} transcript yet; the raw log has all of it.`,
              },
            ]
          : [],
      rest,
      next: from + lines.length,
      answers: [],
    };
  },
});

/** The reader for transcripts of `harness`. */
export function readerOf(harness: string): TranscriptReader {
  return HARNESSES[harness] ?? unread(harness);
}

// A job's log, split by step. The runner (crates/runner) writes GitHub's format: every line
// "<ISO time> <text>", each step opening with "##[group]Run <command>" … "##[endgroup]", and
// what comes before the first step is the job's setup. Steps that never ran (skipped) write
// nothing, so sections go to the steps that ran, in order. Pure: the job page renders with it
// on the server and the live island with it in the browser.
import type { CiStep } from "./api";

export interface LogLine {
  /** 1-based, across the whole log (stable while the log grows). */
  n: number;
  text: string;
  /** The line opens a group (`##[group]`), a heading the reader can scan for. */
  group?: boolean;
  /** `##[error]` / `##[warning]` lines. */
  level?: "error" | "warning";
}
export interface LogSection {
  /** Sort key: the step's number (0: setup). */
  key: number;
  /** The step this is (null: the job's setup, or a step the job's list doesn't have yet). */
  step: CiStep | null;
  title: string;
  lines: LogLine[];
}

const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/** Lines of `text`, numbered from `from`. An unfinished last line is returned as `rest`. */
export function lines(text: string, from = 1): { lines: LogLine[]; rest: string } {
  const parts = text.split("\n");
  const rest = parts.pop() ?? "";
  // `##[endgroup]` only closes a group: it isn't shown, nor numbered.
  const shown = parts.map((raw) => raw.replace(/\r$/, "").replace(STAMP, "")).filter((t) => t !== "##[endgroup]");
  return {
    lines: shown.map((t, i) => {
      const n = from + i;
      if (t.startsWith("##[group]")) return { n, text: t.slice(9), group: true };
      if (t.startsWith("##[error]")) return { n, text: t.slice(9), level: "error" as const };
      if (t.startsWith("##[warning]")) return { n, text: t.slice(11), level: "warning" as const };
      return { n, text: t };
    }),
    rest,
  };
}

/** Group numbered lines by step. `steps` is the job's steps (GitHub's numbering). */
export function sections(all: LogLine[], steps: CiStep[]): LogSection[] {
  const ran = steps.filter((s) => s.conclusion !== "skipped" && s.status !== "queued");
  const out: LogSection[] = [{ key: 0, step: null, title: "Set up job", lines: [] }];
  let i = 0;
  for (const l of all) {
    if (l.group && l.text.startsWith("Run ")) {
      const step = ran[i++] ?? null;
      const key = step?.number ?? out[out.length - 1].key + 0.5;
      out.push({ key, step, title: step?.name ?? l.text.slice(4), lines: [] });
    }
    out[out.length - 1].lines.push(l);
  }
  // Steps that ran but wrote nothing yet (the one starting now) still get a section, and
  // skipped steps one in their place, empty.
  for (; i < ran.length; i++) out.push({ key: ran[i].number, step: ran[i], title: ran[i].name, lines: [] });
  for (const s of steps) if (!ran.includes(s)) out.push({ key: s.number, step: s, title: s.name, lines: [] });
  out.sort((a, b) => a.key - b.key);
  if (out[0].step === null && out[0].key === 0 && out[0].lines.length === 0) out.shift();
  return out;
}

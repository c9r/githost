// A job's log, split by step. The runner (crates/runner) writes GitHub's format: every line
// "<ISO time> <text>", each step opening with "##[group]Run <command>" … "##[endgroup]", and
// what comes before the first step is the job's setup. Steps that never ran (skipped) write
// nothing, so sections go to the steps that ran, in order. Pure: the job page renders with it
// on the server and the live island with it in the browser.
import type { CiStep } from "./ci";

/** A run of text in one style: `c` is space-separated classes (a-red, a-b, …), or absent for plain. */
export interface Span {
  text: string;
  c?: string | undefined;
}

export interface LogLine {
  /** 1-based, across the whole log (stable while the log grows). */
  n: number;
  /** The line's text, with terminal escape sequences removed. */
  text: string;
  /** The text in styled runs, when the line had ANSI colors (SGR); absent for plain lines. */
  spans?: Span[] | undefined;
  /** The line opens a group (`##[group]`), a heading the reader can scan for. */
  group?: boolean | undefined;
  /** `##[error]` / `##[warning]` lines. */
  level?: "error" | "warning" | undefined;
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

// ---- ANSI ----
// Tools write color under FORCE_COLOR (vitest, cargo, pnpm). SGR colors map to the theme's
// text tokens (held at 4.5:1 or more in both themes by test/contrast.test.ts), not xterm's
// palette: red → danger, green → success, yellow → attention, blue and cyan → accent,
// magenta → done, black and dim → muted, white → default. Backgrounds and 256/true colors
// other than the basic 16 are dropped; every other escape sequence and control byte is removed.

/** CSI (ESC [ … final), OSC/DCS/APC/PM strings (to BEL or ST), two-byte escapes, C0 controls but tab. */
const ESC = "\u001b";
const BEL = "\u0007";
const CONTROLS = "\u0000-\u0008\u000b-\u001f\u007f";
const HAS_CONTROL = new RegExp(`[${CONTROLS}]`);
const ESCAPES = new RegExp(
  `${ESC}\\[([0-9;:?<=>]*)[ -/]*([@-~])|${ESC}[\\]P^_X][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?|${ESC}[ -/]*[0-~]?|[${CONTROLS}]`,
  "g",
);
const BASIC = [
  "muted",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
];

/** The SGR state carried from one escape to the next (and across lines, as a terminal does). */
export interface Sgr {
  fg?: string | undefined;
  b?: boolean | undefined;
  dim?: boolean | undefined;
  i?: boolean | undefined;
  u?: boolean | undefined;
}

/** Basic color `n` (0–7) as the foreground. */
function setFg(st: Sgr, n: number): void {
  const fg = BASIC[n];
  if (fg === undefined) delete st.fg;
  else st.fg = fg;
}

function applySgr(st: Sgr, params: string): Sgr {
  const ps =
    params === ""
      ? [0]
      : params.split(/[;:]/).map((x) => (x === "" ? 0 : Number(x)));
  const out = { ...st };
  for (let k = 0; k < ps.length; k++) {
    const p = ps[k];
    if (p === undefined) break;
    if (p === 0) {
      delete out.fg;
      delete out.b;
      delete out.dim;
      delete out.i;
      delete out.u;
    } else if (p === 1) out.b = true;
    else if (p === 2) out.dim = true;
    else if (p === 3) out.i = true;
    else if (p === 4) out.u = true;
    else if (p === 22) {
      delete out.b;
      delete out.dim;
    } else if (p === 23) delete out.i;
    else if (p === 24) delete out.u;
    else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) setFg(out, p % 10);
    else if (p === 39) delete out.fg;
    else if (p === 38 || p === 48) {
      // 38;5;n or 38;2;r;g;b (and 48 for backgrounds, dropped).
      if (ps[k + 1] === 5) {
        const n = ps[k + 2];
        if (p === 38 && n !== undefined && n < 16) setFg(out, n % 8);
        else if (p === 38) delete out.fg;
        k += 2;
      } else if (ps[k + 1] === 2) {
        if (p === 38) delete out.fg;
        k += 4;
      }
    }
  }
  return out;
}

const classOf = (st: Sgr): string | undefined => {
  const c = [
    st.fg !== undefined && st.fg !== "white" ? `a-${st.fg}` : "",
    st.dim === true && st.fg === undefined ? "a-muted" : "",
    st.b === true ? "a-b" : "",
    st.i === true ? "a-i" : "",
    st.u === true ? "a-u" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return c !== "" ? c : undefined;
};

/**
 * One raw line → its plain text and, if it had color, styled spans. `st` is the SGR state the
 * line starts in; the state it ends in is returned. A carriage return keeps what follows it
 * (a progress bar's last frame).
 */
export function ansi(
  raw: string,
  st: Sgr = {},
): { text: string; spans?: Span[] | undefined; st: Sgr } {
  const cr = raw.lastIndexOf("\r");
  // Escapes before the last CR still set the state; their text was overwritten.
  if (cr >= 0) {
    for (const [, params, final] of raw.slice(0, cr).matchAll(ESCAPES))
      if (final === "m" && params !== undefined) st = applySgr(st, params);
    raw = raw.slice(cr + 1);
  }
  if (!raw.includes("\x1b") && !HAS_CONTROL.test(raw)) {
    const c = classOf(st);
    return c !== undefined && raw !== ""
      ? { text: raw, spans: [{ text: raw, c }], st }
      : { text: raw, st };
  }
  const spans: Span[] = [];
  let at = 0;
  const push = (t: string) => {
    if (t === "") return;
    const c = classOf(st);
    const last = spans[spans.length - 1];
    if (last !== undefined && last.c === c) last.text += t;
    else spans.push(c !== undefined ? { text: t, c } : { text: t });
  };
  for (const m of raw.matchAll(ESCAPES)) {
    push(raw.slice(at, m.index));
    at = m.index + m[0].length;
    const [, params, final] = m;
    if (final === "m" && params !== undefined) st = applySgr(st, params);
  }
  push(raw.slice(at));
  const text = spans.map((x) => x.text).join("");
  const styled = spans.some((x) => x.c !== undefined);
  return styled ? { text, spans, st } : { text, st };
}

/**
 * Lines of `text`, numbered from `from`. An unfinished last line is returned as `rest`, and the
 * color state the last whole line ended in as `st` (pass it back with the next chunk).
 */
export function lines(
  text: string,
  from = 1,
  st: Sgr = {},
): { lines: LogLine[]; rest: string; st: Sgr } {
  const parts = text.split("\n");
  const rest = parts.pop() ?? "";
  const out: LogLine[] = [];
  for (const raw of parts) {
    const a = ansi(raw.replace(/\r$/, "").replace(STAMP, ""), st);
    st = a.st;
    const t = a.text;
    // `##[endgroup]` only closes a group: it isn't shown, nor numbered.
    if (t === "##[endgroup]") continue;
    const n = from + out.length;
    let line: LogLine;
    const cut = (k: number): Span[] | undefined => {
      // Drop the first k characters from the spans too.
      if (a.spans === undefined) return undefined;
      const sp: Span[] = [];
      let left = k;
      for (const x of a.spans) {
        if (left >= x.text.length) {
          left -= x.text.length;
          continue;
        }
        sp.push({ ...x, text: x.text.slice(left) });
        left = 0;
      }
      return sp;
    };
    let spans: Span[] | undefined;
    if (t.startsWith("##[group]")) {
      line = { n, text: t.slice(9), group: true };
      spans = cut(9);
    } else if (t.startsWith("##[error]")) {
      line = { n, text: t.slice(9), level: "error" };
      spans = cut(9);
    } else if (t.startsWith("##[warning]")) {
      line = { n, text: t.slice(11), level: "warning" };
      spans = cut(11);
    } else {
      line = { n, text: t };
      spans = a.spans;
    }
    if (spans !== undefined) line.spans = spans;
    out.push(line);
  }
  return { lines: out, rest, st };
}

/** Group numbered lines by step. `steps` is the job's steps (GitHub's numbering). */
export function sections(all: LogLine[], steps: CiStep[]): LogSection[] {
  const ran = steps.filter(
    (s) => s.conclusion !== "skipped" && s.status !== "queued",
  );
  let cur: LogSection = { key: 0, step: null, title: "Set up job", lines: [] };
  const out: LogSection[] = [cur];
  let i = 0;
  for (const l of all) {
    if (l.group === true && l.text.startsWith("Run ")) {
      const step = ran[i++] ?? null;
      cur = {
        key: step?.number ?? cur.key + 0.5,
        step,
        title: step?.name ?? l.text.slice(4),
        lines: [],
      };
      out.push(cur);
    }
    cur.lines.push(l);
  }
  // Steps that ran but wrote nothing yet (the one starting now) still get a section, and
  // skipped steps one in their place, empty.
  for (const s of ran.slice(i))
    out.push({ key: s.number, step: s, title: s.name, lines: [] });
  for (const s of steps)
    if (!ran.includes(s))
      out.push({ key: s.number, step: s, title: s.name, lines: [] });
  out.sort((a, b) => a.key - b.key);
  const first = out[0];
  if (
    first !== undefined &&
    first.step === null &&
    first.key === 0 &&
    first.lines.length === 0
  )
    out.shift();
  return out;
}

/** How much of a long log its page's "Go to the end" opens: one range of repo's log read. */
export const LOG_END_BYTES = 1 << 20;

/** The end of a log read from byte `from`: a cut log starts at its first whole line. */
export function tailText(text: string, from: number): string {
  if (from === 0) return text;
  const nl = text.indexOf("\n");
  return nl >= 0 ? text.slice(nl + 1) : "";
}

/**
 * The most lines the live log holds: past it the oldest go, but never a step's heading, so each
 * line still sits under its step. The page says how many went.
 */
export const LOG_HOLD_LINES = 20_000;

/** `all`, less its oldest lines past `max` (step headings kept), and how many went. */
export function holdLines(
  all: LogLine[],
  max = LOG_HOLD_LINES,
): { lines: LogLine[]; dropped: number } {
  let over = all.length - max;
  if (over <= 0) return { lines: all, dropped: 0 };
  const lines: LogLine[] = [];
  let dropped = 0;
  for (const l of all) {
    if (over > 0 && !(l.group === true && l.text.startsWith("Run "))) {
      over--;
      dropped++;
      continue;
    }
    lines.push(l);
  }
  return { lines, dropped };
}

/** How long after its job ends a log may still be on its way to being stored. */
export const LOG_STORE_MS = 2 * 60_000;

/**
 * Where a live log stands once a page of it is read: `live`, more may come; `whole`, all of it was
 * read; `moved`, the whole log was stored and its live parts dropped before this reader had them
 * all; `cut`, its runner stopped reporting, so it ends where its parts do; `none`, the job ended
 * and wrote none.
 */
export type LogProgress = "live" | "whole" | "moved" | "cut" | "none";

export function logProgress(
  job: { status: string; completed_at: string | null },
  page: {
    after: number;
    complete: boolean;
    parts: number;
    next: number;
    text: string;
  },
  now: number,
): LogProgress {
  if (page.complete)
    return page.after < page.parts && page.text === "" ? "moved" : "whole";
  if (job.status !== "completed" || page.next < page.parts) return "live";
  const ended = Date.parse(job.completed_at ?? "");
  if (now - ended < LOG_STORE_MS) return "live";
  return page.parts === 0 ? "none" : "cut";
}

/** What a log that its runner never finished says, under its last line's job. */
export const LOG_CUT =
  "The log ends early: the runner stopped reporting, and githost ended the job.";

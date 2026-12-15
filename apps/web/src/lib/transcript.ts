// A session's transcript (the harness's own log: Claude Code's .jsonl, one JSON object a line)
// read into rows a person can follow: what the session was told, what it said, and each tool it
// used, with the tool's answer folded under it. Pure: the session page renders it on the server and
// the Transcript island goes on from where that stopped.

type Json = Record<string, unknown>;

export type Row =
  /** Words to the session: its first message, a delivery, a goal. */
  | { kind: "told"; n: number; at: number | null; text: string }
  /** What the session said. */
  | { kind: "said"; n: number; at: number | null; text: string }
  /** A tool it used: its name, one line saying what with, the input, and its answer when it came. */
  | {
      kind: "tool";
      n: number;
      at: number | null;
      id: string;
      name: string;
      what: string;
      input: string;
      result: string | null;
      error: boolean;
      resultAt: number | null;
    }
  /** Its thinking, folded. */
  | { kind: "thought"; n: number; at: number | null; text: string }
  /** Anything else the harness logged (a summary, a compaction, a line it couldn't read). */
  | { kind: "note"; n: number; at: number | null; text: string };

export interface Parsed {
  rows: Row[];
  /** A trailing partial line, to prefix to the next page. */
  rest: string;
  /** The number of the next line. */
  next: number;
}

const s = (v: unknown) => (typeof v === "string" ? v : "");
const t = (v: unknown) => {
  const n = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(n) ? null : n;
};

/** Text out of a message's content: a string, or blocks of which the text ones count. */
function textOf(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b) =>
      typeof b === "object" && b !== null && (b as Json).type === "text"
        ? s((b as Json).text)
        : "",
    )
    .filter((x) => x !== "")
    .join("\n\n");
}

/** A path shown from the session's folder down. */
function rel(p: string, cwd: string): string {
  if (cwd !== "" && p.startsWith(`${cwd}/`)) return p.slice(cwd.length + 1);
  return p;
}

/** One line saying what a tool was used on. */
export function toolWhat(name: string, input: Json, cwd = ""): string {
  const first = (v: string) => v.split("\n")[0] ?? "";
  switch (name) {
    case "Bash":
      return first(s(input.command));
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return rel(
        s(input.file_path) !== "" ? s(input.file_path) : s(input.notebook_path),
        cwd,
      );
    case "Grep":
    case "Glob":
      return (
        s(input.pattern) +
        (s(input.path) !== "" ? ` in ${rel(s(input.path), cwd)}` : "")
      );
    case "WebFetch":
      return s(input.url);
    case "WebSearch":
      return s(input.query);
    case "Task":
    case "Agent":
      return s(input.description) !== ""
        ? s(input.description)
        : first(s(input.prompt));
    case "TodoWrite":
      return Array.isArray(input.todos) ? `${input.todos.length} to-dos` : "";
  }
  for (const v of Object.values(input))
    if (typeof v === "string" && v !== "") return first(v);
  return "";
}

/** The tool's name as a person reads it: an MCP tool's own name, its server after it. */
export function toolName(name: string): string {
  const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  return m !== null ? `${m[2]}` : name;
}

function resultText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c))
    return c
      .map((b) =>
        typeof b === "object" && b !== null
          ? s((b as Json).text) !== ""
            ? s((b as Json).text)
            : (b as Json).type === "image"
              ? "[image]"
              : ""
          : "",
      )
      .join("\n");
  return "";
}

/**
 * Read `text` (whole lines, plus a partial one kept for later) into rows, numbering lines from
 * `from`. `open` holds tool rows still waiting for their answer, by tool id, across pages: an answer
 * on a later page fills its row in place.
 */
export function parse(
  text: string,
  from = 1,
  open: Map<string, Extract<Row, { kind: "tool" }>> = new Map(),
): Parsed {
  const parts = text.split("\n");
  const rest = parts.pop() ?? "";
  const rows: Row[] = [];
  let n = from;
  for (const line of parts) {
    const here = n++;
    if (line.trim() === "") continue;
    let o: Json;
    try {
      o = JSON.parse(line) as Json;
    } catch {
      rows.push({
        kind: "note",
        n: here,
        at: null,
        text: "A line that isn't JSON.",
      });
      continue;
    }
    const at = t(o.timestamp);
    const cwd = s(o.cwd);
    const msg = (
      typeof o.message === "object" && o.message !== null ? o.message : {}
    ) as Json;
    const type = s(o.type);
    if (type === "user") {
      const c = msg.content;
      if (
        Array.isArray(c) &&
        c.some(
          (b) =>
            typeof b === "object" &&
            b !== null &&
            (b as Json).type === "tool_result",
        )
      ) {
        for (const b of c as Json[]) {
          if (b.type !== "tool_result") continue;
          const row = open.get(s(b.tool_use_id));
          if (row !== undefined) {
            row.result = resultText(b.content);
            row.error = b.is_error === true;
            row.resultAt = at;
            open.delete(s(b.tool_use_id));
          }
        }
        continue;
      }
      const words = textOf(c);
      if (words !== "" && o.isMeta !== true)
        rows.push({ kind: "told", n: here, at, text: words });
      continue;
    }
    if (type === "assistant") {
      const c = Array.isArray(msg.content) ? (msg.content as Json[]) : [];
      for (const b of c) {
        if (b.type === "text" && s(b.text).trim() !== "")
          rows.push({ kind: "said", n: here, at, text: s(b.text) });
        else if (b.type === "thinking" && s(b.thinking).trim() !== "")
          rows.push({ kind: "thought", n: here, at, text: s(b.thinking) });
        else if (b.type === "tool_use") {
          const input = (
            typeof b.input === "object" && b.input !== null ? b.input : {}
          ) as Json;
          const name = s(b.name);
          const row: Extract<Row, { kind: "tool" }> = {
            kind: "tool",
            n: here,
            at,
            id: s(b.id),
            name: toolName(name),
            what: toolWhat(name, input, cwd),
            input: JSON.stringify(input, null, 2),
            result: null,
            error: false,
            resultAt: null,
          };
          rows.push(row);
          open.set(row.id, row);
        }
      }
      continue;
    }
    if (type === "summary") {
      rows.push({
        kind: "note",
        n: here,
        at,
        text: `Summary: ${s(o.summary)}`,
      });
      continue;
    }
    if (type === "system") {
      const words = s(o.content);
      if (words !== "") rows.push({ kind: "note", n: here, at, text: words });
    }
    // Other bookkeeping (file snapshots, queue operations) isn't shown.
  }
  return { rows, rest, next: n };
}

/** "0:42", "12:05", "1:02:05": how far into the session `at` is. */
export function into(at: number | null, start: number): string {
  if (at === null) return "";
  const d = Math.max(0, Math.round((at - start) / 1000));
  const h = Math.floor(d / 3600);
  const m = Math.floor((d % 3600) / 60);
  const sec = d % 60;
  const pad = (x: number) => String(x).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** An act of the session's, placed on the transcript: the line it follows. */
export interface Act {
  at: number;
  /** "pushed", "commented on", … */
  verb: string;
  /** What it acted on, in words, and where it is. */
  what: string;
  href: string;
  /** A short commit id or a ref, shown in mono after it. */
  code?: string | undefined;
  icon:
    | "git-commit"
    | "comment"
    | "git-pull-request"
    | "issue-opened"
    | "check-circle"
    | "git-merge";
}

/** The line each act follows: the last row at or before its time (by githost's clock). */
export function anchor<A extends Act>(
  rows: Row[],
  acts: A[],
): Map<number, A[]> {
  const out = new Map<number, A[]>();
  for (const a of acts) {
    let n: number | null = null;
    for (const r of rows) {
      // A tool's act (a push from Bash) happens while it runs: it follows the tool's start.
      if (r.at !== null && r.at <= a.at) n = r.n;
    }
    if (n === null) continue;
    out.set(n, [...(out.get(n) ?? []), a]);
  }
  return out;
}

/**
 * Whether an act at `at` is this session's. A push made with a session token records its session
 * page as its provenance (docs/api/record.md "Provenance"), and that decides, whenever it came.
 * Anything else (a comment, a push naming no session or another kind of session) counts if it
 * happened while this session ran, by githost's clock.
 */
export function ownAct(
  at: number,
  session: string | null,
  s: { start: number; end: number | null; url: string },
): boolean {
  if (session !== null && SESSION_PAGE.test(pathOf(session)))
    return sameSession(session, s.url);
  return at >= s.start && (s.end === null || at <= s.end);
}

// A session's page, its agent's login either encoded (`ada%2Fada-runs`, as githost's web links it) or
// with its slash as is (`ada/ada-runs`, as provenance writes it): compared decoded.
const SESSION_PAGE = /^\/agents\/.+\/sessions\/[0-9a-f]{20}\/?$/;
const pathOf = (url: string): string => {
  try {
    return decodeURIComponent(new URL(url, "http://x").pathname).replace(
      /\/$/,
      "",
    );
  } catch {
    return "";
  }
};

/** Whether a session URL names this session's page (on whatever host wrote it). */
export function sameSession(url: string, page: string): boolean {
  const p = pathOf(url);
  return p !== "" && p === pathOf(page);
}

export interface TranscriptPage {
  text: string;
  /** Where the next read starts; null when this page reached the end of what's stored. */
  next: number | null;
  /** How long the transcript is so far, in bytes. */
  bytes: number;
  /** This read reaches the end of a closed transcript. */
  complete: boolean;
}

/** Where a page with more after it ends: after its last line, or else before its last character. */
export function pageEnd(body: Uint8Array): number {
  const nl = body.lastIndexOf(0x0a);
  if (nl >= 0) return nl + 1;
  // One line longer than a page: cut before the last character's first byte, never inside it.
  let i = body.length - 1;
  while (i > 0 && (body[i]! & 0xc0) === 0x80) i--;
  return i > 0 ? i : body.length;
}

/**
 * The page's facts from its bytes and headers (shared with the island). A page with more after it
 * ends at a line's end, and `next` starts the following page there, so no line or character is
 * split between two pages.
 */
export function pageOf(
  body: Uint8Array,
  headers: Headers,
  offset: number,
): TranscriptPage {
  const link = headers.get("link") ?? "";
  const m = /<[^>]*[?&]offset=(\d+)[^>]*>;\s*rel="next"/.exec(link);
  // The API's next, less what this page leaves for the next one (counted from the end: a part
  // R2 lost reads as nothing, so the body can be shorter than the range it stands for).
  const end = m !== null ? pageEnd(body) : body.length;
  const bytes = Number(
    headers.get("x-githost-transcript-bytes") ?? offset + body.length,
  );
  return {
    text: new TextDecoder().decode(body.subarray(0, end)),
    next: m !== null ? Number(m[1]) - (body.length - end) : null,
    bytes,
    complete: headers.get("x-githost-transcript-complete") === "true",
  };
}

/**
 * Most of the transcript one page holds, read on from its offset: past it the island stops reading
 * and links to the page that starts where it stopped, so no page grows with the transcript.
 */
export const HOLD_BYTES = 4 << 20;

/** Whether a page from `offset` may read on from byte `at`. */
export const holds = (offset: number, at: number): boolean =>
  at - offset < HOLD_BYTES;

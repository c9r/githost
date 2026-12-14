// A session's transcript (the harness's own log: Claude Code's .jsonl, one JSON object a line)
// read into rows a person can follow: what the session was told, what it said, and each tool it
// used, with the tool's answer folded under it. Pure: the session page renders it on the server and
// the Transcript island goes on from where that stopped.

import type { GitEvent } from "./api";
import { sessionOf, refWords } from "./feedrows";
import { commitPath, issuePath, pullPath } from "./format";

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

/** An event of the agent's as an act of this session's, or null when it isn't one to show. */
export function actOf(
  e: GitEvent,
): (Act & { key: string; session: string | null }) | null {
  const key = `e${String(e.id)}`;
  if (e.type === "ref.updated") {
    if (/^0+$/.test(e.new)) return null;
    const r = refWords(e.ref);
    if (r.kind === "pull") return null;
    const s = sessionOf(e) ?? null;
    return {
      key,
      session: s,
      at: e.at,
      verb: r.kind === "tag" ? "tagged" : "pushed to",
      what: `${r.name} in ${e.repo}`,
      href: commitPath(e.repo, e.new),
      code: e.new.slice(0, 7),
      icon: "git-commit",
    };
  }
  const where = `${e.repo}#${e.number}`;
  const href = e.pull
    ? pullPath(e.repo, e.number)
    : issuePath(e.repo, e.number);
  if (e.type === "issue_comment")
    return {
      key,
      session: null,
      at: e.at,
      verb: "commented on",
      what: where,
      href,
      icon: "comment",
    };
  if (e.type === "pull_request_review")
    return {
      key,
      session: null,
      at: e.at,
      verb:
        e.state === "APPROVED"
          ? "approved"
          : e.state === "CHANGES_REQUESTED"
            ? "requested changes on"
            : "reviewed",
      what: where,
      href,
      icon: "check-circle",
    };
  if (e.type === "pull_request_review_comment")
    return {
      key,
      session: null,
      at: e.at,
      verb: "commented on",
      what: where,
      href,
      icon: "comment",
    };
  const verb =
    e.merged === true
      ? "merged"
      : e.action === "opened"
        ? "opened"
        : e.action === "closed"
          ? "closed"
          : e.action === "reopened"
            ? "reopened"
            : null;
  if (verb === null) return null;
  return {
    key,
    session: null,
    at: e.at,
    verb,
    what: where,
    href,
    icon: e.merged === true ? "git-merge" : "git-pull-request",
  };
}

/**
 * The agent's acts that came from this session: what it did between the session's start and end,
 * by githost's clock. A push that names a session (its Agent-Session trailer) counts only for the
 * session it names.
 */
export function sessionActs(
  events: GitEvent[],
  s: { id: string; start: number; end: number | null; url: string },
): (Act & { key: string })[] {
  const out: (Act & { key: string })[] = [];
  for (const e of events) {
    // An act made with a session token names its session (runner-server, coming): that decides.
    const named = (e as { session?: unknown }).session;
    if (typeof named === "string" && /^[0-9a-f]{20}$/.test(named)) {
      if (named !== s.id) continue;
    } else if (e.at < s.start || (s.end !== null && e.at > s.end)) continue;
    const a = actOf(e);
    if (a === null) continue;
    if (
      a.session !== null &&
      !/^[0-9a-f]{20}$/.test(a.session) &&
      !sameSession(a.session, s.url)
    )
      continue;
    out.push(a);
  }
  return out.sort((x, y) => x.at - y.at);
}

/** Whether a session URL names this session's page (on whatever host wrote it). */
export function sameSession(url: string, page: string): boolean {
  try {
    return (
      new URL(url).pathname.replace(/\/$/, "") ===
      new URL(page, "http://x").pathname.replace(/\/$/, "")
    );
  } catch {
    return false;
  }
}

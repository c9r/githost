// Claude Code's transcript (its .jsonl, one JSON object a line) read into githost's rows
// (lib/transcript.ts): the adapter at the Claude Code harness's edge. Its own vocabulary (message
// and content blocks, tool_use and tool_result, its reminders, the wrapping it puts on a plugin's
// prompt) ends here; what githost wrote inside it is read by lib/transcript.ts's `heardRow`.
import {
  heardRow,
  type Answer,
  type Parsed,
  type Row,
  type TranscriptReader,
} from "../transcript.ts";

type Json = Record<string, unknown>;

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

/** Claude Code's wrappers: reminders, slash commands' echoes, and its caveats. */
const MACHINE =
  /^\s*<(?:system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-caveat|task-notification)>/;

/** Text the session was given, with Claude Code's reminders taken out, and its wrapping of what a
 * plugin submitted ("The githost plugin sent a message:" … "This is how Claude Code surfaces …"):
 * that's how a delivery that wakes an idle session arrives. */
const unreminded = (text: string): string =>
  text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .trim()
    .replace(/^The [\w.-]+ plugin sent [^\n]*:\s*\n/, "")
    .replace(/\n\s*This is how Claude Code surfaces [\s\S]*$/, "")
    .trim();
/** A row for words the session was given at line `n`, or null for machinery. */
function toldRow(text: string, n: number, at: number | null): Row | null {
  if (MACHINE.test(text) && unreminded(text) === "") return null;
  const words = unreminded(text);
  if (MACHINE.test(words)) return null;
  return heardRow(words, n, at);
}

/**
 * Read `text` (whole lines, plus a partial one kept for later) into rows, numbering lines from
 * `from`. `open` holds tool rows still waiting for their answer, by tool id, across pages: an answer
 * on a later page fills its row in place; one whose tool this reader never saw is in `answers`.
 */
function parse(
  text: string,
  from = 1,
  open: Map<string, Extract<Row, { kind: "tool" }>> = new Map(),
): Parsed {
  const parts = text.split("\n");
  const rest = parts.pop() ?? "";
  const rows: Row[] = [];
  const answers: Answer[] = [];
  /** Deliveries shown: one that entered a running turn is logged again when it's taken. */
  const delivered = new Set<string>();
  let n = from;
  for (const line of parts) {
    const here = n++;
    if (line.trim() === "") continue;
    let o: Json;
    try {
      o = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    const at = t(o.timestamp);
    const cwd = s(o.cwd);
    const msg = (
      typeof o.message === "object" && o.message !== null ? o.message : {}
    ) as Json;
    const type = s(o.type);
    const push = (r: Row | null) => {
      if (r === null) return;
      if (r.kind === "delivery") {
        if (delivered.has(r.id)) return;
        delivered.add(r.id);
      }
      rows.push(r);
    };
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
          const id = s(b.tool_use_id);
          const row = open.get(id);
          const result = resultText(b.content);
          const error = b.is_error === true;
          if (row !== undefined) {
            row.result = result;
            row.error = error;
            row.resultAt = at;
            open.delete(id);
          } else answers.push({ id, result, error, at });
        }
        continue;
      }
      if (o.isMeta === true) continue;
      if (o.isCompactSummary === true) {
        rows.push({
          kind: "note",
          n: here,
          at,
          text: "Its context was full, so it was summarized, and the session went on.",
        });
        continue;
      }
      push(toldRow(textOf(c), here, at));
      continue;
    }
    if (type === "attachment") {
      // A delivery that came while it worked: Claude Code puts it in the running turn.
      const a = (
        typeof o.attachment === "object" && o.attachment !== null
          ? o.attachment
          : {}
      ) as Json;
      if (a.type === "queued_command" && typeof a.prompt === "string")
        push(toldRow(a.prompt, here, at));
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
    if (type === "summary") continue;
    if (type === "system" && s(o.subtype) === "compact_boundary")
      rows.push({
        kind: "note",
        n: here,
        at,
        text: "Its context was full, so it was summarized, and the session went on.",
      });
    // Other bookkeeping (file snapshots, queue operations, the harness's own notes) isn't shown.
  }
  return { rows, rest, next: n, answers };
}

export const claudeCode: TranscriptReader = { parse };

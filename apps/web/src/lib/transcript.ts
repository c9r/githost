// A session's transcript (the harness's own log: Claude Code's .jsonl, one JSON object a line)
// read into rows a person can follow: what the session was told, what it said, and each tool it
// used, with the tool's answer folded under it. Pure: the session page renders it on the server and
// the Transcript island goes on from where that stopped.

type Json = Record<string, unknown>;

/** One part of a delivery: a message someone sent, or a subject githost says is the agent's. */
export type DeliveryPart =
  | {
      kind: "message";
      from: string;
      who: string;
      text: string;
      html?: string | undefined;
    }
  | {
      kind: "subject";
      text: string;
      href: string | null;
      /** What was said there, when the delivery quotes it. */
      quote?: string | undefined;
      html?: string | undefined;
    };

export type Row =
  /**
   * Who started the session, its goal, and what they said to it (the runner's own instructions left
   * out). Where a prompt saved before githostd quoted others' words can't say who wrote which, `by` is
   * null and `text` is the whole of it.
   */
  | {
      kind: "brief";
      n: number;
      at: number | null;
      by: string | null;
      again: boolean;
      /** What it was to do, and the words it was set with: null where it had none. */
      goal: string | null;
      text: string;
      html?: string | undefined;
      goalHtml?: string | undefined;
    }
  /** What githost delivered to it: messages from others, and subjects that became its business. */
  | {
      kind: "delivery";
      n: number;
      at: number | null;
      id: string;
      parts: DeliveryPart[];
    }
  /** Its goal, set again while it ran. */
  | {
      kind: "goal";
      n: number;
      at: number | null;
      text: string;
      html?: string | undefined;
    }
  /** Words to the session from its person at its terminal (Remote Control), or anything else. */
  | {
      kind: "told";
      n: number;
      at: number | null;
      text: string;
      html?: string | undefined;
    }
  /** What the session said. */
  | {
      kind: "said";
      n: number;
      at: number | null;
      text: string;
      html?: string | undefined;
    }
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
  /** Anything else the harness logged worth a line (its context summarized, a line it couldn't read). */
  | { kind: "note"; n: number; at: number | null; text: string };

/** A tool's answer that came on a later page than the tool: the page that has the tool fills it. */
export interface Answer {
  id: string;
  result: string;
  error: boolean;
  at: number | null;
}

export interface Parsed {
  rows: Row[];
  /** A trailing partial line, to prefix to the next page. */
  rest: string;
  /** The number of the next line. */
  next: number;
  /** Answers to tools this page doesn't have (they were on an earlier page). */
  answers: Answer[];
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

// ---- what the session was told: the brief, deliveries, a goal, and the machinery around them ----

/** The runner's first words (crates/githostd runner.rs `prompt`): its own instructions, then the brief. */
const BEGIN =
  /^(?:Begin\. You are |You were stopped, and you're started again)/;
const BRIEF = /\n\nFrom (.+?), who started you( again)?:\n/;
/**
 * The paragraph githostd adds after the brief about the clones it's making, word for word (runner.rs
 * `plan_behind`): anything else at a brief's end is the words of whoever wrote it, and shown.
 */
const CLONING =
  /\n\ngithostd is cloning these for you now, in the background, so you can begin meanwhile:(?:\n- https?:\/\/\S+ into \S+)+\nEach folder appears only when its clone is complete \(it's made elsewhere and moved into place\), so one that's there is whole\. A clone that fails is tried again; one that can't be made leaves why in <folder>\.clone-failed beside it, and you can clone it yourself\.$/;
/** githost's plugin (plugins/githost/hooks/register.ts `render`, `renderGoal`). */
const DELIVERY = /^githost delivery ([0-9a-zA-Z_-]+):[^\n]*/;
const GOAL = /^githost goal \S+: /;
/** Claude Code's wrappers: slash commands, what they print, and its caveats. */
const MACHINE =
  /^\s*<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|task-notification)>/;
/** A command its person typed there with `!`, and where what it printed starts. */
const TYPED = /^\s*<bash-(?:input|stdout|stderr)>/;
const PRINTED = /<bash-(?:stdout|stderr)>[\s\S]*$/;

/**
 * Text the session was given, without the reminders Claude Code puts before it. Only those: anywhere
 * else the same tag may be in somebody's words, and the agent read them, so they're shown.
 */
function unreminded(text: string): string {
  const reminder = /\s*<system-reminder>[\s\S]*?<\/system-reminder>/y;
  let at = 0;
  while (reminder.test(text)) at = reminder.lastIndex;
  return text.slice(at).trim();
}

/** What githost's plugin kept on a person's machine, said where it was (its `toldIn`). */
const keptBack = (text: string): string =>
  text
    .replaceAll(
      "<system-reminder></system-reminder>",
      "(Claude Code's own words here were kept on the machine.)",
    )
    .replace(
      "<bash-stdout></bash-stdout>",
      "(What a command printed here was kept on the machine.)",
    );

/** What githostd says first, from when it quotes what others wrote (runner.rs `QUOTED`). */
const QUOTED =
  "What others wrote for you is quoted below, each line after a >.";
const NOBODY_WATCHES = "\nNo one watches this terminal.";
const FROM = /^From (.+?), who started you( again)?:$/;

type Brief = {
  by: string | null;
  again: boolean;
  goal: string | null;
  text: string;
};

/** The runner's first prompt: who started it, its goal, and their words; null when it isn't one. */
export function briefOf(text: string): Brief | null {
  if (!BEGIN.test(text)) return null;
  const again = text.startsWith("You were stopped");
  const lines = text.split("\n");
  return (lines[0] ?? "").endsWith(QUOTED)
    ? quotedBrief(lines, again)
    : savedBrief(text, again);
}

/**
 * A prompt whose others' words are each line after a `>`: what isn't quoted is the runner's own, so a
 * goal or a brief is the quote after the runner's line that says whose it is.
 */
function quotedBrief(lines: readonly string[], again: boolean): Brief | null {
  const quote = (at: number): string => {
    const out: string[] = [];
    for (let i = at; i < lines.length && /^>( |$)/.test(lines[i] ?? ""); i++)
      out.push((lines[i] ?? "").replace(/^> ?/, ""));
    return out.join("\n").trim();
  };
  let goal: string | null = null;
  let brief: { by: string; again: boolean; text: string } | null = null;
  for (const [i, line] of lines.entries()) {
    if (goal === null && line.startsWith("Your goal")) {
      const head = line.replace(/^Your goal[:,] ?/, "").replace(/[.:]$/, "");
      goal = line.endsWith(":") ? `${head}:\n\n${quote(i + 1)}` : head;
    }
    const m = FROM.exec(line);
    if (brief === null && m !== null && lines[i - 1] === "")
      brief = { by: m[1] ?? "", again: m[2] !== undefined, text: quote(i + 1) };
  }
  return {
    by: brief?.by ?? null,
    again: brief?.again ?? again,
    goal,
    text: brief?.text ?? "",
  };
}

/**
 * A prompt saved before githostd quoted others' words: the goal's words run to the runner's next line,
 * and the brief is what follows the last line saying who started it. Where somebody's words could have
 * said either (a line saying who started it before the runner's, or the runner's lines twice), it
 * can't be told who wrote which, so it's shown whole and names nobody.
 */
function savedBrief(text: string, again: boolean): Brief {
  const starts = [...text.matchAll(new RegExp(BRIEF.source, "g"))];
  const after = text.indexOf(NOBODY_WATCHES);
  const m = starts[0];
  if (
    starts.length > 1 ||
    text.indexOf(NOBODY_WATCHES, after + 1) >= 0 ||
    (m !== undefined && m.index < after)
  )
    return { by: null, again, goal: null, text: text.trim() };
  const g = text.indexOf("\nYour goal: ");
  const goal =
    g >= 0 && after > g
      ? text.slice(g + "\nYour goal: ".length, after).trim()
      : null;
  if (m === undefined) return { by: null, again, goal, text: "" };
  const words = text
    .slice(m.index + m[0].length)
    .replace(CLONING, "")
    .trim();
  return { by: m[1] ?? null, again: m[2] !== undefined, goal, text: words };
}

/** A line of githost's own words, with control characters made spaces: "> " quoting removed. */
const unquote = (line: string): string => line.replace(/^\s*>\s?/, "");

/** A delivery's parts: each message whole, and each subject as githost said it, with its link. */
export function deliveryOf(
  text: string,
): { id: string; parts: DeliveryPart[] } | null {
  const head = DELIVERY.exec(text);
  if (head === null) return null;
  const parts: DeliveryPart[] = [];
  let msg: Extract<DeliveryPart, { kind: "message" }> | null = null;
  let subject: Extract<DeliveryPart, { kind: "subject" }> | null = null;
  let quoted: string[] = [];
  const close = () => {
    if (msg !== null) parts.push({ ...msg, text: quoted.join("\n").trim() });
    const quote = quoted.join("\n").trim();
    if (subject !== null && quote !== "") subject.quote = quote;
    msg = null;
    subject = null;
    quoted = [];
  };
  for (const line of text.slice(head[0].length).split("\n")) {
    const from =
      /^- Message from (.+?) \(([^)]*)\)(?: \(meant for [^)]*\))?(?:, sent (.+))?:\s*$/.exec(
        line,
      );
    if (from !== null) {
      close();
      msg = {
        kind: "message",
        from: from[1] ?? "",
        who: from[2] ?? "",
        text: "",
      };
      continue;
    }
    if ((msg !== null || subject !== null) && /^\s+>/.test(line)) {
      quoted.push(unquote(line));
      continue;
    }
    if (line.startsWith("- ")) {
      close();
      const read = / Read: (https?:\/\/\S+)\s*$/.exec(line);
      subject = {
        kind: "subject",
        text: (read !== null ? line.slice(0, read.index) : line)
          .slice(2)
          .trim(),
        href: read?.[1] ?? null,
      };
      parts.push(subject);
      continue;
    }
    if ((msg !== null || subject !== null) && line.trim() === "")
      quoted.push("");
  }
  close();
  return { id: head[1] ?? "", parts };
}

/** A goal set while it ran, as the plugin said it, its quoting taken off. */
function goalOf(text: string): string | null {
  if (!GOAL.test(text)) return null;
  const said = text.replace(GOAL, "");
  return said
    .split("\n")
    .map((l) => unquote(l))
    .join("\n")
    .replace(/^your goal is now /, "")
    .trim();
}

/** A row for words the session was given at line `n`, or null for machinery. */
function toldRow(text: string, n: number, at: number | null): Row | null {
  const words = unreminded(text);
  if (words === "" || MACHINE.test(words)) return null;
  // What it printed is its person's: the command is shown.
  if (TYPED.test(words))
    return {
      kind: "told",
      n,
      at,
      text: words
        .replace(
          PRINTED,
          "\n(What it printed isn't shown. Claude's answer may repeat it.)",
        )
        .replace(
          /<bash-input>([\s\S]*)<\/bash-input>/,
          (_m, c: string) => `! ${c.trim()}`,
        )
        .trim(),
    };
  const d = deliveryOf(words);
  if (d !== null) return { kind: "delivery", n, at, id: d.id, parts: d.parts };
  const g = goalOf(words);
  if (g !== null) return { kind: "goal", n, at, text: g };
  const b = briefOf(words);
  if (b !== null) return { kind: "brief", n, at, ...b };
  return { kind: "told", n, at, text: keptBack(words) };
}

/**
 * Read `text` (whole lines, plus a partial one kept for later) into rows, numbering lines from
 * `from`. `open` holds tool rows still waiting for their answer, by tool id, across pages: an answer
 * on a later page fills its row in place; one whose tool this reader never saw is in `answers`.
 */
export function parse(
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

/** The words in a row that are Markdown, in order, and where to put each one's HTML. */
export function markdownOf(
  rows: readonly Row[],
): { text: string; set: (html: string | undefined) => void }[] {
  const out: { text: string; set: (html: string | undefined) => void }[] = [];
  for (const r of rows) {
    if (
      r.kind === "said" ||
      r.kind === "told" ||
      r.kind === "brief" ||
      r.kind === "goal"
    ) {
      if (r.text.trim() !== "")
        out.push({
          text: r.text,
          set: (h) => {
            r.html = h;
          },
        });
      if (r.kind === "brief" && r.goal !== null && r.goal.trim() !== "") {
        const b = r;
        out.push({
          text: r.goal,
          set: (h) => {
            b.goalHtml = h;
          },
        });
      }
    } else if (r.kind === "delivery")
      for (const p of r.parts)
        if (p.kind === "message" ? p.text.trim() !== "" : p.quote !== undefined)
          out.push({
            text: p.kind === "message" ? p.text : (p.quote ?? ""),
            set: (h) => {
              p.html = h;
            },
          });
  }
  return out;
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
  /** What it said there, in a few words: a comment's or a review's opening, as plain text. */
  said?: string | undefined;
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

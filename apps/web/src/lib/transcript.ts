// A session's conversation as githost reads it, whatever harness ran it: the rows a person follows
// (who said what, what it did, what came of it), and githost's own words inside a transcript
// (githostd's first prompt, the plugin's deliveries and goals). A harness's own log format is read
// into these rows by its adapter at the harness's edge (lib/harness/, MECHANISMS.md §7: the harness
// is a property of the run, not a branch in the code); nothing here knows any harness.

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
  /** Who started the session, and what they said to it (the runner's own instructions left out). */
  | {
      kind: "brief";
      n: number;
      at: number | null;
      by: string | null;
      again: boolean;
      text: string;
      html?: string | undefined;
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

// ---- githost's own words in a transcript: the brief, deliveries, a goal ----

/** The runner's first words (crates/githostd runner.rs `prompt`): its own instructions, then the brief. */
const BEGIN =
  /^(?:Begin\. You are |You were stopped, and you're started again)/;
const BRIEF = /\n\nFrom (.+?), who started you( again)?:\n/;
/** The paragraph githostd adds after the brief about the clones it's making. */
const CLONING = /\n\ngithostd is cloning [\s\S]*$/;
/** githost's plugin (plugins/githost/hooks/register.ts `render`, `renderGoal`). */
const DELIVERY = /^githost delivery ([0-9a-zA-Z_-]+):[^\n]*/;
const GOAL = /^githost goal \S+: /;
/** The plugin's own prompts to the session ("githost: you've done work since you last said what
 * you're on…"): bookkeeping between it and the platform, which the session's answer shows. */
const PLUGIN_PROMPT = /^githost: /;

/** The runner's first prompt: who started it and their words; null when it isn't one. */
export function briefOf(
  text: string,
): { by: string | null; again: boolean; text: string } | null {
  if (!BEGIN.test(text)) return null;
  const m = BRIEF.exec(text);
  if (m === null)
    return { by: null, again: text.startsWith("You were stopped"), text: "" };
  const words = text
    .slice(m.index + m[0].length)
    .replace(CLONING, "")
    .trim();
  return { by: m[1] ?? null, again: m[2] !== undefined, text: words };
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
      /^- Message from (.+?) \(([^)]*)\)(?: \(meant for [^)]*\))?:\s*$/.exec(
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

/**
 * A row for words the session was given at line `n`, as githost wrote them (its harness's own
 * wrapping already taken off by its adapter): a delivery, a goal, the brief, or words said to it;
 * null for the plugin's bookkeeping.
 */
export function heardRow(
  words: string,
  n: number,
  at: number | null,
): Row | null {
  if (words === "" || PLUGIN_PROMPT.test(words)) return null;
  const d = deliveryOf(words);
  if (d !== null) return { kind: "delivery", n, at, id: d.id, parts: d.parts };
  const g = goalOf(words);
  if (g !== null) return { kind: "goal", n, at, text: g };
  const b = briefOf(words);
  if (b !== null) return { kind: "brief", n, at, ...b };
  return { kind: "told", n, at, text: words };
}

/** What a harness's adapter does: read its log into rows (lib/harness/harnesses.ts picks one). */
export interface TranscriptReader {
  /**
   * Read `text` (whole lines, plus a partial one kept for later) into rows, numbering lines from
   * `from`. `open` holds tool rows still waiting for their answer, by tool id, across pages.
   */
  parse(
    text: string,
    from?: number,
    open?: Map<string, Extract<Row, { kind: "tool" }>>,
  ): Parsed;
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

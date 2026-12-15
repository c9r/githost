// githost's plugin for Claude Code: githost inside an agent's session.
//
// It long-polls githost for what has settled for this agent (asked of you, said
// to you, watched, you're next) through the session's own `githost` MCP
// connection, and submits each delivery into the session as one message. The
// engine labels it "The githost plugin sent a message", so it never reads as the
// person's words. Each line is a pointer: the subject, why it's yours, the net
// change, and where to read it. The agent pulls the rest with git or MCP.
//
// githost knows the agent from the connection, so the plugin holds no
// credential and opens no port. githost leases each delivery to one caller and
// keeps it until the plugin acknowledges that the session took it in; a
// delivery's id is derived from its content, and the message carries it, so a
// copy that restarts before acknowledging finds it in the transcript and only
// acknowledges. Nothing is lost, and nothing arrives twice.
//
// The module imports nothing: Claude Code loads it in an environment of its
// own, and the engine's API changes with its version. It states the few shapes
// it uses and narrows what comes back. The design, with what it leaves for
// later (goals, messages, metering), is in the program repository,
// projects/notify/notebooks/plugin.md on project/notify.

/** The MCP server's name, as the session's `.mcp.json` names githost (docs/start/agent.md). */
export const SERVER = "githost";
const TAKE = "take_delivery";
const ACK = "ack_delivery";
const SESSION = "session";
const USAGE = "report_usage";
/** The plugin's own tools, hidden from the model: they are the plugin's, not the agent's. */
export const HIDDEN = [TAKE, ACK, SESSION, USAGE].map(
  (t) => `mcp__${SERVER}__${t}`,
);
/** Turns one usage report carries (githost's limit), the newest kept when more wait. */
export const MAX_TURNS = 20;
/** Models one turn reports (githost's limit); past it, the rest are summed under the last. */
const MAX_MODELS = 8;
/** How long one long-poll waits for something to settle, in seconds. */
export const WAIT_S = 25;
/** The loop's tick: a new long-poll starts within this of the last one ending. */
const TICK_MS = 1000;
/** Tries for one acknowledgment before leaving it to the lease. */
const MAX_ACK_TRIES = 5;
/** The longest pause after failures (githost unreachable, not connected yet), in ticks. */
const MAX_BACKOFF_TICKS = 60;

// ---- the wire (githost's take_delivery / ack_delivery) ----

/**
 * Why a subject is the agent's, in githost's words (GitHub's reasons, plus
 * githost's own: watch, next, decision). Any string: a reason this version
 * doesn't know is still delivered, in githost's word for it.
 */
export type Reason = string;

export interface Subject {
  /** issue, pull_request, watch, decision; any other is shown by its name. */
  type: string;
  /** owner/name */
  repo: string;
  number: number | undefined;
  /** An issue kept as a file: its path, where it has no number. */
  path: string | undefined;
  title: string;
  url: string;
}

export interface Range {
  seen: string;
  now: string;
  paths: string[];
}

export interface Line {
  thread: string;
  reason: Reason;
  subject: Subject;
  /** githost's words for the net change since the agent last looked. */
  change: string;
  range: Range | undefined;
  /** A message (reason `message`): who sent it, and its text, whole. */
  message: Message | undefined;
  /** Answers to what the agent asked, or that may reach its work. */
  answers: Answer[];
  /** What githost asks of the agent about them. */
  request: string;
  /**
   * How the commenter asked to be heard (a mention's reach): "now", or "send", for the agent's
   * next pause. Undefined: no choice was made.
   */
  reach: "now" | "send" | undefined;
}

/** A person's answer: their choice and reason, and, passed on, why another agent thinks it reaches here. */
export interface Answer {
  /** Undefined: it was taken back. */
  answer: string | undefined;
  /** What the agent last heard, when this replaces it. */
  was: string | undefined;
  words: string | undefined;
  by: string;
  /** It answers something an agent was assuming (the subject's title), not a question it asked. */
  toAssumption: boolean;
  passedOn:
    | {
        by: string;
        number: number | undefined;
        /** The repository `number` is in, when it isn't the answer's. */
        repo: string | undefined;
        why: string;
      }
    | undefined;
}

export interface Message {
  from: string;
  /** "user" (within one root, the agent's person) or "agent"; any other is shown by its name. */
  kind: string;
  text: string;
}

export interface Delivery {
  /** Derived from the delivery's content: a re-offer of the same content has the same id. */
  id: string;
  lines: Line[];
  /** Subjects settled beyond this delivery's lines; they come in the next one. */
  more: number;
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const str = (o: Obj, k: string): string | undefined =>
  typeof o[k] === "string" ? o[k] : undefined;

function parseLine(x: unknown): Line | undefined {
  if (!isObj(x) || !isObj(x.subject)) return undefined;
  const s = x.subject;
  const thread =
    typeof x.thread === "number" ? String(x.thread) : str(x, "thread");
  const reason = str(x, "reason");
  const type = str(s, "type");
  const repo = str(s, "repo");
  const title = str(s, "title") ?? "";
  const url = str(s, "url") ?? "";
  if (
    thread === undefined ||
    reason === undefined ||
    type === undefined ||
    repo === undefined
  )
    return undefined;
  let range: Range | undefined;
  if (isObj(x.range)) {
    const seen = str(x.range, "seen");
    const now = str(x.range, "now");
    const paths = Array.isArray(x.range.paths)
      ? x.range.paths.filter((p): p is string => typeof p === "string")
      : [];
    if (seen !== undefined && now !== undefined) range = { seen, now, paths };
  }
  return {
    thread,
    reason,
    subject: {
      type,
      repo,
      number: typeof s.number === "number" ? s.number : undefined,
      path: str(s, "path"),
      title,
      url,
    },
    change: str(x, "change") ?? "",
    range,
    message: parseMessage(x),
    answers: Array.isArray(x.answers)
      ? x.answers.flatMap((a) => parseAnswer(a) ?? [])
      : [],
    request: str(x, "request") ?? "",
    reach: x.reach === "now" || x.reach === "send" ? x.reach : undefined,
  };
}

function parseAnswer(x: unknown): Answer | undefined {
  if (!isObj(x)) return undefined;
  const p = x.passed_on;
  const reason = isObj(p) ? str(p, "why") : undefined;
  return {
    answer: str(x, "answer"),
    was: str(x, "was"),
    words: str(x, "words"),
    by: str(x, "by") ?? "someone",
    toAssumption: str(x, "to") === "assumption",
    passedOn:
      isObj(p) && reason !== undefined
        ? {
            by: str(p, "by") ?? "an agent",
            number: typeof p.number === "number" ? p.number : undefined,
            repo: str(p, "repo"),
            why: reason,
          }
        : undefined,
  };
}

function parseMessage(x: Obj): Message | undefined {
  if (x.reason !== "message" || !isObj(x.from)) return undefined;
  const from = str(x.from, "login");
  const text = str(x, "text");
  if (from === undefined || text === undefined) return undefined;
  return { from, kind: str(x.from, "kind") ?? "", text };
}

/**
 * Reads take_delivery's answer: a delivery, `null` (nothing settled in the
 * wait), or `undefined` when the answer isn't githost's shape. A line without
 * a thread, a reason, a subject's type or its repository can't be pointed at:
 * it's counted with `more`, not guessed at.
 */
export function parseDelivery(x: unknown): Delivery | null | undefined {
  if (!isObj(x) || !("delivery" in x)) return undefined;
  const d = x.delivery;
  if (d === null) return null;
  if (!isObj(d)) return undefined;
  const id = str(d, "id");
  if (id === undefined || id === "" || !Array.isArray(d.lines))
    return undefined;
  const lines = d.lines.flatMap((l) => parseLine(l) ?? []);
  const dropped = d.lines.length - lines.length;
  const more = typeof d.more === "number" && d.more > 0 ? d.more : 0;
  return { id, lines, more: more + dropped };
}

// ---- the message ----

/** What marks a delivery in the transcript, so a restarted copy finds it there. */
export const mark = (id: string): string => `githost delivery ${id}`;

/**
 * One line of text from githost's (and its users') words: no newlines or
 * control characters, so nothing a title says can start a line of its own and
 * pass for the plugin's or the person's words.
 */
export function flat(text: string, max: number): string {
  let spaced = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    const breaks =
      c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
    spaced += breaks ? " " : ch;
  }
  const one = spaced.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

const WHY: Record<string, string> = {
  assign: "assigned to you",
  review_requested: "your review is requested",
  mention: "you're mentioned",
  team_mention: "your team is mentioned",
  comment: "you're in it",
  author: "yours",
  state_change: "its state changed",
  ci_activity: "your CI run",
  decision: "asks you to decide",
  answer: "an answer for you",
  watch: "your watch",
  next: "you're next",
  goal_closed: "a goal you set was closed: confirm it",
  goal: "your goal changed",
};

/** Why it's yours: githost's reason in words, or its own name for one this version doesn't know. */
const why = (reason: string): string =>
  WHY[reason] ?? flat(reason.replace(/_/g, " "), 40);

function subjectRef(s: Subject): string {
  const repo = flat(s.repo, 80);
  const title = flat(s.title, 72);
  const quoted = title === "" ? "" : ` "${title}"`;
  // A subject outside any repository (the agent's session): its title names it.
  if (repo === "") return title === "" ? flat(s.type, 30) : `"${title}"`;
  if (s.number !== undefined) return `${repo}#${s.number}${quoted}`;
  if (s.path !== undefined) return `${repo}:${flat(s.path, 120)}${quoted}`;
  const kind =
    s.type === "pull_request"
      ? "pull request"
      : flat(s.type.replace(/_/g, " "), 30);
  return `${repo} ${kind}${quoted}`;
}

const short = (oid: string): string =>
  /^[0-9a-f]{40,64}$/.test(oid) ? oid.slice(0, 12) : flat(oid, 64);

function readAt(l: Line): string {
  if (l.range === undefined) return flat(l.subject.url, 200);
  const r = l.range;
  const shown = r.paths.slice(0, 3).map((p) => flat(p, 100));
  const rest = r.paths.length - shown.length;
  const paths =
    shown.length === 0
      ? ""
      : ` -- ${shown.join(" ")}${rest > 0 ? ` (+${rest} more)` : ""}`;
  return `git diff ${short(r.seen)}..${short(r.now)}${paths}`;
}

/** One line per subject: what, why it's yours, what changed, where to read. */
/** The largest message githost sends (16 KB); anything past it isn't githost's. */
const MAX_MESSAGE = 16_384;

/**
 * A message: its sender, labeled, and every line of its text quoted, so nothing in it can pass
 * for the plugin's words, githost's, or the person's. Indentation is kept; control characters
 * aren't.
 */
export function renderMessage(m: Message): string {
  const from = flat(m.from, 60);
  const kind = flat(m.kind, 20);
  const who =
    kind === "user"
      ? "your person"
      : kind === "agent"
        ? "agent"
        : kind === ""
          ? "sender unknown"
          : kind;
  const text =
    m.text.length > MAX_MESSAGE ? `${m.text.slice(0, MAX_MESSAGE)}…` : m.text;
  const quoted = text
    .replace(/\r\n?/g, "\n")
    .split(/\n|\u2028|\u2029/)
    .map((line) => `  > ${unbroken(line)}`.trimEnd());
  return [`- Message from ${from} (${who}):`, ...quoted].join("\n");
}

/** A line as written, its spacing kept, with control characters made spaces. */
function unbroken(line: string): string {
  let out = "";
  for (const ch of line) {
    const c = ch.codePointAt(0) ?? 0;
    out += c < 0x20 || (c >= 0x7f && c <= 0x9f) ? " " : ch;
  }
  return out;
}

/** The longest sentence an answer carries whole (githost's own limits are lower). */
const MAX_WORDS = 2000;

/**
 * An answer: what the person said first, quoted and named, then, apart from it, why another agent
 * thinks it reaches here.
 */
function renderAnswer(a: Answer): string[] {
  const by = flat(a.by, 80);
  const choice = flat(a.answer ?? "", MAX_WORDS);
  if (a.toAssumption && a.answer !== undefined) {
    const says = `${a.by} ${a.was === undefined ? "says" : "now says"}:`;
    return [
      a.passedOn === undefined
        ? `  You were assuming this. ${says}`
        : `  Another agent was assuming this. ${says}`,
      `  > ${choice}`,
      ...renderWhy(a),
    ];
  }
  const said =
    a.answer === undefined
      ? `${by} took the answer back.`
      : a.was === undefined
        ? `${by} answered: ${choice}`
        : a.was === a.answer
          ? `${by} answered ${choice}, as before, and now says why:`
          : `${by} changed the answer from ${flat(a.was, MAX_WORDS)} to ${choice}`;
  return [
    `  ${said}`,
    ...(a.words === undefined ? [] : [`  > ${flat(a.words, MAX_WORDS)}`]),
    ...renderWhy(a),
  ];
}

/** Why whoever passed it on thinks it reaches here, apart from the person's words. */
function renderWhy(a: Answer): string[] {
  const p = a.passedOn;
  return p === undefined
    ? []
    : [
        `  ${flat(p.by, 80)} thinks it may reach ${p.number === undefined ? "your work" : `${p.repo ?? ""}#${p.number}`}:`,
        `  > ${flat(p.why, MAX_WORDS)}`,
      ];
}

export function renderLine(l: Line): string {
  if (l.message !== undefined) return renderMessage(l.message);
  if (l.answers.length > 0)
    return [
      `- ${subjectRef(l.subject)}:`,
      ...l.answers.flatMap(renderAnswer),
      ...(l.request === "" ? [] : [`  ${flat(l.request, MAX_WORDS)}`]),
      `  Read: ${readAt(l)}`,
    ].join("\n");
  const change = flat(l.change, 120);
  const reason =
    why(l.reason) +
    (l.reach === "now"
      ? " (asked you to look now)"
      : l.reach === "send"
        ? " (sent for your next pause)"
        : "");
  // githost's change may already say why ("assigned to you by ana"): say it once.
  const said = change.toLowerCase().startsWith(reason.toLowerCase())
    ? change
    : change === ""
      ? reason
      : `${reason}; ${change}`;
  return `- ${subjectRef(l.subject)}: ${said}. Read: ${readAt(l)}`;
}

/**
 * A delivery whose every line was only sent (reach "send") waits for the agent's next pause: it
 * neither enters a running turn at its next step nor starts a turn of its own.
 */
export const forAPause = (d: Delivery): boolean =>
  d.lines.length > 0 && d.lines.every((l) => l.reach === "send");

/** The message a delivery becomes: a header naming githost and the delivery, then its lines. */
export function render(d: Delivery): string {
  const messages = d.lines.filter((l) => l.message !== undefined).length;
  const n = d.lines.length - messages + d.more;
  const subjects = `${n} ${n === 1 ? "subject" : "subjects"}`;
  const said = `${messages === 1 ? "a message" : `${messages} messages`} for you`;
  const head =
    messages === 0
      ? `${mark(d.id)}: ${subjects} settled for you since you last looked. Opening one (MCP issue, pull_request or decision) marks it read.`
      : n === 0
        ? `${mark(d.id)}: ${said}.`
        : `${mark(d.id)}: ${said}, and ${subjects} settled since you last looked. Opening a subject (MCP issue, pull_request or decision) marks it read.`;
  const more =
    d.more > 0 ? [`- and ${d.more} more, in the next delivery.`] : [];
  return [head, ...d.lines.map(renderLine), ...more].join("\n");
}

// ---- the session: what it's for (githost's `session` tool) ----

/** The goal a runner's session was started or set with, resolved by githost. */
export interface Goal {
  repo: string;
  number: number | undefined;
  path: string | undefined;
  title: string;
  url: string;
}

/** The agent's live session, as githost's `session` tool answers it. */
export interface Session {
  id: string;
  startedAt: string;
  goal: Goal | undefined;
  goalSetAt: string;
  goalSetBy: string;
  /** 0 at the start, one more each time the goal is set; absent where githost doesn't count. */
  goalVersion: number | undefined;
  /** The words that came with the goal. */
  message: string;
  /** Its role's guide (V11), read from its program at a commit; undefined without a role. */
  guide: Guide | undefined;
}

/** What an agent in a role works by: the role's file, githost's section, the program's CLAUDE.md. */
export interface Guide {
  role: string;
  /** The repository it was read from, owner/name, and the commit it's pinned to. */
  program: string;
  commit: string;
  text: string;
  setAt: string;
  setBy: string;
}

/** The `session` tool's answer: the live session, `null` (none), or `undefined` (not its shape). */
export function parseSession(x: unknown): Session | null | undefined {
  if (!isObj(x) || !("session" in x)) return undefined;
  const s = x.session;
  if (s === null) return null;
  if (!isObj(s)) return undefined;
  const id = str(s, "id");
  const startedAt = str(s, "started_at");
  if (id === undefined || startedAt === undefined) return undefined;
  let goal: Goal | undefined;
  if (isObj(s.goal) && typeof s.goal.repo === "string") {
    const g = s.goal;
    goal = {
      repo: g.repo as string,
      number: typeof g.number === "number" ? g.number : undefined,
      path: str(g, "path"),
      title: str(g, "title") ?? "",
      url: str(g, "url") ?? "",
    };
  }
  return {
    id,
    startedAt,
    goal,
    goalSetAt: str(s, "goal_set_at") ?? startedAt,
    goalSetBy: str(s, "goal_set_by") ?? str(s, "started_by") ?? "githost",
    goalVersion:
      typeof s.goal_version === "number" ? s.goal_version : undefined,
    message: str(s, "message") ?? "",
    guide: parseGuide(s.guide, str(s, "started_by")),
  };
}

function parseGuide(
  g: unknown,
  startedBy: string | undefined,
): Guide | undefined {
  if (!isObj(g)) return undefined;
  const role = str(g, "role");
  const text = str(g, "text");
  const setAt = str(g, "set_at");
  if (role === undefined || text === undefined || setAt === undefined)
    return undefined;
  return {
    role,
    program: str(g, "program") ?? "",
    commit: str(g, "commit") ?? "",
    text,
    setAt,
    setBy: str(g, "set_by") ?? startedBy ?? "githost",
  };
}

/**
 * The guide, for the system prompt: kept there from the start and through every compaction,
 * which is when an agent most needs it. The program's own words, as its repository has them.
 */
export function guideSection(
  s: Session | null | undefined,
): string | undefined {
  const g = s?.guide;
  if (g === undefined) return undefined;
  const at = g.commit === "" ? "" : ` at ${flat(g.commit, 40).slice(0, 12)}`;
  const from = g.program === "" ? "" : `, from ${flat(g.program, 100)}${at}`;
  return `githost: your role is ${flat(g.role, 60)}, set by ${flat(g.setBy, 60)}. Its guide${from}:\n\n${g.text}`;
}

/** What marks a role said in the transcript: the session, when it was set, and the role. */
export const roleMark = (s: Session, g: Guide): string =>
  `githost role ${s.id}@${g.setAt}:${flat(g.role, 60)}`;

/** A role set after the session started: said once, the guide itself in the system prompt. */
export function renderRole(s: Session, g: Guide): string {
  const at = g.commit === "" ? "" : ` at ${flat(g.commit, 40).slice(0, 12)}`;
  return `${roleMark(s, g)}: your role is now ${flat(g.role, 60)}, set by ${flat(g.setBy, 60)}. Its guide${g.program === "" ? "" : `, from ${flat(g.program, 100)}${at}`}, is in your system prompt from now on: read it before you go on.`;
}

/**
 * What marks a goal said in the transcript: the session and which of its goals. goal_set_at is
 * in whole seconds, so it stands in only where githost doesn't count the session's goals.
 */
export const goalMark = (s: Session): string =>
  s.goalVersion !== undefined
    ? `githost goal ${s.id}#${s.goalVersion}`
    : `githost goal ${s.id}@${s.goalSetAt}`;

function goalRef(g: Goal): string {
  const title = flat(g.title, 100);
  return subjectRef({
    type: "issue",
    repo: g.repo,
    number: g.number,
    path: g.path,
    title,
    url: g.url,
  });
}

/**
 * The goal as the session keeps it in its system prompt, so it outlasts
 * compaction: undefined when the session has no goal.
 */
export function goalSection(s: Session | null | undefined): string | undefined {
  if (s?.goal === undefined) return undefined;
  const g = s.goal;
  return `githost: your goal is ${goalRef(g)}, set by ${flat(s.goalSetBy, 60)}. Read it at ${flat(g.url, 200)}; what's settled for you arrives as messages from githost's plugin.`;
}

/**
 * A goal set after the session started: said once, before anything waiting.
 * The person's words come quoted line by line, so none of them reads as the
 * plugin's or the person's own prompt.
 */
export function renderGoal(s: Session): string {
  const by = flat(s.goalSetBy, 60);
  const goal =
    s.goal === undefined
      ? `your session's goal was cleared by ${by}`
      : `your goal is now ${goalRef(s.goal)}, set by ${by}. Read: ${flat(s.goal.url, 200)}`;
  const words = s.message
    .split(/\r?\n|\u2028|\u2029/)
    .map((l) => `> ${flat(l, 2000)}`.trimEnd());
  const from = s.message.trim() === "" ? [] : [`From ${by}:`, ...words];
  return [`${goalMark(s)}: ${goal}`, ...from].join("\n");
}

/** A goal set after the session started; the one it started with came in its first prompt. */
const isSession = (s: Session | null | undefined): s is Session =>
  s !== null && s !== undefined;

const changed = (s: Session): boolean =>
  s.goalVersion !== undefined ? s.goalVersion > 0 : s.goalSetAt !== s.startedAt;

// ---- metering: what the session's model requests used, reported once a turn ----

/** One model's sums over a turn. */
export interface Usage {
  model: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** A turn as githost's `report_usage` takes it. */
export interface Turn {
  turn: string;
  state: "working" | "idle";
  at: string;
  usage: Usage[];
}

const count = (o: Obj, k: string): number =>
  typeof o[k] === "number" && Number.isFinite(o[k]) && o[k] >= 0 ? o[k] : 0;

/**
 * Sums every model request (the main conversation's and its subagents') and reports them to the
 * agent's session once a turn: `working` when a turn starts, its sums and `idle` when it ends.
 * Claude Code reports a session's usage to no one else, so the harness's own numbers are the
 * meter. A report that fails waits for the next, up to MAX_TURNS, so a turn costs one call
 * however long githost is away; a turn's id is made here and kept, so a retried report counts
 * once.
 */
export class Meter {
  private sums = new Map<string, Usage>();
  private pending: Turn[] = [];
  private sending = false;

  private readonly report: (session: string, turns: Turn[]) => Promise<void>;
  /** The live session's id; null without one (nothing to report to), undefined while unknown. */
  private readonly sessionId: () => string | null | undefined;
  private readonly now: () => Date;

  constructor(
    report: (session: string, turns: Turn[]) => Promise<void>,
    sessionId: () => string | null | undefined,
    now: () => Date = () => new Date(),
  ) {
    this.report = report;
    this.sessionId = sessionId;
    this.now = now;
  }

  /** One model request's usage, as a turn step's result carries it. */
  add(usage: unknown, model: unknown): void {
    if (!isObj(usage)) return;
    const name =
      str(usage, "model") ?? (typeof model === "string" ? model : "unknown");
    const key =
      this.sums.has(name) || this.sums.size < MAX_MODELS
        ? name
        : ([...this.sums.keys()][MAX_MODELS - 1] ?? name);
    const u = this.sums.get(key) ?? {
      model: key,
      requests: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    u.requests++;
    u.input_tokens += count(usage, "input_tokens");
    u.output_tokens += count(usage, "output_tokens");
    u.cache_read_input_tokens += count(usage, "cache_read_input_tokens");
    u.cache_creation_input_tokens += count(
      usage,
      "cache_creation_input_tokens",
    );
    this.sums.set(key, u);
  }

  /** The main conversation's turn starts: the session is working. */
  started(): Promise<void> {
    return this.close("working", []);
  }

  /** The main conversation's turn ended: what it used, and the session is idle. */
  completed(): Promise<void> {
    const usage = [...this.sums.values()];
    this.sums = new Map();
    return this.close("idle", usage);
  }

  /** Turns waiting to be reported. */
  get waiting(): readonly Turn[] {
    return this.pending;
  }

  private async close(state: Turn["state"], usage: Usage[]): Promise<void> {
    if (this.sessionId() === null) {
      this.pending = [];
      return;
    }
    const turn: Turn = {
      turn: crypto.randomUUID(),
      state,
      at: this.now().toISOString(),
      usage,
    };
    // A state with nothing used is news only until the next one: keep the newest of those.
    this.pending = [
      ...this.pending.filter((t) => t.usage.length > 0),
      turn,
    ].slice(-MAX_TURNS);
    await this.send();
  }

  private async send(): Promise<void> {
    const session = this.sessionId();
    if (this.sending || session === null || session === undefined) return;
    if (this.pending.length === 0) return;
    this.sending = true;
    const turns = this.pending;
    let sent = false;
    try {
      await this.report(session, turns);
      this.pending = this.pending.filter((t) => !turns.includes(t));
      sent = true;
    } catch {
      // Kept for the next turn's report; githost counts each turn once.
    } finally {
      this.sending = false;
    }
    // A turn that closed while this report was out goes now, not a turn later.
    if (sent && this.pending.length > 0) await this.send();
  }
}

// ---- the courier: one long-poll at a time, each delivery into the session once ----

/** What the courier needs from the session; register() makes it from Claude Code's `$`. */
export interface Port {
  /** take_delivery's decoded answer; rejects when githost can't be reached. */
  take(wait: number): Promise<unknown>;
  ack(id: string): Promise<void>;
  /** Submits a message; resolves to why it was dropped, or undefined once it entered. */
  submit(text: string): Promise<string | undefined>;
  /** The `session` tool's decoded answer; rejects when it can't be read. */
  session(): Promise<unknown>;
  /** Whether the transcript already holds this text. */
  holds(text: string): Promise<boolean>;
  log(text: string): void;
}

export class Courier {
  /** A delivery the session refused (a Stop stands): offered again when a turn ends. */
  held: Delivery | undefined;
  /** Delivered ids whose ack hasn't reached githost yet, with the tries so far. */
  readonly unacked = new Map<string, number>();
  /** The live session as last read: undefined before the first read, null for none. */
  session: Session | null | undefined;
  /** The session's goal has been said, or needed no saying, since this copy started. */
  private begun = false;
  /** The session refused the goal (a Stop stands): offered again when a turn ends, not each tick. */
  private goalRefused = false;
  private busy = false;
  /**
   * A turn ended and a delivery only sent may go in at this pause: set by turn.complete, cleared
   * by the next turn.start, honored by the next tick when retry found the courier busy.
   */
  pause = false;
  private failures = 0;
  private skip = 0;
  private readonly warned = new Set<string>();

  private readonly port: Port;

  constructor(port: Port) {
    this.port = port;
  }

  /** One tick of the loop: settle owed acks, then one long-poll and its delivery. */
  async tick(): Promise<void> {
    if (this.busy) return;
    if (this.skip > 0) {
      this.skip--;
      return;
    }
    this.busy = true;
    try {
      await this.settleAcks();
      // A woken session hears its new goal before anything that waited.
      if (this.goalRefused) return;
      if (!this.begun && !(await this.begin())) return;
      const sent = this.held;
      if (this.pause && sent !== undefined && forAPause(sent)) {
        this.pause = false;
        await this.deliver(sent, true);
      }
      const d = parseDelivery(await this.port.take(WAIT_S));
      this.failures = 0;
      if (d === undefined)
        this.warn(
          "shape",
          "take_delivery answered in a shape this plugin doesn't know",
        );
      else if (d !== null) await this.deliver(d, false);
    } catch (err) {
      // githost isn't reachable, or the session hasn't connected it yet: back
      // off, doubling to a minute, and try again.
      this.failures++;
      this.skip = Math.min(MAX_BACKOFF_TICKS, 2 ** this.failures);
      if (this.failures === 3)
        this.warn("unreachable", `githost unreachable: ${String(err)}`);
    } finally {
      this.busy = false;
    }
  }

  /**
   * Reads the session and says its goal if it changed since the session
   * started and the transcript doesn't hold it yet. False while the session
   * won't take the goal (a Stop stands): nothing is delivered ahead of it.
   */
  async begin(): Promise<boolean> {
    await this.readSession();
    this.begun = await this.sayGoal();
    return this.begun;
  }

  private async readSession(): Promise<void> {
    try {
      const s = parseSession(await this.port.session());
      if (s === undefined)
        this.warn(
          "session",
          "session answered in a shape this plugin doesn't know",
        );
      else this.session = s;
    } catch (err) {
      // A githost without the tool, or not reachable now: deliveries still
      // go, with the session as last read (each delivery reads it again).
      if (err instanceof Refused)
        this.warn("session", `can't read the session: ${err.message}`);
    }
  }

  /** A goal, then a role, set since the start and not yet in the transcript: each said once. */
  private async sayGoal(): Promise<boolean> {
    const s = this.session;
    if (s === null || s === undefined) return true;
    if (changed(s) && !(await this.port.holds(goalMark(s)))) {
      this.goalRefused = (await this.port.submit(renderGoal(s))) !== undefined;
      if (this.goalRefused) return false;
    }
    const g = s.guide;
    // A role set at the start came with it: the system prompt carries it, and nothing is said.
    if (g === undefined || g.setAt === s.startedAt) return true;
    if (await this.port.holds(roleMark(s, g))) return true;
    this.goalRefused = (await this.port.submit(renderRole(s, g))) !== undefined;
    return !this.goalRefused;
  }

  /**
   * When a turn ends: say a goal the session refused, and offer a held delivery again (one only
   * sent, for this pause, goes in now).
   */
  async retry(): Promise<void> {
    const d = this.held;
    if ((d === undefined && this.begun) || this.busy) return;
    this.busy = true;
    this.pause = false;
    this.goalRefused = false;
    try {
      if (!this.begun && !(await this.begin())) return;
      if (d !== undefined) await this.deliver(d, true);
    } catch {
      // Still held, or re-offered by githost once the lease runs out.
    } finally {
      this.busy = false;
    }
  }

  private async deliver(d: Delivery, pause: boolean): Promise<void> {
    if (this.held !== undefined && this.held.id !== d.id) this.held = undefined;
    // Only sent: held, unacknowledged, for the turn's end (retry). githost never wakes the agent
    // for it, and a re-offer after the lease has the same id, so it stays held, said once.
    if (!pause && forAPause(d)) {
      this.held = d;
      return;
    }
    // The goal may have changed while this waited: say it first.
    if (!(await this.begin())) {
      this.held = d;
      return;
    }
    // A copy that restarted after submitting, or a re-offer githost made when
    // an ack was lost: the session has it already, so only acknowledge it.
    if (await this.port.holds(mark(d.id))) {
      this.held = undefined;
      await this.acknowledge(d.id);
      return;
    }
    // The goal was just said (or the transcript has it), from the session itself: a goal line
    // would only repeat it. Kept where the session couldn't be read.
    const lines = isSession(this.session)
      ? d.lines.filter((l) => l.reason !== "goal")
      : d.lines;
    if (lines.length === 0 && d.more === 0) {
      this.held = undefined;
      await this.acknowledge(d.id);
      return;
    }
    const drop = await this.port.submit(render({ ...d, lines }));
    if (drop !== undefined) {
      // Not acknowledged: githost keeps it, and this copy offers it again when
      // a turn ends (or a later copy takes it when the lease runs out).
      this.held = d;
      return;
    }
    this.held = undefined;
    await this.acknowledge(d.id);
  }

  private async acknowledge(id: string): Promise<void> {
    this.unacked.set(id, this.unacked.get(id) ?? 0);
    await this.settleAcks();
  }

  private async settleAcks(): Promise<void> {
    for (const [id, tries] of [...this.unacked]) {
      try {
        await this.port.ack(id);
        this.unacked.delete(id);
      } catch (err) {
        // Kept for the next ticks. An ack githost keeps refusing (a token not
        // allowed to) is dropped after a few tries and said once: the lease
        // runs out, githost offers it again, and the transcript check stops
        // it reaching the session twice.
        if (tries + 1 >= MAX_ACK_TRIES) {
          this.unacked.delete(id);
          this.warn("ack", `githost refused an acknowledgment: ${String(err)}`);
        } else this.unacked.set(id, tries + 1);
        return;
      }
    }
  }

  /** Says a problem once per kind, in the session's log, never to the model. */
  private warn(kind: string, text: string): void {
    if (this.warned.has(kind)) return;
    this.warned.add(kind);
    this.port.log(`githost plugin: ${text}`);
  }
}

// ---- Claude Code ----

/** The part of Claude Code's `$` this plugin uses. */
export interface Host {
  mcp: {
    call(
      server: string,
      tool: string,
      args?: Record<string, unknown>,
    ): Promise<{
      content: readonly { type: string; text?: string }[];
      isError: boolean;
      structuredContent?: unknown;
    }>;
  };
  prompt: {
    submit(args: {
      text: string;
      wait?: boolean;
    }): Promise<{ drop?: string | undefined }>;
  };
  session: { messages(): Promise<readonly { text: string }[]> };
  clock: { every(ms: number, fn: () => unknown): unknown };
  ui: { log(text: string): unknown };
}

export type Next = (e: unknown) => Promise<unknown>;
export type Hook = ($: Host, e: unknown, next: Next) => Promise<unknown>;
/** A model request: its events stream through, and its result comes last. */
export type Step = AsyncGenerator<unknown, unknown, unknown>;
export type StepHook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => Step,
) => Step;
/** Claude Code's `on`, in the forms the plugin calls. */
export interface On {
  (event: "turn.step", hook: StepHook): unknown;
  (event: string, hook: Hook): unknown;
  (event: string, matcher: Obj, hook: Hook): unknown;
}

/** githost answered, and refused: an error result, not an unreachable server. */
export class Refused extends Error {}

async function call($: Host, tool: string, args: Obj): Promise<unknown> {
  const r = await $.mcp.call(SERVER, tool, args);
  const text = r.content.find((c) => c.type === "text")?.text ?? "";
  if (r.isError) throw new Refused(`${tool}: ${text}`);
  // githost's tools answer with structured content, and the same JSON as
  // text, after a lead line when there is one.
  if (isObj(r.structuredContent)) return r.structuredContent;
  const json = text.indexOf("{");
  return json < 0 ? undefined : (JSON.parse(text.slice(json)) as unknown);
}

export function port($: Host): Port {
  return {
    take: (wait) => call($, TAKE, { wait }),
    session: () => call($, SESSION, {}),
    ack: async (id) => {
      await call($, ACK, { id });
    },
    // wait: false enters a running turn at its next step; an idle session
    // starts a turn of its own.
    submit: async (text) => (await $.prompt.submit({ text, wait: false })).drop,
    holds: async (text) =>
      (await $.session.messages()).some((m) => m.text.includes(text)),
    log: (text) => void $.ui.log(text),
  };
}

/** How the meter reports: githost's `report_usage`, over the session's own connection. */
export const reporter =
  ($: Host) =>
  async (session: string, turns: Turn[]): Promise<void> => {
    await call($, USAGE, { session, turns });
  };

let courier: Courier | undefined;
let meter: Meter | undefined;

/** The main conversation's event, not a subagent's. */
const isMain = (e: unknown): boolean => !isObj(e) || e.agentId === undefined;

export function register(on: On): void {
  on("session.start", async ($, e, next) => {
    // A reload runs register and session.start again with fresh module state;
    // `every` stops at the reload, so the new copy's loop is the only one.
    if (courier === undefined) {
      const c = new Courier(port($));
      courier = c;
      meter = new Meter(reporter($), () =>
        c.session === undefined ? undefined : (c.session?.id ?? null),
      );
      // The goal before the first request, and a woken session's new goal
      // before anything that waited; the loop starts after.
      await c.begin().catch(() => false);
      $.clock.every(TICK_MS, () => c.tick());
    }
    return next(e);
  });

  // The goal stays in the system prompt, so compaction never loses it.
  on("prompt.compose", async (_$, e, next) => {
    const composed = await next(e);
    const guide = guideSection(courier?.session);
    const goal = goalSection(courier?.session);
    const sections: unknown =
      isObj(composed) && Array.isArray(composed.sections)
        ? composed.sections
        : undefined;
    if (!Array.isArray(sections) || !isObj(composed)) return composed;
    const added = [
      ...(guide === undefined
        ? []
        : [{ id: "githost:guide", text: guide, scope: "session" }]),
      ...(goal === undefined
        ? []
        : [{ id: "githost:goal", text: goal, scope: "session" }]),
    ];
    if (added.length === 0) return composed;
    const kept: readonly unknown[] = sections;
    return { ...composed, sections: [...kept, ...added] };
  });

  on("turn.start", async (_$, e, next) => {
    if (isMain(e)) {
      void meter?.started();
      if (courier !== undefined) courier.pause = false;
    }
    return next(e);
  });

  on("turn.complete", async (_$, e, next) => {
    if (isMain(e)) {
      void meter?.completed();
      if (courier !== undefined) courier.pause = true;
      if (courier !== undefined) void courier.retry();
    }
    return next(e);
  });

  // Every model request, subagents' too: what it used, summed for the turn's report.
  on("turn.step", async function* (_$, e, next) {
    const result = yield* next(e);
    if (isObj(result)) meter?.add(result.usage, isObj(e) ? e.model : undefined);
    return result;
  });

  // take_delivery and ack_delivery are the plugin's, not the agent's.
  on("tool.offer", { tool: HIDDEN }, async () => ({ isOffered: false }));
}

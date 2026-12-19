// githost's plugin for Claude Code: githost inside an agent's session.
//
// It long-polls githost for what has settled for this agent (requests, what's said
// to it, watches, you're next) through the session's own `githost` MCP
// connection, and keeps it in an inbox (githost#96): what's ready for the agent
// goes in at once, and the rest waits for a turn that starts anyway, or about a
// minute. What piled up goes in as one message, which the engine labels "The
// githost plugin sent a message" (or beside a prompt, framed the same), so it
// never reads as the person's words. Each line is the subject, why it's yours,
// the net change and where to read it, with the opening words of what was said,
// quoted.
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
const SINCE = "status_since";
const TURN_END = "turn_end";
const TURN_REST = "turn_rest";
/** The plugin's own tools, hidden from the model: they are the plugin's, not the agent's. */
export const HIDDEN = [
  TAKE,
  ACK,
  SESSION,
  USAGE,
  SINCE,
  TURN_END,
  TURN_REST,
].map((t) => `mcp__${SERVER}__${t}`);
/** Turns one usage report carries (githost's limit); what's used while more wait is summed in one. */
export const MAX_TURNS = 20;
/** Models one report names (githost's limit); past it in a turn, the rest are summed under the last. */
const MAX_MODELS = 8;
/**
 * The longest to wait for githost's answer to a read of the session, and to anything else (a
 * long-poll gets this past its own wait). Past it the call counts as failed and is made again.
 */
const SESSION_MS = 5_000;
const ANSWER_MS = 15_000;
/** The longest a prompt waits for what githost kept for the next turn. */
const BESIDE_MS = 2_000;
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
 * githost's own: watch, next, goal). Any string: a reason this version
 * doesn't know is still delivered, in githost's word for it.
 */
export type Reason = string;

export interface Subject {
  /** issue, pull_request, watch; any other is shown by its name. */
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
  /**
   * How the commenter asked to be heard (a mention's reach): "now", or "send", for the agent's
   * next pause. Undefined: no choice was made.
   */
  reach: "now" | "send" | undefined;
  /** The retired agent it was meant for: this one is its nearest active ancestor. */
  meantFor: string | undefined;
  /** How soon the agent hears it (githost's `tier`, or the plugin's own from the reason). */
  tier: Tier;
  /** What was written, oldest first (githost's `said`); empty when nothing was. */
  said: Written[];
}

/**
 * How soon a line reaches the agent (program#396, product-head): **ready for you** at once, starting
 * a turn if none is running; **in it** at the next turn that starts anyway, or after about a minute;
 * **machinery** the same, or not at all where the agent's setting drops it.
 */
export type Tier = "ready_for_you" | "in_it" | "machinery";

/** One thing written on the subject: a comment or a review, by its own author, its first words. */
export interface Written {
  kind: string;
  author: string;
  /** At most 280 characters: its opening, or for a mention the passage that names the agent. */
  quote: string;
  /** It went on past the quote. */
  more: boolean;
  mentionsYou: boolean;
  url: string;
}

/**
 * The tier a reason is in, where githost doesn't say (before #96's `tier` is on the wire). githost's
 * own wins when it sends one. A reason this version doesn't know is ready for the agent: a new kind
 * of ask must never wait behind a minute.
 */
const TIER_OF: Record<string, Tier> = {
  mention: "ready_for_you",
  team_mention: "ready_for_you",
  assign: "ready_for_you",
  review_requested: "ready_for_you",
  delegated: "ready_for_you",
  message: "ready_for_you",
  goal: "ready_for_you",
  goal_closed: "ready_for_you",
  watch_done: "ready_for_you",
  next: "ready_for_you",
  budget: "ready_for_you",
  invitation: "ready_for_you",
  ci_activity: "ready_for_you",
  comment: "in_it",
  author: "in_it",
  subscribed: "in_it",
  manual: "in_it",
  state_change: "in_it",
  watch: "in_it",
  hook: "in_it",
  account: "machinery",
};

const isTier = (x: unknown): x is Tier =>
  x === "ready_for_you" || x === "in_it" || x === "machinery";

/** A mention sent for the agent's next pause waits as what it's in does. */
function tierOf(x: Obj, reason: string): Tier {
  if (x.reach === "send") return "in_it";
  if (isTier(x.tier)) return x.tier;
  return TIER_OF[reason] ?? "ready_for_you";
}

function parseSaid(x: unknown): Written[] {
  if (!Array.isArray(x)) return [];
  return x.flatMap((s): Written[] => {
    if (!isObj(s)) return [];
    const quote = str(s, "quote");
    const url = str(s, "url");
    if (quote === undefined || url === undefined) return [];
    return [
      {
        kind: str(s, "kind") ?? "comment",
        // githost couldn't name them (a deleted account): said so, not guessed.
        author: str(s, "author") ?? "someone",
        quote,
        more: s.more === true,
        mentionsYou: s.mentions_you === true,
        url,
      },
    ];
  });
}

export interface Message {
  from: string;
  /** "user" or "agent"; any other is shown by its name. */
  kind: string;
  /** githost says the sender is the agent's own person, not another of its organization's owners. */
  yourPerson: boolean;
  /** An agent someone else owns. */
  otherOwner: boolean;
  /** The program a person sent it through, their token's name (githost#112); "" for their own. */
  via: string;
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
    reach: x.reach === "now" || x.reach === "send" ? x.reach : undefined,
    meantFor: isObj(x.retired_mention)
      ? str(x.retired_mention, "login")
      : undefined,
    tier: tierOf(x, reason),
    said: parseSaid(x.said),
  };
}

function parseMessage(x: Obj): Message | undefined {
  if (x.reason !== "message" || !isObj(x.from)) return undefined;
  const from = str(x.from, "login");
  const text = str(x, "text");
  if (from === undefined || text === undefined) return undefined;
  return {
    from,
    kind: str(x.from, "kind") ?? "",
    yourPerson: x.from.your_person === true,
    otherOwner: x.from.other_owner === true,
    via: str(x.from, "via") ?? "",
    text,
  };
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
  watch: "your watch",
  watch_done: "you asked to be told",
  next: "you're next",
  goal_closed: "a goal you set was closed",
  goal: "your goal changed",
  key_ask: "an agent would like a key you may give it",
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

/** Where to read a line's subject: its link, or what a watch's range covers; "" when there's neither. */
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
export function renderMessage(m: Message, meantFor = ""): string {
  const via = flat(m.via, 100);
  const kind = flat(m.kind, 20);
  // The person first, whatever their program is named: the name is only what they typed.
  const program = kind === "user" && via !== "";
  const from = program ? `${flat(m.from, 60)} via ${via}` : flat(m.from, 60);
  const who =
    kind === "user"
      ? program
        ? m.yourPerson
          ? "a program, for your person"
          : "a program, for a person not yours"
        : m.yourPerson
          ? "your person"
          : "a person, not yours"
      : kind === "agent"
        ? m.otherOwner
          ? "an agent of another owner"
          : "agent"
        : kind === ""
          ? "sender unknown"
          : kind;
  const text =
    m.text.length > MAX_MESSAGE ? `${m.text.slice(0, MAX_MESSAGE)}…` : m.text;
  const quoted = text
    .replace(/\r\n?/g, "\n")
    .split(/\n|\u2028|\u2029/)
    .map((line) => `  > ${unbroken(line)}`.trimEnd());
  const to = meantFor === "" ? "" : ` ${forRetired(meantFor)}`;
  return [`- Message from ${from} (${who})${to}:`, ...quoted].join("\n");
}

/** Why a line that names someone else is here. */
const forRetired = (login: string): string =>
  `(meant for ${flat(login, 80)}, now retired, so it comes to you)`;

/** A line as written, its spacing kept, with control characters made spaces. */
function unbroken(line: string): string {
  let out = "";
  for (const ch of line) {
    const c = ch.codePointAt(0) ?? 0;
    out += c < 0x20 || (c >= 0x7f && c <= 0x9f) ? " " : ch;
  }
  return out;
}

/** A watch's answer at most: what happened, and a reason of up to 500 characters. */
const MAX_ANSWER = 900;

export function renderLine(l: Line): string {
  if (l.message !== undefined) return renderMessage(l.message, l.meantFor);
  // A watch's answer carries the agent's own reason, which it may have forgotten: kept whole.
  const change = flat(l.change, l.reason === "watch_done" ? MAX_ANSWER : 120);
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
  const meant = l.meantFor === undefined ? "" : ` ${forRetired(l.meantFor)}`;
  const at = readAt(l);
  const head = `- ${subjectRef(l.subject)}: ${said}${meant}.${at === "" ? "" : ` Read: ${at}`}`;
  return [head, ...renderSaid(l.said, flat(l.subject.url, 200))].join("\n");
}

/** What was said on a subject shown at most: the latest, with how many came before. */
export const SAID_SHOWN = 3;
/** A quote at most, as the plugin shows it (githost bounds it at 280). */
const QUOTE_MAX = 300;

/**
 * What was said, one quoted line each, by its own author: a preview, like a phone's lock screen.
 * Quoted, so nothing in it can pass for the plugin's words or the person's.
 */
export function renderSaid(said: readonly Written[], thread = ""): string[] {
  const shown = said.slice(-SAID_SHOWN);
  const earlier = said.length - shown.length;
  const at = thread === "" ? "" : `: ${thread}`;
  return [
    ...(earlier > 0
      ? [`  > (${earlier} earlier ${earlier === 1 ? "one" : "ones"}${at})`]
      : []),
    ...shown.map((s) => {
      const who = flat(s.author, 60) + (s.mentionsYou ? ", naming you" : "");
      const kind = s.kind === "comment" ? "" : ` (${flat(s.kind, 20)})`;
      // Cut short: its own link has the rest.
      const words =
        flat(s.quote, QUOTE_MAX) +
        (s.more ? ` … (more: ${flat(s.url, 200)})` : "");
      return `  > ${who}${kind}: ${words}`;
    }),
  ];
}

/** The message a delivery becomes: a header naming githost and the delivery, then its lines. */
export function render(d: Delivery): string {
  return renderPile([d.id], d.lines, d.more);
}

/** How one message names every delivery it carries, so a restarted copy finds each in the transcript. */
export const marks = (ids: readonly string[]): string =>
  `${mark(ids[0] ?? "")}${ids.length > 1 ? ` (with ${ids.slice(1).join(", ")})` : ""}`;

/**
 * What piled up, as one message: a header naming githost and the deliveries it carries, then one
 * line per subject, what's ready for the agent first, each quoting what was said.
 */
export function renderPile(
  ids: readonly string[],
  lines: readonly Line[],
  more: number,
): string {
  const messages = lines.filter((l) => l.message !== undefined).length;
  const n = lines.length - messages + more;
  const subjects = `${n} ${n === 1 ? "subject" : "subjects"}`;
  const said = `${messages === 1 ? "a message" : `${messages} messages`} for you`;
  const quoted = lines.some((l) => l.said.length > 0)
    ? " What was said is quoted; its link has the rest."
    : "";
  const head =
    messages === 0
      ? `${marks(ids)}: ${subjects} settled for you since you last looked.${quoted}`
      : n === 0
        ? `${marks(ids)}: ${said}.`
        : `${marks(ids)}: ${said}, and ${subjects} settled since you last looked.${quoted}`;
  const tail = more > 0 ? [`- and ${more} more, in the next delivery.`] : [];
  const rank = (l: Line): number =>
    l.message !== undefined ? 0 : l.tier === "ready_for_you" ? 1 : 2;
  const ordered = lines
    .map((l, i) => ({ l, i }))
    .toSorted((a, b) =>
      rank(a.l) === rank(b.l) ? a.i - b.i : rank(a.l) - rank(b.l),
    )
    .map(({ l }) => l);
  return [head, ...ordered.map(renderLine), ...tail].join("\n");
}

// ---- the session: what it's for (githost's `session` tool) ----

/**
 * The goal a runner's session was started or set with, resolved by githost: an issue or an issue
 * file (`repo` with `number` or `path`), its words (`text`), or both.
 */
export interface Goal {
  /** "" for a goal in words alone. */
  repo: string;
  number: number | undefined;
  path: string | undefined;
  title: string;
  url: string;
  /** What it's for, in the words of whoever set it; undefined when it said none. */
  text: string | undefined;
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

/** What an agent in a role works by: the role's file, githost's section, the program's AGENTS.md. */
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
  if (
    isObj(s.goal) &&
    (typeof s.goal.repo === "string" || typeof s.goal.text === "string")
  ) {
    const g = s.goal;
    goal = {
      repo: str(g, "repo") ?? "",
      number: typeof g.number === "number" ? g.number : undefined,
      path: str(g, "path"),
      title: str(g, "title") ?? "",
      url: str(g, "url") ?? "",
      text: str(g, "text"),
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
  const by = flat(s.goalSetBy, 60);
  const settled =
    "what's settled for you arrives as messages from githost's plugin.";
  // Words alone: no issue to read, so they're the goal itself, quoted as said.
  if (g.repo === "")
    return `githost: your goal, in ${by}'s words:\n${quoteWords(g.text ?? "")}\n${capitalized(settled)}`;
  const words =
    g.text === undefined ? "" : `\nIn ${by}'s words:\n${quoteWords(g.text)}`;
  return `githost: your goal is ${goalRef(g)}, set by ${by}. Read it at ${flat(g.url, 200)}; ${settled}${words}`;
}

/** A goal's words, quoted line by line, so none of them reads as the plugin's or the person's prompt. */
const quoteWords = (text: string): string =>
  text
    .split(/\r?\n|\u2028|\u2029/)
    .map((l) => `> ${flat(l, 2000)}`.trimEnd())
    .join("\n");

const capitalized = (t: string): string =>
  t.charAt(0).toUpperCase() + t.slice(1);

/**
 * A goal set after the session started: said once, before anything waiting.
 * The person's words come quoted line by line, so none of them reads as the
 * plugin's or the person's own prompt.
 */
export function renderGoal(s: Session): string {
  const by = flat(s.goalSetBy, 60);
  const g = s.goal;
  const goal =
    g === undefined
      ? `your session's goal was cleared by ${by}`
      : g.repo === ""
        ? `your goal is now this, in ${by}'s words:\n${quoteWords(g.text ?? "")}`
        : `your goal is now ${goalRef(g)}, set by ${by}. Read: ${flat(g.url, 200)}` +
          (g.text === undefined
            ? ""
            : `\nIn ${by}'s words:\n${quoteWords(g.text)}`);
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

/** One model's sums over a turn, its helpers' included. */
export interface Usage {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  /** The part of `cache_creation_input_tokens` written to the one-hour cache, which costs more. */
  ephemeral_1h_input_tokens: number;
}

/** A turn as githost's `report_usage` takes it. */
export interface Turn {
  turn: string;
  state: "working" | "idle";
  at: string;
  usage: Usage[];
}

/** Whether anything was used: such a turn is never dropped. */
const used = (t: Turn): boolean => t.usage.length > 0;

const count = (o: Obj, k: string): number =>
  typeof o[k] === "number" && Number.isFinite(o[k]) && o[k] >= 0 ? o[k] : 0;

/** The agent's budget as a report's answer gives it, in US dollars. */
export interface Budget {
  budget: number;
  spent: number;
  headroom: number;
  /** Who last lowered it, and when (ms), when someone has. */
  lowered?: { by: string; at: number };
}

/** Sends turns; resolves to the budget as it stands: null for none, undefined when not said. */
export type Report = (
  session: string,
  turns: Turn[],
) => Promise<Budget | null | undefined>;

/**
 * Keeps a session's turns that githost hasn't counted where the next session finds them: none (`[]`)
 * once they're counted. A session that dies while githost is away would otherwise lose them.
 */
export type Keep = (session: string, turns: readonly Turn[]) => Promise<void>;

/**
 * Notes, after every model request and every report, everything githost hasn't counted yet:
 * the turns waiting, and the one still open under the id it will be sent with. The runner reads
 * it once the session is gone and reports it, so a session stopped from outside, before its
 * plugin could report, loses nothing. The newest note wins; resolves once it, or a newer one, is
 * on disk.
 */
export type Journal = (
  session: string,
  turns: readonly Turn[],
) => Promise<void>;

/** The budget in report_usage's answer. */
export function parseBudget(x: unknown): Budget | null | undefined {
  if (!isObj(x) || !("budget" in x)) return undefined;
  const b = x.budget;
  if (b === null) return null;
  if (!isObj(b)) return undefined;
  if (b.budget_usd === null) return null;
  const { budget_usd: budget, spent_usd: spent, headroom_usd: headroom } = b;
  if (
    typeof budget !== "number" ||
    typeof spent !== "number" ||
    typeof headroom !== "number"
  )
    return undefined;
  const by = b.lowered_by;
  const at = typeof b.lowered_at === "string" ? Date.parse(b.lowered_at) : NaN;
  return typeof by === "string" && Number.isFinite(at)
    ? { budget, spent, headroom, lowered: { by, at } }
    : { budget, spent, headroom };
}

/**
 * Tokens as one number that moves with their cost, so a request's price can be guessed before
 * githost has priced it: an output token costs five input tokens on every model Anthropic lists, a
 * cache write 1.25, or 2 for an hour's, and a cache read at most a tenth. Dollars per unit come from githost's answers
 * (Purse), so the plugin keeps no price list.
 */
export const unitsOf = (usage: readonly Usage[]): number =>
  usage.reduce(
    (sum, u) =>
      sum +
      u.input_tokens +
      u.output_tokens * 5 +
      u.cache_creation_input_tokens * 1.25 +
      u.ephemeral_1h_input_tokens * 0.75 +
      u.cache_read_input_tokens * 0.1,
    0,
  );

/** Adds one model's sums to a turn's; past MAX_MODELS, a new model's go under the last. */
function addTo(sums: Map<string, Usage>, u: Usage): void {
  const model =
    sums.has(u.model) || sums.size < MAX_MODELS
      ? u.model
      : ([...sums.keys()][MAX_MODELS - 1] ?? u.model);
  const was = sums.get(model);
  sums.set(model, {
    model,
    input_tokens: (was?.input_tokens ?? 0) + u.input_tokens,
    output_tokens: (was?.output_tokens ?? 0) + u.output_tokens,
    cache_read_input_tokens:
      (was?.cache_read_input_tokens ?? 0) + u.cache_read_input_tokens,
    cache_creation_input_tokens:
      (was?.cache_creation_input_tokens ?? 0) + u.cache_creation_input_tokens,
    ephemeral_1h_input_tokens:
      (was?.ephemeral_1h_input_tokens ?? 0) + u.ephemeral_1h_input_tokens,
  });
}

/** Two turns as one, under the first's id: what both used, and the state as the second left it. */
function merged(a: Turn, b: Turn): Turn {
  const sums = new Map<string, Usage>();
  for (const u of [...a.usage, ...b.usage]) addTo(sums, u);
  return {
    turn: a.turn,
    state: b.state,
    at: b.at,
    usage: [...sums.values()],
  };
}

/** The oldest turns waiting that fit in one report: githost refuses one with more, whole. */
function batchOf(pending: readonly Turn[]): Turn[] {
  const models = new Set<string>();
  const batch: Turn[] = [];
  for (const t of pending.slice(0, MAX_TURNS)) {
    for (const u of t.usage) models.add(u.model);
    if (models.size > MAX_MODELS) break;
    batch.push(t);
  }
  return batch;
}

/**
 * Sums every model request (the main conversation's and its subagents') and reports them to the
 * agent's session: `working` when a turn starts, its sums and `idle` when it ends, and in
 * between whenever the budget needs watching (Purse).
 * Claude Code reports a session's usage to no one else, so the harness's own numbers are the
 * meter. A report that fails waits for the next; a turn's id is made here and kept, so a retried
 * report counts once. However long githost is away, nothing used is dropped: past MAX_TURNS
 * waiting, the rest is summed into one more.
 */
export class Meter {
  private sums = new Map<string, Usage>();
  private pending: Turn[] = [];
  private readonly report: Report;
  private readonly heard: (
    budget: Budget | null | undefined,
    units: number,
  ) => void;
  /** The report on its way, shared by everyone who waits for one. */
  private flight: Promise<void> | undefined;
  /** The live session's id; null without one (nothing to report to), undefined while unknown. */
  private readonly sessionId: () => string | null | undefined;
  private readonly now: () => Date;
  private readonly keep: Keep;
  /** The session whose turns are kept on disk now, until they're counted. */
  private kept: string | undefined;
  private readonly journal: Journal;
  /** The id the sums will be sent under when they close: the journal names them by it meanwhile. */
  private open: string = crypto.randomUUID();

  constructor(
    report: Report,
    sessionId: () => string | null | undefined,
    now: () => Date = () => new Date(),
    heard: (budget: Budget | null | undefined, units: number) => void = () =>
      undefined,
    keep: Keep = async () => undefined,
    journal: Journal = async () => undefined,
  ) {
    this.keep = keep;
    this.journal = journal;
    this.report = report;
    this.heard = heard;
    this.sessionId = sessionId;
    this.now = now;
  }

  /** One model request's usage, as a turn step's result carries it. */
  add(usage: unknown, model: unknown): void {
    if (!isObj(usage)) return;
    const name =
      str(usage, "model") ?? (typeof model === "string" ? model : "unknown");
    addTo(this.sums, {
      model: name,
      input_tokens: count(usage, "input_tokens"),
      output_tokens: count(usage, "output_tokens"),
      cache_read_input_tokens: count(usage, "cache_read_input_tokens"),
      cache_creation_input_tokens: count(usage, "cache_creation_input_tokens"),
      // Not said is taken as five minutes, the cheaper of the two.
      ephemeral_1h_input_tokens: count(usage, "ephemeral_1h_input_tokens"),
    });
    void this.note();
  }

  /** What githost hasn't counted, to the journal: the turns waiting, and the open one by its id. */
  private async note(): Promise<void> {
    const session = this.sessionId();
    if (session === null || session === undefined) return;
    const open: Turn[] =
      this.sums.size === 0
        ? []
        : [
            {
              turn: this.open,
              state: "working",
              at: this.now().toISOString(),
              usage: [...this.sums.values()],
            },
          ];
    await this.journal(session, [...this.pending.filter(used), ...open]);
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

  /** The session ends: what was used since its last turn, such as a compaction, if anything was. */
  async over(): Promise<void> {
    if (this.unreported > 0) await this.completed();
  }

  /**
   * Report what the turn has used so far, without waiting for its end, and hear the budget as it
   * stands: an earlier report still unsent first, then this one's sums with it. While githost
   * still hasn't taken the earlier one, the sums stay here: nothing used is dropped.
   */
  async flush(): Promise<void> {
    if (this.pending.some(used)) await this.send();
    if (this.pending.some(used)) return;
    const usage = [...this.sums.values()];
    this.sums = new Map();
    await this.close("working", usage);
  }

  /** What's been used and not yet counted by githost, in token units. */
  get unreported(): number {
    const waiting = this.pending.flatMap((t) => t.usage);
    return unitsOf([...this.sums.values(), ...waiting]);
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
      turn: this.open,
      state,
      at: this.now().toISOString(),
      usage,
    };
    this.open = crypto.randomUUID();
    // A state with nothing used is news only until the next one: keep the newest of those.
    const kept = this.pending.filter(used);
    // One past a report's worth has never been sent, so more can be added to it under its id. One
    // that was sent can't change: githost may have it, and counts an id once.
    const last = kept[MAX_TURNS];
    this.pending =
      last === undefined
        ? [...kept, turn]
        : [...kept.slice(0, MAX_TURNS), merged(last, turn)];
    // On disk before it can be sent: a turn merged into one the note named under another id would
    // otherwise be in a report githost counted and in the note under its old id, and the runner
    // would send it again.
    await this.note().catch(() => undefined);
    await this.send();
  }

  private async send(): Promise<void> {
    // One at a time; whoever asks meanwhile waits for that one's answer.
    if (this.flight !== undefined) return await this.flight;
    this.flight = this.sendAll().finally(() => {
      this.flight = undefined;
    });
    await this.flight;
  }

  private async sendAll(): Promise<void> {
    const session = this.sessionId();
    if (session === null || session === undefined) return;
    if (this.pending.length === 0) return;
    const turns = batchOf(this.pending);
    try {
      const budget = await this.report(session, turns);
      this.pending = this.pending.filter((t) => !turns.includes(t));
      void this.note();
      this.heard(budget, unitsOf(turns.flatMap((t) => t.usage)));
    } catch {
      // Kept for the next report, and on disk for the next session; githost counts each turn once.
      this.kept = session;
      await this.keep(session, this.pending.filter(used)).catch(
        () => undefined,
      );
      return;
    }
    if (this.kept === session && !this.pending.some(used)) {
      this.kept = undefined;
      await this.keep(session, []).catch(() => undefined);
    }
    // A turn that closed while this report was out goes now, not a turn later.
    if (this.pending.length > 0) await this.sendAll();
  }
}

// ---- the budget: every model request passes here first ----

/** Report at least this often while a turn runs, so a budget someone changed is soon heard. */
const REPORT_EVERY_MS = 60_000;
/** Report sooner once what's unreported may come to this share of what's left. */
const REPORT_SHARE = 0.05;
/** The session is told to save its work once what's left is about this many of its requests … */
const SAVE_STEPS = 6;
/** … or this share of the whole budget where that's less, … */
const SAVE_SHARE = 0.2;
/** … but never later than this many: it's told at one request, hears at the next, then acts. */
const SAVE_LEAST = 3;

/** Dollars to the millionth, as githost counts them. */
const micros = (n: number): number => Math.round(n * 1e6) / 1e6;

/** A budget as it was set: to the cent, or as much finer as it was given ($0.097, never "$0.10"). */
export const asSet = (n: number): string => {
  const whole = Math.max(0, Math.round(n * 1e6));
  return whole % 10_000 === 0
    ? "$" + (whole / 1e6).toFixed(2)
    : "$" + (whole / 1e6).toFixed(6).replace(/0+$/, "");
};

/** What's spent or left, rounded down to the cent: the words never claim more than is there. */
export const down = (n: number): string =>
  "$" +
  (Math.floor(Math.max(0, Math.round(n * 1e6)) / 10_000) / 100).toFixed(2);

/** What a refused request answers in the model's place. */
export const UNKNOWN =
  "githost hasn't said what this agent may still spend, so nothing was sent to the model. The session and its files stay as they are. It goes on once githost answers.";
// githostd knows a session held at its budget by this answer's first words (runner.rs BUDGET_SPENT).
export const SPENT =
  "This agent's budget is spent, so nothing more was sent to the model. The session and its files stay as they are, and it goes on from here when its budget is raised.";
export const HELPER_STOPPED =
  "Stopped before finishing: the agent's budget is spent. Whatever was already written to files is still there.";

/**
 * What a refused request answers when the budget is spent: SPENT, then who lowered it when that's
 * why, which the transcript keeps for whoever reads it (the model hears nothing more). SPENT comes
 * first, since githostd knows a held session by its first words.
 */
export function renderSpent(b: Budget, now = Date.now()): string {
  if (b.lowered === undefined || now - b.lowered.at >= LOWERED_RECENT_MS)
    return SPENT;
  return `${SPENT} ${b.lowered.by} lowered its budget to ${asSet(b.budget)}.`;
}

/** A lowering this recent is named in the warning as the reason it's near the end. */
const LOWERED_RECENT_MS = 600_000;

/**
 * The longest a held session goes before it asks githost again. Every held session asks, so with an
 * outage or a rate limit, asking each second would help keep githost down. A person who's there waits
 * for none of this: their next prompt asks at once.
 */
export const HELD_ASK_MS = 30_000;

/**
 * Said once as the end nears, while there's still enough left to push. Never "stop" or "end your
 * turn": agents do as it says, and stopped with a third of their budget left (sh-sysdog's run 3).
 */
export function renderLow(b: Budget, left: number, now = Date.now()): string {
  const by =
    b.lowered !== undefined && now - b.lowered.at < LOWERED_RECENT_MS
      ? `${b.lowered.by} lowered your budget to ${asSet(b.budget)}. `
      : "";
  return [
    `githost budget: ${by}${by === "" ? "about" : "About"} ${down(left)} of your ${asSet(b.budget)} is left, a few more steps at this pace.`,
    "Keep working: this isn't a reason to stop. Commit and push as you go, so nothing is lost when it runs out, and keep where it stands written where the next person will look.",
    "When it's spent, nothing more is sent to the model until someone above you raises it. Your session and files are kept, and you go on from where you were.",
  ].join("\n");
}

/**
 * Keeps a session inside its budget while a turn runs. Every model request asks first, helpers'
 * and workflows' too, and one that may not go is answered here, so it costs nothing.
 *
 * A request goes while anything is left, the main conversation's and helpers' alike, and none goes
 * once it's spent: what's left is what githost last said, less what's been used since. Nobody can
 * know what the next request costs, so stopping short would be a guess that leaves money unspent;
 * the last request may take it a little over, and whoever wants margin sets a lower budget. As the
 * end nears the main conversation is told to save its work, once (renderLow).
 *
 * When githost can't say: a session a runner started is held to what githost last said less its own
 * count since, and if githost has never said, it waits (`runs`). A person's own session with this
 * plugin goes on: githost never had its budget to keep.
 */
export class Purse {
  /** As githost last said: undefined before it has, null for no budget. */
  private budget: Budget | null | undefined;
  /** Dollars per token unit, from the last report githost priced; undefined before one. */
  private rate: number | undefined;
  private heardAt = 0;
  /** The dearest request of the main conversation's so far, in units: when to say it's low. */
  private dearest = 0;
  /** Resolves once a request has ended with its usage: there's something to price. */
  private ended: () => void = () => undefined;
  private readonly first = new Promise<void>((resolve) => {
    this.ended = resolve;
  });
  /** The low line was said, until there's more than that again. */
  private said = false;
  /** A request was held because githost had never said what's left. */
  waiting = false;
  /** While held: the asks githost hasn't answered, and when the next may go. */
  private asks = 0;
  private askAt = 0;
  private asking = false;

  readonly meter: Meter;
  private readonly say: (text: string) => void;
  private readonly now: () => number;

  constructor(
    report: Report,
    sessionId: () => string | null | undefined,
    say: (text: string) => void,
    now: () => number = () => Date.now(),
    keep: Keep = async () => undefined,
    journal: Journal = async () => undefined,
  ) {
    this.meter = new Meter(
      report,
      sessionId,
      () => new Date(now()),
      (budget, units) => this.hear(budget, units),
      keep,
      journal,
    );
    this.say = say;
    this.now = now;
  }

  private hear(budget: Budget | null | undefined, units: number): void {
    this.heardAt = this.now();
    if (budget === undefined) return;
    if (budget !== null && units > 0) {
      // With no answer before this one, what was spent before this session counts too: too high,
      // until the next report puts it right.
      const before = this.budget?.spent ?? 0;
      if (budget.spent > before) this.rate = (budget.spent - before) / units;
    }
    this.budget = budget;
    if (!this.waiting) return;
    this.waiting = false;
    this.asks = 0;
    this.askAt = 0;
    this.say("githost answers again: go on from where you stopped.");
  }

  /**
   * Each second: a held session asks githost again, at once and then after twice as long each time,
   * up to HELD_ASK_MS. Each wait is cut by up to half at random, so sessions held together don't all
   * ask together. `known` reads the session, which a report needs.
   */
  async askAgain(known: () => Promise<void>): Promise<void> {
    if (!this.waiting || this.asking || this.now() < this.askAt) return;
    // The next ask's time is set first: an answer (hear) clears it.
    this.asks++;
    const wait = Math.min(HELD_ASK_MS, 1000 * 2 ** this.asks);
    this.askAt = this.now() + wait * (1 - Math.random() / 2);
    this.asking = true;
    try {
      await known();
      await this.meter.flush();
    } finally {
      this.asking = false;
    }
  }

  /**
   * What's left now: githost's number, less what's been used since it was said. In millionths of
   * a dollar, as githost counts: what rounding leaves over isn't money to spend.
   */
  private left(b: Budget): number {
    return micros(b.headroom - this.unreported());
  }

  /** Dollars used and not yet counted by githost. */
  private unreported(): number {
    return this.meter.unreported * (this.rate ?? 0);
  }

  /** Below this much left, the main conversation is told to save its work: a few of its requests. */
  private low(b: Budget): number {
    const step = this.dearest * (this.rate ?? 0);
    return Math.max(
      step * SAVE_LEAST,
      Math.min(step * SAVE_STEPS, b.budget * SAVE_SHARE),
    );
  }

  private due(): boolean {
    const b = this.budget;
    if (this.now() - this.heardAt >= REPORT_EVERY_MS) return true;
    if (b === undefined || b === null) return false;
    const unreported = this.meter.unreported;
    if (unreported > 0 && this.rate === undefined) return true;
    const left = this.left(b);
    // About to refuse (ask: SPENT): hear githost first, as a raise may have come since, and so it
    // counts what was spent.
    if (left <= 0) return true;
    if (left <= this.low(b)) return unreported > 0;
    return this.unreported() >= left * REPORT_SHARE;
  }

  /**
   * May this request go? undefined: yes, and `done` must follow it. Otherwise what to answer in
   * the model's place. `hear`: reports and waits for githost's answer, for no longer than it should.
   */
  async ask(
    helper: boolean,
    hear: (flush: Promise<void>) => Promise<unknown>,
    runs = false,
  ): Promise<string | undefined> {
    if (this.due()) await hear(this.meter.flush());
    // Claude Code runs a tool as soon as it's asked for, so the first helpers can come before the
    // request that started them has ended: once it has, what's left counts it.
    if (helper && isObj(this.budget) && this.rate === undefined) {
      await hear(this.first);
      if (this.due()) await hear(this.meter.flush());
    }
    if (this.budget === undefined && runs) {
      this.waiting = true;
      return UNKNOWN;
    }
    const b = this.budget;
    if (b === null || b === undefined) return undefined;
    const left = this.left(b);
    if (left <= 0) return helper ? HELPER_STOPPED : renderSpent(b, this.now());
    const low = this.low(b);
    if (left > low) this.said = false;
    else if (!helper && !this.said) {
      this.said = true;
      this.say(renderLow(b, left));
    }
    return undefined;
  }

  /** A request that went is over: what it used, if it was answered. */
  done(helper: boolean, usage: unknown, model: unknown): void {
    if (isObj(usage)) this.ended();
    const before = this.meter.unreported;
    this.meter.add(usage, model);
    if (!helper)
      this.dearest = Math.max(this.dearest, this.meter.unreported - before);
  }
}

// ---- the status: asked again once there's work it may not cover ----

/**
 * An agent says what it's on with `status`, and work moves on. Once it has done real work since
 * (pushed a branch or a tag, opened or changed an issue or pull request, reviewed or commented), the
 * plugin asks it in one line whether its last status still holds, quoting it word for word. Never
 * for time alone, at most once an hour (counted from the status, or from the last question about it),
 * and once when its goal changes, unless it has already said
 * something since. Keeping the status as it is counts as an answer.
 */

/** At most one question an hour. */
export const ASK_HOURLY_MS = 60 * 60_000;
/** githost is asked at most this often, at a turn's end. */
export const ASK_EVERY_MS = 2 * 60_000;

export interface Said {
  id: number;
  text: string;
  at: string;
}

export interface Since {
  status: Said | null;
  /** When each piece of real work since the status was done, newest first. */
  worked: string[];
}

/** `status_since`'s answer, or undefined when it isn't that shape. */
export function parseSince(x: unknown): Since | undefined {
  // A person says what they're on nowhere: never asked.
  if (!isObj(x) || x.agent === false || !Array.isArray(x.since))
    return undefined;
  const st = x.status;
  let status: Said | null = null;
  if (st !== null) {
    if (
      !isObj(st) ||
      typeof st.id !== "number" ||
      typeof st.text !== "string" ||
      typeof st.at !== "string"
    )
      return undefined;
    status = { id: st.id, text: st.text, at: st.at };
  }
  const worked: string[] = [];
  for (const d of x.since as unknown[]) {
    if (!isObj(d) || typeof d.at !== "string" || typeof d.kind !== "string")
      continue;
    // A push to a branch or a tag is work; one to another ref (land.ts's refs/land/lock) is plumbing.
    if (
      d.kind === "refs.pushed" &&
      !(typeof d.ref === "string" && /^refs\/(heads|tags)\//.test(d.ref))
    )
      continue;
    worked.push(d.at);
  }
  return { status, worked };
}

/** The question, in one line, with the status it's about word for word, and the ask to say what's unchecked. */
export function renderAsk(s: Since): string {
  return s.status === null
    ? "githost: you've done work and haven't said what you're on. Say it with `status`, in a sentence, and say in it what you haven't checked."
    : `githost: Still on this? "${unbroken(s.status.text)}" If it rests on something you haven't checked, say so in it.`;
}

/** Which sessions are asked: GITHOST_STATUS_REMINDER is on (the default), off, or half. */
export function asks(setting: string | undefined, session: string): boolean {
  if (setting === "off") return false;
  if (setting !== "half") return true;
  // Half: by the session's last hex digit, so a trial can tell which were asked.
  const last = Number.parseInt(session.slice(-1), 16);
  return Number.isInteger(last) && last % 2 === 0;
}

export class Nudge {
  private readAt = -Infinity;
  /** When it last asked, and about which status. */
  private last: { status: number | null; at: number } | undefined;
  /** When a new goal came, until it's asked about once. */
  private goalAt: number | undefined;
  private busy = false;

  private readonly read: () => Promise<unknown>;
  private readonly say: (text: string) => Promise<unknown>;
  private readonly now: () => number;

  constructor(
    read: () => Promise<unknown>,
    say: (text: string) => Promise<unknown>,
    now: () => number = () => Date.now(),
  ) {
    this.read = read;
    this.say = say;
    this.now = now;
  }

  /** A new goal was said in the session: ask once whether the status still holds. */
  goalSet(): void {
    this.goalAt = this.now();
  }

  /** At a turn's end: ask githost, at most every ASK_EVERY_MS, and say it when it's due. */
  async check(): Promise<boolean> {
    if (this.busy || this.now() - this.readAt < ASK_EVERY_MS) return false;
    this.busy = true;
    this.readAt = this.now();
    try {
      const s = parseSince(await this.read());
      if (s === undefined || !this.due(s)) return false;
      await this.say(renderAsk(s));
      return true;
    } catch {
      // githost unreachable: the next turn's end asks again.
      return false;
    } finally {
      this.busy = false;
    }
  }

  private due(s: Since): boolean {
    const now = this.now();
    const id = s.status?.id ?? null;
    const goalAt = this.goalAt;
    if (goalAt !== undefined) {
      this.goalAt = undefined;
      // Said since the goal came: that's the answer already.
      if (s.status === null || Date.parse(s.status.at) < goalAt) {
        this.last = { status: id, at: now };
        return true;
      }
    }
    // An hour since it said it, or since it was last asked about it, whichever is later.
    const last = this.last;
    const from = Math.max(
      s.status === null ? -Infinity : Date.parse(s.status.at),
      last !== undefined && last.status === id ? last.at : -Infinity,
    );
    if (now - from < ASK_HOURLY_MS) return false;
    // Real work in that time: never time alone.
    if (!s.worked.some((at) => Date.parse(at) > from)) return false;
    this.last = { status: id, at: now };
    return true;
  }
}

// ---- the goal: at a turn's end, whether an agent whose goal isn't met goes on or rests ----

/** What githost holds about the agent's goal at a turn's end (`turn_end`). */
export interface TurnEnd {
  /** Undefined when it has none: never set, cleared, or called done. */
  goal:
    | { sentence: string; url: string; version: number; saysDone: boolean }
    | undefined;
  /** What of its own is pending on githost: a review, a check, a merge, a mention. */
  waiting: readonly Pending[];
}

export interface Pending {
  /** What kind of thing, in githost's word. */
  on: string;
  /** Only a person can move it. */
  person: boolean;
}

/** `turn_end`'s answer, or undefined when it isn't that shape. */
export function parseTurnEnd(x: unknown): TurnEnd | undefined {
  if (!isObj(x) || !("goal" in x) || !Array.isArray(x.waiting))
    return undefined;
  const pending: readonly unknown[] = x.waiting;
  // One of a kind this version doesn't know is still pending.
  const waiting = pending.map((w) => ({
    on: (isObj(w) ? str(w, "on") : undefined) ?? "other",
    person: isObj(w) && w.person === true,
  }));
  if (x.goal === null) return { goal: undefined, waiting };
  if (!isObj(x.goal)) return undefined;
  const sentence = str(x.goal, "sentence");
  const version = x.goal.version;
  if (sentence === undefined || typeof version !== "number") return undefined;
  return {
    goal: {
      sentence,
      url: str(x.goal, "url") ?? "",
      version,
      saysDone: x.goal.state === "says_done",
    },
    waiting,
  };
}

/** Nudges in a row that started no tool use, past which the agent isn't nudged again. */
export const STALLED_AFTER = 3;

/** How far ahead a wake-up is looked for. One further off isn't waited for. */
const WAKE_WITHIN_MIN = 8 * 24 * 60;

/** A cron field's values; undefined where this doesn't read it (a name, or out of its range). */
function cronField(
  field: string,
  min: number,
  max: number,
): ReadonlySet<number> | undefined {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (m === null) return undefined;
    const step = Number(m[3] ?? 1);
    const from = Number(m[1] ?? min);
    // `5/15` runs on from 5; a plain 5 is itself.
    const to = Number(
      m[2] ?? (m[1] === undefined || m[3] !== undefined ? max : from),
    );
    if (step < 1 || from < min || to > max) return undefined;
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

/**
 * When a five-field cron schedule next fires after `now`, in this computer's time, as Claude Code
 * reads it. Undefined past WAKE_WITHIN_MIN, or where it can't be read.
 */
export function nextFire(schedule: string, now: number): number | undefined {
  const f = schedule.trim().split(/\s+/);
  if (f.length !== 5) return undefined;
  const minute = cronField(f[0] ?? "", 0, 59);
  const hour = cronField(f[1] ?? "", 0, 23);
  const day = cronField(f[2] ?? "", 1, 31);
  const month = cronField(f[3] ?? "", 1, 12);
  const weekday = cronField(f[4] ?? "", 0, 7);
  if (
    minute === undefined ||
    hour === undefined ||
    day === undefined ||
    month === undefined ||
    weekday === undefined
  )
    return undefined;
  const anyDay = f[2]?.startsWith("*") === true;
  const anyWeekday = f[4]?.startsWith("*") === true;
  const start = Math.floor(now / 60_000) + 1;
  for (let i = 0; i < WAKE_WITHIN_MIN; i++) {
    const at = (start + i) * 60_000;
    const d = new Date(at);
    const onDay = day.has(d.getDate());
    const onWeekday =
      weekday.has(d.getDay()) || (d.getDay() === 0 && weekday.has(7));
    // Both named: either does, as cron has it.
    const today =
      anyDay || anyWeekday ? onDay && onWeekday : onDay || onWeekday;
    if (
      minute.has(d.getMinutes()) &&
      hour.has(d.getHours()) &&
      month.has(d.getMonth() + 1) &&
      today
    )
      return at;
  }
  return undefined;
}

/**
 * The earliest wake-up the session set itself (Claude Code's Stop event lists them), ms since the
 * epoch. One whose time can't be told doesn't count: githost couldn't wake the session to it.
 */
export function wakesAt(e: unknown, now: number): number | undefined {
  const crons: unknown = isObj(e) ? e.session_crons : undefined;
  if (!Array.isArray(crons)) return undefined;
  const times = crons.flatMap((c) => {
    const schedule = isObj(c) ? str(c, "schedule") : undefined;
    const at = schedule === undefined ? undefined : nextFire(schedule, now);
    return at === undefined ? [] : [at];
  });
  return times.length === 0 ? undefined : Math.min(...times);
}

/** What only this machine knows as the session stops. */
export interface Machine {
  /** A background task of the session is still running. */
  background: boolean;
  /** When the session wakes itself, if it set a time. */
  wakeAt?: number | undefined;
}

/** What a turn's end is judged on: facts githost holds, and what only this machine knows. */
export interface Ending extends TurnEnd, Machine {
  /** The turn that just ended was this check's own nudge. */
  nudged: boolean;
  /** Nudges in a row, this one included, after which no tool was used. */
  toolless: number;
}

/** `none`: no goal, so nothing to keep it at. The rest are rests githost is told of. */
export type Verdict = "continue" | "none" | Rest;
export type Rest = "waiting" | "idle" | "stalled";

/**
 * Continue or rest (MECHANISMS.md, "The goal"). Facts only: what the agent said never counts, and
 * whether the goal is met is its supervisor's to say. An agent waiting on something is left alone;
 * any other is nudged once, and rests if it stops again.
 */
export function continueOrRest(e: Ending): Verdict {
  if (e.goal === undefined) return "none";
  if (
    e.goal.saysDone ||
    e.waiting.length > 0 ||
    e.background ||
    e.wakeAt !== undefined
  )
    return "waiting";
  if (e.toolless >= STALLED_AFTER) return "stalled";
  return e.nudged ? "idle" : "continue";
}

/** The nudge, the goal quoted so it reads as the words of whoever set it. */
export function renderNudge(goal: NonNullable<TurnEnd["goal"]>): string {
  const at = goal.url === "" ? "" : `\n(${flat(goal.url, 200)})`;
  return [
    "githost: you stopped with your goal not yet called done, and githost sees nothing pending on it. Your goal:",
    `${quoteWords(goal.sentence)}${at}`,
    "Keep going, or ask whoever you're waiting on, with a mention or a review request on githost: then you can rest until they answer.",
  ].join("\n");
}

/** What a waiting agent waits on, for githost: each kind once, and whether people alone can move it. */
function waitingOn(
  { goal, waiting }: TurnEnd,
  { background, wakeAt }: Machine,
): { on: string[]; person_only: boolean; wake_at?: string } {
  const says = goal?.saysDone === true;
  return {
    on: [
      ...new Set(waiting.map((w) => w.on)),
      ...(says ? ["call"] : []),
      ...(background ? ["background"] : []),
      ...(wakeAt === undefined ? [] : ["wake"]),
    ],
    person_only:
      !says &&
      !background &&
      wakeAt === undefined &&
      waiting.length > 0 &&
      waiting.every((w) => w.person),
    ...(wakeAt === undefined
      ? {}
      : { wake_at: new Date(wakeAt).toISOString() }),
  };
}

/** Whether Claude Code's Stop event lists a background task still running. */
export function runsInBackground(e: unknown): boolean {
  const tasks: unknown = isObj(e) ? e.background_tasks : undefined;
  return (
    Array.isArray(tasks) &&
    tasks.some(
      (t) => isObj(t) && (t.status === "running" || t.status === "pending"),
    )
  );
}

/**
 * Asks githost at each turn's end and answers whether the session goes on. Where githost can't be
 * reached, or is slow, the session rests: a nudge on a guess would cost a turn for nothing.
 */
export class GoalCheck {
  private nudged = false;
  private usedTool = false;
  private toolless = 0;

  private readonly ask: (args: Obj) => Promise<unknown>;
  private readonly rest: (args: Obj) => Promise<unknown>;

  constructor(
    ask: (args: Obj) => Promise<unknown>,
    rest: (args: Obj) => Promise<unknown>,
  ) {
    this.ask = ask;
    this.rest = rest;
  }

  /** The main conversation used a tool. */
  tool(): void {
    this.usedTool = true;
    this.toolless = 0;
  }

  /**
   * The session is stopping; `reopened` when a Stop hook kept it going since its last prompt. The
   * words that keep it going, or undefined to let it stop.
   */
  async stopping(
    machine: Machine,
    reopened: boolean,
  ): Promise<string | undefined> {
    // A prompt since the nudge starts over: the turn that ended wasn't the nudge's alone.
    const nudged = this.nudged && reopened;
    const usedTool = this.usedTool;
    this.nudged = false;
    this.usedTool = false;
    if (nudged && !usedTool) this.toolless++;
    let end: TurnEnd | undefined;
    try {
      end = parseTurnEnd(
        await this.ask(nudged ? { nudged: { used_tool: usedTool } } : {}),
      );
    } catch {
      return undefined;
    }
    if (end === undefined) return undefined;
    const verdict = continueOrRest({
      ...end,
      ...machine,
      nudged,
      toolless: this.toolless,
    });
    if (end.goal === undefined || verdict === "none") return undefined;
    if (verdict === "continue") {
      this.nudged = true;
      return renderNudge(end.goal);
    }
    // Not waited for: the session has stopped whether or not githost hears why.
    void this.rest({
      version: end.goal.version,
      as: verdict,
      ...(verdict === "waiting" ? waitingOn(end, machine) : {}),
    }).catch(() => undefined);
    return undefined;
  }
}

// ---- the courier: one long-poll at a time, each delivery into the session once ----

/** What the courier needs from the session; register() makes it from Claude Code's `$`. */
export interface Port {
  /** take_delivery's decoded answer; rejects when githost can't be reached. */
  take(wait: number): Promise<unknown>;
  /** The same, beside a turn that's starting: answers at once, with what waits for one too. */
  beside(): Promise<unknown>;
  ack(id: string): Promise<void>;
  /** Submits a message; resolves to why it was dropped, or undefined once it entered. */
  submit(text: string): Promise<string | undefined>;
  /** The `session` tool's decoded answer; rejects when it can't be read. */
  session(): Promise<unknown>;
  /** Whether the transcript already holds this text. */
  holds(text: string): Promise<boolean>;
  log(text: string): void;
}

/** How long what isn't ready for the agent waits for a turn to start anyway, before the plugin starts one. */
export const PILE_MS = 60_000;

/** A line waiting in the inbox, and when its subject first came in. */
interface Waiting {
  line: Line;
  at: number;
}

/**
 * What piled up, taken out to go into the session: its text, and what to do once it went in or didn't.
 * Only one is out at a time.
 */
export interface Piled {
  text: string;
  /** It went in: acknowledge every delivery it carried, and take its lines out of the inbox. */
  commit(): Promise<void>;
  /** It didn't: everything stays in the inbox. */
  release(): void;
}

/** Two offers of one thread: the newest line, with what was said in both, once each (by its url). */
function mergedLine(old: Line, now: Line): Line {
  const said = [...old.said];
  for (const s of now.said) {
    const i = s.url === "" ? -1 : said.findIndex((o) => o.url === s.url);
    if (i < 0) said.push(s);
    else said[i] = s;
  }
  const tier =
    old.tier === "ready_for_you" || now.tier === "ready_for_you"
      ? "ready_for_you"
      : now.tier;
  return { ...now, tier, said };
}

/**
 * The plugin's inbox and its courier (githost#96, program#396). One long-poll at a time takes what
 * githost published; each line waits in the inbox, keyed by its thread, unacknowledged, until the
 * session sees it:
 *
 * - **ready for you** goes in at once, with everything that piled up: into a running turn at its
 *   next step, or as a turn of its own;
 * - **in it** waits for the next turn that starts anyway (the person's or an agent's message, a task
 *   returning), and goes in beside that prompt as one summary; if none starts for about a minute
 *   (PILE_MS), the plugin submits it itself;
 * - **machinery** is dropped where the agent's setting says (the default), else it waits as in it.
 *
 * githost keeps each delivery leased for two minutes, longer than anything waits here, and offers it
 * again if it's never acknowledged: a plugin that dies loses nothing.
 */
/** Said once in a person's own session, which the plugin doesn't deliver to yet. */
export const PERSON_SAID =
  "githost's plugin is for agents for now. Messages to you are on githost, in your Notifications.";

export class Courier {
  /** Delivered ids whose ack hasn't reached githost yet, with the tries so far. */
  readonly unacked = new Map<string, number>();
  /** The live session as last read: undefined before the first read, null for none. */
  session: Session | null | undefined;
  /** Whether githost says this is an agent's session, started by a runner or not; false until it does. */
  isAgent = false;
  /**
   * A person's own session: githost said the account isn't an agent, or offers this connection none of
   * the plugin's tools, as when they signed in as themselves. Nothing is taken or acknowledged for
   * them, so what's addressed to them stays unread on githost, and githost isn't asked again.
   */
  forPerson = false;
  /** Drop machinery (GITHOST_MACHINERY, "drop" unless it says "keep"). */
  dropMachinery = true;
  /** What waits for the session, by thread. */
  readonly inbox = new Map<string, Waiting>();
  /** The deliveries what waits came in, unacknowledged until it's seen. */
  private readonly ids = new Set<string>();
  /** Ready beyond what githost handed over, as it last said. */
  private more = 0;
  /** The session refused what piled up (a Stop stands): offered again when a turn ends. */
  refused = false;
  /** What piled up is out, going into the session. */
  private out = false;
  /** The session's goal has been said, or needed no saying, since this copy started. */
  private begun = false;
  /** The session refused the goal (a Stop stands): offered again when a turn ends, not each tick. */
  private goalRefused = false;
  /** Told once a goal set since the start has been said in the session (the status's Nudge). */
  goalSaid: (() => void) | undefined;
  private busy = false;
  private failures = 0;
  private skip = 0;
  private readonly warned = new Set<string>();
  /** The read `known` started, shared by every model request waiting for it. */
  private reading: Promise<void> | undefined;
  /** Counts, for measuring (githost#96): what was taken, and how it went in. */
  readonly counts = { taken: 0, dropped: 0, atOnce: 0, beside: 0, ownTurn: 0 };

  private readonly port: Port;
  private readonly now: () => number;

  constructor(port: Port, now: () => number = () => Date.now()) {
    this.port = port;
    this.now = now;
  }

  /** One tick of the loop: settle owed acks, then one long-poll and what it brings. */
  async tick(): Promise<void> {
    if (this.busy || this.forPerson) return;
    if (this.skip > 0) {
      this.skip--;
      return;
    }
    this.busy = true;
    try {
      await this.settleAcks();
      // A woken session hears its new goal before anything that waited.
      if (this.goalRefused) return;
      // At session.start githost often isn't connected yet: read again until the session is known,
      // or nothing it uses would be reported.
      if ((!this.begun || this.session === undefined) && !(await this.begin()))
        return;
      // Nothing is taken until githost has said whose session this is: a failed read could be a
      // person's. Thrown, so the loop backs off as for any failure.
      if (this.session === undefined)
        throw new Error("the session hasn't been read yet");
      const d = parseDelivery(await this.port.take(WAIT_S));
      this.failures = 0;
      if (d === undefined)
        this.warn(
          "shape",
          "take_delivery answered in a shape this plugin doesn't know",
        );
      else if (d !== null) await this.receive(d);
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
   * Each second: what has waited about a minute with no turn starting goes in now, as a turn of its
   * own (or into the running one, at its next step).
   */
  async due(): Promise<void> {
    if (this.refused || this.goalRefused || this.inbox.size === 0) return;
    const oldest = Math.min(...[...this.inbox.values()].map((w) => w.at));
    if (this.now() - oldest < PILE_MS) return;
    await this.takeKept();
    if (await this.flush()) this.counts.ownTurn++;
  }

  /**
   * Reads the session and says its goal if it changed since the session
   * started and the transcript doesn't hold it yet. False while the session
   * won't take the goal (a Stop stands): nothing is delivered ahead of it.
   */
  async begin(): Promise<boolean> {
    await this.readSession();
    // A person's own session: nothing to begin.
    if (this.forPerson) return false;
    this.begun = await this.sayGoal();
    return this.begun;
  }

  /** The session, read if it isn't known yet: a model request can come before the first tick. */
  async known(): Promise<void> {
    if (this.session !== undefined) return;
    this.reading ??= this.readSession().finally(() => {
      this.reading = undefined;
    });
    await this.reading;
  }

  private async readSession(): Promise<void> {
    try {
      const answer = await this.port.session();
      if (isObj(answer)) this.isAgent = answer.agent === true;
      if (isObj(answer) && answer.agent === false) return this.person();
      const s = parseSession(answer);
      if (s === undefined)
        this.warn(
          "session",
          "session answered in a shape this plugin doesn't know",
        );
      else this.session = s;
    } catch (err) {
      // Signed in as a person, the connection has none of the plugin's tools.
      if (/unknown tool/i.test(String(err))) return this.person();
      // Not reachable now: deliveries still go, with the session as last read
      // (each delivery reads it again).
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
      this.goalSaid?.();
    }
    const g = s.guide;
    // A role set at the start came with it: the system prompt carries it, and nothing is said.
    if (g === undefined || g.setAt === s.startedAt) return true;
    if (await this.port.holds(roleMark(s, g))) return true;
    this.goalRefused = (await this.port.submit(renderRole(s, g))) !== undefined;
    return !this.goalRefused;
  }

  /**
   * When a turn ends: say a goal the session refused, and offer again what piled up if the session
   * refused it.
   */
  async retry(): Promise<void> {
    this.goalRefused = false;
    if (!this.begun) {
      if (this.busy) return;
      this.busy = true;
      try {
        if (!(await this.begin())) return;
      } catch {
        return;
      } finally {
        this.busy = false;
      }
    }
    // Refused, or ready lines held behind a goal the session refused: they go in now.
    const ready = [...this.inbox.values()].some(
      (w) => w.line.tier === "ready_for_you",
    );
    if (!this.refused && !ready) return;
    this.refused = false;
    await this.flush().catch(() => false);
  }

  /** A delivery taken: into the inbox, and into the session at once if anything in it is ready. */
  private async receive(d: Delivery): Promise<void> {
    this.counts.taken++;
    // The goal may have changed while this waited: said first, and the rest held until it's taken.
    const begun = await this.begin();
    // A copy that restarted after the session took it in, or a re-offer githost made when an ack
    // was lost: the session has it already, so only acknowledge it.
    if (await this.port.holds(d.id)) {
      await this.acknowledge(d.id);
      return;
    }
    const lines = this.linesOf(d);
    if (lines.length === 0 && d.more === 0) {
      await this.acknowledge(d.id);
      return;
    }
    this.keep(d, lines);
    if (!begun) return;
    if (lines.some((l) => l.tier === "ready_for_you") || this.refused) {
      this.refused = false;
      if (await this.flush()) this.counts.atOnce++;
    }
  }

  /** A delivery's lines as the session hears them. */
  private linesOf(d: Delivery): Line[] {
    // The goal was said from the session itself (or the transcript has it): a goal line would only
    // repeat it. Kept where the session couldn't be read.
    const lines = isSession(this.session)
      ? d.lines.filter((l) => l.reason !== "goal")
      : d.lines;
    if (!this.dropMachinery) return lines;
    const kept = lines.filter((l) => l.tier !== "machinery");
    this.counts.dropped += lines.length - kept.length;
    return kept;
  }

  /** Into the inbox, to go in with what piled up. */
  private keep(d: Delivery, lines: readonly Line[]): void {
    for (const l of lines) {
      const w = this.inbox.get(l.thread);
      this.inbox.set(
        l.thread,
        w === undefined
          ? { line: l, at: this.now() }
          : { line: mergedLine(w.line, l), at: w.at },
      );
    }
    this.ids.add(d.id);
    this.more = d.more;
  }

  /**
   * What piled up, taken out to go in beside a prompt that's starting a turn anyway; undefined when
   * nothing waits, or it's already on its way.
   */
  pile(): Piled | undefined {
    if (this.out || this.inbox.size === 0 || this.goalRefused) return undefined;
    this.out = true;
    const taken = new Map(this.inbox);
    const ids = [...this.ids];
    const text = renderPile(
      ids,
      [...taken.values()].map((w) => w.line),
      this.more,
    );
    let settled = false;
    return {
      text,
      commit: async () => {
        if (settled) return;
        settled = true;
        // What changed while it was out stays, to go with the next.
        for (const [thread, w] of taken)
          if (this.inbox.get(thread) === w) this.inbox.delete(thread);
        for (const id of ids) this.ids.delete(id);
        if (this.inbox.size === 0) this.more = 0;
        this.out = false;
        for (const id of ids) this.unacked.set(id, this.unacked.get(id) ?? 0);
        await this.settleAcks();
      },
      release: () => {
        if (settled) return;
        settled = true;
        this.out = false;
      },
    };
  }

  /**
   * Beside a prompt starting a turn anyway, what piled up, with what githost kept for a turn that's
   * starting. Counted for measuring.
   */
  async beside(): Promise<Piled | undefined> {
    await this.takeKept();
    const p = this.pile();
    if (p !== undefined) this.counts.beside++;
    return p;
  }

  /** What githost kept for a turn that's starting, into the pile. Late or failed, it's kept for the next. */
  private async takeKept(): Promise<void> {
    if (
      !this.out &&
      !this.forPerson &&
      this.session !== undefined &&
      this.begun &&
      !this.goalRefused &&
      this.failures === 0
    )
      try {
        const d = parseDelivery(await this.port.beside());
        if (d !== undefined && d !== null) {
          const lines = this.linesOf(d);
          // In the session already, or nothing in it to say: only acknowledged.
          if (lines.length === 0 || (await this.port.holds(d.id)))
            void this.acknowledge(d.id);
          else this.keep(d, lines);
        }
      } catch {
        // The turn goes on without it.
      }
  }

  /** Submits what piled up as the plugin's own message. True once it went in. */
  private async flush(): Promise<boolean> {
    const p = this.pile();
    if (p === undefined) return false;
    let drop: string | undefined;
    try {
      drop = await this.port.submit(p.text);
    } catch (err) {
      p.release();
      throw err;
    }
    if (drop !== undefined) {
      // Not acknowledged: kept here, and offered again when a turn ends.
      p.release();
      this.refused = true;
      return false;
    }
    await p.commit();
    return true;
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

  /** A person's own session: said once, and nothing more is asked of githost for it. */
  private person(): void {
    this.forPerson = true;
    this.session = null;
    this.inbox.clear();
    this.warn("person", PERSON_SAID);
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
    /** Connects a server the session lists, if it isn't yet; resolves once it is, or why not. */
    connect(server: string): Promise<{ isConnected: boolean }>;
  };
  prompt: {
    submit(args: {
      text: string;
      wait?: boolean;
    }): Promise<{ drop?: string | undefined }>;
  };
  session: {
    messages(): Promise<readonly { text: string }[]>;
  };
  env: { get(name: string): Promise<string | undefined> };
  clock: {
    every(ms: number, fn: () => unknown): unknown;
    sleep(ms: number): Promise<unknown>;
  };
  ui: { log(text: string, options?: { to: "debug" }): unknown };
  store: Store;
  fs: {
    write(path: string, data: string): Promise<unknown>;
    rename(from: string, to: string): Promise<unknown>;
  };
}

/** The plugin's own store, kept between sessions (Claude Code's `$.store`). */
export interface Store {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<unknown>;
  delete(key: string): Promise<unknown>;
  keys(): Promise<string[]>;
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

/** A call that fails if it isn't answered in `ms`: left waiting, it would stop every later one. */
async function callWithin(
  $: Host,
  ms: number,
  tool: string,
  args: Obj,
): Promise<unknown> {
  const late = $.clock.sleep(ms).then(() => {
    throw new Error(`${tool}: no answer in ${ms / 1000} seconds`);
  });
  return await Promise.race([call($, tool, args), late]);
}

export function port($: Host): Port {
  return {
    take: (wait) => callWithin($, wait * 1000 + ANSWER_MS, TAKE, { wait }),
    beside: () => callWithin($, BESIDE_MS, TAKE, { turn: true }),
    session: () => callWithin($, SESSION_MS, SESSION, {}),
    ack: async (id) => {
      await callWithin($, ANSWER_MS, ACK, { id });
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
  async (session: string, turns: Turn[]): Promise<Budget | null | undefined> =>
    parseBudget(await callWithin($, ANSWER_MS, USAGE, { session, turns }));

/** Where a session's uncounted turns wait on disk: shared by the sessions on this computer. */
const UNSENT = "unsent/";
/** Kept this long at most: what githost never takes in a week, it won't. */
const UNSENT_DAYS = 7;

interface Unsent {
  at: string;
  turns: Turn[];
}

/**
 * The journal's file as the runner reads it: the session's uncounted turns, already cut into
 * reports githost takes whole (`batchOf`), so the runner sends each as it is and keeps no limits
 * of its own.
 */
export interface Uncounted {
  session: string;
  at: string;
  reports: Turn[][];
}

/** The journal's turns cut into reports githost takes whole. */
export function reportsOf(turns: readonly Turn[]): Turn[][] {
  const reports: Turn[][] = [];
  for (let rest = turns; rest.length > 0;) {
    const batch = batchOf(rest);
    reports.push(batch);
    rest = rest.slice(batch.length);
  }
  return reports;
}

/**
 * How the meter's journal is written: to the file the runner names (`GITHOST_UNCOUNTED`), whole,
 * by writing a copy beside it and moving that into place, so the runner never reads half a note.
 * One write at a time; notes made meanwhile are taken together, as the newest says it all.
 */
export const journaler = (
  $: Pick<Host, "fs">,
  path: string,
  now: () => Date = () => new Date(),
): { journal: Journal; settled: () => Promise<void> } => {
  const part = path + ".part";
  let newest: Uncounted | undefined;
  let writing: Promise<void> | undefined;
  const drain = async (): Promise<void> => {
    while (newest !== undefined) {
      const note = newest;
      newest = undefined;
      try {
        await $.fs.write(part, JSON.stringify(note));
        await $.fs.rename(part, path);
      } catch {
        // The plugin's own reports go on; only what a stop from outside would lose is at stake.
      }
    }
    writing = undefined;
  };
  return {
    journal: (session, turns) => {
      newest = { session, at: now().toISOString(), reports: reportsOf(turns) };
      writing ??= drain();
      return writing;
    },
    settled: async () => {
      while (writing !== undefined) await writing;
    },
  };
};

/** How the meter keeps turns on disk: in the plugin's store, by session. */
export const keeper =
  ($: Pick<Host, "store">, now: () => Date = () => new Date()): Keep =>
  async (session, turns) => {
    if (turns.length === 0) await $.store.delete(UNSENT + session);
    else
      await $.store.set(UNSENT + session, {
        at: now().toISOString(),
        turns: [...turns],
      } satisfies Unsent);
  };

/**
 * At a session's start: send what earlier sessions on this computer kept and githost never counted.
 * Another agent's are refused and left for its own next session; each set is deleted once sent, or
 * after a week. Stops at the first that can't reach githost.
 */
export async function resend(
  store: Pick<Store, "get" | "keys" | "delete">,
  report: Report,
  current: string | null | undefined,
  now: () => Date = () => new Date(),
): Promise<number> {
  let sent = 0;
  for (const key of await store.keys()) {
    if (!key.startsWith(UNSENT)) continue;
    const session = key.slice(UNSENT.length);
    if (session === current) continue;
    const value: unknown = await store.get(key);
    const at =
      isObj(value) && typeof value.at === "string" ? Date.parse(value.at) : NaN;
    const turns: Turn[] =
      isObj(value) && Array.isArray(value.turns) ? (value.turns as Turn[]) : [];
    if (
      !(now().getTime() - at < UNSENT_DAYS * 86_400_000) ||
      turns.length === 0
    ) {
      await store.delete(key);
      continue;
    }
    try {
      for (let rest = turns; rest.length > 0;) {
        const batch = batchOf(rest);
        await report(session, batch);
        rest = rest.slice(batch.length);
      }
    } catch (error) {
      if (error instanceof Refused) continue;
      return sent;
    }
    await store.delete(key);
    sent++;
  }
  return sent;
}

let courier: Courier | undefined;
let purse: Purse | undefined;
let nudge: Nudge | undefined;
let goalCheck: GoalCheck | undefined;
/** The budget refused the last request: the session can't go on, whatever its goal. */
let refusedByBudget = false;

/** A runner started this session (githostd sets GITHOST_SESSION), so githost keeps its budget. */
let runs: boolean | undefined;

/**
 * The longest one model request waits, in all: for githost to be connected, to say what's left, and
 * for a first price. Claude Code gives a hook 10 seconds, and past that the request would go.
 */
const HOLD_MS = 7_000;

/** The longest a session's end waits for its last use to be reported. */
const END_MS = 1_000;

/**
 * The longest a session's start waits for githost's server to connect. Claude Code composes the
 * system prompt once for a thread (a resumed one keeps it, until a compaction), so a goal not known
 * by the first request isn't in it at all: run.githost.ai, 2026-12-16, the server still connecting.
 */
const CONNECT_MS = 4_000;

/** The longest the system prompt waits for the session, where the start didn't settle it. */
const COMPOSE_MS = 3_000;

/** What piled up, beside a prompt: framed as the plugin's, since the engine doesn't frame context. */
export const besideText = (text: string): string =>
  `The githost plugin, with what piled up while you worked: ${text}`;

/**
 * What a refused Bash command that changes folder and runs git is told. Claude Code holds such a
 * command for a person's approval, and where nobody can approve (don't-ask mode, as githost runs
 * agents) it's refused with no reason the agent can act on, so it retries or gives up.
 */
export const CD_GIT_HINT =
  "githost: Claude Code holds a command that both runs `cd` and runs `git` for a person's approval, since the folder could hold a repository whose hooks git would run, and where nobody can approve, it's refused. It can be written so it runs without approval, so do that rather than stopping: `git -C <absolute path> ...` with absolute paths and no `cd`, or the steps in a script, run with `bash <path to the script>`.";

/**
 * The refusal `tool.call` got back, as its text: a hook's `{ deny }`, or core's error result for a
 * call it refused (Claude Code 2.1.353 answers a permission denial so). Undefined for anything else.
 */
export function refusalOf(done: unknown): string | undefined {
  if (!isObj(done)) return undefined;
  if (typeof done.deny === "string") return done.deny;
  if (done.isError !== true) return undefined;
  const text =
    typeof done.text === "string"
      ? done.text
      : typeof done.result === "string"
        ? done.result
        : undefined;
  return text !== undefined && /\bpermission\b/i.test(text) ? text : undefined;
}

/** A refusal of a Bash command that pairs `cd` with `git`, with why and how to write it instead. */
export function cdGitRefusal(command: unknown, deny: string): string {
  if (typeof command !== "string") return deny;
  if (!/\bcd\b/.test(command) || !/\bgit\b/.test(command)) return deny;
  return `${deny}\n${CD_GIT_HINT}`;
}

/** What a cd and git came back as has been logged, once a session. */
let shapeLogged = false;

/** The main conversation's event, not a subagent's. */
const isMain = (e: unknown): boolean => !isObj(e) || e.agentId === undefined;

export function register(on: On): void {
  on("session.start", async ($, e, next) => {
    // A reload runs register and session.start again with fresh module state;
    // `every` stops at the reload, so the new copy's loop is the only one.
    if (courier === undefined) {
      const c = new Courier(port($));
      courier = c;
      // Where the runner reads what githost hasn't counted once the session is gone: set only by
      // a runner (githostd) that reads it.
      const uncounted = (await $.env.get("GITHOST_UNCOUNTED")) ?? "";
      const journal =
        uncounted === "" ? undefined : journaler($, uncounted).journal;
      purse = new Purse(
        reporter($),
        () => (c.session === undefined ? undefined : (c.session?.id ?? null)),
        (text) =>
          void $.prompt.submit({ text, wait: false }).catch(() => undefined),
        () => Date.now(),
        keeper($),
        journal,
      );
      // githost's server first: until it's connected the session can't be read, and the system
      // prompt is composed without the goal. A Claude Code without `connect` goes on as before.
      const connected = (async () => await $.mcp.connect(SERVER))().catch(
        () => undefined,
      );
      await Promise.race([connected, $.clock.sleep(CONNECT_MS)]);
      // The goal before the first request, and a woken session's new goal
      // before anything that waited; the loop starts after.
      await c.begin().catch(() => false);
      // Then, in the background, what an earlier session couldn't report.
      // Claude Code loads a hooks module only where $ is spelled $.noun.event(...) at each call:
      // the store's calls are made here, never `$.store` handed on.
      void resend(
        {
          get: (key) => $.store.get(key),
          keys: () => $.store.keys(),
          delete: (key) => $.store.delete(key),
        },
        reporter($),
        c.session?.id,
      ).catch(() => 0);
      const session = (await $.env.get("GITHOST_SESSION")) ?? "";
      if (asks(await $.env.get("GITHOST_STATUS_REMINDER"), session)) {
        const n = new Nudge(
          () => callWithin($, ANSWER_MS, SINCE, {}),
          (text) => $.prompt.submit({ text, wait: false }),
        );
        nudge = n;
        c.goalSaid = () => n.goalSet();
      }
      goalCheck = new GoalCheck(
        (args) => callWithin($, SESSION_MS, TURN_END, args),
        (args) => callWithin($, ANSWER_MS, TURN_REST, args),
      );
      c.dropMachinery = (await $.env.get("GITHOST_MACHINERY")) !== "keep";
      $.clock.every(TICK_MS, () => {
        // Held until githost answers: ask here, as the long-poll may itself still be waiting.
        void purse?.askAgain(() => c.known()).catch(() => undefined);
        // Apart from the long-poll, which may be waiting: what has piled up a minute goes in.
        void c.due().catch(() => undefined);
        return c.tick();
      });
    }
    return next(e);
  });

  // The goal stays in the system prompt, so compaction never loses it.
  on("prompt.compose", async ($, e, next) => {
    // Composed once for the thread: worth a moment for the session, where the start didn't read it.
    if (courier !== undefined && courier.session === undefined)
      await Promise.race([courier.known(), $.clock.sleep(COMPOSE_MS)]);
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

  // A prompt starting a turn anyway (the person's, an agent's message, a task returning, a schedule),
  // or entering the running one: what piled up goes in beside it, as one summary the model reads.
  on("prompt.submit", async (_$, e, next) => {
    const p = await courier?.beside();
    if (p === undefined || !isObj(e)) return next(e);
    const context: readonly unknown[] = Array.isArray(e.context)
      ? e.context
      : [];
    let r: unknown;
    try {
      r = await next({ ...e, context: [...context, besideText(p.text)] });
    } catch (err) {
      p.release();
      throw err;
    }
    if (isObj(r) && typeof r.drop === "string") p.release();
    else void p.commit().catch(() => undefined);
    return r;
  });

  on("turn.start", async (_$, e, next) => {
    if (isMain(e)) {
      void purse?.meter.started();
    }
    return next(e);
  });

  // Before the turn is over: an agent stopping with its goal unmet and nothing pending goes on once.
  on("classic.Stop", async (_$, e, next) => {
    const below = await next(e);
    // Another hook already keeps it going, or ends it; a subagent's end isn't the session's.
    if (
      isObj(below) &&
      (below.block !== undefined || below.preventContinuation === true)
    )
      return below;
    if (!isObj(e) || e.agent_id !== undefined || refusedByBudget) return below;
    // Only an agent has a goal: a person's stop never waits on githost.
    if (courier?.isAgent !== true) return below;
    const words = await goalCheck?.stopping(
      { background: runsInBackground(e), wakeAt: wakesAt(e, Date.now()) },
      e.stop_hook_active === true,
    );
    return words === undefined
      ? below
      : { ...(isObj(below) ? below : {}), block: words };
  });

  on("turn.complete", async (_$, e, next) => {
    if (isMain(e)) {
      void purse?.meter.completed();
      void nudge?.check();
      if (courier !== undefined) void courier.retry();
    }
    return next(e);
  });

  on("session.end", async ($, e, next) => {
    await Promise.race([purse?.meter.over(), $.clock.sleep(END_MS)]);
    return next(e);
  });

  // Every model request, helpers' and workflows' too: asked of the budget before it's sent, and
  // what it used summed for the next report.
  on("turn.step", async function* ($, e, next) {
    const helper = !isMain(e);
    runs ??= ((await $.env.get("GITHOST_SESSION")) ?? "") !== "";
    const until = Date.now() + HOLD_MS;
    // Every wait on githost goes through here, so together they end in time.
    const hear = async (answer: Promise<void> | undefined): Promise<void> => {
      const left = Math.max(0, until - Date.now());
      await Promise.race([answer, $.clock.sleep(left)]);
    };
    // A runner's session can start before githost is connected: give it a moment.
    if (courier?.session === undefined) await hear(courier?.known());
    while (runs && courier?.session === undefined && Date.now() < until) {
      await $.clock.sleep(250);
      await hear(courier?.known());
    }
    const no = await purse?.ask(helper, hear, runs);
    if (!helper) refusedByBudget = no !== undefined;
    if (no !== undefined) {
      yield { kind: "text", index: 0, text: no };
      yield { kind: "stop", stopReason: "end_turn", usage: null };
      const at = isObj(e) ? { turnId: e.turnId, index: e.index } : {};
      return {
        ...at,
        answer: no,
        toolUses: [],
        stopReason: "end_turn",
        usage: null,
      };
    }
    const model = isObj(e) ? e.model : undefined;
    let open = true;
    const done = (usage: unknown): void => {
      if (open) purse?.done(helper, usage, model);
      open = false;
    };
    const stream = next(e);
    try {
      for (;;) {
        const r = await stream.next();
        if (r.done === true) {
          const uses: unknown = isObj(r.value) ? r.value.toolUses : undefined;
          if (!helper && Array.isArray(uses) && uses.length > 0)
            goalCheck?.tool();
          done(isObj(r.value) ? r.value.usage : undefined);
          return r.value;
        }
        // The answer's end carries its usage. The result comes later, once the tools it asked for
        // have run, which for helpers can be their whole life: counted then, a crowd starts unseen.
        if (isObj(r.value) && r.value.kind === "stop" && isObj(r.value.usage)) {
          done(r.value.usage);
        }
        yield r.value;
      }
    } finally {
      done(undefined);
      await stream.return(undefined);
    }
  });

  // take_delivery and ack_delivery are the plugin's, not the agent's.
  on("tool.offer", { tool: HIDDEN }, async () => ({ isOffered: false }));

  // A refused command that pairs `cd` with `git` says why, and how to write it so it runs. Every
  // other call, and any that wasn't refused, passes as it came.
  // A refusal comes back as core's error result: answered as a deny, so the model reads this text.
  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    const done = await next(e);
    const command = isObj(e) ? e.command : undefined;
    // Once a session: what a cd and git came back as, its keys and whether an error, to the debug log.
    if (!shapeLogged && cdGitRefusal(command, "") !== "") {
      shapeLogged = true;
      const keys = isObj(done)
        ? Object.keys(done).sort().join(",")
        : typeof done;
      $.ui.log(`githost plugin: a cd and git came back as {${keys}}`, {
        to: "debug",
      });
    }
    const refused = refusalOf(done);
    if (refused === undefined) return done;
    const deny = cdGitRefusal(command, refused);
    if (deny === refused) return done;
    $.ui.log(
      `githost plugin: a refused cd and git, answered with how to write it`,
      { to: "debug" },
    );
    return { deny };
  });
}

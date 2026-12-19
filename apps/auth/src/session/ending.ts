// Why an agent isn't working, in the words a person reads (program#393, journeys 3 and 6): one
// table, so the agent page, Standing, the stopped list, REST and MCP all say the same thing.
//
// - `cause` is a fixed key. Thirty agents cut by one deploy share it, so a list can fold them into
//   one line (the fold is the list's: three or more of one cause in one program within FOLD_MS).
//   A runner reports it beside its text (runner-cloud, githostd); text matching is the fallback for
//   a runner that doesn't yet, and for what githost itself wrote before it did.
// - `why` is a short sentence, lower case, with no runner ids, native session ids or ref notes.
// - `detail` is the runner's own text, shown only when asked for.
// - `next` is the one act beside the reason: restart, fund, wait (githost wakes it), or none.

/** Why it isn't working, as a fixed key (agreed with runner-cloud; a runner may report it). */
type Cause =
  /** Asked for: stopped, its stop unconfirmed by its machine, retired, revoked, renewed. */
  | "stopped"
  | "stop-unconfirmed"
  | "retired"
  | "revoked"
  | "renewed"
  /** Its budget is spent. */
  | "budget"
  /** Its owner's Claude usage limit: asleep until it resets. */
  | "claude-limit"
  /** Its machine stopped answering, or lost its session (a replaced or restarted machine). */
  | "machine-lost"
  /** It couldn't fetch a repository it works from (a clone or fetch failed). */
  | "fetch-failed"
  /** Its role's guide couldn't be read. */
  | "role-unread"
  /** No machine was free to run it (every container in use, or none here). */
  | "no-machine"
  /** Its owner's machine minutes are used up. */
  | "machine-minutes"
  /** No machine ever took its start. */
  | "never-taken"
  /** Its machine isn't signed in to Claude. */
  | "claude-login"
  /** Its machine's disk is full. */
  | "disk-full"
  /** Its saved memory couldn't be restored or saved. */
  | "memory-failed"
  /** Claude refused its last turn for good. */
  | "turn-failed"
  /** Its machine refused to wake it, for a reason none of the above names. */
  | "wake-refused"
  /** Its start failed, for a reason none of the above names. */
  | "start-failed"
  /** It ended on its machine, unasked, for a reason none of the above names. */
  | "ended";

const CAUSES: readonly Cause[] = [
  "stopped",
  "stop-unconfirmed",
  "retired",
  "revoked",
  "renewed",
  "budget",
  "claude-limit",
  "machine-lost",
  "fetch-failed",
  "role-unread",
  "no-machine",
  "machine-minutes",
  "never-taken",
  "claude-login",
  "disk-full",
  "memory-failed",
  "turn-failed",
  "wake-refused",
  "start-failed",
  "ended",
];

const isCause = (v: unknown): v is Cause =>
  typeof v === "string" && CAUSES.some((c) => c === v);

/** The one act beside the reason. */
type Next = "restart" | "fund" | "wait" | "none";

interface Ending {
  readonly cause: Cause;
  /** A short sentence a person reads, lower case: "lost contact with its machine". */
  readonly why: string;
  /**
   * Until when it waits (ms), for `claude-limit`: the session's `waitsUntil`, the same instant. The
   * page says the time in the reader's zone.
   */
  readonly until: number | null;
  /** The runner's own words, at most MAX_DETAIL characters; null when none. */
  readonly detail: string | null;
  readonly next: Next;
}

/** The runner's words kept, at most. */
const MAX_DETAIL = 200;
/** Ends of one cause in one program this close together read as one line, from FOLD_AT of them. */
const FOLD_MS = 15 * 60_000;
const FOLD_AT = 3;

/** Whether ends of this cause may fold into one line: only what nobody asked for. */
const folds = (cause: Cause): boolean => !TABLE[cause].asked;

/**
 * The runner's text read for a cause, first match wins: the fallback for a runner that reports
 * none. Each pattern is what githost or githostd says today (plat-actors' survey, 2026-12-17).
 */
const PATTERNS: readonly (readonly [RegExp, Cause])[] = [
  [/budget (is )?spent|out of budget/i, "budget"],
  [/usage limit|weekly limit|hit your .*limit|rate limit/i, "claude-limit"],
  [/not logged in|claude login/i, "claude-login"],
  // Before fetch-failed: a role's guide that couldn't be fetched is its role, not its repository.
  [/role'?s guide|^role: /i, "role-unread"],
  [
    /\bgit (clone|fetch)\b|\bclon(e|ing) https?:|\bfetch(ing)? (https?:|origin\b)/i,
    "fetch-failed",
  ],
  [/every container is in use|no containers run here/i, "no-machine"],
  [/has used [\d,]+ minutes|minutes are used/i, "machine-minutes"],
  [/never started: no runner took it/i, "never-taken"],
  [
    /^lost: |stopped reporting|container (was ended|stopped)|stopped \d+ times in a row|ended on the runner|runner didn't answer|didn't finish stopping/i,
    "machine-lost",
  ],
  [/disk is (nearly )?full|no space left/i, "disk-full"],
  [/memory .*(restore|save)|(restore|save) .*memory/i, "memory-failed"],
  [/its last turn failed|API Error/i, "turn-failed"],
];

const causeOfText = (text: string): Cause | null =>
  PATTERNS.find(([p]) => p.test(text))?.[1] ?? null;

/** Text cut to MAX_DETAIL; null when empty. */
const detailOf = (text: string): string | null => {
  const t = text.trim();
  return t === "" ? null : t.slice(0, MAX_DETAIL);
};

const by = (who: string | null): string =>
  who === null || who === "" ? "" : " by " + who;

/** The sentence for a cause, with who asked and whether githost is starting it again. */
function sentence(
  cause: Cause,
  who: string | null,
  text: string,
  waking: boolean,
): string {
  switch (cause) {
    case "stopped":
      return "stopped" + by(who);
    case "stop-unconfirmed":
      return "stopped" + by(who) + "; its machine didn't confirm it";
    case "retired":
      return "retired" + by(who);
    case "revoked":
      return "its access was revoked";
    case "renewed":
      return "ended for a fresh session" + by(who);
    case "budget":
      return "ran out of budget";
    case "claude-limit":
      return waking
        ? "out of Claude usage"
        : "out of Claude usage, and no longer woken by itself";
    case "machine-lost":
      return waking
        ? "lost contact with its machine; starting it again"
        : "lost contact with its machine";
    case "fetch-failed":
      return "couldn't fetch its repository";
    case "role-unread":
      return /didn't answer/i.test(text)
        ? "couldn't read its role: githost didn't answer"
        : "couldn't read its role";
    case "no-machine":
      return "no machine was free to run it";
    case "machine-minutes":
      return "its owner's machine minutes are used up";
    case "never-taken":
      return "no machine picked it up";
    case "claude-login":
      return "its machine isn't signed in to Claude";
    case "disk-full":
      return "its machine's disk is full";
    case "memory-failed":
      return "couldn't restore or save its memory";
    case "turn-failed":
      return "Claude refused its last turn";
    case "wake-refused":
      return "its machine wouldn't wake it";
    case "start-failed":
      return "couldn't start";
    case "ended":
      return "its session ended on its machine";
  }
}

/** The one act a failure told to a person asks: start it again, sign in, fund it, or look at billing. */
type Act = "start" | "login" | "fund" | "billing";

/** A failure as a person is told it (a notice to whoever answers for the agent): its words and its act. */
interface Told {
  /** Someone asked for it (stopped, retired, revoked, renewed): githost doesn't wake it again itself. */
  readonly asked: boolean;
  /**
   * What went wrong, lower case, after the agent's name ("couldn't fetch its repository"); null when
   * it was githost's own failure, or one this table doesn't know: the line then says githost
   * couldn't run it, and the runner's own text stays on the agent's session (program#393).
   */
  readonly words: string | null;
  readonly act: Act;
}

/**
 * Each cause's properties: whether it was asked for, and what a person is told of it, in words
 * without lease, container or machine in them. A Claude login and a spent budget are theirs to put
 * right; what githost failed at (no runner took it, contact lost) is githost's, said once in the
 * line's own words. Which cause a moment is stays momentEnding's, read from the same table.
 */
const TABLE: Readonly<Record<Cause, Told>> = {
  stopped: { asked: true, words: null, act: "start" },
  "stop-unconfirmed": { asked: true, words: null, act: "start" },
  retired: { asked: true, words: null, act: "start" },
  revoked: { asked: true, words: "its access was revoked", act: "start" },
  renewed: { asked: true, words: null, act: "start" },
  budget: { asked: false, words: "ran out of budget", act: "fund" },
  "claude-limit": {
    asked: false,
    words: "is out of Claude usage",
    act: "start",
  },
  "machine-lost": { asked: false, words: null, act: "start" },
  "fetch-failed": {
    asked: false,
    words: "couldn't fetch its repository",
    act: "start",
  },
  "role-unread": {
    asked: false,
    words: "couldn't read its role",
    act: "start",
  },
  "no-machine": { asked: false, words: null, act: "start" },
  "machine-minutes": {
    asked: false,
    words: "has used up its owner's runner minutes",
    act: "billing",
  },
  "never-taken": { asked: false, words: null, act: "start" },
  "claude-login": {
    asked: false,
    words: "can't use your Claude login",
    act: "login",
  },
  "disk-full": { asked: false, words: "ran out of disk space", act: "start" },
  "memory-failed": {
    asked: false,
    words: "couldn't restore or save its memory",
    act: "start",
  },
  "turn-failed": {
    asked: false,
    words: "had its last turn refused by Claude",
    act: "start",
  },
  "wake-refused": { asked: false, words: null, act: "start" },
  "start-failed": { asked: false, words: null, act: "start" },
  ended: { asked: false, words: null, act: "start" },
};

/**
 * What a person is told of a moment's failure: its cause as momentEnding reads it (the runner's
 * reported cause, else its text), from the table. Raw text never reaches the line.
 */
function toldOf(m: MomentFacts): Told {
  return TABLE[momentEnding(m)?.cause ?? "start-failed"];
}

/** The one act beside a cause: `waking`, githost starts it again by itself. */
function nextOf(cause: Cause, waking: boolean): Next {
  if (TABLE[cause].asked) return "none";
  if (cause === "budget") return "fund";
  return waking ? "wait" : "restart";
}

function ending(
  cause: Cause,
  who: string | null,
  text: string,
  until: number | null,
  waking: boolean,
): Ending {
  return {
    cause,
    why: sentence(cause, who, text, waking),
    until: cause === "claude-limit" && waking ? until : null,
    detail: TABLE[cause].asked && text === "" ? null : detailOf(text),
    next: nextOf(cause, waking),
  };
}

/** What a session's record says of why it isn't working. */
interface EndingFacts {
  readonly state: string;
  readonly endedWhy: string | null;
  readonly wakeRefused: string | null;
  readonly waitsUntil: number | null;
  /** Its budget is spent. */
  readonly exhausted: boolean;
  /** Who ended it (or started the session that renewed it), by login; null when none. */
  readonly by: string | null;
  /** The cause its runner reported, when it did; null to read its text. */
  readonly cause?: string | null;
}

/**
 * Why a session isn't working, or null while it is (running, starting, or asleep with nothing
 * against it). Ended: by `endedWhy`. Asleep: on a spent budget, on its owner's Claude limit until
 * `waitsUntil`, or refused a wake (`wakeRefused`).
 */
function endingOf(f: EndingFacts): Ending | null {
  const reported = isCause(f.cause) ? f.cause : null;
  if (f.state === "ended") {
    const why = f.endedWhy ?? "";
    if (reported !== null)
      return ending(reported, f.by, why.replace(/^failed: /, ""), null, false);
    // Asked for, whatever the runner added: "stopped, not confirmed: …", "retired; its folder was kept: …".
    if (/^stopped, not confirmed|^stopped; its runner didn't/.test(why))
      return ending("stop-unconfirmed", f.by, tail(why), null, false);
    if (why.startsWith("stopped"))
      return ending("stopped", f.by, tail(why), null, false);
    if (why === "revoked") return ending("revoked", f.by, "", null, false);
    if (why.startsWith("renewed"))
      return ending("renewed", f.by, "", null, false);
    if (why.startsWith("retired"))
      return ending("retired", f.by, tail(why), null, false);
    if (why === "forgotten") return ending("ended", null, "", null, false);
    if (why.startsWith("failed: ")) {
      const text = why.slice("failed: ".length);
      return ending(
        causeOfText(text) ?? "start-failed",
        null,
        text,
        null,
        false,
      );
    }
    return ending(causeOfText(why) ?? "ended", null, why, null, false);
  }
  if (f.exhausted && f.state !== "running")
    return ending("budget", null, "", null, false);
  if (f.state !== "asleep") return null;
  if (f.waitsUntil !== null)
    return ending("claude-limit", null, "", f.waitsUntil, true);
  if (f.wakeRefused === null) return null;
  const text = f.wakeRefused.replace(/^failed: /, "");
  // A turn the model proxy refused for a spent budget waits on funds, whatever the runner called it:
  // funding it wakes it where it stopped (githost#126).
  if (causeOfText(text) === "budget")
    return ending(
      "budget",
      null,
      text.replace(/^its last turn failed: ?/, ""),
      null,
      false,
    );
  if (reported !== null) return ending(reported, null, text, null, false);
  const turn = /^its last turn failed: ?/;
  if (turn.test(text)) {
    const rest = text.replace(turn, "");
    return ending(
      causeOfText(rest) === "claude-limit" ? "claude-limit" : "turn-failed",
      null,
      rest,
      null,
      false,
    );
  }
  return ending(causeOfText(text) ?? "wake-refused", null, text, null, false);
}

/**
 * An ended session's ending, by its `endedWhy`, who ended it, and who started the session that
 * renewed it: a renewal names that starter, every other end who ended it (never the next session's
 * starter, who didn't stop this one).
 */
function endedOf(
  endedWhy: string | null,
  endedBy: string | null,
  renewedBy: string | null,
): Ending | null {
  return endingOf({
    state: "ended",
    endedWhy,
    wakeRefused: null,
    waitsUntil: null,
    exhausted: false,
    by:
      endedWhy?.startsWith("renewed") === true
        ? (renewedBy ?? endedBy)
        : endedBy,
  });
}

/** What the runner added after an asked-for end's word: "stopped, not confirmed: <this>". */
function tail(why: string): string {
  const at = why.search(/[:;]/);
  return at === -1 ? "" : why.slice(at + 1).trim();
}

/** A session moment (the home's timeline): its fixed word and the runner's words. */
interface MomentFacts {
  readonly moment: string;
  readonly why: string | null;
  readonly until: number | null;
  readonly detail: string | null;
  /** Who stopped, retired or renewed it, by login; null when unknown. */
  readonly by: string | null;
}

/**
 * Why, from a session moment rather than the session (Standing, the stream, the stopped list), or
 * null for a moment that isn't an end, a failure or a wait.
 */
function momentEnding(m: MomentFacts): Ending | null {
  const text = m.detail ?? "";
  const fromText = (fallback: Cause, waking = false): Ending =>
    ending(causeOfText(text) ?? fallback, m.by, text, m.until, waking);
  if (m.moment === "waiting")
    return ending("claude-limit", null, text, m.until, true);
  if (m.moment === "failed")
    return m.why === "turn"
      ? fromText("turn-failed")
      : m.why === "wake-refused"
        ? fromText("wake-refused")
        : fromText("start-failed");
  if (m.moment !== "ended") return null;
  switch (m.why) {
    case "stopped":
    case "retired":
      // The moment keeps the session's whole `endedWhy` as its detail (session-ops' endedMoment):
      // read it as the session is read, so both say the same thing.
      return endingOf({
        state: "ended",
        endedWhy: m.detail ?? m.why,
        wakeRefused: null,
        waitsUntil: null,
        exhausted: false,
        by: m.by,
      });
    case "revoked":
    case "renewed":
    case "budget":
      return ending(m.why, m.by, text, null, false);
    case "start":
      return fromText("start-failed");
    case "runner-lost":
      return fromText("machine-lost");
    default:
      return fromText("ended");
  }
}

export type { Act, Cause, Ending, EndingFacts, MomentFacts, Next, Told };
export {
  CAUSES,
  FOLD_AT,
  FOLD_MS,
  MAX_DETAIL,
  causeOfText,
  endedOf,
  endingOf,
  folds,
  isCause,
  momentEnding,
  nextOf,
  toldOf,
};

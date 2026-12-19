// What repo tells Account, by Workers Queue (system-design.md: repo never calls auth). auth consumes
// both queues. Each message names its agent by id, never by login. A Workers Queue keeps no order,
// so every message carries what lets its receiver drop a stale one: a wake or a take its time, a
// session's move RunnerQueue's outbox seq.
//
// Copied from apps/auth/src/inbound/inbound.ts as it stood, so producer and consumer share one copy
// (plat-retire removes auth's when auth imports this one). Pure: no Env and no I/O.
//
// The producers' contract: repo's Inbox puts `WakeMessage` and `TookMessage` on `githost-wake`,
// repo's RunnerQueue puts `SessionMovedMessage` and its machine's messages (`runner/…`) on `githost-session-moved`, and repo's Tenant puts
// `MemberLeftMessage` on `githost-member-left` and `UsageNoticeMessage` on `githost-usage-notice`.
// repo's push hooks put `ModStartMessage` on `githost-mod-start`, and auth answers each on the
// repository's `POST /push-hooks/start-answer`. repo's receive puts `CredentialLeakedMessage` on
// `githost-credential-leaked` for the githost tokens a refused push held.
// The validators
// below are what auth's consumers accept, and repo's producer tests use them too.

import { ranOnOf, type RanOn } from "./agent-model.ts";
import {
  isIdleMinutes,
  isMachineState,
  type MachineState,
} from "./machine-state.ts";

/** The queues auth consumes. */
const WAKE_QUEUE = "githost-wake";
const SESSION_MOVED_QUEUE = "githost-session-moved";
const MEMBER_LEFT_QUEUE = "githost-member-left";
const USAGE_NOTICE_QUEUE = "githost-usage-notice";
const MOD_START_QUEUE = "githost-mod-start";
const CREDENTIAL_LEAKED_QUEUE = "githost-credential-leaked";

/** Most hashes one credential-leaked message names: auth's `/service/credential/leaked` takes as many. */
const LEAKED_HASHES = 32;
/** The longest `where` one names: a repository's full name and a few words. */
const LEAKED_WHERE = 400;
/** The longest `note` one carries. */
const LEAKED_NOTE = 400;

/** The most characters of a mod's first message to the agent it starts (hooks EFFECT_CAPS.startChars). */
const MOD_START_CHARS = 4000;

/** What a usage notice is about: the plan's CI minutes this period. */
const USAGE_METRICS = ["ci", "storage"] as const;
type InboundUsageMetric = (typeof USAGE_METRICS)[number];

/** The most authors one wake names; the producer cuts to these, newest first. */
const WAKE_AUTHORS = 100;

const WROTE_WHATS = ["comment", "review_comment", "review"] as const;

/** A comment, review or line comment that woke an agent: whose, and where it is. */
interface InboundWakeFrom {
  /** Who wrote it: one of the wake's authors. */
  readonly by: number;
  readonly repoId: number;
  /** The issue's or pull request's number. */
  readonly number: number;
  readonly what: (typeof WROTE_WHATS)[number];
  readonly id: number;
}

/** Something addressed to an agent by its owner or someone in its chain: whose, and when it happened. */
interface InboundWakeAsked {
  readonly by: number;
  readonly at: number;
}

/**
 * Something addressed to an agent waits and nothing is taking it. Whoever caused it, the agent's own
 * Account says whether that wakes a session: its state, its budget and its owner's Claude limit.
 */
interface InboundWakeMessage {
  readonly kind: "wake";
  readonly agentId: number;
  /**
   * Who caused what waits, by account id or one of githost's bots' (isAuthor; at most WAKE_AUTHORS): the
   * session says who woke it.
   */
  readonly authors: readonly number[];
  /** What its first author wrote that waits, so the session can say what woke it; absent for anything else. */
  readonly from?: InboundWakeFrom | undefined;
  /**
   * The newest that its owner or someone in its chain addressed to it, of what waits: the one thing that
   * starts it again once its session was canceled. Absent when none of it is.
   */
  readonly asked?: InboundWakeAsked | undefined;
  /** Why it's waiting ("message", "mention", …). */
  readonly reasons: readonly string[];
  /** The Inbox's clock when it found nothing taking. */
  readonly at: number;
}

/** Something takes the agent's deliveries again, after a wake was asked for or it was said gone. */
interface InboundTookMessage {
  readonly kind: "took";
  readonly agentId: number;
  /** The take's time on the Inbox's clock. A wake from before it marks nothing. */
  readonly at: number;
}

/** Nothing has listened for the agent's deliveries for a while (the Inbox's GONE_AFTER_MS). */
interface InboundGoneMessage {
  readonly kind: "gone";
  readonly agentId: number;
  /** The Inbox's clock when it found so. A take after it wins, whichever arrives first. */
  readonly at: number;
}

/** Lines only people and agents outside asked for wait: the Inbox lets them in if a budget covers it. */
interface InboundCoverMessage {
  readonly kind: "cover";
  readonly agentId: number;
  readonly at: number;
}

type InboundWakeQueueMessage =
  | InboundWakeMessage
  | InboundTookMessage
  | InboundGoneMessage
  | InboundCoverMessage;

/** A session's states, as the runner reports them. */
const SESSION_STATES = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
] as const;
type InboundSessionState = (typeof SESSION_STATES)[number];

/** One repository's work at a session's end, as the runner kept it (or couldn't). */
interface InboundKeptWork {
  /** The repository's folder, relative to the agent's. */
  readonly repo: string;
  /**
   * The repository on githost the work went to, `owner/name`, where the runner said; absent from
   * moves made before it was carried.
   */
  readonly repository?: string | null | undefined;
  readonly ref: string | null;
  readonly sha: string | null;
  /** Not kept: nothing to keep, skipped, or failed; null when kept. */
  readonly result: "nothing" | "skipped" | "failed" | null;
  /** Why, in a few short lines. */
  readonly notes: readonly string[];
}

/**
 * A runner moved an agent's session. `seq` is the RunnerQueue's outbox seq for this session's moves:
 * Account applies a move only when its seq is past the last one it applied for that session, so a
 * move that arrives after a newer one changes nothing.
 */
interface InboundSessionMovedMessage {
  readonly kind: "session/moved";
  readonly agentId: number;
  readonly session: string;
  readonly runner: string;
  readonly seq: number;
  readonly state: InboundSessionState;
  readonly why: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly kept: readonly InboundKeptWork[] | null;
  /**
   * Asleep on its owner's Claude limit until then (ms, the limit's reset), with no why: githost holds
   * its wakes until then, and wakes it then. Absent from a RunnerQueue older than it.
   */
  readonly until?: number | null | undefined;
  /**
   * The session's Remote Control link (`https://claude.ai/code/…`) as of the move; null without one.
   * Absent from a RunnerQueue older than it.
   */
  readonly remoteControlUrl?: string | null | undefined;
  /**
   * What its newest answer really ran on, as of the move; null until a turn said. Absent from a
   * RunnerQueue older than it.
   */
  readonly ran?: RanOn | null | undefined;
  /**
   * The cause this move shares with others, as one key (`runner:<runner>:<report>` for the sessions
   * one runner's report ended, later `deploy:<version>` and `limit:<until>`): their makers
   * hear one line for them all (program#393 journey 6). Absent for a move of its own.
   */
  readonly incident?: string | undefined;
}

/**
 * A moved session's `why` that undoes a renewal: its runner never said it ended the old session (a
 * lapsed lease, a boot given up, a renewal refused first). So the old session goes back from the
 * stopping its renew put it in, to the state moved to: what it was, or asleep if no machine is up.
 */
const NOT_RENEWED = "not renewed: its renewal didn't start";

/**
 * A container's disk has dropped past a mark (RunnerQueue's disk-ops.ts): told once on the way down
 * past each, so a disk that fills is heard about while there's room to act. Account tells the agent and
 * whoever made it.
 */
interface InboundRunnerDiskMessage {
  readonly kind: "runner/disk";
  readonly agentId: number;
  readonly runner: string;
  /** Bytes free to githostd in the agent's home, as it last reported. */
  readonly free: number;
  /** Bytes of the container's disk. */
  readonly total: number;
  /** When it reported, ms. */
  readonly at: number;
}

/**
 * A container's machine changed state (RunnerQueue's machine-ops.ts): told on a transition, never again
 * while nothing changes. `at` orders them: Account drops one older than what it keeps.
 */
interface InboundRunnerMachineMessage {
  readonly kind: "runner/machine";
  readonly agentId: number;
  readonly runner: string;
  readonly state: MachineState;
  /** The idle timeout githostd runs it with, in minutes (0: never); null when it didn't say. */
  readonly idleMinutes: number | null;
  readonly at: number;
}

/**
 * A remove job's answer (RunnerQueue's answer-actor.ts): a folder in the agent's home removed, or
 * not. Account tells whoever asked (`by`) and the agent.
 */
interface InboundRunnerRemovedMessage {
  readonly kind: "runner/removed";
  readonly agentId: number;
  readonly runner: string;
  /** The job's id: a message told twice is one answer. */
  readonly job: string;
  /** Whoever asked; null when it isn't known. */
  readonly by: number | null;
  /** The path asked for, relative to the agent's folder. */
  readonly path: string;
  readonly ok: boolean;
  /** Bytes freed; null when it failed. */
  readonly bytes: number | null;
  /** Whether the saved home no longer has it; null when it failed. */
  readonly saved: boolean | null;
  /** Why the save didn't, or why it failed, in the runner's words. */
  readonly why: string | null;
  readonly at: number;
}

/** Someone who answers for a mod's code: a person, or an agent (one with an owner). */
interface InboundModStartPerson {
  readonly id: number;
  readonly kind: "user" | "agent";
  /** Their login now, from the directory. */
  readonly login: string;
}

/**
 * Changing it: the guard checks only the fields it needs and ignores the rest, so a newer repo may add
 * fields to this message while an older auth still reads it. Changing or removing one makes that auth
 * refuse it (logged and acked, so the hook's run never hears): give the changed shape a new `kind`,
 * which auth learns to read before repo sends it, or a new queue.
 *
 * A register.ts hook asked to start an agent (`$.start`), and the repository has checked what it can
 * alone: the act was a writer's, and the hook is under its starts an hour. auth checks the rest at the
 * agent and answers on the repository, once per `key`.
 */
interface InboundModStartMessage {
  readonly kind: "mod-start";
  /** `r<repoId>.<run>`: the same start however often it's sent; a repeat answers as the first did. */
  readonly key: string;
  readonly agentId: number;
  /** Where the hook ran, the goal's and the answer's repository; `name` is owner/name. */
  readonly repo: {
    readonly repoId: number;
    readonly tenantId: number;
    readonly name: string;
  };
  /** The hook's run (push_hook_runs.seq) the answer is recorded on. */
  readonly run: number;
  /** The hook's name in register.ts. */
  readonly hook: string;
  /** Whoever landed register.ts, who answers for it: they must be able to start the agent by hand. */
  readonly lander: InboundModStartPerson;
  /**
   * Who chose the agent, when the event named it (`start: {assignee}` or `{reviewer}`): whoever
   * assigned it or asked it to review. auth refuses an agent its own chain chose. Absent: the
   * matcher named it.
   */
  readonly picker?: InboundModStartPerson;
  /** An issue's number in `repo`, or none. */
  readonly goal: number | null;
  /** The hook's words (at most MOD_START_CHARS). */
  readonly message: string;
  /** What set it off, for the line githost writes above the message. */
  readonly cause: {
    readonly event: string;
    readonly subject: { readonly type: string; readonly id: string };
    readonly by: { readonly accountId: number; readonly login: string };
    /** It came by git: a commit's author line can name anyone, so it was brought, not written. */
    readonly brought: boolean;
    /** It was about a pull request from a fork. Absent: it wasn't. */
    readonly fork?: boolean;
  };
  /** The repository's clock when the hook ran. */
  readonly at: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
/** Who may have written something: an account, or one of githost's bots (a CI job), whose ids are below zero. */
const isAuthor = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v !== 0;
const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const isNullableString = (v: unknown): v is string | null =>
  v === null || typeof v === "string";

function isKeptWork(v: unknown): v is InboundKeptWork {
  return (
    isRecord(v) &&
    typeof v["repo"] === "string" &&
    (v["repository"] === undefined || isNullableString(v["repository"])) &&
    isNullableString(v["ref"]) &&
    isNullableString(v["sha"]) &&
    (v["result"] === null ||
      v["result"] === "nothing" ||
      v["result"] === "skipped" ||
      v["result"] === "failed") &&
    isStrings(v["notes"])
  );
}

/** Is `v` a comment, review or line comment a wake names? */
function isWakeFrom(v: unknown): v is InboundWakeFrom {
  return (
    isRecord(v) &&
    isAuthor(v["by"]) &&
    isId(v["repoId"]) &&
    isId(v["number"]) &&
    isId(v["id"]) &&
    WROTE_WHATS.some((w) => w === v["what"])
  );
}

/** Is `v` what someone addressed to an agent, as a wake names it? */
function isWakeAsked(v: unknown): v is InboundWakeAsked {
  return isRecord(v) && isId(v["by"]) && isTime(v["at"]);
}

/** Is `v` a message auth's `githost-wake` consumer accepts? Fields it doesn't name are let by. */
function isWakeQueueMessage(v: unknown): v is InboundWakeQueueMessage {
  if (!isRecord(v) || !isId(v["agentId"]) || !isTime(v["at"])) return false;
  if (v["kind"] === "took" || v["kind"] === "gone" || v["kind"] === "cover")
    return true;
  return (
    v["kind"] === "wake" &&
    Array.isArray(v["authors"]) &&
    v["authors"].length <= WAKE_AUTHORS &&
    v["authors"].every(isAuthor) &&
    (v["from"] === undefined || isWakeFrom(v["from"])) &&
    (v["asked"] === undefined || isWakeAsked(v["asked"])) &&
    isStrings(v["reasons"])
  );
}

/**
 * A person left an organization (removed, or left themselves): the credentials they made for its
 * agents end (rev-authority A2b). `at` is the Tenant's clock at the removal; a rejoin after it
 * doesn't bring them back.
 */
interface InboundMemberLeftMessage {
  readonly kind: "member-left";
  readonly orgId: number;
  readonly memberId: number;
  readonly at: number;
}

/** Is `v` a message auth's `githost-member-left` consumer accepts? */
function isMemberLeftMessage(v: unknown): v is InboundMemberLeftMessage {
  return (
    isRecord(v) &&
    v["kind"] === "member-left" &&
    isId(v["orgId"]) &&
    isId(v["memberId"]) &&
    isTime(v["at"])
  );
}

/**
 * A payer crossed `level` percent of its plan's `metric` in `period` ("YYYY-MM"): its Account tells
 * its people: CI's once per period and level, storage's once per crossing (keyed by `at`). The
 * Tenant sends each once, and a resend is the same notice.
 */
interface InboundUsageNoticeMessage {
  readonly kind: "usage-notice";
  readonly tenantId: number;
  readonly metric: InboundUsageMetric;
  readonly period: string;
  readonly level: 80 | 100;
  /** What the period used and what the plan includes, in the metric's unit (CI: minutes; storage: bytes). */
  readonly used: number;
  readonly included: number;
  /** The plan's label, as the payer's limits carry it. */
  readonly plan: string;
  readonly at: number;
}

/** Is `v` a message auth's `githost-usage-notice` consumer accepts? */
function isUsageNoticeMessage(v: unknown): v is InboundUsageNoticeMessage {
  return (
    isRecord(v) &&
    v["kind"] === "usage-notice" &&
    isId(v["tenantId"]) &&
    USAGE_METRICS.some((m) => m === v["metric"]) &&
    typeof v["period"] === "string" &&
    /^[0-9]{4}-[0-9]{2}$/.test(v["period"]) &&
    (v["level"] === 80 || v["level"] === 100) &&
    typeof v["used"] === "number" &&
    Number.isSafeInteger(v["used"]) &&
    v["used"] >= 0 &&
    typeof v["included"] === "number" &&
    Number.isSafeInteger(v["included"]) &&
    v["included"] > 0 &&
    typeof v["plan"] === "string" &&
    v["plan"].length <= 100 &&
    isTime(v["at"])
  );
}

const isPerson = (v: unknown): v is InboundModStartPerson =>
  isRecord(v) &&
  isId(v["id"]) &&
  (v["kind"] === "user" || v["kind"] === "agent") &&
  typeof v["login"] === "string";

/** Is `v` a message auth's `githost-mod-start` consumer accepts? */
function isModStartMessage(v: unknown): v is InboundModStartMessage {
  if (!isRecord(v) || v["kind"] !== "mod-start") return false;
  const { repo, cause } = v;
  if (!isRecord(repo) || !isRecord(cause)) return false;
  const { subject, by } = cause;
  return (
    typeof v["key"] === "string" &&
    v["key"].length <= 100 &&
    isId(v["agentId"]) &&
    isId(repo["repoId"]) &&
    isId(repo["tenantId"]) &&
    typeof repo["name"] === "string" &&
    isId(v["run"]) &&
    typeof v["hook"] === "string" &&
    v["hook"].length <= 200 &&
    isPerson(v["lander"]) &&
    (v["goal"] === null || isId(v["goal"])) &&
    typeof v["message"] === "string" &&
    v["message"].length <= MOD_START_CHARS &&
    typeof cause["event"] === "string" &&
    isRecord(subject) &&
    typeof subject["type"] === "string" &&
    typeof subject["id"] === "string" &&
    isRecord(by) &&
    isId(by["accountId"]) &&
    typeof by["login"] === "string" &&
    typeof cause["brought"] === "boolean" &&
    (cause["fork"] === undefined || typeof cause["fork"] === "boolean") &&
    (v["picker"] === undefined || isPerson(v["picker"])) &&
    isTime(v["at"])
  );
}

const isBytes = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Is `v` a runner's disk message, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerDiskMessage(v: unknown): v is InboundRunnerDiskMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/disk" &&
    isId(v["agentId"]) &&
    typeof v["runner"] === "string" &&
    isBytes(v["free"]) &&
    isBytes(v["total"]) &&
    v["total"] > 0 &&
    isBytes(v["at"])
  );
}

/** Is `v` a machine's transition, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerMachineMessage(v: unknown): v is InboundRunnerMachineMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/machine" &&
    isId(v["agentId"]) &&
    typeof v["runner"] === "string" &&
    isMachineState(v["state"]) &&
    (v["idleMinutes"] === null || isIdleMinutes(v["idleMinutes"])) &&
    isBytes(v["at"])
  );
}

/** Is `v` a remove job's answer, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerRemovedMessage(v: unknown): v is InboundRunnerRemovedMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/removed" &&
    isId(v["agentId"]) &&
    typeof v["runner"] === "string" &&
    typeof v["job"] === "string" &&
    (v["by"] === null || isId(v["by"])) &&
    typeof v["path"] === "string" &&
    typeof v["ok"] === "boolean" &&
    (v["bytes"] === null || isBytes(v["bytes"])) &&
    (v["saved"] === null || typeof v["saved"] === "boolean") &&
    isNullableString(v["why"]) &&
    isBytes(v["at"])
  );
}

/** The longest incident key a move carries. */
const INCIDENT_MAX = 200;

/** Is `v` a message auth's `githost-session-moved` consumer accepts? */
function isSessionMovedMessage(v: unknown): v is InboundSessionMovedMessage {
  return (
    isRecord(v) &&
    v["kind"] === "session/moved" &&
    isId(v["agentId"]) &&
    typeof v["session"] === "string" &&
    typeof v["runner"] === "string" &&
    typeof v["seq"] === "number" &&
    Number.isSafeInteger(v["seq"]) &&
    v["seq"] > 0 &&
    SESSION_STATES.some((s) => s === v["state"]) &&
    isNullableString(v["why"]) &&
    isNullableString(v["nativeId"]) &&
    isNullableString(v["workdir"]) &&
    (v["kept"] === null ||
      (Array.isArray(v["kept"]) && v["kept"].every(isKeptWork))) &&
    (v["until"] === undefined ||
      v["until"] === null ||
      (typeof v["until"] === "number" && Number.isSafeInteger(v["until"]))) &&
    (v["remoteControlUrl"] === undefined ||
      isNullableString(v["remoteControlUrl"])) &&
    (v["ran"] === undefined ||
      v["ran"] === null ||
      ranOnOf(v["ran"]) !== undefined) &&
    (v["incident"] === undefined ||
      (typeof v["incident"] === "string" &&
        v["incident"] !== "" &&
        v["incident"].length <= INCIDENT_MAX))
  );
}

/**
 * githost tokens a push held, refused by their form alone (the engine's leaked.rs), for `accountId`'s
 * Account to end: hashes only (SHA-256 hex of each token's text), never a token, and `where` in words
 * its holder may read (the repository's name only when public or the holder pushed it). Ending one
 * twice ends it once, so a resend is harmless.
 */
interface InboundCredentialLeakedMessage {
  readonly kind: "credential-leaked";
  readonly accountId: number;
  readonly hashes: readonly string[];
  readonly where: string;
  /** What became of the write that held them, a sentence (LEAKED_NOTE at most), for a computer's owner. */
  readonly note?: string;
}

/** Is `v` a message auth's `githost-credential-leaked` consumer accepts? */
function isCredentialLeakedMessage(
  v: unknown,
): v is InboundCredentialLeakedMessage {
  if (!isRecord(v)) return false;
  const hashes = v["hashes"];
  const where = v["where"];
  const note = v["note"];
  return (
    v["kind"] === "credential-leaked" &&
    isId(v["accountId"]) &&
    Array.isArray(hashes) &&
    hashes.length > 0 &&
    hashes.length <= LEAKED_HASHES &&
    hashes.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)) &&
    typeof where === "string" &&
    where.length > 0 &&
    where.length <= LEAKED_WHERE &&
    (note === undefined ||
      (typeof note === "string" && note.length <= LEAKED_NOTE))
  );
}

export type {
  InboundCredentialLeakedMessage as CredentialLeakedMessage,
  InboundWakeAsked as WakeAsked,
  InboundWakeFrom as WakeFrom,
  InboundWakeMessage as WakeMessage,
  InboundGoneMessage as GoneMessage,
  InboundTookMessage as TookMessage,
  InboundCoverMessage as CoverMessage,
  InboundWakeQueueMessage as WakeQueueMessage,
  InboundSessionState as SessionState,
  InboundKeptWork as KeptWork,
  InboundRunnerDiskMessage as RunnerDiskMessage,
  InboundRunnerMachineMessage as RunnerMachineMessage,
  InboundRunnerRemovedMessage as RunnerRemovedMessage,
  InboundSessionMovedMessage as SessionMovedMessage,
  InboundMemberLeftMessage as MemberLeftMessage,
  InboundUsageMetric as UsageMetric,
  InboundUsageNoticeMessage as UsageNoticeMessage,
  InboundModStartMessage as ModStartMessage,
  InboundModStartPerson as ModStartPerson,
};
export {
  NOT_RENEWED,
  WAKE_QUEUE,
  SESSION_MOVED_QUEUE,
  MEMBER_LEFT_QUEUE,
  USAGE_NOTICE_QUEUE,
  MOD_START_QUEUE,
  CREDENTIAL_LEAKED_QUEUE,
  LEAKED_HASHES,
  LEAKED_NOTE,
  LEAKED_WHERE,
  isCredentialLeakedMessage,
  MOD_START_CHARS,
  USAGE_METRICS,
  WAKE_AUTHORS,
  SESSION_STATES,
  isAuthor,
  isWakeAsked,
  isWakeFrom,
  isWakeQueueMessage,
  isRunnerDiskMessage,
  isRunnerMachineMessage,
  isRunnerRemovedMessage,
  isSessionMovedMessage,
  isMemberLeftMessage,
  isUsageNoticeMessage,
  isModStartMessage,
};

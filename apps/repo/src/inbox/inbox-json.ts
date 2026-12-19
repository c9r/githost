// Reading the Inbox's shapes from JSON without casts: request bodies, and the JSON columns its own
// aspects wrote (a subject, a watch's match, a slot's facets, a net change). Each reader builds a
// fresh value from what it checked, and answers undefined for anything that doesn't fit, so a body
// becomes a 400 and a stored value that doesn't parse is skipped, never trusted.
import { isReason as isShapesReason } from "@githost/github-shapes/notifications";
import {
  isInt,
  isIntOrNull,
  isObject,
  isStr,
  isStrs,
  type Json,
} from "../tenant/tenant-parse.ts";
import { actorRef } from "./actor-ref.ts";
import type * as Inbox from "./inbox.ts";

/** A slot's facets: name to value (the contract's SlotState.now and .was). */
type Facets = Readonly<Record<string, string>>;

const SUBJECT_TYPES: readonly Inbox.SubjectType[] = [
  "Issue",
  "PullRequest",
  "Commit",
  "Release",
  "CheckSuite",
  "Discussion",
  "File",
  "AccountNotice",
  "Session",
  "Message",
  "RepositoryInvitation",
  "OrganizationInvitation",
  "Hook",
  "KeyAsk",
];

const VISIBILITIES: readonly Inbox.RepoRef["visibility"][] = [
  "public",
  "private",
  "internal",
];

const INVOLVED_KINDS: readonly Inbox.Involved["kind"][] = [
  "issue",
  "pull",
  "commit",
  "file",
  "session",
];

function oneOf<T extends string>(
  list: readonly T[],
  v: unknown,
): T | undefined {
  return list.find((x) => x === v);
}

const isSubjectType = (v: unknown): v is Inbox.SubjectType =>
  oneOf(SUBJECT_TYPES, v) !== undefined;

/** Whether `v` is a notification reason: github-shapes' one table says. */
const isReason = (v: unknown): v is Inbox.Reason => isShapesReason(v);

/** JSON text as a value, or undefined when it isn't JSON. */
function parseText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** An optional field: absent or null is undefined; otherwise it must pass `check`. */
function optional<T>(
  v: unknown,
  check: (x: unknown) => x is T,
): { ok: true; value: T | undefined } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  return check(v) ? { ok: true, value: v } : { ok: false };
}

function repoRefOf(v: unknown): Inbox.RepoRef | undefined {
  if (!isObject(v) || !isInt(v.repoId) || !isInt(v.tenantId)) return undefined;
  const visibility = oneOf(VISIBILITIES, v.visibility);
  if (visibility === undefined) return undefined;
  return { repoId: v.repoId, tenantId: v.tenantId, visibility };
}

function subjectOf(v: unknown): Inbox.Subject | undefined {
  if (!isObject(v) || !isSubjectType(v.type)) return undefined;
  if (!isStr(v.title) || !isStr(v.url)) return undefined;
  const number = optional(v.number, isInt);
  const path = optional(v.path, isStr);
  const id = optional(v.id, isStr);
  if (!number.ok || !path.ok || !id.ok) return undefined;
  const many = manyOf(v.many);
  if (many === null) return undefined;
  const folded = optional(v.folded, isFolded);
  if (!folded.ok) return undefined;
  return {
    type: v.type,
    title: v.title,
    url: v.url,
    ...(number.value === undefined ? {} : { number: number.value }),
    ...(path.value === undefined ? {} : { path: path.value }),
    ...(id.value === undefined ? {} : { id: id.value }),
    ...(many === undefined ? {} : { many }),
    ...(folded.value === undefined ? {} : { folded: folded.value }),
  };
}

/** A folding notice's title for many (with `{n}`) and its page; undefined when absent, null when malformed. */
function manyOf(v: unknown): Inbox.Subject["many"] | null {
  if (v === undefined) return undefined;
  return isObject(v) &&
    isStr(v.title) &&
    v.title.includes("{n}") &&
    v.title.length <= MANY_TITLE_MAX &&
    isStr(v.url)
    ? { title: v.title, url: v.url }
    : null;
}

/** The longest title for many a notice may carry. */
const MANY_TITLE_MAX = 300;

const isFolded = (v: unknown): v is readonly number[] =>
  Array.isArray(v) && v.every(isInt);

function actorOf(v: unknown): Inbox.ActorRef | undefined {
  if (!isObject(v) || !isInt(v.accountId) || !isIntOrNull(v.ownerId))
    return undefined;
  if (oneOf(["User", "Bot"] as const, v.kind) === undefined) return undefined;
  // The kind is the id's to say, whatever the sender inferred.
  const ref = actorRef(v.accountId, v.ownerId);
  return isIdList(v.above) ? { ...ref, above: v.above } : ref;
}

function watchMatchOf(v: unknown): Inbox.WatchMatch | undefined {
  if (
    !isObject(v) ||
    !isStr(v.watchId) ||
    !isStr(v.ref) ||
    !isStr(v.before) ||
    !isStr(v.after) ||
    !isStrs(v.paths) ||
    !isInt(v.total)
  )
    return undefined;
  return {
    watchId: v.watchId,
    ref: v.ref,
    before: v.before,
    after: v.after,
    paths: v.paths,
    total: v.total,
  };
}

function facetsOf(v: unknown): Facets | undefined {
  if (!isObject(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (!isStr(x)) return undefined;
    out[k] = x;
  }
  return out;
}

/** A stored or delivered card; undefined when it doesn't read as one. */
function askedOf(v: unknown): Inbox.Asked | undefined {
  return isObject(v) &&
    isStr(v.from) &&
    (v.by === null || isInt(v.by)) &&
    isStr(v.words) &&
    typeof v.more === "boolean" &&
    (v.issue === null || isInt(v.issue)) &&
    typeof v.edited === "boolean"
    ? {
        from: v.from,
        by: v.by,
        words: v.words,
        more: v.more,
        issue: v.issue,
        edited: v.edited,
      }
    : undefined;
}

function slotStateOf(v: unknown): Inbox.SlotState | undefined {
  if (!isObject(v) || !isInt(v.v)) return undefined;
  const now = facetsOf(v.now);
  const was = facetsOf(v.was);
  if (now === undefined || was === undefined) return undefined;
  return { v: v.v, now, was };
}

const EDITED_FIELDS = ["title", "body", "labels", "milestone"] as const;
const STATES = ["open", "closed", "merged"] as const;
const MERGES = ["auto_merge", "queue"] as const;
const VERDICTS = ["approved", "changes_requested", "commented"] as const;

/** A watch's answer, as its facet or its change carries it. */
function doneOf(v: unknown): Inbox.DoneFacet | undefined {
  return isObject(v) &&
    isStr(v.what) &&
    isStr(v.how) &&
    isInt(v.askedAt) &&
    isStr(v.why)
    ? { what: v.what, how: v.how, askedAt: v.askedAt, why: v.why }
    : undefined;
}

/** What a watch that answers once waits on; undefined when it doesn't read as that. */
function onceOf(v: unknown): Inbox.WatchOnceCopy | undefined {
  return isObject(v) && isStr(v.thing) && isStr(v.why) && isInt(v.expiresAt)
    ? { thing: v.thing, why: v.why, expiresAt: v.expiresAt }
    : undefined;
}

function changeOf(v: unknown): Inbox.Change | undefined {
  if (!isObject(v)) return undefined;
  const on = typeof v.on === "boolean" ? v.on : undefined;
  switch (v.kind) {
    case "assigned":
    case "review_requested":
    case "draft":
    case "next":
      return on === undefined ? undefined : { kind: v.kind, on };
    case "comments":
      return isInt(v.count) ? { kind: "comments", count: v.count } : undefined;
    case "referenced":
      if (v.from === "private") return { kind: "referenced", from: "private" };
      return (v.from === "here" || v.from === "public") &&
        isInt(v.number) &&
        isStr(v.title) &&
        isStr(v.words)
        ? {
            kind: "referenced",
            from: v.from,
            number: v.number,
            title: v.title,
            words: v.words,
            ...(v.from === "public" && isInt(v.repoId)
              ? { repoId: v.repoId }
              : {}),
          }
        : undefined;
    case "mentioned":
      return { kind: "mentioned" };
    case "wrote":
      return wroteIn(v);
    case "merge_off": {
      const what = oneOf(MERGES, v.what);
      return what === undefined || !isStr(v.by)
        ? undefined
        : { kind: "merge_off", what, by: v.by };
    }
    case "goal":
      return isStr(v.to) ? { kind: "goal", to: v.to } : undefined;
    case "message":
      return isStr(v.text) ? { kind: "message", text: v.text } : undefined;
    case "edited": {
      const field = oneOf(EDITED_FIELDS, v.field);
      return field === undefined ? undefined : { kind: "edited", field };
    }
    case "state": {
      const to = oneOf(STATES, v.to);
      return to === undefined ? undefined : { kind: "state", to };
    }
    case "reviewed": {
      const verdict = oneOf(VERDICTS, v.verdict);
      return verdict === undefined ? undefined : { kind: "reviewed", verdict };
    }
    case "head": {
      const commits = optional(v.commits, isInt);
      if (!isStr(v.from) || !isStr(v.to) || !commits.ok) return undefined;
      return {
        kind: "head",
        from: v.from,
        to: v.to,
        ...(commits.value === undefined ? {} : { commits: commits.value }),
      };
    }
    case "range": {
      const globs = optional(v.globs, isStrs);
      if (
        !isStr(v.from) ||
        !isStr(v.to) ||
        !isStrs(v.paths) ||
        !isInt(v.total) ||
        !globs.ok
      )
        return undefined;
      return {
        kind: "range",
        from: v.from,
        to: v.to,
        paths: v.paths,
        total: v.total,
        ...(globs.value === undefined ? {} : { globs: globs.value }),
      };
    }
    case "said":
      return isStr(v.hook) && isStr(v.text)
        ? {
            kind: "said",
            hook: v.hook,
            on: typeof v.on === "string" ? v.on : null,
            text: v.text,
          }
        : undefined;
    case "done": {
      const done = doneOf(v);
      return done === undefined ? undefined : { kind: "done", ...done };
    }
    case "event":
      return isStr(v.reason) ? { kind: "event", reason: v.reason } : undefined;
    default:
      return undefined;
  }
}

function netChangeOf(v: unknown): Inbox.NetChange | undefined {
  if (!isObject(v) || !isIdList(v.by) || !isStr(v.text)) return undefined;
  if (!Array.isArray(v.items)) return undefined;
  const items: Inbox.Change[] = [];
  for (const x of v.items) {
    const c = changeOf(x);
    if (c === undefined) return undefined;
    items.push(c);
  }
  return { by: v.by, items, text: v.text };
}

const isIdList = (v: unknown): v is readonly number[] =>
  Array.isArray(v) && v.every(isInt);

function involvedOf(v: unknown): Inbox.Involved | undefined {
  if (!isObject(v)) return undefined;
  const kind = oneOf(INVOLVED_KINDS, v.kind);
  if (
    kind === undefined ||
    !isStr(v.key) ||
    !isStr(v.title) ||
    !isIntOrNull(v.authorId) ||
    !isInt(v.updatedAt)
  )
    return undefined;
  return {
    kind,
    key: v.key,
    title: v.title,
    authorId: v.authorId,
    updatedAt: v.updatedAt,
  };
}

/** A nullable field read with `read`: null stays null, anything else must read. */
function nullable<T>(
  v: unknown,
  read: (x: unknown) => T | undefined,
): { ok: true; value: T | null } | { ok: false } {
  if (v === null || v === undefined) return { ok: true, value: null };
  const value = read(v);
  return value === undefined ? { ok: false } : { ok: true, value };
}

const REACH: readonly Inbox.ReachChoice[] = ["now", "send"];
const reachOf = (v: unknown): Inbox.ReachChoice | undefined =>
  REACH.find((r) => r === v);

/** `POST /deliver`'s body, or a message naming what doesn't fit. */
function deliveryOf(body: Json): Inbox.Delivery | string {
  if (!isStr(body.event) || body.event === "" || body.event.length > 512)
    return "event must be a string of 1–512 characters";
  if (!isInt(body.at)) return "at must be a time in milliseconds";
  const subject = subjectOf(body.subject);
  if (subject === undefined) return "subject must be a Subject";
  const repo = nullable(body.repo, repoRefOf);
  if (!repo.ok) return "repo must be a RepoRef or null";
  if (body.reason !== null && !isReason(body.reason))
    return "reason must be a Reason or null";
  const involved = nullable(body.involved, involvedOf);
  if (!involved.ok) return "involved must be an Involved or null";
  const actor = nullable(body.actor, actorOf);
  if (!actor.ok) return "actor must be an ActorRef or null";
  if (!isIntOrNull(body.retiredMentionId))
    return "retiredMentionId must be an id or null";
  const watch = nullable(body.watch, watchMatchOf);
  if (!watch.ok) return "watch must be a WatchMatch or null";
  const state = nullable(body.state, slotStateOf);
  if (!state.ok) return "state must be a SlotState or null";
  const reach = nullable(body.reach, reachOf);
  if (!reach.ok) return 'reach must be "now", "send" or null';
  const asked = nullable(body.asked ?? null, askedOf);
  if (!asked.ok) return "asked must be an Asked or null";
  if (typeof body.look !== "boolean" || typeof body.admin !== "boolean")
    return "look and admin must be booleans";
  return {
    event: body.event,
    repo: repo.value,
    subject,
    reason: body.reason,
    involved: involved.value,
    actor: actor.value,
    retiredMentionId: body.retiredMentionId,
    watch: watch.value,
    state: state.value,
    look: body.look,
    admin: body.admin,
    reach: reach.value,
    asked: asked.value,
    at: body.at,
  };
}

/**
 * One decision asked of the principal (Inbox.DecisionEntry), as `POST /feed` and Repo's stream
 * carry it: a string says what doesn't fit. The card is opaque here: its own fields, copied.
 */
function decisionEntryOf(e: unknown): Inbox.DecisionEntry | string {
  const shape = "each decision is {repoId, path, v, open, askedAt, card}";
  if (!isObject(e)) return shape;
  const card = e.card;
  if (
    !isInt(e.repoId) ||
    !isStr(e.path) ||
    !isInt(e.v) ||
    typeof e.open !== "boolean" ||
    !isInt(e.askedAt) ||
    !isObject(card)
  )
    return shape;
  const fields: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(card)) fields[k] = x;
  return {
    repoId: e.repoId,
    path: e.path,
    v: e.v,
    open: e.open,
    askedAt: e.askedAt,
    card: fields,
  };
}

/** A stored JSON column read with `read`; undefined when it's null or doesn't read. */
function stored<T>(
  text: string | null,
  read: (v: unknown) => T | undefined,
): T | undefined {
  return text === null ? undefined : read(parseText(text));
}

const WROTE_WHATS: readonly string[] = ["comment", "review_comment", "review"];
const isWhat = (v: unknown): v is Inbox.WroteWhat =>
  typeof v === "string" && WROTE_WHATS.includes(v);

/** A `wrote` change off the wire (a stored line's items); undefined when it isn't one. */
function wroteIn(v: Record<string, unknown>): Inbox.Wrote | undefined {
  return isWhat(v.what) &&
    isInt(v.id) &&
    isInt(v.by) &&
    isInt(v.at) &&
    isStr(v.words) &&
    typeof v.more === "boolean" &&
    isStrs(v.passages)
    ? {
        kind: "wrote",
        what: v.what,
        id: v.id,
        by: v.by,
        at: v.at,
        words: v.words,
        more: v.more,
        passages: v.passages,
      }
    : undefined;
}

/** The facet a written text is kept under in a slot: `wrote:<what>:<id>`. */
const wroteKey = (what: Inbox.WroteWhat, id: number): string =>
  "wrote:" + what + ":" + String(id);

/** A `wrote:<what>:<id>` facet's value as its change; undefined when it's been taken back (""). */
function wroteOf(key: string, value: string): Inbox.Wrote | undefined {
  const [, what, id] = key.split(":");
  if (value === "" || !isWhat(what)) return undefined;
  const v = parseText(value);
  return isObject(v) ? wroteIn({ ...v, what, id: Number(id) }) : undefined;
}

export type { Facets };
export {
  askedOf,
  SUBJECT_TYPES,
  actorOf,
  changeOf,
  decisionEntryOf,
  deliveryOf,
  doneOf,
  facetsOf,
  involvedOf,
  isIdList,
  isReason,
  isSubjectType,
  netChangeOf,
  onceOf,
  parseText,
  reachOf,
  repoRefOf,
  slotStateOf,
  stored,
  subjectOf,
  watchMatchOf,
  wroteKey,
  wroteOf,
};

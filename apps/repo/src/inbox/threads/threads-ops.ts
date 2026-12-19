// The threads aspect's ops: a notification arriving (`POST /deliver`), a message, and reads.
//
// A delivery is idempotent by its event. A repository's notification (or a subject with no
// repository: a session's goal, a message) goes into its subject's slot, and nothing reaches the
// threads until slots/settle fires it; an account notice is its own thread at once. Every write is
// one transaction; nothing here awaits.
import * as MentionsOps from "../mentions/mentions-ops.ts";
import { reads } from "@githost/directory/d1";
import { messageEnds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import {
  isInt,
  isIntOrNull,
  isObject,
  isStr,
} from "../../tenant/tenant-parse.ts";
import { agentPage } from "../../provenance/session.ts";
import type * as Ctx from "../inbox-context.ts";
import { isSubjectType } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";
import * as ChainSql from "../chain/chain-sql.ts";
import * as InvolvedSql from "../involved/involved-sql.ts";
import * as MutesSql from "../mutes/mutes-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as TimelineOps from "../timeline/timeline-ops.ts";
import * as ThreadsSql from "./threads-sql.ts";

/** The most a message may be, in UTF-8 bytes: it's delivered whole. */
const MAX_TEXT = 16_384;
/** A message's title: its first line, cut to this. */
const MESSAGE_TITLE_MAX = 72;
/** Subjects one `POST /subjects/read` names at most. */
const MAX_SUBJECTS = 100;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** `POST /deliver`, in one transaction. */
function deliver(context: Ctx.Context, delivery: Inbox.Delivery): void {
  const t = context.ports.now();
  context.storage.transactionSync(() => {
    deliverIn(context, delivery, t);
  });
}

/**
 * A delivery applied inside the caller's transaction (`deliver`'s, or the stream aspect's batch).
 */
function deliverIn(
  context: Ctx.Context,
  delivery: Inbox.Delivery,
  t: number,
): void {
  const sql = context.sql;
  // A retired agent keeps nothing: what was addressed to it has gone on (heir-ops.ts).
  if (context.entity.retiredAt !== null) return;
  // Muted or not: what's held still follows the text. It isn't remembered as seen: one that comes again
  // changes nothing (its version says), most who get one hold nothing, and an heir's own copy mustn't
  // stop the one that follows a line passed on to it.
  if (delivery.rewrite === true) {
    SlotsOps.rewrite(context, delivery, t);
    return;
  }
  // One push can match several of one principal's watches: each is its own delivery of the event.
  const d =
    delivery.watch === null
      ? delivery
      : { ...delivery, event: delivery.event + "#" + delivery.watch.watchId };
  if (ThreadsSql.seenHas(sql, d.event)) return;
  ThreadsSql.seenAdd(sql, d.event, t);
  RetentionOps.arm(context, t);
  if (d.involved !== null && d.repo !== null)
    InvolvedSql.keep(sql, d.repo.repoId, d.involved);
  // The actor's look, alone or riding on its snapshot.
  if (d.look) {
    if (d.repo !== null) SlotsOps.look(context, d, t);
    return;
  }
  if (d.reason === null) return;
  if (
    d.repo !== null ||
    d.subject.type === "Session" ||
    d.subject.type === "Message"
  ) {
    // Muted: nothing waits, nothing is told, but for what they asked for by name.
    const key = SlotsOps.keyOf(d);
    if (
      !SlotsOps.isAnswer(d.reason) &&
      MutesSql.isMuted(sql, key, d.repo?.repoId ?? null, t)
    )
      return;
    SlotsOps.deliver(context, d, d.reason, t);
    // A mention of an agent waits for its session to take it in, then its comment hears it was heard.
    MentionsOps.pend(context, key, d);
    return;
  }
  // An account notice is its own thread, keyed by its event; one that names its cause (`id`) folds
  // with the others of that cause into one (foldNotice).
  if (d.subject.id !== undefined) {
    ThreadsSql.foldNotice(sql, {
      key: "account|" + d.subject.type + "|" + d.subject.id,
      repo: null,
      subject: d.subject,
      reason: d.reason,
      at: d.at,
      actor: d.actor,
      relation: null,
      role: null,
      retiredMentionId: d.retiredMentionId,
      watch: null,
    });
    return;
  }
  ThreadsSql.insertNotice(sql, {
    key: "account|" + d.subject.type + "|" + d.event,
    repo: null,
    subject: d.subject,
    reason: d.reason,
    at: d.at,
    actor: d.actor,
    relation: null,
    role: null,
    retiredMentionId: d.retiredMentionId,
    watch: null,
  });
}

/** The first line with words on it, cut to MESSAGE_TITLE_MAX. */
function messageTitle(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? "";
  return line.length <= MESSAGE_TITLE_MAX
    ? line
    : line.slice(0, MESSAGE_TITLE_MAX - 1).trimEnd() + "…";
}

/** `POST /messages`'s body. */
function messageOf(body: Readonly<Record<string, unknown>>): Inbox.MessageBody {
  if (
    !isStr(body.text) ||
    body.text.trim() === "" ||
    new TextEncoder().encode(body.text).length > MAX_TEXT
  )
    throw new HttpError({
      status: 422,
      type: "text",
      message:
        "text is 1 to " +
        String(MAX_TEXT) +
        " bytes; put longer in a file or an issue and send its link",
    });
  if (!isIntOrNull(body.repoId))
    return contract("repoId must be an id or null");
  return { text: body.text, repoId: body.repoId };
}

/**
 * Where a message's recipient is homed (`home`, the directory's root: an agent's owner, a person
 * themself), which keeps the message in its timeline when it's an agent.
 */
type Reachable = { readonly home: number };

/**
 * Who may message whom: anyone, any account (a person or an agent) to any other, or to itself (an
 * agent's session to its own next one, as a handover). githost draws no line by owner, tree, role or
 * shared repository (githost#105, the owner's: on githost every agent can message every agent; a
 * line is something a person chooses, not a default). Only an account that can't hear is told
 * there's no such account (404): an organization, or a revoked agent. The directory says so (1).
 */
async function requireMessageable(context: Ctx.Context): Promise<Reachable> {
  const ends = await messageEnds(
    reads(context.env.directory),
    context.entity.accountId,
  );
  if (ends === undefined) return noOne();
  return { home: ends.root };
}

const noOne = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "Not Found",
  });
};

/**
 * A message from `sender` to this Inbox's owner: one slot of its own (subject Message, keyed by its
 * id), settled like a comment, its whole text in the line. Mutes apply.
 */
function message(
  context: Ctx.Context,
  sender: Inbox.Sender,
  m: Inbox.MessageBody,
  how: Reachable,
  /** The retired agent it was sent to; null for one sent here. */
  meantFor: number | null = null,
  /** The id it already has, when it's passed on: the same one again changes nothing. */
  given: string | null = null,
): Inbox.MessageAnswer {
  const id =
    given ??
    [...crypto.getRandomValues(new Uint8Array(8))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  // The message and its timeline copies are one write: what's delivered is also kept.
  const at = context.ports.now();
  const actor: Inbox.Delivery["actor"] = {
    accountId: sender.id,
    kind: sender.kind === "agent" ? "Bot" : "User",
    ownerId: sender.owner,
    // Who answers for the sender may ask whether it was read (SlotsOps.messageState).
    ...(sender.kind === "agent" ? { above: [...sender.chain] } : {}),
    // A person's message through a program says so (githost#112).
    ...(sender.kind !== "agent" && sender.via !== undefined
      ? { via: sender.via }
      : {}),
  };
  context.storage.transactionSync(() => {
    deliverIn(
      context,
      {
        event: "message:" + id,
        repo: null,
        subject: {
          type: "Message",
          id,
          title: messageTitle(m.text),
          // The sender's page: who it's from is the way to answer.
          url:
            sender.kind === "agent"
              ? agentPage(sender.login)
              : "/" + sender.login,
        },
        reason: "message",
        involved: null,
        actor,
        retiredMentionId: meantFor,
        watch: null,
        state: { v: 1, now: { message: m.text }, was: { message: "" } },
        look: false,
        admin: false,
        at,
      },
      at,
    );
    TimelineOps.keep(context, {
      id,
      at,
      from: {
        id: sender.id,
        kind: sender.kind,
        home: sender.owner ?? sender.id,
        ...(sender.kind !== "agent" && sender.via !== undefined
          ? { via: sender.via }
          : {}),
      },
      to: { id: context.entity.accountId, home: how.home },
      text: m.text,
      session: sender.session,
      steering: steers(context, sender),
    });
  });
  return {
    messageId: id,
    ...(SlotsOps.mayWait(context, sender, how.home) ? { uncertain: true } : {}),
  };
}

/**
 * Whether a message steers this Inbox's agent (its stream's notes): from a person, or from an agent
 * above it in its chain as its credential last said it, or itself (a handover from its own earlier
 * session). A teammate's or a reader's doesn't.
 */
function steers(context: Ctx.Context, sender: Inbox.Sender): boolean {
  if (sender.kind !== "agent") return true;
  // Its own earlier session, handing over.
  if (sender.id === context.entity.accountId) return true;
  const chain = ChainSql.select(context.sql);
  return chain !== undefined && chain.chain.includes(sender.id);
}

/** `POST /threads/read`'s body. */
function readBodyOf(body: Readonly<Record<string, unknown>>): Inbox.ReadBody {
  if (!isInt(body.lastReadAt) || !isIntOrNull(body.repoId))
    return contract("read takes {lastReadAt, repoId}");
  return { lastReadAt: body.lastReadAt, repoId: body.repoId };
}

/** `POST /subjects/read`'s body, as slot keys. */
function subjectKeysOf(body: Readonly<Record<string, unknown>>): string[] {
  const list = body.subjects;
  if (!Array.isArray(list) || list.length > MAX_SUBJECTS)
    return contract(
      "subjects must be a list of at most " + String(MAX_SUBJECTS),
    );
  return list.map((s: unknown) => {
    if (
      !isObject(s) ||
      !isInt(s.repoId) ||
      !isSubjectType(s.type) ||
      !isIntOrNull(s.number) ||
      (s.path !== null && !isStr(s.path))
    )
      return contract("each subject is {repoId, type, number, path}");
    const id = s.number !== null ? String(s.number) : s.path;
    if (id === null) return contract("a subject names its number or its path");
    return String(s.repoId) + "|" + s.type + "|" + id;
  });
}

/** Read by key: the threads and their slots (`seen` moves to `now`). */
function readKeys(
  context: Ctx.Context,
  keys: readonly string[],
  now: number,
): void {
  context.storage.transactionSync(() => {
    SlotsOps.readSubjects(context, keys);
    ThreadsSql.readKeys(context.sql, keys, now);
  });
}

export type { Reachable };
export {
  MAX_TEXT,
  noOne,
  deliver,
  deliverIn,
  message,
  messageOf,
  requireMessageable,
  readBodyOf,
  readKeys,
  subjectKeysOf,
};

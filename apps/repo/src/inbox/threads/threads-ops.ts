// The threads aspect's ops: a notification arriving (`POST /deliver`), a message, and reads.
//
// A delivery is idempotent by its event. A repository's notification (or a subject with no
// repository: a session's goal, a message) goes into its subject's slot, and nothing reaches the
// threads until slots/settle fires it; an account notice is its own thread at once. Every write is
// one transaction; nothing here awaits.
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
    return;
  }
  // An account notice is its own thread, keyed by its event.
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

/** The person at the top of an agent's chain (its maker's maker, up to whoever made the first). */
const topOf = (chain: readonly number[] | undefined): number | undefined =>
  chain?.at(-1);

/**
 * Who may message whom; anyone else is told there's no such account (404), so a stranger can't
 * reach another owner's agent. The directory says where both ends stand (1):
 * - one owner: a person and their agents, and one owner's agents among themselves;
 * - an organization's agent and each of the organization's owners, both ways;
 * - an organization's agent and whoever made it (the top of its chain), or that person's agents,
 *   both ways, while they're a member: someone removed keeps nothing over the agents they made.
 * The last two ask the organization's Tenant (1), and only when the directory doesn't settle it.
 */
async function requireMessageable(
  context: Ctx.Context,
  sender: Inbox.Sender,
): Promise<void> {
  const ends = await messageEnds(
    reads(context.env.directory),
    context.entity.accountId,
    sender.owner,
  );
  if (ends === undefined) return noOne();
  const { root } = ends;
  if (root === sender.id || root === sender.owner) return;
  const org = ends.rootIsOrg
    ? root
    : ends.senderOwnerIsOrg
      ? sender.owner
      : null;
  if (org === null) return noOne();
  const senderTop = sender.kind === "agent" ? topOf(sender.chain) : sender.id;
  const person = ends.rootIsOrg ? senderTop : root;
  const top = ends.rootIsOrg
    ? topOf(ChainSql.select(context.sql)?.chain)
    : senderTop;
  // The person themself at one end, rather than another agent of theirs.
  const inPerson = ends.rootIsOrg
    ? sender.kind === "user"
    : root === context.entity.accountId;
  if (person === undefined || (!inPerson && person !== top)) return noOne();
  const standing = await context.ports.tenant.standing(org, person);
  if (standing === "owner" && inPerson) return;
  if (standing !== null && person === top) return;
  return noOne();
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
  /** The retired agent it was sent to; null for one sent here. */
  meantFor: number | null = null,
  /** The id it already has, when it's passed on: the same one again changes nothing. */
  given: string | null = null,
): Inbox.MessageAnswer {
  if (sender.id === context.entity.accountId)
    throw new HttpError({
      status: 422,
      type: "self",
      message: "a message is to someone else",
    });
  const id =
    given ??
    [...crypto.getRandomValues(new Uint8Array(8))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  deliver(context, {
    event: "message:" + id,
    repo: null,
    subject: {
      type: "Message",
      id,
      title: messageTitle(m.text),
      // The sender's page: who it's from is the way to answer.
      url:
        sender.kind === "agent" ? agentPage(sender.login) : "/" + sender.login,
    },
    reason: "message",
    involved: null,
    actor: {
      accountId: sender.id,
      kind: sender.kind === "agent" ? "Bot" : "User",
      ownerId: sender.owner,
    },
    retiredMentionId: meantFor,
    watch: null,
    state: { v: 1, now: { message: m.text }, was: { message: "" } },
    look: false,
    admin: false,
    at: context.ports.now(),
  });
  return { messageId: id };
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

export {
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

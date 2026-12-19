// What's addressed to a retired agent. Its own Inbox settles it, so whoever sends (a repository's
// stream, auth, a front) goes on naming the agent: what arrives for it is passed to its nearest
// active ancestor's Inbox, or its person's, marked as meant for it. One directory query finds them
// however long the chain, and one call passes the batch on, before anything is acknowledged: a
// failure is the sender's to retry, and the heir ignores an event it has.
//
// The heir hears only what it may: a repository's line settles there by the heir's own role, and a
// message is put to the same question as one sent to it directly.
import { HttpError } from "@githost/lib/http-error";
import { isInt, isObject } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import { addressed } from "../inbox-addressed.ts";
import { deliveryOf } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";
import * as Stream from "../stream/stream.ts";
import * as ThreadsOps from "../threads/threads-ops.ts";

/**
 * What arrives for a retired agent that someone should still hear: what was addressed to it, and a run
 * of its that failed since, a schedule's or the last one it set going, which has nobody else to say so.
 */
const isAddressed = (d: Inbox.Delivery): boolean =>
  // Words edited or deleted follow the lines that went to the heir.
  d.rewrite === true ||
  (!d.look &&
    d.reason !== null &&
    (addressed(d.reason) || d.reason === "ci_activity"));

/** A refusal a retry would meet again: the heir's Inbox is gone, or won't take it. */
const isFinal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/**
 * Pass what's addressed to this retired agent to whoever stands in for it (2 calls, or none when
 * nothing is). Dropped when no one does. Throws when a call fails, for the sender to try again.
 */
async function forward(
  context: Ctx.Context,
  deliveries: readonly Inbox.Delivery[],
): Promise<void> {
  const { accountId } = context.entity;
  const addressed = deliveries.filter(isAddressed);
  if (addressed.length === 0) return;
  const heir = await context.ports.heir.of(accountId);
  if (heir === null) return;
  const meant = addressed
    // Its own doing: it knows, but what it holds still changes.
    .filter((d) => d.rewrite === true || d.actor?.accountId !== heir.id)
    .map((d): Inbox.Delivery => ({
      ...d,
      // The heir may have its own copy of an edit already, from before the line it edits came here.
      ...(d.rewrite === true
        ? { event: d.event + "#" + String(accountId) }
        : {}),
      involved: null,
      watch: null,
      // The agent's standing, not the heir's.
      admin: false,
      retiredMentionId: d.retiredMentionId ?? accountId,
    }));
  if (meant.length === 0) return;
  try {
    await context.ports.heir.deliver(heir.id, { deliveries: meant });
  } catch (error) {
    if (!isFinal(error)) throw error;
    console.error("inbox: what was sent to a retired agent", accountId, error);
  }
}

/**
 * A message to this retired agent, from someone who may message it: passed on, and the answer says
 * to whom. 422 to whoever stands in for it, as it would come back to them; 404 when no one does.
 */
async function forwardMessage(
  context: Ctx.Context,
  sender: Inbox.Sender,
  message: Inbox.MessageBody,
  /** The agent it was sent to first, and its id, when it was passed on to this one. */
  from: { readonly meantFor: number | null; readonly id: string | null },
): Promise<Inbox.MessageAnswer> {
  const { accountId } = context.entity;
  const heir = await context.ports.heir.of(accountId);
  if (heir === null) return ThreadsOps.noOne();
  if (heir.id === sender.id)
    throw new HttpError({
      status: 422,
      type: "retired",
      message: "That agent is retired, and what's sent to it comes to you",
    });
  const sent = await context.ports.heir.message(heir.id, {
    sender,
    message,
    meantFor: from.meantFor ?? accountId,
    id: from.id,
  });
  return { messageId: sent.messageId, to: heir };
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** `POST /forwarded/deliveries`'s body: a stream's batch at most. */
function deliveriesOf(
  body: Readonly<Record<string, unknown>>,
): readonly Inbox.Delivery[] {
  const list = body.deliveries;
  if (!Array.isArray(list) || list.length > Stream.MAX_EVENTS)
    return contract(
      "deliveries must be a list of at most " + String(Stream.MAX_EVENTS),
    );
  return list.map((d: unknown) => {
    const read = isObject(d) ? deliveryOf(d) : "each is a Delivery";
    return typeof read === "string" ? contract(read) : read;
  });
}

/** A message's id, as ThreadsOps.message makes it. */
const MESSAGE_ID = /^[0-9a-f]{1,64}$/;

/** `POST /forwarded/message`'s body. */
function messageOf(
  body: Readonly<Record<string, unknown>>,
): Inbox.ForwardedMessage {
  const { sender, message, meantFor, id } = body;
  if (
    !isObject(sender) ||
    (sender.kind !== "user" && sender.kind !== "agent") ||
    !isInt(sender.id) ||
    typeof sender.login !== "string" ||
    (sender.owner !== null && !isInt(sender.owner)) ||
    !Array.isArray(sender.chain) ||
    !isObject(message) ||
    !isInt(meantFor) ||
    (id !== null && (typeof id !== "string" || !MESSAGE_ID.test(id)))
  )
    return contract("a forwarded message is {sender, message, meantFor, id}");
  return {
    sender: {
      kind: sender.kind,
      id: sender.id,
      login: sender.login,
      owner: sender.owner,
      chain: sender.chain.filter((id) => isInt(id)),
      session: typeof sender.session === "string" ? sender.session : null,
    },
    message: ThreadsOps.messageOf(message),
    meantFor,
    id,
  };
}

/** `POST /forwarded/deliveries`, at the heir: in one transaction. */
function take(
  context: Ctx.Context,
  deliveries: readonly Inbox.Delivery[],
): void {
  const now = context.ports.now();
  context.storage.transactionSync(() => {
    for (const d of deliveries) ThreadsOps.deliverIn(context, d, now);
  });
}

export { deliveriesOf, forward, forwardMessage, isFinal, messageOf, take };

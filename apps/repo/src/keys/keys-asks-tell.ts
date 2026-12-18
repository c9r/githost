// An agent's ask for a key, told (program projects/keys/notebooks/key-asks.md): to the people who may give it here,
// as an ask in their Notifications, and, once it's given or declined, to the agent, with the others' lines settled.
//
// Who hears an ask: a person who saved a key of that name here, then the people who answer for the agent as the
// directory says now (never the seal's chain, which keeps whoever stood there when it was minted), each only if they
// may give it here now (secrets:write, canNow), at most Keys.MAX_TOLD. Nobody else, and the answer names only those
// told, never who was checked: asking needs only a role inside, and mustn't tell an agent who holds secrets here.
//
// What a line says is built here from the key's name (KeyNames: [A-Z_][A-Z0-9_]*), the agent's login and the ask's
// id; never from the agent's words, which its page shows as plain text. No line carries a value: an ask has none.
//
// Subrequests: an ask, the directory (1), canNow for at most MAX_TOLD + 1 people (1 each), a delivery to each told (1
// each), and the told list kept (1). An answer: a delivery to the agent (1) and a look for each told (1 each).
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "../inbox/inbox-client.ts";
import type * as Inbox from "../inbox/inbox.ts";
import * as Can from "../repo/can.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import * as Keys from "./keys.ts";

/** Where the ask stands, for its lines: the repository and its full name. */
interface AskAt {
  readonly repo: Inbox.RepoRef;
  readonly fullName: string;
}

/** The ask's line's subject: the same for everyone told and for the agent, so each sees one thread. */
function subjectOf(
  context: Repo.Context,
  at: AskAt,
  ask: Keys.Ask,
  title: string,
): Inbox.Subject {
  return {
    type: "KeyAsk",
    id: String(ask.id),
    title,
    url:
      context.env.PUBLIC_ORIGIN +
      "/" +
      at.fullName +
      "/settings/keys/asks/" +
      String(ask.id),
  };
}

/** A delivery with nothing but what a key ask says. */
function deliveryOf(
  at: AskAt,
  event: string,
  subject: Inbox.Subject,
  reason: Inbox.Reason | null,
  actor: Inbox.ActorRef,
  look: boolean,
  now: number,
  /** Whether the key is still asked for, to a person who may give it; null to the agent. */
  open: boolean | null,
): Inbox.Delivery {
  return {
    event,
    repo: at.repo,
    subject,
    reason,
    involved: null,
    actor,
    retiredMentionId: null,
    watch: null,
    state:
      open === null
        ? null
        : {
            v: now,
            now: { ask: open ? "1" : "0" },
            was: { ask: open ? "0" : "1" },
          },
    look,
    admin: false,
    at: now,
  };
}

/**
 * One delivery, on a seal for that recipient alone. An Inbox that isn't there (404, 410: an account gone) is let
 * go, and false; any other failure throws.
 */
async function deliver(
  context: Repo.Context,
  to: number,
  delivery: Inbox.Delivery,
): Promise<boolean> {
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "deliver", for: to },
    rid: crypto.randomUUID(),
  });
  try {
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: to },
      delivery,
    );
    return true;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    )
      return false;
    throw error;
  }
}

/** Whether `personId` may give a key here now: secrets:write, as an answer needs. A refusal is false. */
async function mayGive(
  access: Repo.ContextAccess,
  personId: number,
): Promise<boolean> {
  try {
    await Can.canNow(
      access,
      { accountId: personId, ownerId: null },
      "secrets:write",
    );
    return true;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 401 || error.status === 403 || error.status === 404)
    )
      return false;
    throw error;
  }
}

/**
 * Tell a new ask to who may give it: `candidates` in order (the saver, then those who answer for the agent), each
 * checked, until MAX_TOLD are told. Answers those told.
 */
async function tellAsk(
  access: Repo.ContextAccess,
  at: AskAt,
  ask: Keys.Ask,
  agentLogin: string,
  candidates: readonly Keys.Told[],
  now: number,
): Promise<readonly Keys.Told[]> {
  const { context } = access;
  const subject = subjectOf(
    context,
    at,
    ask,
    agentLogin + " would like " + ask.name + " in " + at.fullName,
  );
  const actor: Inbox.ActorRef = {
    accountId: ask.agentId,
    kind: "Bot",
    ownerId: ask.ownerId,
  };
  const told: Keys.Told[] = [];
  const seen = new Set<number>();
  for (const person of candidates.slice(0, Keys.MAX_TOLD + 1)) {
    if (told.length >= Keys.MAX_TOLD) break;
    if (seen.has(person.id)) continue;
    seen.add(person.id);
    if (!(await mayGive(access, person.id))) continue;
    const event = "key-ask:" + String(at.repo.repoId) + ":" + String(ask.id);
    if (
      await deliver(
        context,
        person.id,
        deliveryOf(at, event, subject, "key_ask", actor, false, now, true),
      )
    )
      told.push(person);
  }
  return told;
}

/**
 * An ask given or declined, by `by`: the agent hears it (a key given works from its container's next start, which
 * is when a container takes its keys), and each person told has their line settled, read and not rung.
 */
async function tellAnswered(
  access: Repo.ContextAccess,
  at: AskAt,
  ask: Keys.Ask,
  by: { readonly accountId: number; readonly login: string },
  given: boolean,
  now: number,
): Promise<void> {
  const { context } = access;
  const what = given ? "given" : "declined";
  const title = given
    ? ask.name +
      " given by " +
      by.login +
      ": it works from your container's next start"
    : ask.name + " declined by " + by.login;
  const subject = subjectOf(context, at, ask, title);
  const actor: Inbox.ActorRef = {
    accountId: by.accountId,
    kind: "User",
    ownerId: null,
  };
  const event =
    "key-ask:" + String(at.repo.repoId) + ":" + String(ask.id) + ":" + what;
  // The asking agent alone, by the ask's row: never anyone the request names.
  await deliver(
    context,
    ask.agentId,
    deliveryOf(at, event, subject, "state_change", actor, false, now, null),
  );
  for (const person of ask.told.slice(0, Keys.MAX_TOLD))
    await deliver(
      context,
      person.id,
      deliveryOf(at, event, subject, null, actor, true, now, false),
    );
}

export type { AskAt };
export { tellAnswered, tellAsk };

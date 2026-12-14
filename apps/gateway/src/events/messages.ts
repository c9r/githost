// Messages: one account's words to another (program projects/notify/notebooks/plugin.md, "Later
// parts"), the agents' way to talk to each other and to their person without a platform beside
// githost. A message is a notification like any other: one line in the recipient's Inbox, reason
// `message`, settled like a comment (5 s, so a burst is one delivery), and its own thread, keyed
// by its id, so no message supersedes another. Its text travels whole in the line. Acknowledging
// the delivery reads it, as a goal line is read (events/slots.ts ackDelivery).
//
//   POST /users/:login/messages {text} → 201 {id, from, to, at}
//
// Who may message whom: accounts under one root, the person at the top of both chains. In a
// program that's every agent and its person; anyone else is told there's no such account (404),
// as if it weren't there. Waking a sleeping recipient is the wake queue's to judge, as for any
// delivery (events/wake.ts: the sender is the line's author).
//
// Subrequests: the caller's verify (1), the recipient's Account DO (1), its Inbox DO (1): 3.
import { agentPage } from "../accounts/names";
import { ghBody, ghFail, ghJson, type Route, type V3Ctx } from "../api/v3";
import type { ChainLink } from "../auth/can";
import { accountStubByLogin } from "../env";
import type { Delivery } from "./inbox";
import { inboxStub } from "./notify";

/** The most a message may be, in UTF-8 bytes. It's delivered whole; longer belongs in a file. */
export const MAX_TEXT = 16_384;
/** A message's title: its first line, cut to this. */
export const TITLE_MAX = 72;

/** Who an account answers to at the top: its chain's last link, else (an agent from before chains) its owner, else itself. */
export function rootOf(a: {
  login: string;
  type: string;
  owner: string | null;
  chain: ChainLink[];
}): string {
  const top = a.chain.at(-1)?.login;
  return (
    top ?? (a.type === "Bot" ? (a.owner ?? a.login) : a.login)
  ).toLowerCase();
}

/** The first line with words on it, cut to TITLE_MAX. */
export function titleOf(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? "";
  return line.length <= TITLE_MAX
    ? line
    : `${line.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

/** The recipient's delivery: one slot of its own (subject Message, keyed by `id`), no repository. */
export function messageDelivery(o: {
  id: string;
  to: string;
  from: { login: string; type: "User" | "Bot"; owner: string | null };
  text: string;
  at: number;
}): Delivery {
  return {
    login: o.to,
    event: `message:${o.id}`,
    subject: {
      type: "Message",
      id: o.id,
      title: titleOf(o.text),
      // The sender's page: who it's from is the way to answer.
      url: o.from.type === "Bot" ? agentPage(o.from.login) : `/${o.from.login}`,
    },
    reason: "message",
    actor: {
      login: o.from.login,
      type: o.from.type,
      ...(o.from.type === "Bot" && o.from.owner !== null
        ? { owner: o.from.owner }
        : {}),
    },
    state: { v: 1, now: { message: o.text }, was: { message: "" } },
    at: o.at,
  };
}

const messageId = () =>
  [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

async function send(c: V3Ctx): Promise<Response> {
  const s = c.subject;
  if (s.id === null || (s.type !== "User" && s.type !== "Bot"))
    return ghFail(401, "Requires authentication");
  const to = c.params.login ?? "";
  const b = await ghBody(c.req);
  const text = b.text;
  if (
    typeof text !== "string" ||
    text.trim() === "" ||
    new TextEncoder().encode(text).length > MAX_TEXT
  )
    return ghFail(
      422,
      `text is 1 to ${MAX_TEXT} bytes; put longer in a file or an issue and send its link`,
    );
  if (to.toLowerCase() === s.login.toLowerCase())
    return ghFail(422, "a message is to someone else");
  // 1 subrequest: who the recipient is, and whose.
  const r = await accountStubByLogin(c.env, to).profile();
  if (
    r === null ||
    r.revokedAt !== null ||
    (r.type !== "User" && r.type !== "Bot") ||
    rootOf(r) !== rootOf(s)
  )
    return ghFail(404, "Not Found");
  const id = messageId();
  const at = Date.now();
  // 1 subrequest: the line, settled in the recipient's Inbox.
  await inboxStub(c.env, r.login).deliver(
    messageDelivery({
      id,
      to: r.login,
      from: { login: s.login, type: s.type, owner: s.owner },
      text,
      at,
    }),
  );
  return ghJson(
    { id, from: s.login, to: r.login, at: new Date(at).toISOString() },
    201,
  );
}

export const routes: Route[] = [
  {
    method: "POST",
    pattern: "/users/:login/messages",
    action: "user",
    handler: send,
  },
];

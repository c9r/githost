// The Inbox tools (program design/mcp.md, "Inbox"): notifications, read_notification, ack_delivery
// and watches, each one call to the caller's own Inbox (`i<accountId>`) with S(mcp, inbox) on the
// seal. Descriptions and input schemas are the gateway's (apps/gateway/src/mcp/tools.ts).
//
// The answers are the Inbox's values (ids, not v3 shapes) until rest's Inbox area lands, when these
// call its shared functions instead (design/mcp.md, "Shared REST composition"). Paging: the Inbox
// pages by opaque cursor, so `page` 1 is served and a later page is refused with the reason (the
// tools say whether there is a `next`).
import * as InboxClient from "@githost/repo/inbox";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const INBOX_PURPOSE = "inbox";

/** `notifications`' page and `watches`', as the gateway's were. */
const THREADS_PAGE = 50;
const WATCHES_PAGE = 100;

/** The Inbox's ids for its deliveries: opaque, at most 64 of [A-Za-z0-9_-]. */
const DELIVERY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The caller's own Inbox. */
function inboxOf(ctx: ToolContext): InboxClient.Ref {
  return { accountId: ctx.principal.id };
}

/** `page` as the Inbox can serve it: the first only, since it pages by cursor. */
function firstPage(a: ToolArgs): ToolResult | undefined {
  const page = int(a, "page", 1, 10_000);
  if (typeof page === "string") return badArguments(page);
  if (page !== undefined && page > 1)
    return badArguments(
      "page: only the first page is served until paging by cursor lands; read and mark threads to see the next ones",
    );
  return undefined;
}

const notifications: Tool = {
  name: "notifications",
  title: "Notifications",
  description:
    "Your unread notifications, newest first (GitHub's threads). `reason: \"watch\"` lists what your watches rang: each thread's `watch` names the watch, the range (before...after) and the paths, and subject.url compares the range. Read one with read_notification, and its watch rings again on the next change.",
  inputSchema: object(
    {
      reason: {
        type: "string",
        description: 'Only threads with this reason, e.g. "watch".',
      },
      all: { type: "boolean", description: "Read ones too." },
      page: {
        type: "integer",
        minimum: 1,
        description: "Default 1; 50 a page.",
      },
    },
    [],
  ),
  annotations: { title: "Notifications", ...READ },
  purpose: INBOX_PURPOSE,
  bound: 1,
  write: false,
  async handler(a, ctx) {
    const refused = firstPage(a);
    if (refused !== undefined) return refused;
    const answer = await ctx.call("repo", (token) =>
      InboxClient.threads(
        { InboxDomain: ctx.bindings.InboxDomain, token },
        inboxOf(ctx),
        {
          all: a.all === true,
          participating: false,
          since: null,
          before: null,
          repoId: null,
          cursor: null,
          limit: THREADS_PAGE,
        },
      ),
    );
    // The Inbox has no reason filter: the page is filtered here, so a filtered page may be short.
    const reason = str(a, "reason");
    const threads =
      reason === undefined
        ? answer.threads
        : answer.threads.filter((t) => t.reason === reason);
    return toolResult(false, { threads, next: answer.next !== null });
  },
};

const readNotification: Tool = {
  name: "read_notification",
  title: "Mark a notification read",
  description:
    "Mark one notification thread read (its `id` from notifications). For a watch's thread, this re-arms the watch: the next change rings it again.",
  inputSchema: object(
    { id: { type: "string", description: "The thread's id." } },
    ["id"],
  ),
  annotations: {
    title: "Mark a notification read",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: INBOX_PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const given = a.id;
    const id = typeof given === "number" ? String(given) : (str(a, "id") ?? "");
    const threadId = /^\d{1,15}$/.test(id) ? Number(id) : undefined;
    if (threadId === undefined)
      return badArguments("id is required: the thread's id");
    await ctx.call("repo", (token) =>
      InboxClient.markThreadRead(
        { InboxDomain: ctx.bindings.InboxDomain, token },
        inboxOf(ctx),
        threadId,
      ),
    );
    return toolResult(false, { read: id }, "marked read");
  },
};

const ackDelivery: Tool = {
  name: "ack_delivery",
  title: "Acknowledge a delivery",
  description:
    "For githost's plugin: the session took this delivery in. Its subjects aren't offered again until they change; reading one (issue, pull_request) is what closes it.",
  inputSchema: object({ id: { type: "string" } }, ["id"]),
  annotations: {
    title: "Acknowledge a delivery",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: INBOX_PURPOSE,
  bound: 1,
  write: false,
  async handler(a, ctx) {
    const id = str(a, "id");
    if (id === undefined || !DELIVERY_ID.test(id))
      return badArguments("id is required: the delivery's id");
    await ctx.call("repo", (token) =>
      InboxClient.ack(
        { InboxDomain: ctx.bindings.InboxDomain, token },
        inboxOf(ctx),
        id,
      ),
    );
    return toolResult(false, { acked: true });
  },
};

const watches: Tool = {
  name: "watches",
  title: "Your watches",
  description:
    "Your watches in every repository: each one's paths, ref, and when it last rang (null: never).",
  inputSchema: object(
    {
      page: {
        type: "integer",
        minimum: 1,
        description: "Default 1; 100 a page.",
      },
    },
    [],
  ),
  annotations: { title: "Your watches", ...READ },
  purpose: INBOX_PURPOSE,
  bound: 1,
  write: false,
  async handler(a, ctx) {
    const refused = firstPage(a);
    if (refused !== undefined) return refused;
    const answer = await ctx.call("repo", (token) =>
      InboxClient.watches(
        { InboxDomain: ctx.bindings.InboxDomain, token },
        inboxOf(ctx),
        { cursor: null, limit: WATCHES_PAGE },
      ),
    );
    return toolResult(false, {
      watches: answer.watches,
      next: answer.next !== null,
    });
  },
};

export { ackDelivery, notifications, readNotification, watches };

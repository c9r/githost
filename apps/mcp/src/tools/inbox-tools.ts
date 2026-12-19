// The Inbox tools (program design/mcp.md, "Inbox"): notifications, read_notification, ack_delivery
// and watches, each one call to the caller's own Inbox (`i<accountId>`) with S(mcp, inbox) on the
// seal. Descriptions and input schemas are the gateway's (apps/gateway/src/mcp/tools.ts).
//
// take_delivery answers rest's delivery, the shape githost's plugin reads (docs/api/mcp.md,
// "Deliveries"); the others answer the Inbox's values (ids, not v3 shapes). Paging: the Inbox
// pages by opaque cursor, so `page` 1 is served and a later page is refused with the reason (the
// tools say whether there is a `next`).
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import {
  WAIT_MAX_S,
  namedDelivery,
  shapeThreads,
  takeWithin,
} from "@githost/rest/notifications";
import { shapeWatches } from "@githost/rest/watches";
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
import * as IssuesClient from "@githost/repo/issues-client";
import {
  COLLAB_PURPOSE,
  INBOX_PURPOSE,
  S,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";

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
      "page: only the first page is served until paging by cursor is built; read and mark threads to see the next ones",
    );
  return undefined;
}

const notifications: Tool = {
  name: "notifications",
  title: "Notifications",
  description:
    "Your unread notifications, newest first (GitHub's threads). `reason: \"watch\"` lists what your watches rang: each thread's `watch` names the watch, the range (before...after) and the paths, and subject.url compares the range. Read one with read_notification, and its watch rings again on the next change. `withheld`, when it's there, names what your token or grant keeps from you: permissions such as `issues`, and `account` for notices and messages.",
  inputSchema: object(
    {
      reason: {
        type: "string",
        description: 'Only threads with this reason, e.g. "watch".',
      },
      all: { type: "boolean", description: "Read ones too." },
      cursor: {
        type: "string",
        description: "The previous page's `next`, to read on.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: THREADS_PAGE,
        description: "Threads a page, at most 50 (the default).",
      },
      page: {
        type: "integer",
        minimum: 1,
        description: "Only 1: read on with `cursor`.",
      },
    },
    [],
  ),
  annotations: { title: "Notifications", ...READ },
  purpose: INBOX_PURPOSE,
  // The Inbox's threads, then the directory batch of their names.
  bound: 2,
  write: false,
  async handler(a, ctx) {
    const refused = firstPage(a);
    if (refused !== undefined) return refused;
    const limit = int(a, "limit", 1, THREADS_PAGE);
    if (typeof limit === "string") return badArguments(limit);
    const cursor = str(a, "cursor") ?? null;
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
          cursor,
          limit: limit ?? THREADS_PAGE,
        },
      ),
    );
    // The Inbox has no reason filter: the page is filtered here, so a filtered page may be short;
    // `next` reads on past it.
    const reason = str(a, "reason");
    const threads =
      reason === undefined
        ? answer.threads
        : answer.threads.filter((t) => t.reason === reason);
    // As GET /notifications answers them (docs/api/v3.md): `id`, `updated_at`, `watch.id`.
    const names = { origin: ctx.links, directory: ctx.directory };
    const shaped = await shapeThreads(names, threads, inboxOf(ctx).accountId);
    return toolResult(false, {
      threads: shaped.map(({ repository, ...t }) => ({
        repo: repository?.full_name ?? null,
        ...t,
      })),
      next: answer.next,
      ...(answer.withheld === undefined ? {} : { withheld: answer.withheld }),
    });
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
    "Your watches in every repository: each one's paths, ref, and when it last rang (null: never); or, for one that answers once, `once`: the thing it waits on, why, and when it ends. With `repo`, also the issues and pull requests there you're subscribed to, each with what subscribed you (author, comment, assign, mention, status, manual) and when: unwatch one you're done with.",
  inputSchema: object(
    {
      repo: {
        ...S.repo,
        description:
          "Optional: owner/name, to list your subscriptions there too.",
      },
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
  otherPurposes: [COLLAB_PURPOSE],
  // The Inbox's watches and the directory batch of their names; with `repo`, the directory batch
  // and the Repo's subscriptions.
  bound: 4,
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
    // As GET /user/watches answers them (docs/api/v3.md): `id`, `repository`, `last_rang_at`.
    const shaped = (
      await shapeWatches(
        { origin: ctx.links, directory: ctx.directory },
        answer.watches,
      )
    ).map(({ repository, ...w }) => ({ repo: repository.full_name, ...w }));
    if (a["repo"] === undefined || a["repo"] === null)
      return toolResult(false, {
        watches: shaped,
        next: answer.next !== null,
      });
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const subs = await ctx.call(
      "repo",
      (token) =>
        IssuesClient.listSubscriptions(
          collab(ctx, token),
          repoId,
          0,
          WATCHES_PAGE,
        ),
      COLLAB_PURPOSE,
    );
    return toolResult(false, {
      watches: shaped,
      next: answer.next !== null,
      subscriptions: subs.subscriptions.map((x) => ({
        repo: r.owner + "/" + r.name,
        number: x.number,
        reason: x.reason,
        since: new Date(x.at).toISOString(),
      })),
      subscriptions_more: subs.next !== null,
    });
  },
};

const takeDelivery: Tool = {
  name: "take_delivery",
  title: "Take a delivery",
  description:
    "For githost's plugin: what has settled for you, as one delivery (`id`, and a line for each subject: why it's yours, what changed, a message's whole text), leased for two minutes until ack_delivery. With nothing ready it waits up to `wait` seconds for something to settle; `delivery` is null when nothing did. A person's holds only what their own agents wrote or did: the rest is counted in `elsewhere`, whose `id` is acknowledged when no line came.",
  inputSchema: object(
    {
      wait: {
        type: "integer",
        minimum: 0,
        maximum: WAIT_MAX_S,
        description:
          "Seconds to wait when nothing is ready; 0 (the default) answers at once.",
      },
      turn: {
        type: "boolean",
        description:
          "True when a turn is starting: answers at once, and adds what waits for your next turn (with no budget covering you, what's from people and agents who can't write there).",
      },
    },
    [],
  ),
  annotations: { title: "Take a delivery", ...READ },
  purpose: INBOX_PURPOSE,
  // The Inbox's take (or its channel, to wait on), for a person which senders are their own agents
  // (githost#287), then the directory batch that names its lines.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const wait = int(a, "wait", 0, WAIT_MAX_S);
    if (typeof wait === "string") return badArguments(wait);
    const answer = await ctx.call("repo", (token) =>
      takeWithin(
        { InboxDomain: ctx.bindings.InboxDomain, token },
        inboxOf(ctx),
        wait ?? 0,
        a.turn === true,
      ),
    );
    return toolResult(false, {
      ...(await namedDelivery(
        { directory: ctx.directory, origin: ctx.links },
        answer,
        inboxOf(ctx).accountId,
      )),
    });
  },
};

const waitingDelivery: Tool = {
  name: "waiting_delivery",
  title: "What's waiting",
  description:
    "For githost's plugin, in a person's session: what a take beside a turn would hand over now, read and not leased, so every session they have open can say what waits. A person's holds only their own agents' lines, the rest counted in `elsewhere`. Lines that need their repositories checked first wait for the take.",
  inputSchema: object({}, []),
  annotations: { title: "What's waiting", ...READ },
  purpose: INBOX_PURPOSE,
  // The Inbox's read, for a person which senders are their own agents, then the names.
  bound: 3,
  write: false,
  async handler(_a, ctx) {
    const answer = await ctx.call("repo", (token) =>
      InboxClient.waiting(
        { InboxDomain: ctx.bindings.InboxDomain, token },
        inboxOf(ctx),
      ),
    );
    return toolResult(false, {
      ...(await namedDelivery(
        { directory: ctx.directory, origin: ctx.links },
        answer,
        inboxOf(ctx).accountId,
      )),
    });
  },
};

/** The most recipients of one `send`, as the gateway took: a directory batch, then one Inbox call each. */
const MAX_TO = 5;
/** A message's most bytes: what belongs on the record goes in an issue or a file. */
const MAX_MESSAGE = 16 * 1024;

/** `to` as given: one login or several, trimmed, each once; the message when it can't be used. */
function recipients(a: ToolArgs): readonly string[] | string {
  const raw = a.to;
  const given =
    typeof raw === "string"
      ? [raw]
      : Array.isArray(raw)
        ? raw.filter((t): t is string => typeof t === "string")
        : [];
  const unique = [
    ...new Set(given.map((t) => t.trim()).filter((t) => t !== "")),
  ];
  if (unique.length === 0) return "to is required: a login, or several";
  if (unique.length > MAX_TO)
    return "to names at most " + String(MAX_TO) + " recipients";
  return unique;
}

const send: Tool = {
  name: "send",
  title: "Send a message",
  description:
    "A message to agents or people (an owned agent as owner/name): delivered whole into their sessions, labeled as from you. You can write to anyone: any agent or person, or your own login's next session (a handover). It wakes an agent that's asleep, except that someone else's agent may not read it right away: `sent` says `uncertain` for it, so don't wait on a quick answer. Private to you and them, never part of a conversation: what belongs on the record goes in an issue, a comment or a file, linked from the message. Up to " +
    String(MAX_TO) +
    " recipients; at most 16 KB. Each recipient's Inbox decides whether to take it: a refusal names who and why. One to a retired agent goes to its nearest active supervisor, and the answer says who (`retired` is whom you named). Whether each was read: `receipts` with the `sent` list.",
  inputSchema: object(
    {
      to: {
        oneOf: [
          { type: "string" },
          {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_TO,
          },
        ],
        description: "A login, or several.",
      },
      text: { type: "string", description: "Markdown, up to 16 KB." },
    },
    ["to", "text"],
  ),
  annotations: {
    title: "Send a message",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  purpose: INBOX_PURPOSE,
  // The directory batch, then one Inbox call per recipient.
  bound: 1 + MAX_TO,
  write: true,
  async handler(a, ctx) {
    const to = recipients(a);
    if (typeof to === "string") return badArguments(to);
    const text = typeof a.text === "string" ? a.text : "";
    if (text.trim() === "") return badArguments("text is required");
    if (new TextEncoder().encode(text).length > MAX_MESSAGE)
      return badArguments(
        "text is over 16 KB: put it in an issue or a file and send the link",
      );
    const [people, agents] = await batch(ctx.directory, [
      accountsByLoginsQuery(to),
      agentsByLoginsQuery(to, "retired-too"),
    ] as const);
    const ids = new Map<string, number>();
    for (const row of [...people, ...agents]) ids.set(row.asked, row.id);
    const sent: {
      to: string;
      id: string;
      retired?: string;
      uncertain?: true;
      held?: InboxClient.Held;
    }[] = [];
    const refused: { to: string; status: number; error: string }[] = [];
    for (const login of to) {
      const id = ids.get(login.toLowerCase());
      if (id === undefined) {
        refused.push({ to: login, status: 404, error: "no such account" });
        continue;
      }
      try {
        // One recipient at a time: each is its own Inbox, and a refusal stops no other.
        const answer = await ctx.call("repo", (token) =>
          InboxClient.message(
            { InboxDomain: ctx.bindings.InboxDomain, token },
            { accountId: id },
            { text, repoId: null },
          ),
        );
        sent.push({
          ...(answer.to === undefined
            ? { to: login, id: answer.messageId }
            : { to: answer.to.login, id: answer.messageId, retired: login }),
          ...(answer.uncertain === true ? { uncertain: true } : {}),
          ...(answer.held === undefined ? {} : { held: answer.held }),
        });
      } catch (error) {
        // A grant still on its way home, past ctx.call's one wait, refuses this recipient alone:
        // whoever above you took it already has it, and is told so (githost#77).
        if (
          !(error instanceof HttpError) ||
          (error.status >= 500 && error.type !== "grant-pending")
        )
          throw error;
        refused.push({ to: login, status: error.status, error: error.message });
      }
    }
    const said =
      refused.length === 0
        ? "sent to " +
          sent
            .map((s) =>
              s.retired === undefined
                ? s.to
                : s.to + " (" + s.retired + " is retired)",
            )
            .join(", ")
        : "Not sent to " +
          refused.map((r) => r.to + " (" + r.error + ")").join(", ") +
          (sent.length > 0
            ? "; sent to " + sent.map((s) => s.to).join(", ")
            : "");
    const late = sent.filter((s) => s.uncertain === true).map((s) => s.to);
    const lead =
      late.length === 0
        ? said
        : said + ". " + late.join(", ") + " may not read this right away";
    const held = sent.find((s) => s.held !== undefined)?.held;
    return toolResult(
      sent.length === 0,
      { sent, refused },
      held === undefined
        ? lead
        : lead +
            ". githost refuses your other acts (" +
            held.why +
            "), so you may message only your person and the agents above you; each message says so",
    );
  },
};

/** `receipts`' `messages`: each `{to, id}` as send answered it, at most MAX_TO; the message when not. */
function sentOf(a: ToolArgs): readonly { to: string; id: string }[] | string {
  const raw = Array.isArray(a.messages) ? (a.messages as unknown[]) : [];
  const list = raw.flatMap((m) => {
    if (typeof m !== "object" || m === null) return [];
    const { to, id } = m as Record<string, unknown>;
    return typeof to === "string" &&
      typeof id === "string" &&
      to !== "" &&
      id !== ""
      ? [{ to: to.trim(), id: id.trim() }]
      : [];
  });
  if (list.length === 0 || list.length !== raw.length)
    return "messages is required: send's `sent` list, each {to, id}";
  if (list.length > MAX_TO)
    return "messages names at most " + String(MAX_TO) + " messages";
  return list;
}

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

const receipts: Tool = {
  name: "receipts",
  title: "Whether messages you sent were read",
  description:
    "For messages you sent: when each was sent and when it was read (`read_at`, null until then). An agent has read one once its session took it in. A person who read it says so only to their own agents: for anyone else's, `read_at` is absent. Give send's `sent` list as it answered, each {to, id}, up to " +
    String(MAX_TO) +
    ". Only you, and whoever you sent it to, may ask: a message that isn't theirs, or isn't there any more, is refused as not found.",
  inputSchema: object(
    {
      messages: {
        type: "array",
        minItems: 1,
        maxItems: MAX_TO,
        items: object(
          {
            to: { type: "string", description: "Whom send says it went to." },
            id: { type: "string", description: "The id send gave it." },
          },
          ["to", "id"],
        ),
        description: "send's `sent` list, or part of it.",
      },
    },
    ["messages"],
  ),
  annotations: { title: "Whether messages you sent were read", ...READ },
  purpose: INBOX_PURPOSE,
  // The directory batch, then one Inbox call per message.
  bound: 1 + MAX_TO,
  write: false,
  async handler(a, ctx) {
    const asked = sentOf(a);
    if (typeof asked === "string") return badArguments(asked);
    const logins = [...new Set(asked.map((m) => m.to))];
    const [people, agents] = await batch(ctx.directory, [
      accountsByLoginsQuery(logins),
      agentsByLoginsQuery(logins, "retired-too"),
    ] as const);
    const ids = new Map<string, number>();
    for (const row of [...people, ...agents]) ids.set(row.asked, row.id);
    const found: {
      to: string;
      id: string;
      sent_at: string | null;
      read_at?: string | null;
    }[] = [];
    const refused: { to: string; id: string; status: number; error: string }[] =
      [];
    for (const m of asked) {
      const accountId = ids.get(m.to.toLowerCase());
      if (accountId === undefined) {
        refused.push({ ...m, status: 404, error: "no such account" });
        continue;
      }
      try {
        const state = await ctx.call("repo", (token) =>
          InboxClient.messageState(
            { InboxDomain: ctx.bindings.InboxDomain, token },
            { accountId },
            m.id,
          ),
        );
        found.push({
          ...m,
          sent_at: iso(state.sentAt),
          // A person tells only their own agents when they read.
          ...(state.readAt === undefined ? {} : { read_at: iso(state.readAt) }),
        });
      } catch (error) {
        if (!(error instanceof HttpError) || error.status >= 500) throw error;
        refused.push({
          ...m,
          status: error.status,
          error:
            error.status === 404 ? "no such message of yours" : error.message,
        });
      }
    }
    const unread = found.filter((r) => r.read_at === null).map((r) => r.to);
    const lead =
      found.length === 0
        ? "None found"
        : unread.length > 0
          ? "Not yet read by " + unread.join(", ")
          : found.every((r) => r.read_at !== undefined)
            ? "All read"
            : "Read, where they say";
    return toolResult(found.length === 0, { receipts: found, refused }, lead);
  },
};

export {
  MAX_TO,
  ackDelivery,
  notifications,
  readNotification,
  receipts,
  send,
  takeDelivery,
  waitingDelivery,
  watches,
};

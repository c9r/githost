// Every route the Inbox Domain serves (program design/inbox.md, "Routes"). Paths are within the
// Inbox's object, `i<accountId>`. "Principal" is the owner: principal claims whose account is this
// Inbox's (the edge checks it). Request routes make no outside call but the device test and the role checks of GET /watches and GET /mutes: all
// other outside work runs on the queue, behind marks.
//
// A route a principal calls may be acting for an agent, so its bound counts one read of the agent's
// grant version at its home Tenant (`GET /reach/grants/:accountId`, system-design.md's claims; 401
// grant-stale on an older seal). A Tenant that is the agent's home reads its own row instead.
//
// A front (mcp, api, web, git) calls a principal's route with its service claim for `inbox` on the
// principal's seal, so each principal route says so: check:workers matches the fronts' calls to it.
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** Tenant calls a page of threads, watches, subscriptions or mutes makes at most, each for up to 20 of one Tenant's repositories. */
const MAX_ROLE_CALLS = 10;
/** A list's check of which repositories its owner reads: the directory's Tenants, then the calls. */
const READABLE_CALLS = 1 + MAX_ROLE_CALLS;

/**
 * The purpose of api's seal for a site administrator reading another's counters
 * (GET /api/v3/admin/users/:login/notification-stats): api asks auth whether its caller is one
 * first, and the seal opens `GET /stats` and nothing else.
 */
const STATS_PURPOSE = "notification-stats";

const INBOX_ROUTES: readonly Route[] = [
  {
    aspect: "inbox",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "construct")],
    subrequests: 0,
    summary: "Construct (Account's create). 201, or 409 once constructed.",
  },
  {
    aspect: "inbox",
    method: "GET",
    path: "/",
    accepts: [principal, service(["auth"], "inbox"), service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "The entity.",
  },
  {
    aspect: "inbox",
    method: "DELETE",
    path: "/",
    accepts: [service(["auth"], "delete")],
    subrequests: 0,
    summary:
      "Delete (Account's deletion): deleteAll, which also ends the alarm. Idempotent.",
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/deliver",
    accepts: [service(["repo", "auth"], "deliver")],
    subrequests: 2,
    summary:
      "A notification arriving (the notify-deliver consumer, invitations, messages; auth's account notices). Idempotent by event; sets marks, and settling runs on the queue. A retired agent's goes on to who stands in for it: the directory and their Inbox.",
  },
  {
    aspect: "inbox",
    method: "PUT",
    path: "/retired",
    accepts: [service(["auth"], "retire")],
    subrequests: 0,
    summary:
      "The agent is retired (its Account's tree/step). Idempotent. From then on this Inbox passes on what's addressed to it, and keeps nothing; what it hadn't heard goes the same way, a page at a time on its queue.",
  },
  {
    aspect: "heir",
    method: "POST",
    path: "/forwarded/deliveries",
    accepts: [service(["repo"], "forward")],
    subrequests: 2,
    summary:
      "From a retired agent's Inbox: what was addressed to it, for its nearest active ancestor. Idempotent by event. Retired itself since, this one passes it on.",
  },
  {
    aspect: "heir",
    method: "POST",
    path: "/forwarded/message",
    accepts: [service(["repo"], "forward")],
    subrequests: 9,
    summary:
      "From a retired agent's Inbox: a message to it. Whether its sender may message this account is asked as of one sent here (the directory, and an organization's Tenant).",
  },
  {
    aspect: "held",
    method: "POST",
    path: "/held",
    accepts: [service(["repo"], "forward")],
    subrequests: 0,
    summary:
      "At an agent's own Inbox, from the Inbox it's messaging while its other acts are refused: one more such send this hour, counted here across every recipient. Past the rate, 429 with when the next may go.",
  },
  {
    aspect: "stream",
    method: "POST",
    path: "/replication/deliver",
    accepts: [service(["repo"], "replication")],
    subrequests: 2,
    summary:
      "A Repo's notifications for this principal, in seq order through its outbox (notify at ingest): applied in one transaction and acked, a resend acked again, a gap answered resendFrom. A retired agent's goes on to who stands in for it, before the ack: the directory and their Inbox.",
    rows: { read: 30, written: 26 },
  },
  {
    aspect: "decisions",
    method: "POST",
    path: "/feed",
    accepts: [service(["repo"], "feed")],
    subrequests: 0,
    summary: "Open decisions asked of the principal, applied by version.",
  },
  {
    aspect: "threads",
    method: "GET",
    path: "/threads",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "The thread list (?all=&participating=&since=&before=&repoId=&place=&reason=&ready=&cursor=&limit=), each repository it names one the owner reads now.",
    // Done with up to 10 threads its reader can't read now (threads-named.ts FORGET_AT_ONCE), 8 rows each.
    rows: { read: 10, written: 80 },
  },
  {
    aspect: "threads",
    method: "GET",
    path: "/threads/count",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: 'The unread count, to at most 100 (the header\'s dot and "99+").',
  },
  {
    aspect: "threads",
    method: "GET",
    path: "/threads/:threadId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary: "One thread, naming only repositories the owner reads now.",
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/threads/read",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mark read up to a time, optionally in one repository.",
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/threads/:threadId/read",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mark one thread read.",
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/threads/:threadId/done",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mark one thread done.",
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/subjects/read",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mark subjects read (a page the principal looked at).",
    rows: { read: 20, written: 6 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/messages",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 5,
    summary:
      "A message from the principal to this Inbox's owner, as a Message thread: anyone may message anyone (githost#105), a person or an agent, or its own account as a handover to its next session. An agent whose other acts are refused (suspended, its grant not home, a fine-grained token) may still message its owner and up its chain: the directory says whether this account is one (1) and its own Inbox counts the send (1), and the message and answer say why it's held. Mutes apply. The directory says whether this account can hear (1): an organization or a revoked agent is 404. To a retired agent, it goes to who stands in for it (the directory, their Inbox), and the answer says who.",
    rows: { read: 40, written: 37 },
  },
  {
    aspect: "threads",
    method: "GET",
    path: "/messages/:messageId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "A message to this Inbox's owner, for its sender or the owner: when it was sent and when it was read (an agent's session took it in, or a person read it), null until then. Anyone else, and a message that isn't here, 404.",
  },
  {
    aspect: "channel",
    method: "GET",
    path: "/channel",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "The agent's take channel: a Hibernatable WebSocket upgrade. 'ready' frames carry takeable deliveries; taking stays leased in slots.",
    rows: { read: 70, written: 15 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/marks/:thing",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "Move a read marker (the home feed, a project's record) unless it's later already, answering where it stood; at 0 only reads.",
  },
  {
    aspect: "slots",
    method: "POST",
    path: "/deliveries/take",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "Lease what's ready now and return it, with no wait (MCP's take_delivery, REST's wait=0, the plugin until the channel is proven for it). ?turn=1: a turn is starting, so what waits for one comes too. Within a narrowed token's repositories.",
    rows: { read: 20, written: 11 },
  },
  {
    aspect: "slots",
    method: "GET",
    path: "/deliveries/waiting",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "What a take beside a turn would hand over now, read and not leased (githost#287: each of a person's sessions says what waits). Only lines that need no Tenant asked: fresh ones, and messages. Within a narrowed token's repositories.",
    rows: { read: 40, written: 0 },
  },
  {
    aspect: "slots",
    method: "POST",
    path: "/deliveries/:deliveryId/ack",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Ack a taken delivery. Idempotent.",
    rows: { read: 70, written: 26 },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/asleep",
    accepts: [service(["auth"], "asleep")],
    subrequests: 0,
    summary:
      "The agent's session went asleep (from the session/moved consumer in auth).",
    rows: { read: 20, written: 10 },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/let-in",
    accepts: [service(["auth"], "let-in")],
    subrequests: READABLE_CALLS,
    summary:
      "A budget covers the agent: lines from people and agents outside wake it as the rest do (from the wake consumer in auth).",
  },
  {
    aspect: "watches",
    method: "GET",
    path: "/watches",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "The principal's watches, paged: those of repositories they read now (the directory's Tenants, then at most 10 calls to them; the page ends where an eleventh would start).",
  },
  {
    aspect: "subscriptions",
    method: "GET",
    path: "/subscriptions",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "The repositories the principal watches and reads now, by id, paged (asked as GET /watches asks).",
  },
  {
    aspect: "decisions",
    method: "GET",
    path: "/decisions",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "Open decisions asked of the principal (?repoIds=&cursor=&limit=), oldest first.",
  },
  {
    aspect: "decisions",
    method: "GET",
    path: "/decisions/repos",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "The repositories holding open decisions for the principal (≤ limit, and more).",
  },
  {
    aspect: "involved",
    method: "GET",
    path: "/involved",
    accepts: [
      principal,
      service(["auth"], "involved"),
      service(FRONTS, "inbox"),
    ],
    subrequests: 1,
    summary: "Involvement search (?q=&cursor=&limit=).",
  },
  {
    aspect: "involved",
    method: "GET",
    path: "/open-work",
    accepts: [
      principal,
      service(["auth"], "involved"),
      service(FRONTS, "inbox"),
    ],
    subrequests: 1,
    summary:
      "Open work the principal is involved in (Account's retire reads it).",
  },
  {
    aspect: "mutes",
    method: "GET",
    path: "/mutes",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "Mutes, paged (100), each with its repository when the principal reads it now (asked as GET /watches asks).",
  },
  {
    aspect: "mutes",
    method: "GET",
    path: "/mutes/:kind/:key",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "One mute in force (a repository's subscription, GET /repos/:o/:r/subscription); 404 when there's none, or when it's outside a narrowed token's repositories.",
  },
  {
    aspect: "mutes",
    method: "PUT",
    path: "/mutes/:kind/:key",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mute a repository, thread or subject, optionally until a time.",
  },
  {
    aspect: "mutes",
    method: "DELETE",
    path: "/mutes/:kind/:key",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Unmute.",
  },
  {
    aspect: "push",
    method: "GET",
    path: "/devices",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Push devices.",
  },
  {
    aspect: "push",
    method: "PUT",
    path: "/devices/:deviceId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "Register a push device, or renew one (renews names the old deviceId, and keeps its name and quiet hours). 422 full past MAX_DEVICES; 422 push-service for an endpoint not at a known push service.",
  },
  {
    aspect: "push",
    method: "PATCH",
    path: "/devices/:deviceId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Rename a device, or set or clear its quiet hours.",
  },
  {
    aspect: "push",
    method: "DELETE",
    path: "/devices/:deviceId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Remove a device.",
  },
  {
    aspect: "push",
    method: "POST",
    path: "/devices/:deviceId/test",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 2,
    summary:
      "Send a test push (the one request route with an outside call): {result} sent, gone, retry or refused.",
  },
  {
    aspect: "push",
    method: "POST",
    path: "/viewing",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "Presence: the principal is looking at a thread, so a push can wait.",
  },
  {
    aspect: "push",
    method: "GET",
    path: "/stats",
    accepts: [
      principal,
      service(FRONTS, "inbox"),
      service(["api"], STATS_PURPOSE),
    ],
    subrequests: 1,
    summary:
      "?hours= (1 to 168, the default): the hours that counted anything, oldest first. The owner's, or a site administrator's through api's `notification-stats` seal for them (api asks auth first).",
  },
];

export { INBOX_ROUTES, MAX_ROLE_CALLS, READABLE_CALLS, STATS_PURPOSE };

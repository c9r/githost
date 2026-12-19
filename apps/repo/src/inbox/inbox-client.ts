// The Inbox Domain's typed client (backend-client): one function per route in inbox-routes.ts,
// each one DO subrequest. `GET /channel` is a WebSocket upgrade, held by waitForDelivery. The caller
// passes the seal for the route (its purpose there, `aud: ["i<id>"]`), or the owner's.

import {
  pathSegment as seg,
  queryString as query,
  skipOf,
} from "../client-url.ts";
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { HttpError, fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as Stream from "./stream/stream.ts";
import type * as Inbox from "./inbox.ts";
import { objectName } from "./inbox.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One call to the Inbox at `ref`; a non-2xx answer is thrown as the HttpError it carries. */
async function callInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.InboxDomain.getByName(objectName(ref));
  const response = await fetchDomain(stub, "https://inbox.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

// inbox

/** `POST /` (auth `construct`). 409 `constructed` once it exists. */
async function createInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.Val> {
  return (
    await callInbox(access, ref, "POST", "/", { accountId: ref.accountId })
  ).json<Inbox.Val>();
}

/** `GET /` (the owner, or auth `inbox`). */
async function getInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.Val> {
  return (await callInbox(access, ref, "GET", "/")).json<Inbox.Val>();
}

/** `DELETE /` (auth `delete`). Idempotent. */
async function deleteInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  await callInbox(access, ref, "DELETE", "/");
}

// threads

/** `POST /deliver` (repo or auth `deliver`). Idempotent by event. */
async function deliverToInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  delivery: Inbox.Delivery,
): Promise<void> {
  await callInbox(access, ref, "POST", "/deliver", delivery);
}

/** `POST /replication/deliver` (repo `replication`): ≤ Stream.MAX_EVENTS from one stream. */
async function replicateToInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Stream.Body,
): Promise<Stream.Answer> {
  return (
    await callInbox(access, ref, "POST", "/replication/deliver", body)
  ).json<Stream.Answer>();
}

/** `GET /threads` (the owner). */
async function listInboxThreads(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.ThreadsQuery,
): Promise<Inbox.ThreadsAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/threads" +
        query({
          all: q.all,
          participating: q.participating,
          since: q.since,
          before: q.before,
          repoId: q.repoId,
          place: q.place ?? null,
          reason: q.reason ?? null,
          ready: q.ready === true ? true : null,
          cursor: q.cursor,
          limit: q.limit,
          skip: skipOf(q),
        }),
    )
  ).json<Inbox.ThreadsAnswer>();
}

/** `GET /threads/count` (the owner). */
async function countInboxUnread(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.CountAnswer> {
  return (
    await callInbox(access, ref, "GET", "/threads/count")
  ).json<Inbox.CountAnswer>();
}

/** `GET /threads/:threadId` (the owner). */
async function getInboxThread(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  threadId: number,
): Promise<Inbox.Thread> {
  return (
    await callInbox(access, ref, "GET", "/threads/" + seg(threadId))
  ).json<Inbox.Thread>();
}

/** `POST /threads/read` (the owner). */
async function markInboxRead(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.ReadBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/threads/read", body);
}

/** `POST /threads/:threadId/read` (the owner). */
async function markInboxThreadRead(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  threadId: number,
): Promise<void> {
  await callInbox(access, ref, "POST", "/threads/" + seg(threadId) + "/read");
}

/** `POST /threads/:threadId/done` (the owner). */
async function markInboxThreadDone(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  threadId: number,
): Promise<void> {
  await callInbox(access, ref, "POST", "/threads/" + seg(threadId) + "/done");
}

/** `POST /subjects/read` (the owner). */
async function markInboxSubjectsRead(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.SubjectsReadBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/subjects/read", body);
}

// slots and wake

/** `POST /deliveries/take` (the owner): what's ready now, leased; no wait. `turn`: one is starting. */
async function takeInboxDeliveries(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  turn = false,
): Promise<Inbox.TakeAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "POST",
      "/deliveries/take" + (turn ? "?turn=1" : ""),
    )
  ).json<Inbox.TakeAnswer>();
}

/** `GET /deliveries/waiting` (the owner): what a take beside a turn would hand over now, not leased. */
async function waitingInboxDeliveries(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.TakeAnswer> {
  return (
    await callInbox(access, ref, "GET", "/deliveries/waiting")
  ).json<Inbox.TakeAnswer>();
}

/** The client's end of the channel, as far as it's used: Workers' WebSocket has it. */
interface ChannelSocket {
  accept(): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "message" | "close" | "error",
    listener: (event: { readonly data?: unknown }) => void,
  ): void;
}

const isChannelSocket = (v: unknown): v is ChannelSocket =>
  typeof v === "object" &&
  v !== null &&
  "accept" in v &&
  "close" in v &&
  "addEventListener" in v;

const isReady = (
  v: unknown,
): v is Extract<Inbox.ChannelFrame, { readonly kind: "ready" }> =>
  typeof v === "object" &&
  v !== null &&
  "kind" in v &&
  v.kind === "ready" &&
  "delivery" in v;

/** What the channel's hello says it holds back. */
const withheldOf = (v: unknown): Inbox.Withheld =>
  typeof v === "object" &&
  v !== null &&
  "withheld" in v &&
  Array.isArray(v.withheld)
    ? { withheld: v.withheld.filter((p) => typeof p === "string") }
    : {};

/**
 * What's ready, or the first to be within `ms`: one subrequest, `GET /channel` (the owner). The
 * Inbox sends what's ready as the channel opens, else when something settles, leased as a take's is,
 * and hibernates meanwhile, so the wait is held here and not in the object. Null when `ms` pass, or
 * the Inbox closes the channel (the agent's session went to sleep).
 */
async function waitForInboxDelivery(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  ms: number,
): Promise<Inbox.TakeAnswer> {
  const stub = access.InboxDomain.getByName(objectName(ref));
  const response = await fetchDomain(stub, "https://inbox.local/channel", {
    headers: { ...formatAuthorization(access.token), Upgrade: "websocket" },
  });
  const socket: unknown = Reflect.get(response, "webSocket");
  if (!isChannelSocket(socket)) throw await fromHttpErrorResponse(response);
  try {
    return await new Promise<Inbox.TakeAnswer>((resolve) => {
      let held: Inbox.Withheld = {};
      const done = (delivery: Inbox.Taken | null): void => {
        clearTimeout(timer);
        resolve({ delivery, ...held });
      };
      const timer = setTimeout(() => done(null), ms);
      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const frame: unknown = JSON.parse(event.data);
        if (isReady(frame)) done(frame.delivery);
        else held = { ...held, ...withheldOf(frame) };
      });
      socket.addEventListener("close", () => done(null));
      socket.addEventListener("error", () => done(null));
      socket.accept();
    });
  } finally {
    socket.close(1000, "done");
  }
}

/** `POST /deliveries/:deliveryId/ack` (the owner). Idempotent. */
async function ackInboxDelivery(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deliveryId: string,
): Promise<void> {
  await callInbox(
    access,
    ref,
    "POST",
    "/deliveries/" + seg(deliveryId) + "/ack",
  );
}

/** `POST /asleep` (auth `asleep`). */
async function inboxAsleep(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.AsleepBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/asleep", body);
}

/** `POST /let-in` (auth `let-in`). */
async function inboxLetIn(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  await callInbox(access, ref, "POST", "/let-in");
}

// watches

/** `GET /watches` (the owner). */
async function listInboxWatches(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.PageQuery,
): Promise<Inbox.WatchesAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/watches" + query({ cursor: q.cursor, limit: q.limit, skip: skipOf(q) }),
    )
  ).json<Inbox.WatchesAnswer>();
}

// subscriptions

/** `GET /subscriptions` (the owner). */
async function listInboxSubscriptions(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.PageQuery,
): Promise<Inbox.SubscriptionsAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/subscriptions" +
        query({ cursor: q.cursor, limit: q.limit, skip: skipOf(q) }),
    )
  ).json<Inbox.SubscriptionsAnswer>();
}

// decisions

/** `POST /feed` (repo `feed`). Applied by version. */
async function feedInboxDecisions(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.FeedBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/feed", body);
}

/** `GET /decisions` (the owner). */
async function listInboxDecisions(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.DecisionsQuery,
): Promise<Inbox.DecisionsAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/decisions" +
        query({ repoIds: q.repoIds, cursor: q.cursor, limit: q.limit }),
    )
  ).json<Inbox.DecisionsAnswer>();
}

/** `GET /decisions/repos` (the owner). */
async function listInboxDecisionRepos(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  limit: number,
): Promise<Inbox.DecisionReposAnswer> {
  return (
    await callInbox(access, ref, "GET", "/decisions/repos" + query({ limit }))
  ).json<Inbox.DecisionReposAnswer>();
}

// involved

/** `GET /involved` (the owner, or auth `involved`). */
async function searchInboxInvolved(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.InvolvedQuery,
): Promise<Inbox.InvolvedAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/involved" + query({ q: q.q, cursor: q.cursor, limit: q.limit }),
    )
  ).json<Inbox.InvolvedAnswer>();
}

/** `GET /open-work` (the owner, or auth `involved`). */
async function listInboxOpenWork(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.PageQuery,
): Promise<Inbox.InvolvedAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/open-work" + query({ cursor: q.cursor, limit: q.limit }),
    )
  ).json<Inbox.InvolvedAnswer>();
}

// mutes

/** `GET /mutes` (the owner). */
async function listInboxMutes(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.PageQuery,
): Promise<Inbox.MutesAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/mutes" + query({ cursor: q.cursor, limit: q.limit, skip: skipOf(q) }),
    )
  ).json<Inbox.MutesAnswer>();
}

/** `GET /mutes/:kind/:key` (the owner): one mute in force, or null when there's none. */
async function getInboxMute(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  kind: Inbox.MuteKind,
  key: string,
): Promise<Inbox.Mute | null> {
  try {
    return (
      await callInbox(
        access,
        ref,
        "GET",
        "/mutes/" + seg(kind) + "/" + seg(key),
      )
    ).json<Inbox.Mute>();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

/** `PUT /mutes/:kind/:key` (the owner). */
async function putInboxMute(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  kind: Inbox.MuteKind,
  key: string,
  body: Inbox.MutePut,
): Promise<Inbox.Mute> {
  return (
    await callInbox(
      access,
      ref,
      "PUT",
      "/mutes/" + seg(kind) + "/" + seg(key),
      body,
    )
  ).json<Inbox.Mute>();
}

/** `DELETE /mutes/:kind/:key` (the owner). */
async function deleteInboxMute(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  kind: Inbox.MuteKind,
  key: string,
): Promise<void> {
  await callInbox(
    access,
    ref,
    "DELETE",
    "/mutes/" + seg(kind) + "/" + seg(key),
  );
}

// push

/** `GET /devices` (the owner). */
async function listInboxDevices(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.DevicesAnswer> {
  return (
    await callInbox(access, ref, "GET", "/devices")
  ).json<Inbox.DevicesAnswer>();
}

/** `PUT /devices/:deviceId` (the owner). */
async function putInboxDevice(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deviceId: string,
  body: Inbox.DevicePut,
): Promise<Inbox.Device> {
  return (
    await callInbox(access, ref, "PUT", "/devices/" + seg(deviceId), body)
  ).json<Inbox.Device>();
}

/** `PATCH /devices/:deviceId` (the owner). */
async function patchInboxDevice(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deviceId: string,
  body: Inbox.DevicePatch,
): Promise<Inbox.Device> {
  return (
    await callInbox(access, ref, "PATCH", "/devices/" + seg(deviceId), body)
  ).json<Inbox.Device>();
}

/** `DELETE /devices/:deviceId` (the owner). */
async function deleteInboxDevice(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deviceId: string,
): Promise<void> {
  await callInbox(access, ref, "DELETE", "/devices/" + seg(deviceId));
}

/** `POST /devices/:deviceId/test` (the owner): one push, the one outside call, and its result. */
async function testInboxDevice(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deviceId: string,
): Promise<Inbox.DeviceTestAnswer> {
  return (
    await callInbox(access, ref, "POST", "/devices/" + seg(deviceId) + "/test")
  ).json<Inbox.DeviceTestAnswer>();
}

/** `POST /viewing` (the owner). */
async function inboxViewing(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.ViewingBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/viewing", body);
}

/**
 * `GET /stats?hours=` (the owner, or a site administrator on api's `notification-stats` seal):
 * the last `hours` hours that counted anything; a week when not given.
 */
async function inboxStats(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  hours?: number,
): Promise<Inbox.StatsAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/stats" + (hours === undefined ? "" : "?hours=" + String(hours)),
    )
  ).json<Inbox.StatsAnswer>();
}

/** `POST /messages` (any principal): a message to this Inbox's owner. */
async function messageInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.MessageBody,
): Promise<Inbox.MessageAnswer> {
  return (
    await callInbox(access, ref, "POST", "/messages", body)
  ).json<Inbox.MessageAnswer>();
}

/** `GET /messages/:messageId` (its sender, or the owner): when it was sent, and when it was read. */
async function messageStateInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  messageId: string,
): Promise<Inbox.MessageState> {
  return (
    await callInbox(access, ref, "GET", "/messages/" + seg(messageId))
  ).json<Inbox.MessageState>();
}

/** `POST /marks/:thing` (the owner): move a read marker, answering where it stood. */
async function markInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  thing: string,
  body: Inbox.MarkBody,
): Promise<Inbox.MarkAnswer> {
  return (
    await callInbox(access, ref, "POST", "/marks/" + seg(thing), body)
  ).json<Inbox.MarkAnswer>();
}

/** `PUT /retired` (auth `retire`): the agent is retired. Idempotent. */
async function retireInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.RetiredBody,
): Promise<void> {
  await callInbox(access, ref, "PUT", "/retired", body);
}

/**
 * `POST /held` (repo `forward`), at a sender's own Inbox: one more send while its other acts are
 * refused, or HttpError 429 `held-rate` with when the next may go.
 */
async function heldInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  await callInbox(access, ref, "POST", "/held", {});
}

/** `POST /forwarded/deliveries` (repo `forward`): from a retired agent's Inbox. Idempotent by event. */
async function forwardInboxDeliveries(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.ForwardedDeliveries,
): Promise<void> {
  await callInbox(access, ref, "POST", "/forwarded/deliveries", body);
}

/** `POST /forwarded/message` (repo `forward`): 404 when the sender may not message this account. */
async function forwardInboxMessage(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.ForwardedMessage,
): Promise<Inbox.MessageAnswer> {
  return (
    await callInbox(access, ref, "POST", "/forwarded/message", body)
  ).json<Inbox.MessageAnswer>();
}

export {
  retireInbox as retired,
  forwardInboxDeliveries as forwardDeliveries,
  forwardInboxMessage as forwardMessage,
  heldInbox as held,
  takeInboxDeliveries as take,
  waitingInboxDeliveries as waiting,
  waitForInboxDelivery as waitForDelivery,
  markInbox as mark,
  messageInbox as message,
  messageStateInbox as messageState,
  ackInboxDelivery as ack,
  countInboxUnread as count,
  createInbox as create,
  deleteInbox as delete,
  deleteInboxDevice as deleteDevice,
  deleteInboxMute as deleteMute,
  deliverToInbox as deliver,
  feedInboxDecisions as feed,
  getInbox as get,
  getInboxMute as getMute,
  getInboxThread as thread,
  inboxAsleep as asleep,
  inboxLetIn as letIn,
  inboxStats as stats,
  inboxViewing as viewing,
  listInboxDecisionRepos as decisionRepos,
  listInboxDecisions as decisions,
  listInboxDevices as devices,
  listInboxMutes as mutes,
  listInboxOpenWork as openWork,
  listInboxThreads as threads,
  listInboxSubscriptions as subscriptions,
  listInboxWatches as watches,
  markInboxRead as markRead,
  markInboxSubjectsRead as markSubjectsRead,
  markInboxThreadDone as markThreadDone,
  markInboxThreadRead as markThreadRead,
  patchInboxDevice as patchDevice,
  putInboxDevice as putDevice,
  putInboxMute as putMute,
  replicateToInbox as replicate,
  searchInboxInvolved as involved,
  testInboxDevice as testDevice,
};

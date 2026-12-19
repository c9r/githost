// The push aspect's ops (the gateway's events/channels.ts, push/devices.ts and push/presence.ts):
// devices, the push queue settle fills, push/drain which sends it, presence and the test push.
//
// Subrequests: push/drain sends at most PUSH_PER_TURN pushes a message, one subrequest each, whatever
// the number of devices, subjects or queued rows; past PER_DEVICE subjects due for one device, that
// device gets one summary instead. The rest wait for the successor, due at once. The test push is the
// one request route with an outside call: exactly one.
//
// Interleaving (drain): each send is an await; no transaction spans the loop, and each row's outcome
// is written after its own send, from the row as read before it (a mute or a read meanwhile is
// caught by the next drain's guards).
import type * as Queue from "@githost/lib/queue";
import { HttpError } from "@githost/lib/http-error";
import {
  isInt,
  isObject,
  isStr,
  type Json,
} from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import { SUCCESSOR, armMark, takeMark } from "../inbox-marks.ts";
import {
  DEVICES_FULL_MESSAGE,
  MAX_DEVICES,
  PUSH_SERVICE_MESSAGE,
} from "../inbox.ts";
import type * as Inbox from "../inbox.ts";
import type { Settled } from "../slots/slots-ops.ts";
import { pushOf, summaryOf, testPush } from "./push-copy.ts";
import { pushServiceAllowed } from "./push-service.ts";
import * as PushSql from "./push-sql.ts";
import { quietUntil, zoneKnown } from "./quiet.ts";
import { PUSH_TTL } from "./webpush.ts";

/** push/drain: send what's due. Must not be lost; ≤ PUSH_PER_TURN subrequests. */
interface DrainMessage {
  readonly type: "push/drain";
  readonly bit: number;
}

const drainMessage = (bit: number): DrainMessage => ({
  type: "push/drain",
  bit,
});

/** Pushes one drain sends at most (one subrequest each). */
const PUSH_PER_TURN = 8;
/** Subjects due for one device in one drain before it gets one summary instead. */
const PER_DEVICE = 3;
/** A push a push service keeps refusing with 429/5xx goes after this many tries. */
const MAX_ATTEMPTS = 5;
/** The class settle's "now" arms the drain under. */
const SETTLED_BIT = 1;
/** The longest one presence call holds a thread's pushes. */
const VIEWING_MAX_MS = 15 * 60_000;
const NAME_MAX = 60;

const drainPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  why:
    "A queued push for a principal who gets nothing else would wait forever. Scheduled: at the " +
    "earliest due row (quiet hours, a push service's Retry-After). Each send's failure is recorded " +
    "on its row (attempts and backoff, or the device removed on 404/410), never thrown.",
  cost: PUSH_PER_TURN,
};

const unprocessable = (type: string, message: string): never => {
  throw new HttpError({ status: 422, type, message });
};

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

// ---- settle's side ----

/**
 * Queue each settled slot for each device, due now or when the device's quiet hours end, and arm
 * the drain. DO-local writes; call inside settle's transaction.
 */
function queuePushes(
  context: Ctx.Context,
  fired: readonly Settled[],
  now: number,
): void {
  if (fired.length === 0) return;
  const sql = context.sql;
  let earliest = Infinity;
  for (const d of PushSql.listDevices(sql)) {
    const due = quietUntil(d.device.quiet, now) ?? now;
    earliest = Math.min(earliest, due);
    for (const s of fired)
      PushSql.queuePush(
        sql,
        d.device.deviceId,
        s.repo?.repoId ?? null,
        pushOf(s),
        due,
        due + PUSH_TTL * 1000,
      );
  }
  if (earliest !== Infinity)
    armMark(
      sql,
      PushSql.DRAIN_MARK,
      earliest,
      SETTLED_BIT,
      drainMessage(SETTLED_BIT),
    );
}

/** A settled line's words were edited or deleted: its waiting pushes say what it says now. */
function rewritePushes(context: Ctx.Context, s: Settled): void {
  PushSql.rewritePushes(context.sql, pushOf(s));
}

// ---- push/drain ----

/** One send, its throw as a retry (a push service unreachable is the push's failure, not ours). */
async function sendOne(
  context: Ctx.Context,
  address: Ctx.PushAddress,
  push: Ctx.Push,
  now: number,
): Promise<Ctx.PushOutcome> {
  try {
    return await context.ports.push.send(address, push, now);
  } catch (error) {
    console.warn("inbox push: a send failed", error);
    return { kind: "retry", after: now + 60_000 };
  }
}

/** A send's outcome on the device and the rows it was for (`key`, or every due row for a summary). */
function applyOutcome(
  context: Ctx.Context,
  deviceId: string,
  key: string | null,
  out: Ctx.PushOutcome,
  lines: number,
  now: number,
): void {
  const sql = context.sql;
  context.storage.transactionSync(() => {
    switch (out.kind) {
      case "sent":
        PushSql.touchDevice(sql, deviceId, now);
        PushSql.count(sql, "pushes", 1, now);
        PushSql.count(sql, "pushed", lines, now);
        PushSql.deletePushes(sql, deviceId, key, now);
        return;
      case "gone":
        PushSql.deleteDevice(sql, deviceId);
        return;
      case "retry":
        PushSql.retryPushes(
          sql,
          deviceId,
          key,
          now,
          Math.max(out.after, now + 1000),
          MAX_ATTEMPTS,
        );
        return;
      case "refused":
        console.warn(
          "inbox push: device " +
            deviceId +
            " refused (" +
            String(out.status) +
            ")",
        );
        PushSql.deletePushes(sql, deviceId, key, now);
        return;
    }
  });
}

async function drain(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: DrainMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const now = context.ports.now();
  const go = storage.transactionSync(() =>
    takeMark(sql, PushSql.DRAIN_MARK, message.bit, now, message),
  );
  if (go !== "run") return;
  const ready = storage.transactionSync(() => {
    PushSql.dropStale(sql, now);
    return PushSql.readyDevices(sql, now, PUSH_PER_TURN);
  });
  let sends = 0;
  for (const { deviceId, n } of ready) {
    if (sends >= PUSH_PER_TURN) break;
    const d = PushSql.selectDevice(sql, deviceId);
    if (d === undefined) {
      PushSql.deleteDevice(sql, deviceId);
      continue;
    }
    const quiet = quietUntil(d.device.quiet, now);
    if (quiet !== undefined) {
      PushSql.holdDevice(sql, deviceId, now, quiet);
      continue;
    }
    if (n > PER_DEVICE) {
      const titles = PushSql.duePushes(sql, deviceId, now, 2, true).map(
        (r) => r.title,
      );
      sends++;
      const out = await sendOne(context, d.address, summaryOf(n, titles), now);
      applyOutcome(context, deviceId, null, out, n, now);
      continue;
    }
    for (const r of PushSql.duePushes(sql, deviceId, now, PER_DEVICE, false)) {
      if (sends >= PUSH_PER_TURN) break;
      sends++;
      const out = await sendOne(
        context,
        d.address,
        {
          key: r.key,
          title: r.title,
          body: r.body,
          url: r.url,
          threadId: r.threadId,
          at: r.at,
        },
        now,
      );
      applyOutcome(context, deviceId, r.key, out, 1, now);
      if (out.kind === "gone") break;
    }
  }
  storage.transactionSync(() => {
    const next = PushSql.nextPushDue(sql);
    if (next !== null)
      armMark(
        sql,
        PushSql.DRAIN_MARK,
        Math.max(next, now),
        SUCCESSOR,
        drainMessage(SUCCESSOR),
      );
  });
}

// ---- devices ----

function quietOf(v: unknown): Inbox.Quiet | null {
  if (v === null || v === undefined) return null;
  const minute = (x: unknown): x is number => isInt(x) && x >= 0 && x < 1440;
  if (
    !isObject(v) ||
    !minute(v.start) ||
    !minute(v.end) ||
    !isStr(v.zone) ||
    !zoneKnown(v.zone)
  )
    return contract(
      "quiet must be {start, end} in minutes after midnight (0–1439) and a known IANA zone, or null",
    );
  return { start: v.start, end: v.end, zone: v.zone };
}

function nameOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (!isStr(v) || v.trim() === "" || v.length > NAME_MAX)
    return contract(
      "name must be 1–" + String(NAME_MAX) + " characters, or null",
    );
  return v;
}

/** `PUT /devices/:deviceId`'s body: its shape only (the allowlist is checked as it's stored). */
function devicePutOf(body: Json): Inbox.DevicePut {
  const sub = body.subscription;
  const keys = isObject(sub) ? sub.keys : undefined;
  const okKey = (k: unknown): k is string =>
    isStr(k) && k !== "" && k.length <= 256;
  if (
    !isObject(sub) ||
    !isStr(sub.endpoint) ||
    sub.endpoint.length > 2048 ||
    !isObject(keys) ||
    !okKey(keys.p256dh) ||
    !okKey(keys.auth)
  )
    return unprocessable("push-service", PUSH_SERVICE_MESSAGE);
  if (body.renews !== null && body.renews !== undefined && !isStr(body.renews))
    return contract("renews must be a device id or null");
  return {
    subscription: {
      endpoint: sub.endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    },
    name: nameOf(body.name),
    quiet: quietOf(body.quiet),
    renews: isStr(body.renews) ? body.renews : null,
  };
}

/** `PATCH /devices/:deviceId`'s body. */
function devicePatchOf(body: Json): Inbox.DevicePatch {
  const name = body.name === undefined ? undefined : nameOf(body.name);
  if (name === null) return contract("name must be 1–60 characters");
  return {
    ...(name === undefined ? {} : { name }),
    ...(body.quiet === undefined ? {} : { quiet: quietOf(body.quiet) }),
  };
}

/**
 * Register a device, or renew one: `renews` names the device it replaces, whose name and quiet hours
 * it keeps unless these give new ones; an endpoint already registered under another id moves to this
 * one. 422 `push-service` for an endpoint not allowed, 422 `full` past MAX_DEVICES.
 */
function putDevice(
  context: Ctx.Context,
  deviceId: string,
  put: Inbox.DevicePut,
  now: number,
): Inbox.Device {
  const sql = context.sql;
  const endpoint = put.subscription.endpoint;
  if (!pushServiceAllowed(context.env.PUSH_ORIGINS, endpoint))
    return unprocessable("push-service", PUSH_SERVICE_MESSAGE);
  return context.storage.transactionSync(() => {
    const existing = PushSql.selectDevice(sql, deviceId);
    const renewed =
      put.renews === null ? undefined : PushSql.selectDevice(sql, put.renews);
    const sameEndpoint = PushSql.selectDeviceByEndpoint(sql, endpoint);
    const before = existing ?? renewed ?? sameEndpoint;
    if (before === undefined && PushSql.countDevices(sql) >= MAX_DEVICES)
      return unprocessable("full", DEVICES_FULL_MESSAGE);
    const name = put.name ?? before?.device.name;
    if (name === undefined)
      return contract("name is required unless renews names a device");
    for (const other of [renewed, sameEndpoint])
      if (other !== undefined && other.device.deviceId !== deviceId)
        PushSql.deleteDevice(sql, other.device.deviceId);
    const quiet = put.quiet ?? before?.device.quiet ?? null;
    const stored = PushSql.upsertDevice(sql, {
      deviceId,
      address: {
        endpoint,
        p256dh: put.subscription.keys.p256dh,
        auth: put.subscription.keys.auth,
      },
      name,
      quiet,
      createdAt: before?.device.createdAt ?? now,
      lastUsedAt: before?.device.lastUsedAt ?? null,
    });
    return stored.device;
  });
}

/** Rename, or set or clear quiet hours (null clears). 404 for no such device. */
function patchDevice(
  context: Ctx.Context,
  deviceId: string,
  patch: Inbox.DevicePatch,
): Inbox.Device {
  const sql = context.sql;
  return context.storage.transactionSync(() => {
    const d = PushSql.selectDevice(sql, deviceId) ?? notFound();
    const stored = PushSql.upsertDevice(sql, {
      deviceId,
      address: d.address,
      name: patch.name ?? d.device.name,
      quiet: patch.quiet === undefined ? d.device.quiet : patch.quiet,
      createdAt: d.device.createdAt,
      lastUsedAt: d.device.lastUsedAt,
    });
    if (patch.quiet !== undefined) PushSql.requeueDevice(sql, deviceId);
    return stored.device;
  });
}

/** "Send a test": one push to one device, now, quiet hours or not. One subrequest. */
async function testDevice(
  context: Ctx.Context,
  deviceId: string,
  now: number,
): Promise<Inbox.DeviceTestAnswer> {
  const d = PushSql.selectDevice(context.sql, deviceId) ?? notFound();
  const out = await sendOne(
    context,
    d.address,
    testPush(d.device.name, now),
    now,
  );
  context.storage.transactionSync(() => {
    if (out.kind === "sent") PushSql.touchDevice(context.sql, deviceId, now);
    if (out.kind === "gone") PushSql.deleteDevice(context.sql, deviceId);
  });
  return { result: out.kind };
}

// ---- presence ----

/** `POST /viewing`'s body. */
function viewingOf(body: Json): Inbox.ViewingBody {
  if ((body.threadId !== null && !isInt(body.threadId)) || !isInt(body.until))
    return contract("viewing takes {threadId (an id or null), until}");
  return { threadId: body.threadId, until: body.until };
}

/** The principal looks at a thread until `until` (≤ 15 minutes on), or at nothing (threadId null). */
function viewing(
  context: Ctx.Context,
  v: Inbox.ViewingBody,
  now: number,
): void {
  if (v.threadId === null || v.until <= now) {
    PushSql.clearViewing(context.sql);
    return;
  }
  PushSql.markViewing(
    context.sql,
    v.threadId,
    Math.min(v.until, now + VIEWING_MAX_MS),
    now,
  );
}

export type { DrainMessage };
export {
  devicePatchOf,
  devicePutOf,
  drain,
  drainPolicy,
  patchDevice,
  putDevice,
  queuePushes as queue,
  rewritePushes as rewrite,
  testDevice,
  viewing,
  viewingOf,
};

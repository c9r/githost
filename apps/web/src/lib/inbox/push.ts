// Push devices and read marks over the viewer's Inbox, for the settings and home pages: @githost/rest's
// push (the same functions api's /v3/user/push and /v3/user/marks routes answer with), with repo's
// and rest's HttpError as the pages read errors (ApiError). Each is one Inbox call, but pushInfo,
// which is none.

import type * as Inbox from "@githost/repo/inbox";
import { HttpError } from "@githost/lib/http-error";
import * as Push from "@githost/rest/push";
import { ApiError } from "../api-error.ts";

export { NAME_MAX, deviceIdOf } from "@githost/rest/push";
export type { PushDevice, PushInfo, QuietHours } from "@githost/rest/push";

export interface PushDeps {
  /** The viewer's Inbox, and the seal for it. */
  access: Inbox.DomainAccess;
  ref: Inbox.Ref;
  /** The VAPID public key browsers subscribe with; unset when this instance doesn't push. */
  vapidPublicKey: string | undefined;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** repo's and rest's HttpError as the pages read errors; a grant refusal stays itself, for withGrant (grant.ts). */
async function inbox<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (
      e instanceof HttpError &&
      (e.type === "grant-stale" || e.type === "grant-pending")
    )
      throw e;
    if (e instanceof Error && "status" in e && typeof e.status === "number")
      throw new ApiError(e.status, e.message);
    throw e;
  }
}

export function pushReads(d: PushDeps) {
  const a: Push.PushAccess = { access: d.access, ref: d.ref };
  return {
    /** Whether this instance pushes, and the key a browser subscribes with. No call. */
    pushInfo: (): Promise<Push.PushInfo> =>
      Promise.resolve(Push.pushInfo(d.vapidPublicKey)),

    pushDevices: (): Promise<Push.PushDevice[]> =>
      inbox(() => Push.listDevices(a)),

    /** Subscribe this browser, or update it: the same endpoint is the same device. */
    addPushDevice: (b: Push.DeviceBody): Promise<Push.PushDevice> =>
      inbox(() => Push.addDevice(a, d.vapidPublicKey, b)),

    updatePushDevice: (
      id: string,
      b: Push.DevicePatchBody,
    ): Promise<Push.PushDevice> => inbox(() => Push.updateDevice(a, id, b)),

    removePushDevice: (id: string): Promise<void> =>
      inbox(() => Push.removeDevice(a, id)),

    testPushDevice: (
      id: string,
    ): Promise<{ readonly result: "sent" | "gone" | "retry" | "refused" }> =>
      inbox(() => Push.testDevice(a, id)),

    /**
     * A read marker: moves the viewer's marker for `thing` to `at` (never back; 0 only reads) and
     * answers where it stood before, as an ISO time, or null if never set.
     */
    mark: async (thing: string, at: number): Promise<string | null> => {
      const previous = await inbox(() => Push.mark(a, thing, at));
      return previous !== null ? iso(previous) : null;
    },
  };
}

export type PushReads = ReturnType<typeof pushReads>;

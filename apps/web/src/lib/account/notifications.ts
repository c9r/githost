// Settings › Notifications over the viewer's Inbox with the viewer's seal: push devices (in the
// shapes lib/inbox/push.ts gives them, the page's since the gateway), mutes, and how many paths
// the viewer watches. Each call carries the seal withSeal holds, so a stale grant re-makes it.
//
// Bounds, in subrequests: notificationSettings 4 (the Inbox's devices, mutes and first page of
// watches, the directory's repositories for the mutes); each device action 1, a test 2 (the Inbox
// and the push service, counted as the Inbox's own); unmute 1.

import { reposByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import { atLeast, exactly, type Tally } from "../paging";
import {
  pushReads,
  type PushDevice,
  type PushInfo,
  type PushReads,
} from "../inbox/push";
import type { Services } from "../services/request";

/** Mutes listed, the Inbox's page; past it the count says "at least". */
export const MUTES_LISTED = 100;

/** Something muted, as the page shows it. */
export interface MyMute {
  readonly kind: InboxClient.MuteKind;
  /** The Inbox's key: a repository's id, a thread's id or a subject key. Unmute names it. */
  readonly key: string;
  /** For a thread or subject, its subject key (`<repoId>|<Type>|<id>`); a repository's id. */
  readonly target: string;
  /** What's muted in words: a subject's title, a repository's full name. */
  readonly label: string;
  /** Its repository's `owner/name`; null for an account notice, or a repository since deleted. */
  readonly repo: string | null;
  readonly createdAt: number;
}

export interface NotificationSettings {
  readonly info: PushInfo;
  readonly devices: readonly PushDevice[];
  readonly mutes: readonly MyMute[];
  readonly muteCount: Tally;
  readonly watches: Tally;
}

/** The viewer's Inbox: 401 for a stranger, before any call. */
function viewerInbox(s: Services): { accountId: number } {
  if (s.viewerId === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { accountId: s.viewerId };
}

const inboxAccess = async (s: Services, on: string | null) => ({
  InboxDomain: (await s.env()).InboxDomain,
  token: on ?? undefined,
});

/** `f` over the viewer's push devices, with the seal; `what` is the subrequest it makes. */
export function push<T>(
  s: Services,
  what: string,
  f: (p: PushReads) => Promise<T>,
): Promise<T> {
  const ref = viewerInbox(s);
  return s.withSeal(async (on) => {
    s.budget.spend(what);
    return f(
      pushReads({
        access: await inboxAccess(s, on),
        ref,
        vapidPublicKey: (await s.env()).VAPID_PUBLIC_KEY,
      }),
    );
  });
}

/** Everything the page reads: devices, mutes (named), and the watch count. */
export async function notificationSettings(
  s: Services,
): Promise<NotificationSettings> {
  const ref = viewerInbox(s);
  const [info, devices, m, w] = await s.withSeal(async (on) => {
    const access = await inboxAccess(s, on);
    const p = pushReads({
      access,
      ref,
      vapidPublicKey: (await s.env()).VAPID_PUBLIC_KEY,
    });
    s.budget.spend("inbox devices");
    s.budget.spend("inbox mutes");
    s.budget.spend("inbox watches");
    return Promise.all([
      // pushInfo makes no call: it answers from the VAPID key above.
      p.pushInfo(),
      p.pushDevices(),
      InboxClient.mutes(access, ref, { cursor: null, limit: MUTES_LISTED }),
      // One page tells the count: exact when it's the last.
      InboxClient.watches(access, ref, { cursor: null, limit: 100 }),
    ]);
  });
  s.budget.spend("directory repos by id");
  const repos = await reposByIds(
    await s.directory(),
    m.mutes.flatMap((x) => (x.repoId === null ? [] : [x.repoId])),
  );
  const nameOf = (id: number | null): string | null => {
    if (id === null) return null;
    const r = repos.get(id);
    return r === undefined ? null : `${r.owner}/${r.name}`;
  };
  return {
    info,
    devices,
    mutes: m.mutes.map((x) => ({
      kind: x.kind,
      key: x.key,
      target: x.target,
      label: x.label,
      repo: nameOf(x.repoId),
      createdAt: x.createdAt,
    })),
    muteCount:
      m.next === null ? exactly(m.mutes.length) : atLeast(m.mutes.length),
    watches:
      w.next === null ? exactly(w.watches.length) : atLeast(w.watches.length),
  };
}

/** Unmutes `kind`/`key`. */
export async function unmute(
  s: Services,
  kind: InboxClient.MuteKind,
  key: string,
): Promise<void> {
  const ref = viewerInbox(s);
  await s.withSeal(async (on) => {
    s.budget.spend("inbox unmute");
    return InboxClient.deleteMute(await inboxAccess(s, on), ref, kind, key);
  });
}

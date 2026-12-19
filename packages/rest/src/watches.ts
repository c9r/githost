// Mutes, repository subscriptions and watches (docs/api/v3.md, docs/api/push.md "Mutes",
// docs/api/record.md "Watches"), ported from the gateway's api/v3-mutes.ts and api/v3-watches.ts.
// A repository's subscription is GitHub's: watching it, kept in its Repo object with a copy in the
// caller's Inbox (GET /user/subscriptions), or ignoring it, which is the Inbox's mute. The caller's mutes and watches are their Inbox's lists, with repository names from one directory
// read. An anonymous caller has none: 401, before any call. A watch itself lives in its
// repository's Repo object (docs/api/record.md "Watches"): the per-repository routes call it there,
// and the caller's Inbox keeps a copy for GET /user/watches.

import {
  muteShape,
  repoSubscriptionShape,
  thingShape,
  watchShape,
} from "@githost/github-shapes/notifications";
import { repoNamedShape } from "@githost/github-shapes/repos";
import { simpleUser } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import {
  deleteMute as inboxDeleteMute,
  getMute as inboxGetMute,
  mutes as inboxMutes,
  putMute,
  subscriptions as inboxSubscriptions,
  watches as inboxWatches,
  type MuteKind,
  type Watch as InboxWatch,
} from "@githost/repo/inbox";
import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import * as SubscriptionsClient from "@githost/repo/subscriptions-client";
import type * as Watches from "@githost/repo/watches";
import * as WatchesClient from "@githost/repo/watches-client";
import type { Deps } from "./deps.ts";
import {
  cloneUrl,
  namesOf,
  notFound,
  readableRepo,
  signedIn,
} from "./names.ts";
import {
  MAX_LIMIT,
  cursorOf,
  idKeyOf,
  keyOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getRepoSubscription: 3,
  setRepoSubscription: 4,
  deleteRepoSubscription: 4,
  listSubscribers: 3,
  listUserSubscriptions: 2,
  listMutes: 2,
  deleteMute: 1,
  listWatches: 2,
  repoWatches: 2,
  readRepoWatch: 2,
  putRepoWatch: 2,
  putRepoOnce: 2,
  deleteRepoWatch: 2,
} as const;

const MUTE_KINDS: readonly MuteKind[] = ["repo", "thread", "subject"];

/**
 * `GET /repos/:owner/:repo/subscription`: whether the caller watches a repository they read, or
 * ignores it (its mute); 404 when neither, as GitHub answers when there's no subscription.
 * Calls: directory repoByName, the Repo's GET /subscription, Inbox GET /mutes/repo/:id (3).
 */
export async function getRepoSubscription(
  deps: Deps,
  owner: string,
  name: string,
): Promise<ReturnType<typeof repoSubscriptionShape>> {
  const ref = { accountId: signedIn(deps).accountId };
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const watching = await SubscriptionsClient.readSubscription(
    deps.collab,
    d.id,
  );
  const mute = await inboxGetMute(deps.inbox, ref, "repo", String(d.id));
  if (mute === null && !watching.subscribed) throw notFound();
  return repoSubscriptionShape(
    deps.origin,
    d.owner + "/" + d.name,
    mute ?? undefined,
    watching.at,
  );
}

/**
 * `PUT /repos/:owner/:repo/subscription` `{subscribed, ignored}`: watch the repository the caller
 * reads, or ignore it (mute it, labeled with its full name; ignoring wins and stops watching), or,
 * with neither, do neither. The Inbox goes before the watch: it refuses a narrowed token, and a
 * refused call changes nothing. Calls: directory repoByName, the Repo's GET /, Inbox putMute or
 * deleteMute, the Repo's PUT or DELETE /subscription (4).
 */
export async function setRepoSubscription(
  deps: Deps,
  owner: string,
  name: string,
  want: { readonly subscribed: boolean; readonly ignored: boolean },
): Promise<ReturnType<typeof repoSubscriptionShape>> {
  const ref = { accountId: signedIn(deps).accountId };
  const d = await readableRepo(deps, owner, name);
  const fullName = d.owner + "/" + d.name;
  if (want.ignored) {
    const mute = await putMute(deps.inbox, ref, "repo", String(d.id), {
      label: fullName,
      until: null,
    });
    await SubscriptionsClient.unsubscribe(deps.collab, d.id);
    return repoSubscriptionShape(deps.origin, fullName, mute, null);
  }
  await inboxDeleteMute(deps.inbox, ref, "repo", String(d.id));
  if (!want.subscribed) {
    await SubscriptionsClient.unsubscribe(deps.collab, d.id);
    return repoSubscriptionShape(deps.origin, fullName, undefined, null);
  }
  const watching = await SubscriptionsClient.subscribe(deps.collab, d.id);
  return repoSubscriptionShape(deps.origin, fullName, undefined, watching.at);
}

/**
 * `DELETE /repos/:owner/:repo/subscription` (204): neither watch nor ignore a repository the caller
 * reads. Calls: as setRepoSubscription's (4).
 */
export async function deleteRepoSubscription(
  deps: Deps,
  owner: string,
  name: string,
): Promise<void> {
  await setRepoSubscription(deps, owner, name, {
    subscribed: false,
    ignored: false,
  });
}

/**
 * `GET /repos/:owner/:repo/subscribers`: who watches a repository the caller reads, by account id.
 * An account that has left the directory is left out.
 * Calls: directory repoByName, the Repo's GET /subscribers, directory names (3).
 */
export async function listSubscribers(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof simpleUser>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const page = await SubscriptionsClient.listSubscribers(deps.collab, d.id, {
    after,
    limit,
    skip,
  });
  const { accounts } = await namesOf(
    deps,
    [],
    page.subscribers.map((s) => s.accountId),
  );
  return {
    items: page.subscribers.flatMap((s) => {
      const a = accounts.get(s.accountId);
      return a === undefined ? [] : [simpleUser(deps.origin, a)];
    }),
    next: page.next === null ? null : cursorOf("id", page.next),
  };
}

/**
 * `GET /user/subscriptions`: the repositories the caller watches, by id. Neither the Inbox's copy
 * nor the directory carries visibility, so each is its names and links alone. One that has left the
 * directory is left out. Calls: Inbox subscriptions, then directory reposByIds (2).
 */
export async function listUserSubscriptions(
  deps: Deps,
  q: PageQuery,
): Promise<Page<ReturnType<typeof repoNamedShape>>> {
  const ref = { accountId: signedIn(deps).accountId };
  const { limit, skip } = spanOf(q);
  const answer = await inboxSubscriptions(deps.inbox, ref, {
    cursor: String(idKeyOf(q)),
    limit,
    skip,
  });
  const { repos } = await namesOf(
    deps,
    answer.subscriptions.map((s) => s.repoId),
    [],
  );
  return {
    items: answer.subscriptions.flatMap((s) => {
      const d = repos.get(s.repoId);
      return d === undefined ? [] : [shapedRepo(deps, d)];
    }),
    next: answer.next === null ? null : cursorOf("id", answer.next),
  };
}

/**
 * `GET /user/mutes` (ours): what the caller muted, newest first, a page at a time (100 unless
 * asked). A mute's repository is its full name, null when it has none or it has left the
 * directory. Calls: Inbox mutes, then directory reposByIds (2).
 */
export async function listMutes(
  deps: Deps,
  q: PageQuery,
): Promise<Page<ReturnType<typeof muteShape>>> {
  const ref = { accountId: signedIn(deps).accountId };
  const { limit, skip } = spanOf({ ...q, limit: q.limit ?? MAX_LIMIT });
  const cursor = keyOf(q, "mutes");
  const answer = await inboxMutes(deps.inbox, ref, {
    cursor: cursor ?? null,
    limit,
    skip,
  });
  const { repos } = await namesOf(
    deps,
    answer.mutes.flatMap((m) => (m.repoId === null ? [] : [m.repoId])),
    [],
  );
  return {
    items: answer.mutes.map((m) => {
      const d = m.repoId === null ? undefined : repos.get(m.repoId);
      return muteShape(m, d === undefined ? null : d.owner + "/" + d.name);
    }),
    next: answer.next === null ? null : cursorOf("mutes", answer.next),
  };
}

/**
 * `DELETE /user/mutes?kind=&target=` (ours; 204): unmute by a listed mute's kind and target.
 * 422 for a kind that isn't one (no call). Calls: Inbox deleteMute (1).
 */
export async function deleteMute(
  deps: Deps,
  kind: string,
  target: string,
): Promise<void> {
  const ref = { accountId: signedIn(deps).accountId };
  const k = MUTE_KINDS.find((x) => x === kind);
  if (k === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "kind must be thread, repo or subject",
    });
  await inboxDeleteMute(deps.inbox, ref, k, target);
}

/**
 * `GET /user/watches` (ours): the caller's watches everywhere, by id, with when each last rang.
 * A watch whose repository has left the directory is left out. Calls: Inbox watches, then
 * directory reposByIds (2).
 */
export async function listWatches(
  deps: Deps,
  q: PageQuery,
): Promise<
  Page<ReturnType<typeof watchShape<ReturnType<typeof repoNamedShape>>>>
> {
  const ref = { accountId: signedIn(deps).accountId };
  const { limit, skip } = spanOf(q);
  const cursor = keyOf(q, "watches");
  const answer = await inboxWatches(deps.inbox, ref, {
    cursor: cursor ?? null,
    limit,
    skip,
  });
  const { repos } = await namesOf(
    deps,
    answer.watches.map((w) => w.repoId),
    [],
  );
  return {
    items: answer.watches.flatMap((w) => {
      const d = repos.get(w.repoId);
      if (d === undefined) return [];
      // The Inbox's copy carries no visibility, nor does the directory: the repository's names only.
      const shaped = shapedRepo(deps, d);
      return [
        watchShape(deps.origin, w, { owner: d.owner, name: d.name, shaped }),
      ];
    }),
    next: answer.next === null ? null : cursorOf("watches", answer.next),
  };
}

/**
 * The Inbox's watches as GET /user/watches answers them, for MCP's `watches`: the directory batch
 * of their repositories' names (1); one whose repository has left the directory is left out.
 */
export async function shapeWatches(
  deps: Pick<Deps, "origin" | "directory">,
  watches: readonly InboxWatch[],
) {
  const { repos } = await namesOf(
    deps,
    watches.map((w) => w.repoId),
    [],
  );
  return watches.flatMap((w) => {
    const d = repos.get(w.repoId);
    if (d === undefined) return [];
    const shaped = shapedRepo(deps, d);
    return [
      watchShape(deps.origin, w, { owner: d.owner, name: d.name, shaped }),
    ];
  });
}

/** A repository's names, as a watch's answer shows it. */
function shapedRepo(deps: Pick<Deps, "origin">, d: DirectoryRepo) {
  return repoNamedShape(
    { repoId: d.id, name: d.name },
    {
      origin: deps.origin,
      owner: { id: d.ownerId, login: d.owner, type: d.ownerType },
      cloneUrl: cloneUrl(deps.origin, d.owner, d.name),
    },
  );
}

/**
 * A watch in its repository, as the per-repository routes answer it: when it last rang is the
 * Inbox's (GET /user/watches has it), so it's left out here rather than read.
 */
function repoWatchShape(deps: Deps, d: DirectoryRepo, w: Watches.Val) {
  const { last_rang_at: _rang, ...shaped } = watchShape(
    deps.origin,
    { ...w, lastRangAt: null },
    { owner: d.owner, name: d.name, shaped: shapedRepo(deps, d) },
  );
  return shaped;
}

/** The repository by name, for a signed-in caller; the Repo object decides whether they may read it. */
async function watchedRepo(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  signedIn(deps);
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/**
 * `GET /repos/:owner/:repo/watches` (ours): the caller's watches in this repository, by id.
 * Calls: directory repoByName, the Repo's GET /watches (2).
 */
export async function repoWatches(
  deps: Deps,
  owner: string,
  name: string,
): Promise<ReturnType<typeof repoWatchShape>[]> {
  const d = await watchedRepo(deps, owner, name);
  const page = await WatchesClient.listWatches(deps.collab, d.id);
  return page.watches.map((w) => repoWatchShape(deps, d, w));
}

/**
 * `GET /repos/:owner/:repo/watches/:id` (ours): one of the caller's watches; 404 when there's none.
 * Calls: directory repoByName, the Repo's GET /watches/:id (2).
 */
export async function readRepoWatch(
  deps: Deps,
  owner: string,
  name: string,
  watchId: string,
): Promise<ReturnType<typeof repoWatchShape>> {
  const d = await watchedRepo(deps, owner, name);
  return repoWatchShape(
    deps,
    d,
    await WatchesClient.readWatch(deps.collab, d.id, watchId),
  );
}

/**
 * `PUT /repos/:owner/:repo/watches/:id` (ours) `{paths, ref?}`: make or replace the caller's watch
 * (≤10 globs; `ref` a branch or full ref, null or absent the default branch). The Repo judges the
 * globs (422) and keeps a replaced watch as a version; `created` says which it was, for a 201.
 * Calls: directory repoByName, the Repo's PUT /watches/:id (2).
 */
export async function putRepoWatch(
  deps: Deps,
  owner: string,
  name: string,
  watchId: string,
  def: { readonly ref: string | null; readonly paths: readonly string[] },
): Promise<{
  readonly watch: ReturnType<typeof repoWatchShape>;
  readonly created: boolean;
}> {
  const d = await watchedRepo(deps, owner, name);
  const put = await WatchesClient.putWatch(deps.collab, d.id, watchId, def);
  return { watch: repoWatchShape(deps, d, put.watch), created: put.created };
}

/**
 * `PUT /repos/:owner/:repo/watches/:id` (ours) `{run | commit | issue | pull_request, why}`: told
 * once when that thing is done. The watch with `waits_for`, or, when it's done already, `done` in
 * words, and no watch is kept.
 * Calls: directory repoByName, the Repo's PUT /watches/:id/once (2).
 */
export async function putRepoOnce(
  deps: Deps,
  owner: string,
  name: string,
  watchId: string,
  ask: { readonly thing: Watches.Thing; readonly why: string },
): Promise<
  | (ReturnType<typeof repoWatchShape> & { readonly waits_for: string })
  | (ReturnType<typeof thingShape> & {
      readonly id: string;
      readonly why: string;
      readonly done: string;
    })
> {
  const d = await watchedRepo(deps, owner, name);
  const put = await WatchesClient.putOnce(deps.collab, d.id, watchId, ask);
  return "done" in put
    ? {
        ...thingShape(ask.thing),
        id: watchId,
        why: ask.why,
        done: put.done.what,
      }
    : { ...repoWatchShape(deps, d, put.watch), waits_for: put.waitsFor };
}

/**
 * `DELETE /repos/:owner/:repo/watches/:id` (ours; 204): remove the caller's watch, kept as a
 * version it can be restored from; 404 when there's none.
 * Calls: directory repoByName, the Repo's DELETE /watches/:id (2).
 */
export async function deleteRepoWatch(
  deps: Deps,
  owner: string,
  name: string,
  watchId: string,
): Promise<void> {
  const d = await watchedRepo(deps, owner, name);
  await WatchesClient.deleteWatch(deps.collab, d.id, watchId);
}

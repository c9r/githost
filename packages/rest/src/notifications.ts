// Notifications (docs/api/v3.md): GitHub's `/notifications`, `/notifications/threads/:id`, its
// subscription, and `/repos/:owner/:repo/notifications`, ported from the gateway's
// events/notifications.ts and api/v3-mutes.ts. Each is the caller's own Inbox (repo's Inbox
// Domain), which answers ids; a page's repositories and people resolve in one directory batch.
// An anonymous caller has no Inbox: 401, before any call.

import {
  deliveryShape,
  threadShape,
  threadSubscriptionShape,
} from "@githost/github-shapes/notifications";
import { repoMinimalShape } from "@githost/github-shapes/repos";
import { HttpError } from "@githost/lib/http-error";
import {
  answeringToQuery,
  isAgentId,
  repoByName,
} from "@githost/directory/read";
import { primary } from "@githost/directory/d1";
import {
  ack,
  count,
  deleteMute,
  getMute,
  markRead,
  markSubjectsRead,
  take,
  waitForDelivery,
  type CountAnswer,
  type TakeAnswer,
  markThreadDone as inboxMarkThreadDone,
  markThreadRead as inboxMarkThreadRead,
  putMute,
  thread as inboxThread,
  threads as inboxThreads,
  type Ref as InboxRef,
  type Thread,
  type ThreadPlace,
  isReason,
  type Reason,
} from "@githost/repo/inbox";
import { invalid } from "./body.ts";
import type { Deps } from "./deps.ts";
import {
  cloneUrl,
  namesOf,
  notFound,
  readableRepo,
  signedIn,
  type Names,
} from "./names.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listNotifications: 2,
  listNotices: 2,
  listInboxThreads: 2,
  repoNotifications: 4,
  getThread: 2,
  markThreadRead: 1,
  markThreadDone: 1,
  markAllRead: 1,
  markRepoRead: 3,
  getThreadSubscription: 2,
  setThreadSubscription: 2,
  deleteThreadSubscription: 2,
  countNotifications: 1,
  takeDelivery: 3,
  ackDelivery: 1,
  readSubject: 2,
};

/** GitHub's default page of notifications (the gateway's too), not the usual 30. */
export const NOTIFICATIONS_LIMIT = 50;

/** The Inbox's longest mute label. */
const LABEL_MAX = 300;

/** `?all=&participating=&since=&before=`, times in ms (api parses GitHub's ISO 8601). */
export interface NotificationsQuery extends PageQuery {
  /** Read threads too. */
  readonly all?: boolean | undefined;
  /** Only threads the caller takes part in. */
  readonly participating?: boolean | undefined;
  /** Only threads there for this reason (ours); one the inbox doesn't have is 422. */
  readonly reason?: string | undefined;
  /** Only what's ready for the caller and their account's notices, messages aside (ours). */
  readonly ready?: boolean | undefined;
  /** Updated at or after. */
  readonly since?: number | undefined;
  /** Updated before. */
  readonly before?: number | undefined;
}

export type NotificationThread = ReturnType<
  typeof threadShape<ReturnType<typeof repoMinimalShape>>
>;

/** The caller's Inbox. */
const inboxOf = (deps: Deps): InboxRef => ({
  accountId: signedIn(deps).accountId,
});

/** `reason` as the inbox has it; 422 for one it doesn't, rather than an empty list. */
function reasonOf(asked: string | undefined): Reason | undefined {
  if (asked === undefined || asked === "") return undefined;
  if (isReason(asked)) return asked;
  throw invalid("reason isn't one a notification has: " + asked);
}

/** A thread id as a path names it; 404 for one that can't be (no call made). */
function threadIdOf(id: number): number {
  if (!Number.isSafeInteger(id) || id <= 0) throw notFound();
  return id;
}

/** Every repository a thread names: its own, and another one a reference was written in. */
function reposOf(t: Thread): number[] {
  const ids = t.repo === null ? [] : [t.repo.repoId];
  for (const c of t.change?.items ?? [])
    if (
      c.kind === "referenced" &&
      c.from === "public" &&
      c.repoId !== undefined
    )
      ids.push(c.repoId);
  return ids;
}

/** Every account id a thread names: its actor, the actor's owner, a retired mention, the change's authors. */
function peopleOf(t: Thread): number[] {
  const ids: number[] = [...(t.change?.by ?? [])];
  // What was written names its own authors.
  for (const c of t.change?.items ?? []) if (c.kind === "wrote") ids.push(c.by);
  if (t.actor !== null) {
    ids.push(t.actor.accountId);
    if (t.actor.ownerId !== null) ids.push(t.actor.ownerId);
  }
  if (t.retiredMentionId !== null) ids.push(t.retiredMentionId);
  return ids;
}

/**
 * The reader, when a quote may name them: their login picks the passage that mentions them
 * (saidShape). Asked only then, so a page with nothing written reads no more names than before.
 */
const readerOf = (reader: number, threads: readonly Thread[]): number[] =>
  threads.some((t) =>
    (t.change?.items ?? []).some(
      (c) => c.kind === "wrote" && c.passages.length > 0,
    ),
  )
    ? [reader]
    : [];

/** A thread shaped with the names found; undefined when its repository is no longer in the directory. */
function shapeThread(
  deps: Pick<Deps, "origin">,
  t: Thread,
  names: Names,
  /** Whose notification it is, to quote the passage that mentions them. */
  reader: number,
): NotificationThread | undefined {
  let repository: ReturnType<typeof repoMinimalShape> | null = null;
  if (t.repo !== null) {
    const d = names.repos.get(t.repo.repoId);
    if (d === undefined) return undefined;
    repository = repoMinimalShape(
      { repoId: d.id, name: d.name, visibility: t.repo.visibility },
      {
        origin: deps.origin,
        owner: { id: d.ownerId, login: d.owner, type: d.ownerType },
        cloneUrl: cloneUrl(deps.origin, d.owner, d.name),
      },
    );
  }
  return threadShape(t, {
    origin: deps.origin,
    repository,
    fullName: repository === null ? null : repository.full_name,
    people: (id) => names.accounts.get(id),
    reader: names.accounts.get(reader)?.login,
    repoName: (id) => {
      const d = names.repos.get(id);
      return d === undefined ? undefined : d.owner + "/" + d.name;
    },
    retired: (id) => names.retired.has(id),
  });
}

/**
 * The Inbox's threads as GET /notifications answers them, for MCP's `notifications`: the directory
 * batch of their names (1); a thread whose repository has left the directory is left out.
 */
export async function shapeThreads(
  deps: Pick<Deps, "origin" | "directory">,
  threads: readonly Thread[],
  reader: number,
): Promise<NotificationThread[]> {
  const names = await namesOf(deps, threads.flatMap(reposOf), [
    ...readerOf(reader, threads),
    ...threads.flatMap(peopleOf),
  ]);
  return threads.flatMap((t) => shapeThread(deps, t, names, reader) ?? []);
}

/**
 * A page of the Inbox's threads in `place`, shaped. Inbox threads, then the directory batch (2).
 */
async function threadPage(
  deps: Deps,
  q: NotificationsQuery,
  repoId: number | null,
  /** Not given with a repository: its threads are in one. */
  place: ThreadPlace | undefined,
): Promise<Page<NotificationThread>> {
  const ref = inboxOf(deps);
  const { limit, skip } = spanOf({
    ...q,
    limit: q.limit ?? NOTIFICATIONS_LIMIT,
  });
  const cursor = keyOf(q, "threads");
  const answer = await inboxThreads(deps.inbox, ref, {
    all: q.all === true,
    participating: q.participating === true,
    since: q.since ?? null,
    before: q.before ?? null,
    repoId,
    place,
    reason: reasonOf(q.reason),
    ready: q.ready === true ? true : undefined,
    cursor: cursor ?? null,
    limit,
    skip,
  });
  const names = await namesOf(deps, answer.threads.flatMap(reposOf), [
    ...readerOf(ref.accountId, answer.threads),
    ...answer.threads.flatMap(peopleOf),
  ]);
  return {
    // A thread whose repository has left the directory (a deletion in flight) is left out.
    items: answer.threads.flatMap(
      (t) => shapeThread(deps, t, names, ref.accountId) ?? [],
    ),
    next: answer.next === null ? null : cursorOf("threads", answer.next),
    ...(answer.withheld === undefined ? {} : { withheld: answer.withheld }),
  };
}

/**
 * `GET /notifications`: the caller's threads in repositories, as GitHub lists them, newest first;
 * unread only unless `all`. 401 for an anonymous caller. Calls: Inbox threads, then the directory
 * batch of the page's names (2).
 */
export async function listNotifications(
  deps: Deps,
  q: NotificationsQuery,
): Promise<Page<NotificationThread>> {
  return threadPage(deps, q, null, "repository");
}

/**
 * Every one of the caller's threads, in a repository or not, newest first; unread only unless
 * `all`: web's /notifications, which lists the repositories' threads beside the messages and
 * account notices (GitHub's list and /user/notices each hold one kind). Calls: Inbox threads, then
 * the directory batch (2).
 */
export async function listInboxThreads(
  deps: Deps,
  q: NotificationsQuery,
): Promise<Page<NotificationThread>> {
  return threadPage(deps, q, null, undefined);
}

/**
 * `GET /user/notices` (githost's own): the caller's threads with no repository, which GitHub's
 * list leaves out: account notices (a plan's warnings, billing) and messages, newest first; unread
 * only unless `all`. Each has `repository: null`, and a message its whole text. Calls: Inbox
 * threads, then the directory batch of their people (2).
 */
export async function listNotices(
  deps: Deps,
  q: NotificationsQuery,
): Promise<Page<NotificationThread>> {
  return threadPage(deps, q, null, "account");
}

/**
 * `GET /repos/:owner/:repo/notifications`: the caller's threads in one repository they read.
 * Calls: directory repoByName, the Repo's GET /, Inbox threads, the directory batch (4).
 */
export async function repoNotifications(
  deps: Deps,
  owner: string,
  name: string,
  q: NotificationsQuery,
): Promise<Page<NotificationThread>> {
  signedIn(deps);
  const d = await readableRepo(deps, owner, name);
  return threadPage(deps, q, d.id, undefined);
}

/**
 * `GET /notifications/threads/:id`. 404 for a thread the Inbox hasn't, or whose repository has
 * left the directory. Calls: Inbox thread, then the directory batch (2).
 */
export async function getThread(
  deps: Deps,
  threadId: number,
): Promise<NotificationThread> {
  const ref = inboxOf(deps);
  const t = await inboxThread(deps.inbox, ref, threadIdOf(threadId));
  const names = await namesOf(deps, reposOf(t), [
    ...readerOf(ref.accountId, [t]),
    ...peopleOf(t),
  ]);
  const shaped = shapeThread(deps, t, names, ref.accountId);
  if (shaped === undefined) throw notFound();
  return shaped;
}

/** `PATCH /notifications/threads/:id` (api answers 205). The Inbox's 404 passes. Calls: Inbox read (1). */
export async function markThreadRead(
  deps: Deps,
  threadId: number,
): Promise<void> {
  const ref = inboxOf(deps);
  await inboxMarkThreadRead(deps.inbox, ref, threadIdOf(threadId));
}

/**
 * `DELETE /notifications/threads/:id` (api answers 204): done. As the gateway, a thread already
 * gone is done too, so the Inbox's 404 is swallowed. Calls: Inbox done (1).
 */
export async function markThreadDone(
  deps: Deps,
  threadId: number,
): Promise<void> {
  const ref = inboxOf(deps);
  const id = threadIdOf(threadId);
  try {
    await inboxMarkThreadDone(deps.inbox, ref, id);
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 404) throw e;
  }
}

/** `PUT /notifications`'s body: read up to `lastReadAt` (ms), now when absent. */
export interface MarkReadBody {
  readonly lastReadAt?: number | undefined;
}

/** `PUT /notifications` (api answers 202, "Notifications marked as read."). Calls: Inbox read (1). */
export async function markAllRead(
  deps: Deps,
  body: MarkReadBody,
): Promise<void> {
  const ref = inboxOf(deps);
  await markRead(deps.inbox, ref, {
    lastReadAt: body.lastReadAt ?? Date.now(),
    repoId: null,
  });
}

/**
 * `PUT /repos/:owner/:repo/notifications` (202): one repository the caller reads. Calls: directory
 * repoByName, the Repo's GET /, Inbox read (3).
 */
export async function markRepoRead(
  deps: Deps,
  owner: string,
  name: string,
  body: MarkReadBody,
): Promise<void> {
  const ref = inboxOf(deps);
  const d = await readableRepo(deps, owner, name);
  await markRead(deps.inbox, ref, {
    lastReadAt: body.lastReadAt ?? Date.now(),
    repoId: d.id,
  });
}

/**
 * `GET /notifications/threads/:id/subscription`: muted (`ignored`) or not. 404 for a thread the
 * Inbox hasn't. Calls: Inbox thread and Inbox getMute, together (2).
 */
export async function getThreadSubscription(
  deps: Deps,
  threadId: number,
): Promise<ReturnType<typeof threadSubscriptionShape>> {
  const ref = inboxOf(deps);
  const id = threadIdOf(threadId);
  const [, mute] = await Promise.all([
    inboxThread(deps.inbox, ref, id),
    getMute(deps.inbox, ref, "thread", String(id)),
  ]);
  return threadSubscriptionShape(deps.origin, id, mute ?? undefined);
}

/**
 * `PUT /notifications/threads/:id/subscription` `{ignored}`: ignored mutes the thread (labeled
 * with its subject's title), not ignored unmutes it. 404 for a thread the Inbox hasn't.
 * Calls: Inbox thread, then Inbox putMute or deleteMute (2).
 */
export async function setThreadSubscription(
  deps: Deps,
  threadId: number,
  ignored: boolean,
): Promise<ReturnType<typeof threadSubscriptionShape>> {
  const ref = inboxOf(deps);
  const id = threadIdOf(threadId);
  const t = await inboxThread(deps.inbox, ref, id);
  if (!ignored) {
    await deleteMute(deps.inbox, ref, "thread", String(id));
    return threadSubscriptionShape(deps.origin, id, undefined);
  }
  const mute = await putMute(deps.inbox, ref, "thread", String(id), {
    label: t.subject.title.slice(0, LABEL_MAX),
    until: null,
  });
  return threadSubscriptionShape(deps.origin, id, mute);
}

/**
 * `DELETE /notifications/threads/:id/subscription` (204): unmutes it. 404 for a thread the Inbox
 * hasn't. Calls: Inbox thread, Inbox deleteMute (2).
 */
export async function deleteThreadSubscription(
  deps: Deps,
  threadId: number,
): Promise<void> {
  const ref = inboxOf(deps);
  const id = threadIdOf(threadId);
  await inboxThread(deps.inbox, ref, id);
  await deleteMute(deps.inbox, ref, "thread", String(id));
}

/** `GET /notifications/count` (ours): the caller's unread threads, for a shell's dot. Calls: Inbox count (1). */
export async function countNotifications(deps: Deps): Promise<CountAnswer> {
  return count(deps.inbox, inboxOf(deps));
}

/** What the agents' channel answers: one delivery of lines, or null when nothing's ready. */
export interface DeliveryAnswer {
  readonly delivery: ReturnType<typeof deliveryShape>;
  /** What the caller's token or grant keeps from it; absent when nothing is. */
  readonly withheld?: readonly string[];
  /**
   * A person's: what came for them from anyone but their own agents, counted and left on githost
   * (githost#287), with the delivery's id to acknowledge when no line came with it. Absent when none.
   */
  readonly elsewhere?: { readonly count: number; readonly id: string };
}

/** Everyone a thread's words could be from: its actor, and each author of what it quotes. */
function authorsOf(t: Thread): number[] {
  const ids: number[] = [...(t.change?.by ?? [])];
  for (const c of t.change?.items ?? []) if (c.kind === "wrote") ids.push(c.by);
  if (t.actor !== null) ids.push(t.actor.accountId);
  return ids;
}

/**
 * A person's delivery as their own session may have it (githost#287): only what their own agents
 * wrote or did, each sender read now on the primary, by the id stored with the thread and never a
 * name in its words. The rest is counted. Calls: the directory (1), or none when no line has an
 * agent's hand in it.
 */
async function ownAgentsOnly(
  deps: Pick<Deps, "directory">,
  taken: TakeAnswer,
  person: number,
): Promise<{ taken: TakeAnswer; others: number }> {
  const d = taken.delivery;
  if (d === null) return { taken, others: 0 };
  const senders = [...new Set(d.threads.flatMap(authorsOf))].filter(isAgentId);
  const own =
    senders.length === 0
      ? new Set<number>()
      : new Set(
          (await primary(deps.directory, [answeringToQuery(person, senders)]))[0].map(
            (r) => r.id,
          ),
        );
  // The person's own words beside their agents' are theirs too; anyone else's drop the line.
  own.add(person);
  const kept = d.threads.filter(
    (t) =>
      t.actor !== null && authorsOf(t).every((id) => own.has(id)),
  );
  return {
    taken: {
      ...taken,
      delivery: { ...d, threads: kept.map((t) => structureOnly(t, person)) },
    },
    others: d.threads.length - kept.length,
  };
}

/** What a change says without quoting anyone: kept on a person's line. */
const STRUCTURE: ReadonlySet<string> = new Set([
  "assigned",
  "review_requested",
  "comments",
  "mentioned",
  "wrote",
  "message",
  "edited",
  "state",
  "draft",
  "reviewed",
  "head",
  "range",
]);

/**
 * A kept line as a person's session may have it: their agents' words and its structure, nothing
 * else anyone wrote. A subject's title can be a stranger's (an issue they opened that the agent
 * commented on), so a line names its subject by number; a message's is its sender's own. A file's
 * path, and a watch's, and a page named by words, are kept only in a repository the person owns,
 * since anyone can name a file or a tag.
 * A reference's title, a goal and who put a merge down go, and with them the summary that could
 * quote them. The repository's `owner/name` stays: a name can't carry an instruction.
 */
function structureOnly(t: Thread, person: number): Thread {
  const items = t.change?.items ?? [];
  const plain = items.filter((c) => STRUCTURE.has(c.kind));
  const theirs = t.repo !== null && t.repo.tenantId === person;
  const path = theirs ? t.subject.path : undefined;
  const title =
    t.subject.type === "Message"
      ? t.subject.title
      : t.subject.number !== undefined
        ? "#" + String(t.subject.number)
        : (path ?? "");
  // A page named by anything but a number (a file, a tag) is named by words: off their own
  // repositories, the line points at their notifications instead.
  const url =
    theirs || t.subject.type === "Message" || t.subject.number !== undefined
      ? t.subject.url
      : "/notifications";
  return {
    ...t,
    subject: { ...t.subject, title, path, url },
    watch: t.watch === null || theirs ? t.watch : { ...t.watch, paths: [] },
    change:
      t.change === null
        ? null
        : {
            ...t.change,
            items: plain,
            text: plain.length === items.length ? t.change.text : "",
          },
  };
}

/**
 * The Inbox's take in the agents' shape, its names found: mcp's `take_delivery` answers it too,
 * from its own take. A person's holds only their own agents' lines (ownAgentsOnly). Calls: the
 * directory batch (1), and for a person the directory (1) first; none when nothing's ready.
 */
export async function namedDelivery(
  deps: Pick<Deps, "directory" | "origin">,
  taken: TakeAnswer,
  /** Whose delivery it is, to quote the passage that mentions them. */
  reader: number,
): Promise<DeliveryAnswer> {
  const person = !isAgentId(reader);
  const { taken: shown, others } = person
    ? await ownAgentsOnly(deps, taken, reader)
    : { taken, others: 0 };
  const threads = shown.delivery?.threads ?? [];
  const names = await namesOf(deps, threads.flatMap(reposOf), [
    ...readerOf(reader, threads),
    ...threads.flatMap(peopleOf),
  ]);
  return {
    delivery: deliveryShape(shown.delivery, {
      origin: deps.origin,
      repository: (id) => {
        const d = names.repos.get(id);
        return d === undefined ? undefined : d.owner + "/" + d.name;
      },
      people: (id) => names.accounts.get(id),
      reader: names.accounts.get(reader)?.login,
    }),
    ...(taken.withheld === undefined ? {} : { withheld: taken.withheld }),
    ...(others === 0 || taken.delivery === null
      ? {}
      : { elsewhere: { count: others, id: taken.delivery.deliveryId } }),
  };
}

/**
 * `GET /notifications?wait=` (ours, the agents' channel): what has settled for the caller and is
 * ready, as one delivery leased for two minutes until acknowledged; with nothing ready, what first
 * is within `waitS` seconds (0: at once), or null. Calls: Inbox take, or its channel to wait on,
 * then the directory batch (2).
 */
export async function takeDelivery(
  deps: Deps,
  waitS: number,
  turn = false,
): Promise<DeliveryAnswer> {
  const ref = inboxOf(deps);
  return namedDelivery(
    deps,
    await takeWithin(deps.inbox, ref, waitS, turn),
    ref.accountId,
  );
}

/** One Inbox call: a take (beside a `turn` that's starting, always), or with a wait its channel. mcp's `take_delivery` makes it too. */
export async function takeWithin(
  inbox: Deps["inbox"],
  ref: InboxRef,
  waitS: number,
  turn = false,
): Promise<TakeAnswer> {
  return waitS > 0 && !turn
    ? waitForDelivery(inbox, ref, waitS * 1000)
    : take(inbox, ref, turn);
}

/** The longest a take waits, in seconds. */
export const WAIT_MAX_S = 50;

/** A delivery's id as the Inbox makes them: 16 hex digits. */
const DELIVERY_ID = /^[0-9a-f]{16}$/;

/** `POST /notifications/deliveries/:id/ack` (ours): idempotent; 404 for an id that can't be one. Calls: Inbox ack (1). */
export async function ackDelivery(
  deps: Deps,
  deliveryId: string,
): Promise<void> {
  const ref = inboxOf(deps);
  if (!DELIVERY_ID.test(deliveryId)) throw notFound();
  await ack(deps.inbox, ref, deliveryId);
}

/** `POST /notifications/read`'s body: the subject the caller opened. */
export interface ReadSubjectBody {
  /** `owner/name`. */
  readonly repo: string;
  readonly type: "Issue" | "PullRequest" | "File";
  /** An issue's or pull request's number. */
  readonly number: number | null;
  /** An issue file's path. */
  readonly path: string | null;
}

/**
 * `POST /notifications/read` (ours): the caller opened a subject, so its thread is read and its
 * pending notification closes. A repository the directory hasn't is 404; nothing else is said of
 * the subject. Calls: directory repoByName, Inbox subjects read (2).
 */
export async function readSubject(
  deps: Deps,
  body: ReadSubjectBody,
): Promise<void> {
  const ref = inboxOf(deps);
  const slash = body.repo.indexOf("/");
  const d = await repoByName(
    deps.directory,
    body.repo.slice(0, slash),
    body.repo.slice(slash + 1),
  );
  if (d === undefined) throw notFound();
  await markSubjectsRead(deps.inbox, ref, {
    subjects: [
      {
        repoId: d.id,
        type: body.type,
        number: body.number,
        path: body.path,
      },
    ],
  });
}

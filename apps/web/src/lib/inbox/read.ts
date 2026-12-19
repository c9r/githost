// The viewer's Inbox as the notification pages read and act on it: @githost/rest's notifications
// (GitHub's thread shape, the one the pages render) over repo's Inbox, each call carrying the seal
// withSeal holds, so a stale grant re-makes it with the fresh one. The feed's read marker and a
// message's reply are the Inbox's own calls.
//
// Bounds, in subrequests: threads 2 (the Inbox's threads, the directory batch of their names), or 4
// for one repository's (the directory's name lookup and the Repo object's view first); thread 2;
// read, done and mark 1; mute 2; read all 1, or 3 for one repository's; reply 2 (the directory's
// name lookup, the Inbox's message); your replies to an agent 2 (the directory's name lookup, the
// agent's timeline at its home).

import { accountByLogin, agentsByLogins } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import * as Tenant from "@githost/repo/tenant";
import * as Notifications from "@githost/rest/notifications";
import {
  commitPath,
  issuePath,
  pullPath,
  releasePath,
  repoPath,
  runPath,
} from "../format";
import { FEED_MARK } from "../page";
import { people } from "../repo/collab";
import { readyFor, readyTier, isYours } from "../ready-list";
import { readReviews, repoNames } from "../reviews/read";
import { onTenant } from "../account/on-tenant";
import { filePathOf } from "./subject";
import { plain } from "../record";

export { filePathOf };
import type { Services } from "../services/request";

export type Thread = Notifications.NotificationThread;

/** The subject's number, from its URL (…/pulls/7, …/issues/7); null when it has none. */
export const numberOf = (t: Thread): string | null =>
  t.subject.url === null
    ? null
    : (/\/(?:pulls|issues)\/(\d+)$/.exec(t.subject.url)?.[1] ?? null);

/** The UI names acceptance repositories by their bare name (lib/format.ts); goes when web drops them (plat-fetch's acceptance-urls). */
const handleOf = (full: string): string =>
  full.startsWith("acceptance/") ? full.slice("acceptance/".length) : full;

/**
 * The page of what a hook's notice is about, from its URL: whatever set the hook off. Null: nothing
 * with a page of its own (a fork, a branch deleted).
 */
function hookPage(repo: string, url: string): string | null {
  const [, kind, id] =
    /\/(pulls|issues|commits|actions\/runs|releases\/tags)\/([^?#]+)$/.exec(
      url,
    ) ?? [];
  if (kind === undefined || id === undefined) return null;
  switch (kind) {
    case "pulls":
      return pullPath(repo, id);
    case "issues":
      return issuePath(repo, id);
    case "commits":
      return commitPath(repo, id);
    case "actions/runs":
      return runPath(repo, id);
    default:
      return releasePath(repo, id.split("/").map(decodeURIComponent).join("/"));
  }
}

/** A page on this host from a full URL: its path and fragment, so it opens here whatever the origin. */
export const localOf = (url: string): string =>
  url.startsWith("http")
    ? new URL(url).pathname + new URL(url).search + new URL(url).hash
    : url;

/** The page a thread with a repository opens: its pull, its issue, or else its repository's. */
export function pageOf(
  t: Thread & { repository: NonNullable<Thread["repository"]> },
): string {
  const r = handleOf(t.repository.full_name);
  const n = numberOf(t);
  if (n !== null && t.subject.type === "PullRequest") return pullPath(r, n);
  // An issue file with its number opens as the issue it is (its subject URL is the issue's).
  if (n !== null && (t.subject.type === "Issue" || t.subject.type === "File"))
    return issuePath(r, n);
  if (t.subject.type === "Hook" && t.subject.url !== null)
    return hookPage(r, t.subject.url) ?? repoPath(r);
  // A build's thread has no API url, as GitHub sends a CheckSuite's: its run's page, ours.
  if (t.subject.type === "CheckSuite") return localOf(t.subject.html_url);
  // An agent's ask for a key opens on its own page, where it's given or declined.
  if (t.subject.type === "KeyAsk") return localOf(t.subject.html_url);
  // GitHub's URL for accepting or declining (design-pages builds the page).
  if (t.subject.type === "RepositoryInvitation")
    return `${repoPath(r)}/invitations`;
  return repoPath(r);
}

/**
 * The one act a thread asks, as the page it opens (program#393, journey 5): a review requested
 * opens the pull request's changes, where it's reviewed; a mention opens the comment that names
 * the reader; a message, its own page, where it's answered; anything else, its subject's page.
 */
export function actOf(t: Thread): string {
  if (t.repository === null)
    return t.subject.type === "Message"
      ? `/notifications/${encodeURIComponent(t.id)}`
      : localOf(t.subject.html_url);
  const page = pageOf({ ...t, repository: t.repository });
  if (t.reason === "review_requested" && t.subject.type === "PullRequest")
    return numberOf(t) === null ? page : `${page}/files`;
  if (t.reason === "mention" || t.reason === "team_mention") {
    const named = t.said?.find((w) => w.mentions_you);
    if (named !== undefined) return localOf(named.url);
  }
  return page;
}

/** Markdown as words for one line: plain()'s pass, then what a cut line leaves unpaired. */
export const asWords = (md: string): string =>
  plain(md).replace(/\*\*|__|`/g, "");

/**
 * A message's words without its sender's name at the start ("keys-lead: the carry-across…" from
 * keys-lead), since the name is beside them; they go on with a capital.
 */
export function unsigned(text: string, login: string | undefined): string {
  const name = login?.split("/").at(-1) ?? "";
  if (name === "" || !text.toLowerCase().startsWith(name.toLowerCase()))
    return text;
  const sep = /^\s*[,:]\s*/.exec(text.slice(name.length));
  if (sep === null) return text;
  const words = text.slice(name.length + sep[0].length);
  return words === "" ? text : words.charAt(0).toUpperCase() + words.slice(1);
}

/** The most threads one read lists (GitHub's default page of notifications). */
export const THREADS_LISTED = Notifications.NOTIFICATIONS_LIMIT;

/**
 * `call` against the viewer's Inbox with their seal, counted as `what` on the page's budget: the
 * Inbox's own calls (watches, marks, messages), as onRepo (lib/repo/collab.ts) is repo's. A grant
 * refusal re-makes it with a fresh seal (services.withSeal), counted again.
 */
export async function onInbox<T>(
  s: Services,
  what: string,
  call: (access: InboxClient.DomainAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return call({ InboxDomain: e.InboxDomain, token: on ?? undefined });
  });
}

/** `owner/name` as the pages name a repository; a bare name is the acceptance org's. */
function split(handle: string): { owner: string; name: string } {
  const i = handle.indexOf("/");
  return i < 0
    ? { owner: "acceptance", name: handle }
    : { owner: handle.slice(0, i), name: handle.slice(i + 1) };
}

/** A thread id from a path or a form; 404 for one that can't be (no call made). */
function threadId(id: string): number {
  const n = Number(id);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(n) || n <= 0)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return n;
}

export interface ThreadsQuery {
  readonly all: boolean;
  readonly participating: boolean;
  /** One repository's threads (`owner/name`), or every thread. */
  readonly repo: string | null;
  /** Only what's ready for the viewer and their account's notices, messages aside. */
  readonly ready?: boolean | undefined;
  readonly cursor: string | undefined;
  readonly limit: number;
}

/** A page of the viewer's threads, newest first, and the cursor of the next. */
export async function threads(
  s: Services,
  q: ThreadsQuery,
): Promise<{
  items: readonly Thread[];
  next: string | null;
  /** What the viewer's token or grant holds back from the list; absent when nothing is. */
  withheld?: readonly string[] | undefined;
}> {
  const query: Notifications.NotificationsQuery = {
    all: q.all,
    participating: q.participating,
    ready: q.ready,
    cursor: q.cursor,
    limit: q.limit,
  };
  return s.withSeal(async (on) => {
    const deps = await s.rest(on);
    if (q.repo === null) {
      s.budget.spend("inbox threads");
      s.budget.spend("directory names");
      // Every thread: the messages and account notices beside the repositories' (GitHub's list
      // has only the repositories').
      return Notifications.listInboxThreads(deps, query);
    }
    const { owner, name } = split(q.repo);
    s.budget.spend("directory repo by name");
    s.budget.spend("repo view");
    s.budget.spend("inbox threads");
    s.budget.spend("directory names");
    return Notifications.repoNotifications(deps, owner, name, query);
  });
}

/** One thread; 404 when the Inbox hasn't it. */
export function thread(s: Services, id: string): Promise<Thread> {
  const n = threadId(id);
  return s.withSeal(async (on) => {
    s.budget.spend("inbox thread");
    s.budget.spend("directory names");
    return Notifications.getThread(await s.rest(on), n);
  });
}

/** Mark one thread read. */
export function markRead(s: Services, id: string): Promise<void> {
  const n = threadId(id);
  return s.withSeal(async (on) => {
    s.budget.spend("inbox thread read");
    return Notifications.markThreadRead(await s.rest(on), n);
  });
}

/** Done with one thread: it leaves the inbox until something new happens. */
export function markDone(s: Services, id: string): Promise<void> {
  const n = threadId(id);
  return s.withSeal(async (on) => {
    s.budget.spend("inbox thread done");
    return Notifications.markThreadDone(await s.rest(on), n);
  });
}

/** Mute one thread (labeled with its subject's title). */
export async function mute(s: Services, id: string): Promise<void> {
  const n = threadId(id);
  await s.withSeal(async (on) => {
    s.budget.spend("inbox thread");
    s.budget.spend("inbox mute");
    return Notifications.setThreadSubscription(await s.rest(on), n, true);
  });
}

/** Mark everything read, or everything in one repository (`owner/name`). */
export function markAllRead(s: Services, repo: string | null): Promise<void> {
  return s.withSeal(async (on) => {
    const deps = await s.rest(on);
    if (repo === null) {
      s.budget.spend("inbox read all");
      return Notifications.markAllRead(deps, {});
    }
    const { owner, name } = split(repo);
    s.budget.spend("directory repo by name");
    s.budget.spend("repo view");
    s.budget.spend("inbox read all");
    return Notifications.markRepoRead(deps, owner, name, {});
  });
}

/** Who a message came from, as its thread names them: an agent carries its owner's login. */
export interface Sender {
  /** A person's login, or an agent's whole `owner/name`, as a thread's actor names it. */
  readonly login: string;
}

/**
 * Send `text` to `to` as a message to their Inbox. 404 when the directory hasn't the name (an
 * account gone); the Inbox refuses someone the viewer may not message, and passes a retired agent's on.
 */
export async function message(
  s: Services,
  to: Sender,
  text: string,
): Promise<void> {
  const dir = await s.directory();
  s.budget.spend("directory account by login");
  const accountId = to.login.includes("/")
    ? (await agentsByLogins(dir, [to.login], "retired-too")).get(
        to.login.toLowerCase(),
      )?.id
    : (await accountByLogin(dir, to.login))?.id;
  if (accountId === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  await onInbox(s, "inbox message", (a) =>
    InboxClient.message(a, { accountId }, { text, repoId: null }),
  );
}

/** A pull request your agent has waiting on you, which no notification says: Notifications' line for it. */
export interface Waiting {
  readonly kind: "review" | "merge";
  readonly tier: number;
  readonly since: number;
  readonly title: string;
  readonly repo: string;
  readonly number: number;
  readonly author: string;
  readonly href: string;
}

/** The open pull requests read for those your agents have waiting on you, longest waiting first. */
const WAITING_READ = 30;

/**
 * The pull requests ready for the viewer to review or merge by lib/ready-list.ts's rule, from the
 * review index (1), with their authors' and repositories' names (2): Notifications lists them beside
 * its threads, so its Ready for you and Home's agree. `owners`: the viewer's login and their
 * organizations', lowercase, whose agents are theirs (isYours). Null where the index couldn't be read.
 */
export async function waitingOnYou(
  s: Services,
  owners: ReadonlySet<string>,
): Promise<readonly Waiting[] | null> {
  const viewer = s.viewerId;
  if (viewer === null) return [];
  const open = await readReviews(s, {
    filter: "all",
    state: "open",
    kind: "pull",
    repoId: null,
    q: null,
    cursor: null,
    limit: WAITING_READ,
    sort: "waiting",
  }).catch(() => null);
  if (open === null) return null;
  const entries = open.reviews.filter((e) => e.queue === null);
  const [who, repo] = await Promise.all([
    people(s, [...new Set(entries.map((e) => e.authorId))]),
    repoNames(
      s,
      entries.map((e) => e.repoId),
    ),
  ]);
  const answersFor = new Set(
    entries
      .map((e) => e.authorId)
      .filter((id) => isYours(who(id).agent_owner?.login, owners)),
  );
  return entries.flatMap((e): Waiting[] => {
    const kind = readyFor(e, viewer, answersFor);
    const name = repo(e.repoId);
    if (kind === null || name === undefined) return [];
    return [
      {
        kind,
        tier: readyTier(
          kind,
          e.pull?.waitingOn.accounts.includes(viewer) === true,
        ),
        since: e.waitingSince ?? e.updatedAt,
        title: e.title,
        repo: name,
        number: e.number,
        author: who(e.authorId).login,
        href:
          kind === "review"
            ? `${pullPath(name, e.number)}/files`
            : pullPath(name, e.number),
      },
    ];
  });
}

/** One reply of the viewer's to an agent: what they wrote, and when. */
export interface Reply {
  readonly id: string;
  readonly text: string;
  readonly at: number;
}

/** The most of the viewer's conversation with an agent one read takes, newest first. */
const REPLIES_READ = 30;

/**
 * What the viewer sent `agent` since `since` (ms), oldest first: the agent's own timeline keeps every
 * message to and from it, and its home lets the other end read their conversation (`with`). Null where
 * it couldn't be read; empty where there's none. A reply sent a moment ago may not be there yet: the
 * Inbox carries it to the timeline after it's taken.
 */
export async function repliesTo(
  s: Services,
  agent: string,
  since: number,
): Promise<readonly Reply[] | null> {
  const viewer = s.viewerId;
  if (viewer === null) return [];
  s.budget.spend("directory agents by login");
  const found = (
    await agentsByLogins(await s.directory(), [agent], "retired-too")
  ).get(agent.toLowerCase());
  if (found === undefined) return [];
  const page = await onTenant(s, "tenant agent conversation", (a) =>
    Tenant.agentTimeline(
      a,
      { tenantId: found.ownerId },
      {
        accountId: found.id,
        with: viewer,
        kinds: ["message"],
        steering: false,
        before: null,
        limit: REPLIES_READ,
      },
    ),
  );
  if (page === null) return null;
  return page.events
    .flatMap((e) =>
      e.kind === "message" && e.fromId === viewer && e.at >= since
        ? [{ id: e.id, text: e.text, at: e.at }]
        : [],
    )
    .toReversed();
}

/**
 * Move the viewer's feed marker (FEED_MARK) to `at`, the newest event they were shown; it never
 * moves back. 401 for a stranger, before any call.
 */
export async function markFeedSeen(s: Services, at: number): Promise<void> {
  const accountId = s.viewerId;
  if (accountId === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  await onInbox(s, "inbox feed mark", (a) =>
    InboxClient.mark(a, { accountId }, FEED_MARK, { at }),
  );
}

/**
 * Where the viewer's feed marker stands (ms), or undefined when it was never set: a mark at 0,
 * which never moves it back. One call; none for a stranger.
 */
export async function feedSeen(s: Services): Promise<number | undefined> {
  const accountId = s.viewerId;
  if (accountId === null) return undefined;
  const e = await s.env();
  const answer = await s.withSeal((on) => {
    s.budget.spend("inbox feed mark");
    return InboxClient.mark(
      { InboxDomain: e.InboxDomain, token: on ?? undefined },
      { accountId },
      FEED_MARK,
      { at: 0 },
    );
  });
  return answer.previous !== null && answer.previous > 0
    ? answer.previous
    : undefined;
}

/**
 * Move the viewer's read marker for `thing` (a page, as "record:<repoId>/<project>") to `at`, the
 * newest change they were shown, answering where it stood (ms), or null when never set. It never
 * moves back. One call; none for a stranger.
 */
export async function markSeen(
  s: Services,
  thing: string,
  at: number,
): Promise<number | null> {
  const accountId = s.viewerId;
  if (accountId === null) return null;
  const answer = await onInbox(s, "inbox mark", (a) =>
    InboxClient.mark(a, { accountId }, thing, { at }),
  );
  return answer.previous;
}

/** The decisions asked of the viewer that Home lists, oldest asked first. */
export const DECISIONS_LISTED = 10;

/** An open decision as the Inbox holds it: where it is, and its card (the record's, opaque here). */
export type DecisionEntry = InboxClient.DecisionsAnswer["decisions"][number];

/**
 * The decisions asked of the viewer, oldest asked first, and how many are open: one call; none for
 * a stranger.
 */
export async function decisionsAsked(
  s: Services,
): Promise<InboxClient.DecisionsAnswer> {
  const accountId = s.viewerId;
  if (accountId === null) return { decisions: [], total: 0 };
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend("inbox decisions");
    return InboxClient.decisions(
      { InboxDomain: e.InboxDomain, token: on ?? undefined },
      { accountId },
      { repoIds: [], cursor: null, limit: DECISIONS_LISTED },
    );
  });
}

/**
 * A decision's card: one the Decisions aspect holds for the viewer (a review, a merge or a run
 * approval), which names its subject and its asker by id (collab-watches-port's
 * decisions-feed). The Inbox may still hold a decision file's (kind "file"): it isn't shown.
 */
export interface DecisionCard {
  readonly kind: "review" | "merge" | "run";
  readonly title: string;
  /** What's asked, beside the title (a held decision's question); null when it says none. */
  readonly question: string | null;
  /** Who asked: an account (by id; its login from the directory) or a name. */
  readonly askedBy: {
    readonly accountId: number | null;
    readonly login: string | null;
    readonly name: string | null;
  } | null;
  /** Where it's decided. */
  readonly subject: {
    readonly kind: "pull" | "issue" | "run";
    readonly number: number;
  };
  readonly updatedAt: number | null;
}

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const KINDS: ReadonlySet<unknown> = new Set(["review", "merge", "run"]);
const isKind = (v: unknown): v is DecisionCard["kind"] => KINDS.has(v);

function subjectOf(v: unknown): DecisionCard["subject"] | null {
  if (typeof v !== "object" || v === null) return null;
  const kind: unknown = Reflect.get(v, "kind");
  const number: unknown = Reflect.get(v, "number");
  if (kind !== "pull" && kind !== "issue" && kind !== "run") return null;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)
    return null;
  return { kind, number };
}

function askedByOf(v: unknown): DecisionCard["askedBy"] {
  if (typeof v !== "object" || v === null) return null;
  const raw: unknown = Reflect.get(v, "accountId");
  const accountId = typeof raw === "number" ? raw : null;
  const name = text(Reflect.get(v, "name"));
  if (accountId === null && (name === null || name === "")) return null;
  return {
    accountId,
    // A held decision names its asker by id; a name given with the id is their login.
    login: accountId !== null && name !== null && name !== "" ? name : null,
    name: name === "" ? null : name,
  };
}

/** The card an entry carries, read defensively: null when it isn't one Home can show. */
export function cardOf(entry: DecisionEntry): DecisionCard | null {
  const c = entry.card;
  const kind: unknown = c.kind;
  if (!isKind(kind)) return null;
  const title = text(c.title);
  if (title === null || title === "") return null;
  const subject = subjectOf(c.subject);
  // A held decision is decided where its subject is: without one, there's nowhere to send you. A
  // decision file's card (kind "file") isn't one Home shows.
  if (subject === null) return null;
  const question = text(c.question);
  return {
    kind,
    title,
    question: question === "" ? null : question,
    askedBy: askedByOf(c.askedBy),
    subject,
    updatedAt: typeof c.updatedAt === "number" ? c.updatedAt : null,
  };
}

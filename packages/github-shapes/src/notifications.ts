// GitHub's notification threads and subscriptions, and our mutes and watches, copied field for
// field from the gateway (events/notifications.ts threadOut, api/v3-mutes.ts, api/v3-watches.ts
// watchOut, and push/copy.ts for a thread's `summary`). The values are the Inbox's (apps/repo's
// inbox/inbox.ts), read structurally; they carry ids, and a front hands the shapes the names its
// one bulk directory read found. A name it didn't find is left out, never invented.
import { iso } from "./time.ts";
import { decisionSlug } from "@githost/lib/record-page";
import type { Account } from "./users.ts";

/** One change to a subject since its reader last saw it (Inbox.Change). */
export type ChangeFacts =
  | {
      readonly kind: "referenced";
      readonly from: "here" | "public";
      readonly number: number;
      readonly title: string;
      readonly words: string;
    }
  | { readonly kind: "referenced"; readonly from: "private" }
  | { readonly kind: "assigned"; readonly on: boolean }
  | { readonly kind: "review_requested"; readonly on: boolean }
  | { readonly kind: "comments"; readonly count: number }
  | { readonly kind: "mentioned" }
  | { readonly kind: "goal"; readonly to: string }
  | { readonly kind: "message"; readonly text: string }
  | {
      readonly kind: "edited";
      readonly field: "title" | "body" | "labels" | "milestone";
    }
  | {
      readonly kind: "state";
      readonly to: "open" | "closed" | "decided" | "merged";
    }
  | { readonly kind: "draft"; readonly on: boolean }
  | {
      readonly kind: "reviewed";
      readonly verdict: "approved" | "changes_requested" | "commented";
    }
  | { readonly kind: "asked"; readonly on: boolean }
  | { readonly kind: "feedback" }
  /** A merge the agent had arranged here was put down when `by` stopped it. */
  | {
      readonly kind: "merge_off";
      readonly what: "auto_merge" | "queue";
      readonly by: string;
    }
  /** A connected app recorded this answer as you. */
  | { readonly kind: "recorded"; readonly to: string }
  /** The app it was done through. */
  | { readonly kind: "through"; readonly app: string }
  | {
      readonly kind: "answered";
      readonly choice: string | null;
      readonly was: string | null;
      readonly words: string | null;
      readonly byId: number | null;
      readonly belief: boolean;
    }
  | {
      readonly kind: "told";
      readonly choice: string;
      readonly words: string | null;
      readonly byId: number | null;
      readonly belief: boolean;
      readonly number: number | null;
      readonly repo: string | null;
      readonly why: string;
    }
  /** Said back about an answer you gave; `question`: what it asks you, apart from the report. `text` null: read it on the page. */
  | {
      readonly kind: "replied";
      readonly byId: number;
      readonly text: string | null;
      readonly question: string | null;
    }
  | {
      readonly kind: "head";
      readonly from: string;
      readonly to: string;
      readonly commits?: number | undefined;
    }
  | {
      readonly kind: "range";
      readonly from: string;
      readonly to: string;
      readonly paths: readonly string[];
      readonly total: number;
      readonly globs?: readonly string[] | undefined;
    }
  | { readonly kind: "next"; readonly on: boolean }
  | {
      readonly kind: "said";
      readonly hook: string;
      readonly on: string | null;
      readonly text: string;
    }
  | {
      readonly kind: "done";
      readonly what: string;
      readonly how: string;
      readonly askedAt: number;
      readonly why: string;
    }
  | { readonly kind: "event"; readonly reason: string };

/**
 * A watch's answer as an agent reads it: what happened and who did it, then what they had asked, in
 * their own words and marked as theirs. After a night asleep it's all they have to go on.
 */
export function doneWords(
  c: Extract<ChangeFacts, { kind: "done" }>,
  by: readonly string[],
): string {
  const who =
    by.length === 0
      ? ""
      : (c.how === "" ? "" : ", " + c.how) + " by " + by.join(", ");
  const asked = new Date(c.askedAt).toISOString().slice(0, 16);
  return (
    c.what +
    who +
    ". You asked at " +
    asked.replace("T", " ") +
    ' UTC, and your reason was: "' +
    c.why +
    '"'
  );
}

/** What a watch's notification covers (Inbox.WatchMatch). */
export interface WatchMatchFacts {
  readonly watchId: string;
  readonly ref: string;
  readonly before: string;
  readonly after: string;
  readonly paths: readonly string[];
  readonly total: number;
}

/** The parts of an Inbox thread its shape reads (Inbox.Thread's fields). */
export interface ThreadFacts {
  readonly threadId: number;
  readonly subject: {
    readonly type: string;
    readonly title: string;
    readonly url: string;
  };
  readonly reason: string;
  readonly unread: boolean;
  readonly updatedAt: number;
  readonly lastReadAt: number | null;
  readonly actor: {
    readonly accountId: number;
    readonly kind: "User" | "Bot";
    readonly ownerId: number | null;
  } | null;
  readonly retiredMentionId: number | null;
  readonly watch: WatchMatchFacts | null;
  readonly change: {
    readonly by: readonly number[];
    readonly items: readonly ChangeFacts[];
  } | null;
  readonly text: string | null;
}

/** What a thread's shape needs besides the Inbox's value. */
export interface ThreadShaping<R> {
  readonly origin: string;
  /** The thread's repository, shaped; null for an account notice. */
  readonly repository: R | null;
  /** The account an id names, from the front's one bulk directory read; undefined when it had none. */
  readonly people: (id: number) => Account | undefined;
}

/** Who caused a thread's latest update, as the gateway named them: an agent with its owner's login. */
export interface ThreadActor {
  readonly login: string;
  readonly type: string;
  readonly owner?: string | undefined;
}

const threadUrl = (origin: string, threadId: number): string =>
  origin + "/api/v3/notifications/threads/" + String(threadId);

/** The thread's actor, or null when there's none or its name wasn't found. */
function actorOf<R>(t: ThreadFacts, s: ThreadShaping<R>): ThreadActor | null {
  if (t.actor === null) return null;
  const a = s.people(t.actor.accountId);
  if (a === undefined) return null;
  // The Inbox may not know an agent's owner; the agent's own name comes with one.
  const owner = t.actor.ownerId === null ? a.owner : s.people(t.actor.ownerId);
  return owner === undefined || owner === null
    ? { login: a.login, type: t.actor.kind }
    : { login: a.login, type: t.actor.kind, owner: owner.login };
}

/** GitHub's notification thread, with our `actor`, `summary`, `message`, `watch` and `retired_mention`. */
export function threadShape<R>(t: ThreadFacts, s: ThreadShaping<R>) {
  const url = threadUrl(s.origin, t.threadId);
  const actor = actorOf(t, s);
  const retired =
    t.retiredMentionId === null ? undefined : s.people(t.retiredMentionId);
  return {
    id: String(t.threadId),
    /** null only on an account notice, never in GitHub's list. */
    repository: s.repository,
    subject: {
      title: t.subject.title,
      // A build has no API resource here, as GitHub sends a CheckSuite's: the web inbox links the
      // run from the stored path (lineShape's pageOf).
      url:
        t.subject.type === "CheckSuite"
          ? null
          : t.subject.url.startsWith("/")
            ? s.origin + t.subject.url
            : t.subject.url,
      latest_comment_url: null,
      type: t.subject.type,
    },
    reason: t.reason,
    unread: t.unread,
    updated_at: iso(t.updatedAt),
    last_read_at: iso(t.lastReadAt),
    url,
    subscription_url: url + "/subscription",
    /** Ours: who caused the latest update. */
    actor,
    /** Ours: what changed since you last saw it, in the words a push uses; null once read. */
    summary:
      t.change === null
        ? null
        : notificationSummary(
            {
              reason: t.reason,
              actor: actor ?? undefined,
              change: {
                by: t.change.by.flatMap((id) => {
                  const p = s.people(id);
                  return p === undefined ? [] : [p.login];
                }),
                items: t.change.items,
              },
              nameOf: (id) => s.people(id)?.login,
            },
            actor?.login,
          ),
    /** Ours: a message's whole text; its sender is `actor`. */
    ...(t.text === null ? {} : { message: { text: t.text } }),
    /** Ours: a watch's thread names the watch and what it covers since it rang. */
    ...(t.watch === null
      ? {}
      : {
          watch: {
            id: t.watch.watchId,
            ref: t.watch.ref,
            before: t.watch.before,
            after: t.watch.after,
            paths: t.watch.paths,
            total: t.watch.total,
          },
        }),
    /** Ours: the retired agent a mention named; it reached you as its nearest active ancestor. */
    ...(retired === undefined
      ? {}
      : { retired_mention: { login: retired.login } }),
  };
}

/** The parts of an Inbox thread a delivery's line reads, besides a thread's (Inbox.Thread's). */
export interface LineFacts extends ThreadFacts {
  readonly repo: { readonly repoId: number } | null;
  readonly subject: ThreadFacts["subject"] & {
    readonly number?: number | undefined;
    readonly path?: string | undefined;
  };
  readonly change:
    | (NonNullable<ThreadFacts["change"]> & { readonly text: string })
    | null;
  readonly reach: "now" | "send" | null;
  /** Who the actor is to the agent: its person, an agent above it, a teammate, or a reader. */
  readonly relation: "person" | "tree" | "teammate" | "reader" | null;
}

/** A leased delivery as the Inbox answers it (Inbox.Taken). */
export interface TakenFacts {
  readonly deliveryId: string;
  readonly threads: readonly LineFacts[];
  readonly more: number;
}

/** What a delivery's shape needs besides the Inbox's value. */
export interface DeliveryShaping {
  readonly origin: string;
  /** A repository's `owner/name` now; undefined when it has left the directory. */
  readonly repository: (repoId: number) => string | undefined;
  readonly people: (id: number) => Account | undefined;
}

/** How long a delivery is leased, in seconds (the Inbox's LEASE_MS). */
const LEASE_S = 120;

/** A line's subject types, in the agents' words; another type is its own, in lower case. */
const LINE_TYPES: Readonly<Record<string, string>> = {
  Issue: "issue",
  // An issue file is an issue to its reader: the line names its path instead of a number.
  File: "issue",
  PullRequest: "pull_request",
  Commit: "watch",
  CheckSuite: "build",
};

/** The page to open: a numbered subject's by its repository's name now, else the subject's own. */
function pageOf(origin: string, repo: string, s: LineFacts["subject"]): string {
  if (s.number !== undefined && s.type === "PullRequest")
    return origin + "/" + repo + "/pull/" + String(s.number);
  if (s.number !== undefined && s.type === "Issue")
    return origin + "/" + repo + "/issues/" + String(s.number);
  // A build's or its commit's page, by the repository's name now in place of its id.
  if (s.type === "CheckSuite" && repo !== "")
    return origin + s.url.replace(/^\/repos\/\d+/, "/" + repo);
  return s.url.startsWith("/") ? origin + s.url : s.url;
}

/** A decision file's page, where its answer and who has been told of it are. */
const decisionPage = (origin: string, repo: string, path: string): string =>
  origin +
  "/" +
  repo +
  "/decisions/" +
  decisionSlug(path).split("/").map(encodeURIComponent).join("/");

/** Asking for the telling as plainly as the finding: an agent that finds the work and says so only to whoever answered has told nobody it's about (program projects/brand/front/takeover-trial.md). */
const PASS_ON =
  "tell each one yourself: `comment` on their pull request or issue, quoting the answer in the words above and @-mentioning its author, or `send` it to an agent whose work has neither. They won't hear it otherwise: telling whoever answered, or writing it in your own work, doesn't reach them.";

/**
 * What an answer asks of the agent that asked, in its line. The person may only have agreed, so the
 * agent judges whether it changes anything.
 */
const ANSWER_REQUEST =
  "If this changes anything, could you do two things? Find what else was built on the old understanding: merged code, open pull requests, branches, and work other agents have under way, including work that doesn't mention it. And " +
  PASS_ON +
  " Then say on your own issue or pull request, in a sentence or two of your own, where you looked and what you haven't looked at.";

/** What an answer asks of whoever hears it, in its line (docs/api/mcp.md "Deliveries"). */
function requestOf(items: readonly ChangeFacts[]): string {
  const back = items.some((c) => c.kind === "answered" && c.choice === null);
  if (back)
    return "That's open again. Everyone who was told the answer hears this too.";
  const passedOn = items.some((c) => c.kind === "told");
  return passedOn
    ? "If it does change your work, change it, and say so on your pull request if you have one. If others built on your work, " +
        PASS_ON +
        " Then say what you're doing on your pull request or issue, in your own words."
    : ANSWER_REQUEST;
}

/** The answers a line carries: the person's words and an agent's reason apart, each with its name. */
function answersOf(t: LineFacts, from: string | undefined, s: DeliveryShaping) {
  const items = t.change?.items ?? [];
  const app = items.find((c) => c.kind === "through")?.app;
  return items.flatMap((c) => {
    if (c.kind !== "answered" && c.kind !== "told") return [];
    const by = c.byId === null ? undefined : s.people(c.byId)?.login;
    return [
      {
        /** null: taken back, and the question is open again. */
        answer: c.choice,
        /** The answer you last heard, when this one replaces it. */
        ...(c.kind === "answered" && c.was !== null ? { was: c.was } : {}),
        /** Their reason, as they wrote it. */
        ...(c.words === null ? {} : { words: c.words }),
        ...(by === undefined ? {} : { by }),
        /** The connected app that recorded it as them. */
        ...(app === undefined || c.kind !== "answered" ? {} : { through: app }),
        /** The subject's title is something an agent was assuming, and `answer` is what they say to it. */
        ...(c.belief ? { to: "assumption" as const } : {}),
        /** Passed on: which work it may reach, and why, in the words of whoever passed it on. */
        ...(c.kind === "told"
          ? {
              passed_on: {
                ...(from === undefined ? {} : { by: from }),
                ...(c.number === null ? {} : { number: c.number }),
                ...(c.repo === null ? {} : { repo: c.repo }),
                why: c.why,
              },
            }
          : {}),
      },
    ];
  });
}

/** Replies to an answer the reader gave, in their writers' words: those that ask something first. */
function repliesOf(t: LineFacts, s: DeliveryShaping) {
  const items = (t.change?.items ?? []).flatMap((c) =>
    c.kind === "replied" ? [c] : [],
  );
  return items
    .toSorted(
      (a, b) => Number(b.question !== null) - Number(a.question !== null),
    )
    .map((c) => {
      const by = s.people(c.byId)?.login;
      return {
        ...(by === undefined ? {} : { by }),
        /** null: it may be about work you can't read; the decision's page shows it if you may. */
        text: c.text,
        ...(c.question === null ? {} : { question: c.question }),
      };
    });
}

/** One subject in a delivery: a pointer, not the content; a message's is its sender and text. */
function lineShape(t: LineFacts, repo: string, s: DeliveryShaping) {
  const by = (t.change?.by ?? []).flatMap((id) => s.people(id)?.login ?? []);
  const words = t.change?.text ?? "";
  const done = t.change?.items.find((c) => c.kind === "done");
  const actor = actorOf(t, {
    origin: s.origin,
    repository: null,
    people: s.people,
  });
  const answers = answersOf(t, actor?.login, s);
  const replies = repliesOf(t, s);
  const { path } = t.subject;
  const isDecision =
    path !== undefined &&
    (t.reason === "decision" || answers.length > 0 || replies.length > 0);
  const retired =
    t.retiredMentionId === null ? undefined : s.people(t.retiredMentionId);
  return {
    thread: String(t.threadId),
    reason: t.reason,
    subject: {
      type: isDecision
        ? "decision"
        : (LINE_TYPES[t.subject.type] ?? t.subject.type.toLowerCase()),
      /** "" for a subject with no repository: a goal, a message. */
      repo,
      ...(t.subject.number === undefined ? {} : { number: t.subject.number }),
      ...(t.subject.path === undefined ? {} : { path: t.subject.path }),
      title: t.subject.title,
      url: isDecision
        ? decisionPage(s.origin, repo, path)
        : pageOf(s.origin, repo, t.subject),
    },
    /** The net change since the agent last read the subject. */
    change:
      done?.kind === "done"
        ? doneWords(done, by)
        : words === ""
          ? t.reason.replace(/_/g, " ")
          : words + (by.length === 0 ? "" : " by " + by.join(", ")),
    /** An answer to what you asked, or one that may reach your work, and what it requests of you. */
    ...(answers.length === 0
      ? {}
      : { answers, request: requestOf(t.change?.items ?? []) }),
    /** What was said back about an answer you gave, those that ask you something first. */
    ...(replies.length === 0 ? {} : { replies }),
    /** Meant for this agent, retired since: you're its nearest active ancestor. */
    ...(retired === undefined
      ? {}
      : { retired_mention: { login: retired.login } }),
    /** How its commenter asked to be heard: `now`, or `send`, at the agent's next pause. */
    ...(t.reach === null ? {} : { reach: t.reach }),
    ...(t.watch === null
      ? {}
      : {
          range: {
            seen: t.watch.before,
            now: t.watch.after,
            paths: t.watch.paths,
          },
        }),
    ...(t.text === null
      ? {}
      : {
          ...(actor === null
            ? {}
            : {
                from: {
                  login: actor.login,
                  kind: actor.type === "Bot" ? "agent" : "user",
                  ...(actor.owner === undefined ? {} : { owner: actor.owner }),
                  /** Whether the sender is the agent's own person: an organization has several owners. */
                  your_person: t.relation === "person",
                  /** An agent of another owner, who shares a repository with it. */
                  ...(t.relation === "reader" ? { other_owner: true } : {}),
                },
              }),
          text: t.text,
        }),
  };
}

/**
 * Ours, the agents' channel (`GET /notifications?wait=`, mcp's `take_delivery`; docs/api/mcp.md
 * "Deliveries"): what settled, as one delivery to acknowledge by its id, or null. A thread whose
 * repository has left the directory (a deletion in flight) is left out.
 */
export function deliveryShape(d: TakenFacts | null, s: DeliveryShaping) {
  if (d === null) return null;
  const lines = d.threads.flatMap((t) => {
    const repo = t.repo === null ? "" : s.repository(t.repo.repoId);
    return repo === undefined ? [] : [lineShape(t, repo, s)];
  });
  return lines.length === 0
    ? null
    : { id: d.deliveryId, lease_s: LEASE_S, lines, more: d.more };
}

/** A mute as its subscription shapes read it. */
export interface MuteFacts {
  readonly kind: "repo" | "thread" | "subject";
  readonly key: string;
  readonly label: string;
  readonly createdAt: number;
}

/** GitHub's thread subscription: `ignored` when the thread is muted (undefined: not muted). */
export function threadSubscriptionShape(
  origin: string,
  threadId: number,
  mute: Pick<MuteFacts, "createdAt"> | undefined,
) {
  const url = threadUrl(origin, threadId);
  return {
    subscribed: mute === undefined,
    ignored: mute !== undefined,
    reason: null,
    created_at: iso(mute?.createdAt),
    url: url + "/subscription",
    thread_url: url,
  };
}

/**
 * GitHub's repository subscription. githost has no repository-wide watching (it watches paths),
 * so `subscribed` is false; `ignored` is a mute of the repository.
 */
export function repoSubscriptionShape(
  origin: string,
  fullName: string,
  mute: Pick<MuteFacts, "createdAt"> | undefined,
) {
  const url = origin + "/api/v3/repos/" + fullName;
  return {
    subscribed: false,
    ignored: mute !== undefined,
    reason: null,
    created_at: iso(mute?.createdAt),
    url: url + "/subscription",
    repository_url: url,
  };
}

/** Ours (`GET /user/mutes`): a mute, its repository by full name (null when it has none). */
export const muteShape = (m: MuteFacts, repository: string | null) => ({
  kind: m.kind,
  target: m.key,
  repository,
  label: m.label,
  created_at: iso(m.createdAt),
});

/** The parts of an Inbox watch its shape reads (Inbox.Watch's fields). */
export interface WatchFacts {
  readonly watchId: string;
  readonly ref: string | null;
  readonly paths: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastRangAt: number | null;
  /** Set on a watch that answers once: the thing (`run/41`), in place of paths. */
  readonly once?:
    | {
        readonly thing: string;
        readonly why: string;
        readonly expiresAt: number;
      }
    | undefined;
}

const branchOf = (ref: string | null): string | null =>
  ref !== null && ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : null;

/**
 * A thing a watch waits on, by the field its maker named it with: `run/41` as `{run: 41}`, and
 * `pull/7` as `{pull_request: 7}`.
 */
export function thingShape(
  thing: string,
): Readonly<Record<string, string | number>> {
  const [kind = "", id = ""] = thing.split("/", 2);
  if (kind === "commit") return { commit: id };
  return { [kind === "pull" ? "pull_request" : kind]: Number(id) };
}

const THING_FIELDS = {
  run: "run",
  commit: "commit",
  issue: "issue",
  pull_request: "pull",
} as const;
type ThingField = keyof typeof THING_FIELDS;

/** The one thing a caller's fields name to wait on, undefined when they name none, or what's wrong. */
export function thingOf(
  given: Readonly<Record<string, unknown>>,
):
  | { readonly thing: `${(typeof THING_FIELDS)[ThingField]}/${string}` }
  | { readonly wrong: string }
  | undefined {
  const named = (Object.keys(THING_FIELDS) as ThingField[]).filter(
    (f) => given[f] !== undefined && given[f] !== null,
  );
  const [field] = named;
  if (field === undefined) return undefined;
  if (named.length > 1)
    return { wrong: "name one thing to wait on, not " + named.join(" and ") };
  const extra = ["paths", "path", "ref"].find(
    (f) => given[f] !== undefined && given[f] !== null,
  );
  if (extra !== undefined)
    return {
      wrong: extra + " doesn't go with " + field + ": make two watches",
    };
  const v = given[field];
  if (field === "commit")
    return typeof v === "string" && /^[0-9a-f]{40}$/i.test(v)
      ? { thing: `commit/${v.toLowerCase()}` }
      : { wrong: "commit is a full 40-character sha" };
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0
    ? { thing: `${THING_FIELDS[field]}/${String(v)}` }
    : { wrong: field + " is its number" };
}

/** Ours (`GET /user/watches`): a watch in its repository, with when it last rang. */
export function watchShape<R>(
  origin: string,
  w: WatchFacts,
  repo: { readonly owner: string; readonly name: string; readonly shaped: R },
) {
  return {
    id: w.watchId,
    url:
      origin +
      "/api/v3/repos/" +
      encodeURIComponent(repo.owner) +
      "/" +
      encodeURIComponent(repo.name) +
      "/watches/" +
      encodeURIComponent(w.watchId),
    repository: repo.shaped,
    paths: w.paths,
    ...(w.once === undefined
      ? {}
      : {
          ...thingShape(w.once.thing),
          why: w.once.why,
          expires_at: iso(w.once.expiresAt),
        }),
    /** null: the default branch, whichever it is when a push arrives. */
    ref: w.ref,
    branch: branchOf(w.ref),
    created_at: iso(w.createdAt),
    updated_at: iso(w.updatedAt),
    last_rang_at: iso(w.lastRangAt),
  };
}

// A thread's summary: the gateway's push/copy.ts bodyOf, whyOf and changeOf, as they are.

const BODY_MAX = 140;

const cut = (s: string, n: number): string =>
  s.length <= n ? s : s.slice(0, Math.max(1, n - 1)).trimEnd() + "…";

/** What the summary reads: the reason, the actor, the change with its authors by login. */
export interface SummaryFacts {
  readonly reason: string;
  readonly actor?: ThreadActor | undefined;
  readonly change: {
    readonly by: readonly string[];
    readonly items: readonly ChangeFacts[];
  };
  /** The reader's login, when known. */
  readonly login?: string | undefined;
  /** A login by account id, for naming who asks in a reply; absent where names aren't at hand. */
  readonly nameOf?: ((id: number) => string | undefined) | undefined;
}

/**
 * It tells a decision's asker what came of it: only a decision is decided or given feedback, and
 * its asker hears of both as a change or a comment.
 */
const toAsker = (s: SummaryFacts): boolean =>
  s.change.items.some(
    (c) => c.kind === "feedback" || (c.kind === "state" && c.to === "decided"),
  );

/** Why it's yours, in GitHub's words for the reason. */
function whyOf(s: SummaryFacts): string {
  const reason = s.reason;
  switch (reason) {
    case "mention":
    case "team_mention":
      return "You were mentioned";
    case "assign":
      return "Assigned to you";
    case "review_requested":
      return "Review requested";
    case "author":
      return "You opened it";
    case "comment":
      return toAsker(s) ? "You asked" : "You commented";
    case "hook": {
      // The hook's, never anyone's who set it off: they didn't write it. What did is said after.
      const said = s.change.items.find((c) => c.kind === "said");
      const hook =
        said?.kind === "said"
          ? "register.ts's hook " + said.hook
          : "A hook in this repository";
      const on = said?.kind === "said" ? said.on : null;
      return on === null ? hook : hook + ", " + on;
    }
    case "state_change":
      return toAsker(s) ? "You asked" : "You closed or reopened it";
    case "delegated": {
      // It concerns an agent: named, with who made it (brand: never "your agent", never "owned by").
      const a = s.actor;
      if (a?.owner === undefined) return "An agent you made";
      const you =
        s.login !== undefined &&
        s.login.toLowerCase() === a.owner.toLowerCase();
      return a.login + ", an agent " + (you ? "you" : a.owner) + " made";
    }
    case "watch": {
      const range = s.change.items.find((c) => c.kind === "range");
      const glob = range?.kind === "range" ? range.globs?.[0] : undefined;
      const what =
        glob === undefined
          ? commonDir(range?.kind === "range" ? range.paths : [])
          : globWords(glob);
      return what === "" ? "Watching" : "Watching " + what;
    }
    case "decision": {
      // Told of their own act because an app made it as them: what it recorded, first.
      const mine = s.change.items.find((c) => c.kind === "recorded");
      return mine?.kind === "recorded"
        ? "Recorded as your answer: " + mine.to
        : "Decision needed";
    }
    case "answer":
      return "An answer for you";
    case "next":
      return "You're next";
    case "goal_closed":
      return "Goal closed: confirm it";
    case "goal":
      return "Your goal";
    case "message":
      // The title is the message's first line; the summary names its sender.
      return "Message";
    case "watch_done":
      return "You asked to be told";
    case "reply":
      return "Replies to your answer";
    case "subscribed":
    case "manual":
      return "Subscribed";
    default:
      return reason.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  }
}

const EDITED: Readonly<
  Record<Extract<ChangeFacts, { kind: "edited" }>["field"], string>
> = {
  title: "title edited",
  body: "description edited",
  labels: "labels changed",
  milestone: "milestone changed",
};

/**
 * Replies to an answer, together: how many ask whoever answered something, and the first question,
 * so a question isn't lost among the replies that only report; undefined with none.
 */
export function repliesSummary(
  items: readonly ChangeFacts[],
  nameOf?: (id: number) => string | undefined,
): string | undefined {
  const replies = items.flatMap((c) => (c.kind === "replied" ? [c] : []));
  if (replies.length === 0) return undefined;
  const questions = replies.filter((c) => c.question !== null);
  const first = questions[0];
  if (first === undefined)
    return replies.length === 1
      ? "1 reply"
      : String(replies.length) + " replies";
  // Whoever asks is named with their question, so it isn't taken for another replier's.
  const who = nameOf?.(first.byId);
  const asks = who === undefined ? "asks you" : who + " asks you";
  return questions.length === 1
    ? (who === undefined ? "1 " + asks : asks) + ": " + String(first.question)
    : String(questions.length) +
        " questions for you; " +
        asks +
        ": " +
        String(first.question);
}

/** One change as a phrase; undefined when the reason already says it. */
function changeOf(c: ChangeFacts, reason: string): string | undefined {
  switch (c.kind) {
    case "assigned":
      if (c.on && reason === "assign") return undefined;
      return c.on ? "assigned to you" : "unassigned";
    case "review_requested":
      if (c.on && reason === "review_requested") return undefined;
      return c.on ? "review requested" : "review request withdrawn";
    case "comments":
      return c.count === 1
        ? "1 new comment"
        : String(c.count) + " new comments";
    case "mentioned":
      return reason === "mention" ? undefined : "you were mentioned";
    case "referenced":
      return c.from === "private"
        ? "mentioned in a private repository"
        : "mentioned in #" + String(c.number) + ": " + c.words;
    case "edited":
      return EDITED[c.field];
    case "state":
      return c.to === "open" ? "reopened" : c.to;
    case "draft":
      return c.on ? "back to draft" : "ready for review";
    case "reviewed":
      return c.verdict === "commented"
        ? "reviewed"
        : c.verdict.replace(/_/g, " ");
    case "asked":
      if (c.on && reason === "decision") return undefined;
      return c.on ? "decision asked of you" : "no longer asked of you";
    case "feedback":
      return "new feedback";
    case "merge_off":
      return c.what === "auto_merge"
        ? "auto-merge turned off when " + c.by + " stopped you"
        : "out of the merge queue when " + c.by + " stopped you";
    case "answered":
      return c.choice === null
        ? "the answer was taken back"
        : "answered: " + c.choice;
    case "told":
      return (
        "may reach " +
        (c.number === null ? "your work" : "#" + String(c.number)) +
        ": " +
        c.choice
      );
    case "replied":
      // Said for them all together, by repliesSummary.
      return undefined;
    case "recorded":
      return undefined;
    case "through":
      return "through " + c.app;
    case "head":
      return c.commits === undefined
        ? "new commits"
        : c.commits === 1
          ? "1 new commit"
          : String(c.commits) + " new commits";
    case "range":
      return c.total === 1 && c.paths[0] !== undefined
        ? c.paths[0] + " changed"
        : // A watch's why already names the directory ("Watching launch/").
          String(c.total) +
            " files changed" +
            (reason === "watch" ? "" : under(commonDir(c.paths)));
    case "next":
      if (c.on && reason === "next") return undefined;
      return c.on ? "you're next" : "no longer next";
    case "goal":
      return c.to === "" ? "cleared" : c.to;
    case "message":
      return undefined;
    case "said":
      // The title is what the hook said; the line names the hook.
      return reason === "hook" ? undefined : c.text;
    case "done":
      return c.what;
    case "event":
      return c.reason.replace(/_/g, " ");
  }
}

/** A watch's glob as Settings › Watching says it: "launch/" for `launch/**`, "everything" for `**`. */
function globWords(glob: string): string {
  if (glob === "**") return "everything";
  return glob.endsWith("/**") && !/[*?]/.test(glob.slice(0, -3))
    ? glob.slice(0, -2)
    : glob;
}

const under = (dir: string): string => (dir === "" ? "" : " under " + dir);

/** "src/" when every named path shares a directory; "" when they don't. */
function commonDir(paths: readonly string[]): string {
  const first = paths[0];
  if (first === undefined) return "";
  let dir = first.includes("/")
    ? first.slice(0, first.lastIndexOf("/") + 1)
    : "";
  for (const p of paths)
    while (dir !== "" && !p.startsWith(dir))
      dir = dir.slice(0, dir.slice(0, -1).lastIndexOf("/") + 1);
  return dir;
}

/**
 * "You were mentioned · 3 new comments from ana, bo". `shown` is who the reader already sees
 * named beside the line (the thread's actor): "from" with only them is left out.
 */
export function notificationSummary(s: SummaryFacts, shown?: string): string {
  const parts = [whyOf(s)];
  const replies = repliesSummary(s.change.items, s.nameOf);
  // A question names its asker itself: a list of everyone who replied after it would blur that.
  const asked = s.change.items.some(
    (c) => c.kind === "replied" && c.question !== null,
  );
  const said = (replies === undefined ? [] : [replies])
    .concat(
      s.change.items
        .filter(
          (c) =>
            c.kind === "through" ||
            // An answer says that it's decided, or open again.
            (!(c.kind === "state" && s.reason === "answer") &&
              !s.change.items.some((x) => x.kind === "recorded")),
        )
        .map((c) => changeOf(c, s.reason))
        .filter((p): p is string => p !== undefined),
    )
    .slice(0, 2);
  // Comments alone: no more names than comments (one comment has one author).
  const counted = s.change.items.flatMap((c) =>
    c.kind === "comments" ? [c.count] : [],
  );
  const comments =
    counted.length > 0 && counted.length === s.change.items.length
      ? counted.reduce((n, c) => n + c, 0)
      : Infinity;
  // A hook's notice is the hook's: whyOf names it and what set it off, not its actor.
  const people =
    s.reason === "hook"
      ? []
      : s.change.by.slice(0, Math.min(s.change.by.length, comments));
  const by = people.slice(0, 2);
  const onlyShown =
    shown !== undefined &&
    people.length === 1 &&
    people[0]?.toLowerCase() === shown.toLowerCase();
  const from =
    by.length > 0 && !onlyShown && !asked
      ? "from " + by.join(", ") + (people.length > 2 ? " and others" : "")
      : "";
  // "3 new comments from ana, bo"; with nothing else to say, "from planner".
  const what = [said.join(", "), from].filter((x) => x !== "").join(" ");
  if (what !== "") parts.push(what);
  return cut(parts.join(" · "), BODY_MAX);
}

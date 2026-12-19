// GitHub's notification threads and subscriptions, and our mutes and watches, copied field for
// field from the gateway (events/notifications.ts threadOut, api/v3-mutes.ts, api/v3-watches.ts
// watchOut, and push/copy.ts for a thread's `summary`). The values are the Inbox's (apps/repo's
// inbox/inbox.ts), read structurally; they carry ids, and a front hands the shapes the names its
// one bulk directory read found. A name it didn't find is left out, never invented.
import { issueSlug } from "@githost/lib/record-page";
import { iso } from "./time.ts";
import type { Account } from "./users.ts";

/** Something written on a subject: a comment, a line comment or a review (Inbox.Wrote). */
export interface WroteFacts {
  readonly kind: "wrote";
  readonly what: "comment" | "review_comment" | "review";
  readonly id: number;
  readonly by: number;
  readonly at: number;
  readonly words: string;
  readonly more: boolean;
  readonly passages: readonly string[];
}

/** One change to a subject since its reader last saw it (Inbox.Change). */
export type ChangeFacts =
  | {
      readonly kind: "referenced";
      readonly from: "here" | "public";
      readonly number: number;
      readonly title: string;
      readonly words: string;
      /** Another repository's id, when `from` is "public": its name is said with the number. */
      readonly repoId?: number | undefined;
    }
  | { readonly kind: "referenced"; readonly from: "private" }
  | { readonly kind: "referenced"; readonly from: "unchecked" }
  | { readonly kind: "assigned"; readonly on: boolean }
  | { readonly kind: "review_requested"; readonly on: boolean }
  | { readonly kind: "approval_requested" }
  | { readonly kind: "comments"; readonly count: number }
  | { readonly kind: "mentioned" }
  | WroteFacts
  | { readonly kind: "goal"; readonly to: string }
  | { readonly kind: "message"; readonly text: string }
  | {
      readonly kind: "edited";
      readonly field: "title" | "body" | "labels" | "milestone";
    }
  | {
      readonly kind: "state";
      readonly to: "open" | "closed" | "merged";
    }
  | { readonly kind: "draft"; readonly on: boolean }
  | {
      readonly kind: "reviewed";
      readonly verdict: "approved" | "changes_requested" | "commented";
    }
  /** A merge the agent had arranged here was put down when `by` stopped it. */
  | {
      readonly kind: "merge_off";
      readonly what: "auto_merge" | "queue";
      readonly by: string;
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
  /** Its repository couldn't be checked just now, so it says nothing of it (Inbox.Thread's `hidden`). */
  readonly hidden?: "unchecked" | undefined;
  readonly subject: {
    readonly type: string;
    readonly title: string;
    readonly url: string;
    /** An issue's, a pull request's or a numbered issue file's. */
    readonly number?: number | undefined;
  };
  readonly reason: string;
  readonly unread: boolean;
  readonly updatedAt: number;
  readonly lastReadAt: number | null;
  readonly actor: {
    readonly accountId: number;
    readonly kind: "User" | "Bot";
    readonly ownerId: number | null;
    /** The program a person did it through, their token's name then (githost#112). */
    readonly via?: string | undefined;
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
  /** The thread's repository's `owner/name` now, for its links; null for an account notice. */
  readonly fullName: string | null;
  /** The account an id names, from the front's one bulk directory read; undefined when it had none. */
  readonly people: (id: number) => Account | undefined;
  /** The reader's login, to quote the passage that mentions them; undefined when unknown. */
  readonly reader?: string | undefined;
  /** A repository's `owner/name` by id, for a reference from another one (the directory batch). */
  readonly repoName?: ((repoId: number) => string | undefined) | undefined;
  /** Whether an id names a retired agent (the directory batch knows); absent: none is. */
  readonly retired?: ((id: number) => boolean) | undefined;
}

/** Who caused a thread's latest update, as the gateway named them: an agent with its owner's login. */
export interface ThreadActor {
  readonly login: string;
  readonly type: string;
  readonly owner?: string | undefined;
  /** Ours, present only as true: an agent since retired. A person's Notifications leaves it out. */
  readonly retired?: true | undefined;
  /** Ours: the program a person did it through, their token's name (githost#112). */
  readonly via?: string | undefined;
}

const threadUrl = (origin: string, threadId: number): string =>
  origin + "/api/v3/notifications/threads/" + String(threadId);

/** A stored subject path's repository part: `/repos/<id>`, which names it by id. */
const BY_ID = /^\/repos\/\d+/;

/**
 * Where a subject whose repository has no name here is read: the reader's notifications. Its
 * by-id path is no page anyone can open (walker's, 2026-12-17: every issue file's link was a 404).
 */
const INBOX_PAGE = "/notifications";

/**
 * A by-id path's page, by the repository's name now: a commit's page is `/commit/<sha>` (the web's
 * `/commits` lists them), and a pull request's GitHub's `/pull/N`.
 */
function pageByName(stored: string, fullName: string): string {
  return stored
    .replace(BY_ID, "/" + fullName)
    .replace(/\/commits\/([0-9a-f]+)$/, "/commit/$1")
    .replace(/\/pulls\/(\d+)$/, "/pull/$1");
}

/** What a stored subject path names that GitHub's API serves: its kind and the rest after it. */
const API_KINDS =
  /^\/repos\/\d+\/(issues|pulls?|commits|compare|releases)\/([^?#]+)$/;

/**
 * A subject's two links. `url` is GitHub's: the API resource (`/api/v3/repos/<owner>/<name>/…`) a
 * client fetches, or null where there's none, as GitHub sends for a CheckSuite (an issue file, an
 * overlap, a run, an account notice). `html_url` is ours: the page a person opens, by the
 * repository's name now. The Inbox keeps paths by repository id, so a rename never breaks either.
 */
export function subjectLinks(
  origin: string,
  fullName: string | null,
  type: string,
  stored: string,
  number?: number,
): { readonly url: string | null; readonly html_url: string } {
  if (!stored.startsWith("/")) return { url: null, html_url: stored };
  if (!BY_ID.test(stored)) return { url: null, html_url: origin + stored };
  if (fullName === null) return { url: null, html_url: origin + INBOX_PAGE };
  // An issue file is the issue people read: its number's page, else the one at its path.
  const file = /^\/repos\/\d+\/record\/file\?path=([^#&]+)$/.exec(stored)?.[1];
  if (type === "File" && number !== undefined)
    return {
      url: null,
      html_url: origin + "/" + fullName + "/issues/" + String(number),
    };
  if (file !== undefined)
    return {
      url: null,
      html_url: origin + "/" + fullName + issuePage(decodeURIComponent(file)),
    };
  const page = pageByName(stored, fullName);
  const m = type === "CheckSuite" ? null : API_KINDS.exec(stored);
  const kind = m?.[1];
  const rest = m?.[2];
  if (kind === undefined || rest === undefined)
    return { url: null, html_url: origin + page };
  const api = kind === "pull" ? "pulls" : kind;
  return {
    url: origin + "/api/v3/repos/" + fullName + "/" + api + "/" + rest,
    html_url: origin + page,
  };
}

/** The thread's actor, or null when there's none or its name wasn't found. */
function actorOf<R>(t: ThreadFacts, s: ThreadShaping<R>): ThreadActor | null {
  if (t.actor === null) return null;
  const a = s.people(t.actor.accountId);
  if (a === undefined) return null;
  // The Inbox may not know an agent's owner; the agent's own name comes with one.
  const owner = t.actor.ownerId === null ? a.owner : s.people(t.actor.ownerId);
  const via = t.actor.via === undefined ? {} : { via: t.actor.via };
  const named: ThreadActor =
    owner === undefined || owner === null
      ? { login: a.login, type: t.actor.kind, ...via }
      : { login: a.login, type: t.actor.kind, owner: owner.login, ...via };
  return s.retired?.(t.actor.accountId) === true
    ? { ...named, retired: true }
    : named;
}

/** GitHub's notification thread, with our `actor`, `summary`, `message`, `watch` and `retired_mention`. */
export function threadShape<R>(t: ThreadFacts, s: ThreadShaping<R>) {
  const url = threadUrl(s.origin, t.threadId);
  const actor = actorOf(t, s);
  const retired =
    t.retiredMentionId === null ? undefined : s.people(t.retiredMentionId);
  const links = subjectLinks(
    s.origin,
    s.fullName,
    t.subject.type,
    t.subject.url,
    t.subject.number,
  );
  const said =
    t.change === null
      ? []
      : saidShape(t.change.items, links.html_url, s.reader, s.people);
  const facts: SummaryFacts | null =
    t.change === null
      ? null
      : {
          reason: t.reason,
          actor: actor ?? undefined,
          repoName: s.repoName,
          change: {
            by: t.change.by.flatMap((id) => {
              const p = s.people(id);
              return p === undefined ? [] : [p.login];
            }),
            items: t.change.items,
          },
        };
  return {
    id: String(t.threadId),
    /** null on an account notice or a message, which GitHub's list leaves out, and when hidden. */
    repository: s.repository,
    /**
     * Ours: `unchecked` when whether you can read its repository couldn't be checked just now, so it
     * shows no repository, title or words until it can. Absent otherwise. A thread in a repository you
     * can't read now isn't listed at all.
     */
    ...(t.hidden === undefined ? {} : { repository_hidden: t.hidden }),
    subject: {
      title: t.subject.title,
      ...links,
      latest_comment_url: null,
      type: t.subject.type,
    },
    reason: t.reason,
    /** Ours: how it asks to be heard (tierOf). */
    tier: tierOf(t.reason),
    unread: t.unread,
    updated_at: iso(t.updatedAt),
    last_read_at: iso(t.lastReadAt),
    url,
    subscription_url: url + "/subscription",
    /** Ours: who caused the latest update. */
    actor,
    /** Ours: what changed since you last saw it, in the words a push uses; null once read. */
    summary: facts === null ? null : notificationSummary(facts, actor?.login),
    /**
     * Ours: what changed, the first change alone (changeWords), for a line that says one thing and
     * says why it's yours elsewhere.
     */
    changed: facts === null ? null : changeWords(facts, actor?.login, 1),
    /** Ours: what was written since you last saw it, each by its own author, quoted (githost#96). */
    ...(said.length === 0 ? {} : { said }),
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
  /** The reader's login, to quote the passage that mentions them; undefined when unknown. */
  readonly reader?: string | undefined;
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

/** An issue file's page by its path: the issue as people read it (`/issues/<path>`), not the file. */
const issuePage = (path: string): string =>
  "/issues/" + issueSlug(path).split("/").map(encodeURIComponent).join("/");

/** The page to open: a numbered subject's by its repository's name now, else the subject's own. */
function pageOf(origin: string, repo: string, s: LineFacts["subject"]): string {
  // A subject by repository id whose repository has no name here has no page of its own.
  if (repo === "" && BY_ID.test(s.url)) return origin + INBOX_PAGE;
  if (s.number !== undefined && s.type === "PullRequest")
    return origin + "/" + repo + "/pull/" + String(s.number);
  // An issue file with a number is that issue, at its number's page like any other.
  if (s.number !== undefined && (s.type === "Issue" || s.type === "File"))
    return origin + "/" + repo + "/issues/" + String(s.number);
  if (s.type === "File" && s.path !== undefined)
    return origin + "/" + repo + issuePage(s.path);
  // Any other by-id path (a build, a commit): its page, by the repository's name now.
  if (repo !== "" && BY_ID.test(s.url)) return origin + pageByName(s.url, repo);
  return s.url.startsWith("/") ? origin + s.url : s.url;
}

/**
 * How a notification asks to be heard (product-head's rule, program#396): `ready_for_you` when
 * something is for the reader or said to them, `in_it` when it's said where they take part,
 * `machinery` for the rest. The receiver decides when to say it: githost publishes every one at once.
 */
export type Tier = "ready_for_you" | "in_it" | "machinery";

/**
 * How long a reason's line settles before it's told (the Inbox's slots): an ask briefly, what's said
 * a little longer, a board's move and a file's edit longest, so ten comments in a minute are one line.
 */
export type SettleKind = "ask" | "comment" | "board" | "file";

/** What a reason is: the one place each property is decided (MECHANISMS.md §6). */
export interface ReasonProps {
  /** GitHub's own reason (`true`), or one githost adds. */
  readonly github: boolean;
  /**
   * Ready for you, in it, or machinery. Ready for you is both what a person's Notifications puts
   * first and what wakes a sleeping agent: one property, so a page and an agent can't disagree.
   */
  readonly tier: Tier;
  /**
   * Said or asked of the recipient by someone who'd want it heard, rather than what it follows or
   * its own affairs: a retired agent's heir is handed these, and an unread one rings again.
   */
  readonly addressed: boolean;
  /** How long its line settles (the Inbox's slots). */
  readonly settle: SettleKind;
  /** Whether an event's payload may tell an account by this reason (notify's `tell`). */
  readonly told: boolean;
}

/**
 * Every notification reason, GitHub's and githost's, with its properties. The order is priority:
 * the reason that names a thread when several changed, a request above what's said to you, so a
 * request never folds silently under a comment.
 */
export const REASONS = {
  goal: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "ask",
    told: false,
  },
  message: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: false,
  },
  key_ask: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: false,
  },
  invitation: {
    github: true,
    tier: "ready_for_you",
    addressed: false,
    settle: "ask",
    told: false,
  },
  budget: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "ask",
    told: false,
  },
  // The account's own news: an agent stopped or failed, a plan's notice, a database near its cap.
  // Each is the person's to act on, and an agent that made agents wakes for its report's failure.
  account: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "file",
    told: false,
  },
  watch_done: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "ask",
    told: false,
  },
  delegated: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: true,
  },
  review_requested: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: true,
  },
  approval_requested: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: true,
  },
  assign: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: true,
  },
  goal_closed: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "file",
    told: true,
  },
  next: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "board",
    told: true,
  },
  mention: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "comment",
    told: true,
  },
  team_mention: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "comment",
    told: true,
  },
  // A build of the reader's own work failed.
  ci_activity: {
    github: true,
    tier: "ready_for_you",
    addressed: false,
    settle: "file",
    told: true,
  },
  comment: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "comment",
    told: true,
  },
  hook: {
    github: false,
    tier: "in_it",
    addressed: false,
    settle: "comment",
    told: false,
  },
  // GitHub's subscription (a cross-reference, a thread one is subscribed to). For agents only, also an
  // overlap or a guidance change (overlap-ops.ts tells agents with open work, never a person): it
  // doesn't wake, and reaches a running agent's session at its next delivery (requirements §6).
  subscribed: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "comment",
    told: false,
  },
  watch: {
    github: false,
    tier: "in_it",
    addressed: false,
    settle: "board",
    told: false,
  },
  state_change: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "file",
    told: true,
  },
  manual: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "file",
    told: false,
  },
  author: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "file",
    told: false,
  },
} as const satisfies Readonly<Record<string, ReasonProps>>;

/** A notification reason: one of REASONS. */
export type Reason = keyof typeof REASONS;

/** Every reason, in priority order. */
export const REASON_NAMES = Object.keys(REASONS) as readonly Reason[];

export const isReason = (v: unknown): v is Reason =>
  typeof v === "string" && Object.hasOwn(REASONS, v);

/** A reason's properties; undefined for a string that isn't one. */
export const reasonOf = (reason: string): ReasonProps | undefined =>
  isReason(reason) ? REASONS[reason] : undefined;

/** The reasons that are ready for you: first on a person's Notifications, and what wakes an agent. */
export const READY_FOR_YOU: readonly Reason[] = REASON_NAMES.filter(
  (r) => REASONS[r].tier === "ready_for_you",
);

/** Whether a reason's line wakes a sleeping agent: exactly when it's ready for you. */
export const wakes = (reason: string): boolean =>
  reasonOf(reason)?.tier === "ready_for_you";

/** A reason's tier; a string that isn't a reason is machinery. */
export const tierOf = (reason: string): Tier =>
  reasonOf(reason)?.tier ?? "machinery";

/** A reason's place in priority, lower first; a string that isn't a reason comes last. */
export const priorityOf = (reason: string): number =>
  isReason(reason) ? REASON_NAMES.indexOf(reason) : REASON_NAMES.length;

/** Where a written text is on its subject's page, as GitHub anchors it. */
function anchorOf(w: WroteFacts): string {
  switch (w.what) {
    case "comment":
      return "#issuecomment-" + String(w.id);
    case "review_comment":
      return "#discussion_r" + String(w.id);
    case "review":
      return "#pullrequestreview-" + String(w.id);
  }
}

/** Whether `passage` @mentions `login` (a login's `/` included, so `@ann` isn't `@ann/bot`). */
function names(passage: string, login: string): boolean {
  const at = "@" + login.toLowerCase();
  const text = passage.toLowerCase();
  for (let i = text.indexOf(at); i >= 0; i = text.indexOf(at, i + 1)) {
    const after = text.charAt(i + at.length);
    if (!/[\w/-]/.test(after)) return true;
  }
  return false;
}

/**
 * What was written on a subject since its reader last saw it, oldest first, each by its own author
 * (githost#96): the opening words, or, where it @mentions the reader, the paragraph that does. A text
 * whose author has left the directory is said with no author rather than another's.
 */
export function saidShape(
  items: readonly ChangeFacts[],
  page: string,
  reader: string | undefined,
  people: (id: number) => Account | undefined,
) {
  return items
    .filter((c): c is WroteFacts => c.kind === "wrote")
    .toSorted((a, b) => a.at - b.at)
    .map((w) => {
      const passage =
        reader === undefined
          ? undefined
          : w.passages.find((p) => names(p, reader));
      return {
        kind: w.what === "review" ? "review" : "comment",
        author: people(w.by)?.login ?? null,
        quote: passage ?? w.words,
        more: passage === undefined ? w.more : passage !== w.words || w.more,
        mentions_you: passage !== undefined,
        url: page + anchorOf(w),
        at: iso(w.at),
      };
    });
}

/** The changes that what was written says whole, with its authors. */
const WRITTEN: readonly ChangeFacts["kind"][] = [
  "wrote",
  "comments",
  "mentioned",
];

/** One subject in a delivery: a pointer, not the content; a message's is its sender and text. */
function lineShape(t: LineFacts, repo: string, s: DeliveryShaping) {
  const url = pageOf(s.origin, repo, t.subject);
  const said = saidShape(t.change?.items ?? [], url, s.reader, s.people);
  // Who did the rest: what was written names its own authors, and a mention is in what was written.
  // A place in line names no mover (docs/program/issues.md, "Who hears"): "you're next", not who
  // dragged the card that put you there.
  const items = t.change?.items ?? [];
  const by =
    (said.length > 0 && items.every((c) => WRITTEN.includes(c.kind))) ||
    (items.length > 0 && items.every((c) => c.kind === "next"))
      ? []
      : (t.change?.by ?? []).flatMap((id) => s.people(id)?.login ?? []);
  const words = t.change?.text ?? "";
  const done = t.change?.items.find((c) => c.kind === "done");
  const actor = actorOf(t, {
    origin: s.origin,
    repository: null,
    fullName: null,
    people: s.people,
  });
  const retired =
    t.retiredMentionId === null ? undefined : s.people(t.retiredMentionId);
  return {
    thread: String(t.threadId),
    reason: t.reason,
    tier: tierOf(t.reason),
    updated_at: iso(t.updatedAt),
    subject: {
      type: LINE_TYPES[t.subject.type] ?? t.subject.type.toLowerCase(),
      /** "" for a subject with no repository: a goal, a message. */
      repo,
      ...(t.subject.number === undefined ? {} : { number: t.subject.number }),
      ...(t.subject.path === undefined ? {} : { path: t.subject.path }),
      title: t.subject.title,
      url,
    },
    /** The net change since the agent last read the subject. */
    change:
      done?.kind === "done"
        ? doneWords(done, by)
        : words === ""
          ? t.reason.replace(/_/g, " ")
          : words + (by.length === 0 ? "" : " by " + by.join(", ")),
    /** What was written, each by its own author, quoted (githost#96). */
    ...(said.length === 0 ? {} : { said }),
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
                  /** The program a person sent it through, their token's name: "<login> via <via>" (githost#112). */
                  ...(actor.via === undefined ? {} : { via: actor.via }),
                  /** Whether the sender is the agent's own person: an organization has several owners. */
                  your_person: t.relation === "person",
                  /** An agent of another owner. */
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
 * GitHub's repository subscription: `subscribed` is watching the repository, since `watchingSince`
 * (the Repo's row); `ignored` is a mute of it (the Inbox's).
 */
export function repoSubscriptionShape(
  origin: string,
  fullName: string,
  mute: Pick<MuteFacts, "createdAt"> | undefined,
  watchingSince: number | null,
) {
  const url = origin + "/api/v3/repos/" + fullName;
  return {
    subscribed: watchingSince !== null,
    ignored: mute !== undefined,
    reason: null,
    created_at: iso(mute?.createdAt ?? watchingSince ?? undefined),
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
  /** A repository's `owner/name` by id, for a reference from another one; undefined when unknown. */
  readonly repoName?: ((repoId: number) => string | undefined) | undefined;
}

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
    case "approval_requested":
      return "Waits for your approval to run";
    case "author":
      return "You opened it";
    case "comment":
      return "You commented";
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
      return "You closed or reopened it";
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
 * Where a subject was mentioned, as a line says it: the issue by its number and title, never the
 * sentence's raw Markdown (what was written is quoted on its own), and the other repository by name
 * where it's known ("octo/other#114 “Spend”"), else "another repository's #114" (program#393).
 */
export function referencedWords(
  c: Extract<ChangeFacts, { readonly kind: "referenced" }>,
  repoName?: (repoId: number) => string | undefined,
): string {
  if (c.from === "private") return "mentioned in a private repository";
  if (c.from === "unchecked")
    return "mentioned in a repository that couldn't be checked just now";
  const name =
    c.from === "public" && c.repoId !== undefined
      ? repoName?.(c.repoId)
      : undefined;
  const where =
    c.from === "here"
      ? "#"
      : name === undefined
        ? "another repository's #"
        : name + "#";
  const title = c.title.replace(/\s+/g, " ").trim();
  return (
    "mentioned in " +
    where +
    String(c.number) +
    (title === "" ? "" : " “" + title + "”")
  );
}

/** One change as a phrase; undefined when the reason already says it. */
function changeOf(
  c: ChangeFacts,
  reason: string,
  repoName?: (repoId: number) => string | undefined,
): string | undefined {
  switch (c.kind) {
    case "assigned":
      if (c.on && reason === "assign") return undefined;
      return c.on ? "assigned to you" : "unassigned";
    case "review_requested":
      if (c.on && reason === "review_requested") return undefined;
      return c.on ? "review requested" : "review request withdrawn";
    case "approval_requested":
      return reason === "approval_requested"
        ? undefined
        : "its workflows wait for your approval";
    case "comments":
      return c.count === 1
        ? "1 new comment"
        : String(c.count) + " new comments";
    case "mentioned":
      return reason === "mention" ? undefined : "you were mentioned";
    case "referenced":
      return referencedWords(c, repoName);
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
    case "merge_off":
      return c.what === "auto_merge"
        ? "auto-merge turned off when " + c.by + " stopped you"
        : "out of the merge queue when " + c.by + " stopped you";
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
    // Quoted on its own (saidShape, and a summary's quote).
    case "wrote":
      return undefined;
    case "said":
      // The title is what the hook said; the line names the hook.
      return reason === "hook" ? undefined : c.text;
    case "done":
      return c.what;
    case "event":
      // Said once: "Subscribed · subscribed" read the reason twice.
      return c.reason === reason ? undefined : c.reason.replace(/_/g, " ");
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
  const what = changeWords(s, shown);
  return cut([whyOf(s), what].filter((x) => x !== "").join(" · "), BODY_MAX);
}

/**
 * What changed, without why it's yours: "3 new comments from ana, bo", or "" when nothing says
 * more than the reason. A person's Notifications leads with this for what's only for their
 * information: why they follow a thread is the Participating view's business.
 */
export function changeWords(
  s: SummaryFacts,
  shown?: string,
  /** How many changes to say: a line that says one reason (Notifications) asks for 1. */
  most = 2,
): string {
  const said = s.change.items
    .map((c) => changeOf(c, s.reason, s.repoName))
    .filter((p): p is string => p !== undefined)
    .slice(0, most);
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
    by.length > 0 && !onlyShown
      ? "from " + by.join(", ") + (people.length > 2 ? " and others" : "")
      : "";
  // "3 new comments from ana, bo"; with nothing else to say, "from planner".
  return [said.join(", "), from].filter((x) => x !== "").join(" ");
}

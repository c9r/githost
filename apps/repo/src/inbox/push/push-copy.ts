// A push's words (the gateway's push/copy.ts: design-director's, reviewed by brand-lead). Title: the
// subject as people know it, its title cut to about 40 characters. Body: one line, why it's yours,
// then what changed. No emoji, no exclamation marks, no "githost:" prefix. The Inbox holds ids, not
// names, so a title has no repository name and a body names no one; a front that wants them
// resolves the ids.
import type { Push } from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import type { Settled } from "../slots/slots-ops.ts";
import { repliesSummary } from "@githost/github-shapes/notifications";

const TITLE_MAX = 40;
const BODY_MAX = 140;

const cut = (s: string, n: number): string =>
  s.length <= n ? s : s.slice(0, Math.max(1, n - 1)).trimEnd() + "…";

/** "#12 Cache lookups for an hour"; a subject with no number, its title alone. */
function titleOf(s: Settled): string {
  const head =
    s.subject.number === undefined ? "" : "#" + String(s.subject.number) + " ";
  return head + cut(s.subject.title, Math.max(12, TITLE_MAX - head.length));
}

/**
 * It tells a decision's asker what came of it: only a decision is decided or given feedback, and
 * its asker hears of both as a change or a comment.
 */
const toAsker = (s: Settled): boolean =>
  s.change.items.some(
    (c) => c.kind === "feedback" || (c.kind === "state" && c.to === "decided"),
  );

/** Why it's yours, in GitHub's words for the reason. */
function whyOf(s: Settled): string {
  switch (s.reason) {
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
      const said = s.change.items.find((c) => c.kind === "said");
      return said?.kind === "said"
        ? "register.ts's hook " +
            said.hook +
            (said.on === null ? "" : ", " + said.on)
        : "A hook in this repository";
    }
    case "state_change":
      return toAsker(s) ? "You asked" : "You closed or reopened it";
    case "delegated":
      return "An agent you made";
    case "watch": {
      const range = s.change.items.find((c) => c.kind === "range");
      const glob = range?.kind === "range" ? range.globs?.[0] : undefined;
      return glob === undefined ? "Watching" : "Watching " + globWords(glob);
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
      return "Message";
    case "watch_done":
      return "You asked to be told";
    case "reply":
      return "Replies to your answer";
    case "subscribed":
    case "manual":
      return "Subscribed";
    default:
      return s.reason.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  }
}

const EDITED: Readonly<
  Record<Extract<Inbox.Change, { kind: "edited" }>["field"], string>
> = {
  title: "title edited",
  body: "description edited",
  labels: "labels changed",
  milestone: "milestone changed",
};

/** One change as a phrase; undefined when the reason already says it. */
function phraseOf(c: Inbox.Change, reason: string): string | undefined {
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
        ? "auto-merge turned off"
        : "out of the merge queue";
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
      // Said for them all together, in bodyOf.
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
        : String(c.total) + " files changed";
    case "next":
      if (c.on && reason === "next") return undefined;
      return c.on ? "you're next" : "no longer next";
    case "goal":
      return c.to === "" ? "cleared" : c.to;
    case "message":
      return undefined;
    case "said":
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

/** "You were mentioned · 3 new comments". */
function bodyOf(s: Settled): string {
  const replies = repliesSummary(s.change.items);
  const said = s.change.items
    .filter(
      (c) =>
        c.kind === "through" ||
        // An answer says that it's decided, or open again.
        (!(c.kind === "state" && s.reason === "answer") &&
          !s.change.items.some((x) => x.kind === "recorded")),
    )
    .map((c) => phraseOf(c, s.reason))
    .filter((p): p is string => p !== undefined)
    .slice(0, 2);
  const all = replies === undefined ? said : [replies, ...said].slice(0, 2);
  return cut(
    [whyOf(s), ...(all.length > 0 ? [all.join(", ")] : [])].join(" · "),
    BODY_MAX,
  );
}

/** Where a push opens: the subject's page (a path); a message, its thread in the Inbox. */
function linkOf(s: Settled): string {
  if (s.subject.type === "Message")
    return "/notifications/" + String(s.threadId);
  try {
    const u = new URL(s.subject.url, "https://githost.invalid");
    return u.pathname + u.search + u.hash;
  } catch {
    return "/notifications";
  }
}

function pushOf(s: Settled): Push {
  return {
    key: s.key,
    title: titleOf(s),
    body: bodyOf(s),
    url: linkOf(s),
    threadId: s.threadId,
    at: s.at,
  };
}

/** Past a device's cap in one drain, instead of them: "7 updates", the newest two titles as the body. */
function summaryOf(count: number, titles: readonly string[]): Push {
  return {
    key: "githost:summary",
    title: count === 1 ? "1 update" : String(count) + " updates",
    body: cut(titles.slice(0, 2).join(" · "), BODY_MAX),
    url: "/notifications",
    threadId: 0,
    at: 0,
  };
}

/** "Send a test" on the settings page. */
function testPush(deviceName: string, now: number): Push {
  return {
    key: "githost:test",
    title: "Test notification",
    body: "Notifications reach " + deviceName + " like this.",
    url: "/settings/notifications",
    threadId: 0,
    at: now,
  };
}

export { bodyOf, pushOf, summaryOf, testPush, titleOf };

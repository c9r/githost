// A push's words (the gateway's push/copy.ts: design-director's, reviewed by brand-lead). Title: the
// subject as people know it, its title cut to about 40 characters. Body: one line, why it's yours,
// then what changed. No emoji, no exclamation marks, no "githost:" prefix. The Inbox holds ids, not
// names, so a title has no repository name and a body names no one; a front that wants them
// resolves the ids.
import type { Push } from "../inbox-context.ts";
import type * as Inbox from "../inbox.ts";
import type { Settled } from "../slots/slots-ops.ts";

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
      return "You commented";
    case "hook": {
      const said = s.change.items.find((c) => c.kind === "said");
      return said?.kind === "said"
        ? "register.ts's hook " +
            said.hook +
            (said.on === null ? "" : ", " + said.on)
        : "A hook in this repository";
    }
    case "state_change":
      return "You closed or reopened it";
    case "delegated":
      return "An agent you made";
    case "watch": {
      const range = s.change.items.find((c) => c.kind === "range");
      const glob = range?.kind === "range" ? range.globs?.[0] : undefined;
      return glob === undefined ? "Watching" : "Watching " + globWords(glob);
    }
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

/**
 * A quoted sentence as plain words for a one-line summary: Markdown's emphasis, code ticks, links
 * and list or quote markers dropped, so "*hooks-lead, 2026-12-17*" reads as words, not asterisks.
 */
function plainWords(md: string): string {
  return md
    .replace(/^\s*(?:[-*+]|\d+\.|>)\s+/, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=$|[^\w*])/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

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
        : "mentioned in #" +
            String(c.number) +
            (c.from === "public" ? " of another repository" : "") +
            ": " +
            plainWords(c.words);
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
        ? "auto-merge turned off"
        : "out of the merge queue";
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
    // Quoted on its own (quoteOf): a body says one thing someone wrote, the latest.
    case "wrote":
      return undefined;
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

/**
 * The latest thing written, in quotes: for a mention, the passage that mentions someone (the Inbox
 * doesn't know names, so the first; a mention of the reader is its likeliest), else its opening words.
 */
function quoteOf(s: Settled): string | undefined {
  const latest = s.change.items
    .filter((c): c is Inbox.Wrote => c.kind === "wrote")
    .reduce<Inbox.Wrote | undefined>(
      (a, c) => (a === undefined || c.at >= a.at ? c : a),
      undefined,
    );
  if (latest === undefined) return undefined;
  const mention = s.reason === "mention" || s.reason === "team_mention";
  const words = (mention ? latest.passages[0] : undefined) ?? latest.words;
  return "\u201c" + words.replace(/\s+/g, " ").trim() + "\u201d";
}

/** "You were mentioned · 3 new comments · “Can you look at…”". */
function bodyOf(s: Settled): string {
  const all = s.change.items
    .map((c) => phraseOf(c, s.reason))
    .filter((p): p is string => p !== undefined)
    .slice(0, 2);
  const quote = quoteOf(s);
  return cut(
    [
      whyOf(s),
      ...(all.length > 0 ? [all.join(", ")] : []),
      ...(quote === undefined ? [] : [quote]),
    ].join(" · "),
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

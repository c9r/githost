// A push's words (design-director's, reviewed by brand-lead; program project/notify
// notebooks/push.md "Copy"). Title: the subject as people know it, cut to about 40 characters
// in its title, never in the repository or number. Body: one line, why it's yours, then what
// changed. No emoji, no exclamation marks, no "githost:" prefix (the icon says that).

import type { Settled, Change } from "../events/channels";
import type { Push } from "./channel";

export const TITLE_MAX = 40;
const BODY_MAX = 140;

const cut = (s: string, n: number): string =>
  s.length <= n ? s : `${s.slice(0, Math.max(1, n - 1)).trimEnd()}…`;

/** "atlas #12 Cache lookups for an hour", "plans · launch/STATUS.md": the title only is cut. */
export function titleOf(s: Settled): string {
  // A subject with no repository (a goal, a message): its title alone.
  const repo = s.repo.full_name.split("/").pop();
  const head =
    repo === undefined || repo === ""
      ? ""
      : s.subject.number !== undefined
        ? `${repo} #${s.subject.number} `
        : `${repo} · `;
  return head + cut(s.subject.title, Math.max(12, TITLE_MAX - head.length));
}

/** Why it's yours, in GitHub's words for the reason. */
export function whyOf(
  s: Pick<Settled, "reason" | "actor" | "change" | "login">,
): string {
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
      return "You commented";
    case "hook": {
      // Named for the hook, on the push it reacted to (the actor's owner: events/notify.ts).
      const said = s.change.items.find((c) => c.kind === "said");
      const hook =
        said?.kind === "said"
          ? `register.ts's hook ${said.hook}`
          : "A hook in this repository";
      const pusher = s.actor?.owner;
      return pusher !== undefined ? `${hook}, on ${pusher}'s push` : hook;
    }
    case "state_change":
      return "You closed or reopened it";
    case "delegated": {
      // It concerns an agent: named, with who made it (brand: never "your agent", never "owned
      // by"). The delivery's actor carries its maker when the actor is an agent (events/notify.ts).
      const a = s.actor;
      if (a?.owner === undefined) return "An agent you made";
      const you =
        s.login !== undefined &&
        s.login.toLowerCase() === a.owner.toLowerCase();
      return `${a.login}, an agent ${you ? "you" : a.owner} made`;
    }
    case "watch": {
      const range = s.change.items.find((c) => c.kind === "range");
      const glob = range?.globs?.[0];
      const what =
        glob !== undefined ? globWords(glob) : commonDir(range?.paths ?? []);
      return what !== "" ? `Watching ${what}` : "Watching";
    }
    case "decision":
      return "Decision needed";
    case "next":
      return "You're next";
    case "goal_closed":
      return "Goal closed: confirm it";
    case "goal":
      return "Your goal";
    case "message":
      // The title is the message's first line; the body names its sender ("Message · from bo").
      return "Message";
    case "subscribed":
    case "manual":
      return "Subscribed";
    default:
      return reason.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  }
}

const EDITED: Record<Extract<Change, { kind: "edited" }>["field"], string> = {
  title: "title edited",
  body: "description edited",
  labels: "labels changed",
  milestone: "milestone changed",
};

/** One change, as a phrase ("3 new comments", "closed"); undefined when the reason already says it. */
export function changeOf(c: Change, reason: string): string | undefined {
  switch (c.kind) {
    case "assigned":
      if (c.on && reason === "assign") return undefined;
      return c.on ? "assigned to you" : "unassigned";
    case "review_requested":
      if (c.on && reason === "review_requested") return undefined;
      return c.on ? "review requested" : "review request withdrawn";
    case "comments":
      return c.count === 1 ? "1 new comment" : `${c.count} new comments`;
    case "mentioned":
      return reason === "mention" ? undefined : "you were mentioned";
    case "edited":
      return EDITED[c.field];
    case "state":
      return c.to === "open" ? "reopened" : c.to;
    case "asked":
      if (c.on && reason === "decision") return undefined;
      return c.on ? "decision asked of you" : "no longer asked of you";
    case "feedback":
      return "new feedback";
    case "head":
      return c.commits === undefined
        ? "new commits"
        : c.commits === 1
          ? "1 new commit"
          : `${c.commits} new commits`;
    case "range":
      return c.total === 1 && c.paths[0] !== undefined
        ? `${c.paths[0]} changed`
        : // A watch's why already names the directory ("Watching launch/").
          `${c.total} files changed${reason === "watch" ? "" : under(commonDir(c.paths))}`;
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

const under = (dir: string) => (dir !== "" ? ` under ${dir}` : "");

/** "src/" when every named path shares a directory; "" when they don't. */
function commonDir(paths: string[]): string {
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

/** "You were mentioned · 3 new comments from ana, bo". */
export function bodyOf(
  s: Pick<Settled, "reason" | "actor" | "change" | "login">,
  /** Who the reader already sees named beside the line (the Inbox row's actor): "from" alone
   *  with only them is left out, rather than naming them twice. A push names everyone. */
  shown?: string,
): string {
  const parts = [whyOf(s)];
  const said = s.change.items
    .map((c) => changeOf(c, s.reason))
    .filter((p): p is string => p !== undefined)
    .slice(0, 2);
  // Comments alone: no more names than comments (one comment has one author).
  const counted = s.change.items.filter((c) => c.kind === "comments");
  const comments =
    counted.length > 0 && counted.length === s.change.items.length
      ? counted.reduce((n, c) => n + c.count, 0)
      : Infinity;
  // A hook's notice is the hook's: whyOf names it and the push, not its actor.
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
      ? `from ${by.join(", ")}${people.length > 2 ? " and others" : ""}`
      : "";
  // "3 new comments from ana, bo"; with nothing else to say, "from planner".
  const what = [said.join(", "), from].filter((x) => x !== "").join(" ");
  if (what !== "") parts.push(what);
  return cut(parts.join(" · "), BODY_MAX);
}

/** Where a push opens: the subject's page on githost (its html URL, as a path). */
export function linkOf(s: Settled): string {
  try {
    const u = new URL(s.subject.url, "https://githost.invalid");
    return u.pathname + u.search + u.hash;
  } catch {
    return "/notifications";
  }
}

export function pushOf(s: Settled): Push {
  return {
    key: s.key,
    title: titleOf(s),
    body: bodyOf(s),
    // A message opens where it's read whole and answered: its thread in the Inbox.
    url:
      s.subject.type === "Message" ? `/notifications/${s.thread}` : linkOf(s),
    thread: s.thread,
    at: s.at,
  };
}

/** Past a device's cap in one turn, instead of them: "7 updates", with the newest two subjects as the body. */
export function summaryOf(count: number, titles: string[]): Push {
  return {
    key: "githost:summary",
    title: count === 1 ? "1 update" : `${count} updates`,
    body: cut(titles.slice(0, 2).join(" · "), BODY_MAX),
    url: "/notifications",
    thread: 0,
    at: 0,
  };
}

/** "Send a test" on the settings page. */
export function testPush(deviceName: string, now: number): Push {
  return {
    key: "githost:test",
    title: "Test notification",
    body: `Notifications reach ${deviceName} like this.`,
    url: "/settings/notifications",
    thread: 0,
    at: now,
  };
}

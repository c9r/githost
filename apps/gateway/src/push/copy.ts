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
  const repo = s.repo?.full_name.split("/").pop();
  const head =
    repo === undefined
      ? ""
      : s.subject.number !== undefined
        ? `${repo} #${s.subject.number} `
        : `${repo} · `;
  return head + cut(s.subject.title, Math.max(12, TITLE_MAX - head.length));
}

/** Why it's yours, in GitHub's words for the reason. */
export function whyOf(reason: string): string {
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
    case "state_change":
      return "You changed its state";
    case "delegated":
      return "Your agent's";
    case "watch":
      return "Your watch";
    case "decision":
      return "Asked of you";
    case "subscribed":
    case "manual":
      return "You're watching";
    default:
      return reason.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  }
}

const short = (oid: string) => oid.slice(0, 7);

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
      return "edited";
    case "head":
      return `new commits, now ${short(c.to)}`;
    case "range":
      return c.total === 1 && c.paths[0] !== undefined
        ? `${c.paths[0]} changed`
        : `${c.total} files changed${commonDir(c.paths)}`;
    case "board":
      return `moved to ${c.to}`;
    case "event":
      return c.reason.replace(/_/g, " ");
  }
}

/** " under src/" when every named path shares a directory. */
function commonDir(paths: string[]): string {
  const first = paths[0];
  if (first === undefined) return "";
  let dir = first.includes("/")
    ? first.slice(0, first.lastIndexOf("/") + 1)
    : "";
  for (const p of paths)
    while (dir !== "" && !p.startsWith(dir))
      dir = dir.slice(0, dir.slice(0, -1).lastIndexOf("/") + 1);
  return dir !== "" ? ` under ${dir}` : "";
}

/** "You were mentioned · 3 new comments from ana, bo". */
export function bodyOf(s: Settled): string {
  const parts = [whyOf(s.reason)];
  const said = s.change.items
    .map((c) => changeOf(c, s.reason))
    .filter((p): p is string => p !== undefined)
    .slice(0, 2);
  let what = said.join(", ");
  const by = s.change.by.slice(0, 2);
  if (what !== "" && by.length > 0)
    what += ` from ${by.join(", ")}${s.change.by.length > 2 ? " and others" : ""}`;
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
    url: linkOf(s),
    thread: s.thread,
    at: s.at,
  };
}

/** Past a device's cap in one turn: "7 more updates", with the top two subjects as the body. */
export function summaryOf(count: number, titles: string[]): Push {
  return {
    key: "githost:summary",
    title: count === 1 ? "1 more update" : `${count} more updates`,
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
    body: `This is how updates will reach ${deviceName}`,
    url: "/settings/notifications",
    thread: 0,
    at: now,
  };
}

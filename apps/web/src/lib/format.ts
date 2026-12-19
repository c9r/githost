export const short = (oid: string | null | undefined, n = 8) =>
  oid !== null && oid !== undefined ? oid.slice(0, n) : "";
export const ZERO = "0000000000000000000000000000000000000000";
export const isZero = (oid: string | null | undefined) =>
  oid === null || oid === undefined || oid === "" || /^0+$/.test(oid);

/** A branch's or tag's short name, as git takes it in a ref: `refs/tags/v1` → `v1` (refName labels it "tag v1"). */
export const shortRef = (ref: string) =>
  ref.replace(/^refs\/(heads|tags)\//, "");

/** `refs/heads/main` → `main`; tags and other refs keep enough to stay unambiguous. */
export function refName(ref: string): string {
  if (ref.startsWith("refs/heads/")) return ref.slice(11);
  if (ref.startsWith("refs/tags/")) return `tag ${ref.slice(10)}`;
  // A pull request's head: refs/pull/<n>/head as clients see it, refs/reviews/<n> in older rows.
  const pr = /^refs\/(?:pull\/(\d+)\/head|reviews\/(\d+))$/.exec(ref);
  if (pr !== null) return `pull request #${pr[1] ?? pr[2]}`;
  return ref;
}

/** A ref log reason as a label says it ("by pull request"): `review` is the old name for `pull_request`. */
export const reasonLabel = (reason: string) =>
  reason === "review" || reason === "pull_request" ? "pull request" : reason;

export const subject = (message: string) => message.split("\n", 1)[0] ?? "";
export const bodyOf = (message: string) =>
  message.split("\n").slice(1).join("\n").trim();

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

// ---- Time zones. A moment a person reads is in their own zone (design-head, 2026-12-17: never in
// UTC). In the browser that's the browser's zone. On the server it's the zone the request carries
// (lib/zone.ts: the `tz` cookie each page sets, else Cloudflare's guess from the address), read
// per request through zoneSource; undefined is a render that mustn't depend on who asked (a cached
// stranger's page, a prerendered one), where a moment reads relative and the browser writes the
// rest in its own zone (Layout's script, `<time data-f>`). Calendar days (a due date, an API's
// YYYY-MM-DD) are no moment, and never shift: shortDate reads them as written.

/** The zone this render writes moments in, or undefined where it doesn't know. */
let zoneSource: () => string | undefined = () =>
  "document" in globalThis
    ? Intl.DateTimeFormat().resolvedOptions().timeZone
    : undefined;
/** Where the server reads each request's zone (lib/zone.ts, once per isolate: a reader, never a zone). */
export function setZoneSource(source: () => string | undefined): void {
  zoneSource = source;
}
/** The zone moments are written in now; undefined when unknown. */
export const currentZone = (): string | undefined => zoneSource();

/** The calendar day a moment falls on, in `zone` (UTC where it's unknown): the fields to write it with. */
const dayFormat = (
  zone: string | undefined,
  o: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat("en-US", { ...o, timeZone: zone ?? "UTC" });

/** A moment as people read it, in their zone: "Nov 24, 2026, 3:00 AM PST", the year always (it's
 * hover text, read without the page's context), and the zone, so a guessed one shows. Where the
 * zone is unknown, how long ago, in words ("3 hours ago"); the browser writes it out. */
export function moment(ms: number, now = Date.now()): string {
  const zone = currentZone();
  if (zone === undefined) return relativeWords(ms, now);
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
    timeZoneName: "short",
  }).format(ms);
}
/** A moment's time of day, in the reader's zone: "3:00 AM PST"; relative ("in 5 min") where it's unknown. */
export function clock(ms: number, now = Date.now()): string {
  const zone = currentZone();
  if (zone === undefined) return relative(ms, now);
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
    timeZoneName: "short",
  }).format(ms);
}
/** A moment's time of day alone ("6:03 AM"), in the reader's zone, for a page that says its day and
 * zone elsewhere (the session page's conversation); relative where the zone isn't known. */
export function timeOfDay(ms: number, now = Date.now()): string {
  const zone = currentZone();
  if (zone === undefined) return relative(ms, now);
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
  }).format(ms);
}
/** The day a moment fell on, written out, in American English: "December 3, 2026", in the reader's
 * zone. The locale is explicit so a runtime's default can't change it. */
export function longDate(ms: number): string {
  return dayFormat(currentZone(), {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(ms);
}
/** The day a moment fell on, short, in the reader's zone: "Dec 7, 2026" (a day's heading). */
export function dayOf(ms: number): string {
  return dayFormat(currentZone(), {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(ms);
}
/** The day a moment fell on, as shortDate writes a day ("Dec 20", the year when it isn't this one), in the reader's zone. */
export function momentDay(ms: number, now = Date.now()): string {
  const year = dayFormat(currentZone(), { year: "numeric" });
  const thisYear = year.format(ms) === year.format(now);
  return dayFormat(currentZone(), {
    month: "short",
    day: "numeric",
    ...(thisYear ? {} : { year: "numeric" }),
  }).format(ms);
}

/** The day someone chose, written out ("December 20, 2026"), from the end of that day the API
 * keeps (lib/keys-form.ts readUntil: 23:59:59.999 UTC of the day chosen). A day, so in no zone. */
export function longDay(ms: number): string {
  return dayFormat(undefined, {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(ms);
}

/** A calendar date (YYYY-MM-DD), short: "Dec 20", with the year when it isn't this one ("Dec 20,
 * 2027"). A day, not a moment: it reads as written, in no zone; anything unreadable comes back as written. */
export function shortDate(day: string, now = Date.now()): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) return day;
  const thisYear =
    new Date(ms).getUTCFullYear() === new Date(now).getUTCFullYear();
  return new Date(ms).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(thisYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  });
}

/** The number and its unit never part at a line's end: a no-break space joins them ("5\u00a0d ago"). */
const NBSP = "\u00a0";

export function relative(ms: number, now = Date.now()): string {
  const ahead = ms > now;
  const s = Math.round(Math.abs(now - ms) / 1000);
  if (s < 45) return "just now"; // either way: a few seconds ahead is clock skew, not a future
  const say = (n: number, unit: string) =>
    ahead ? `in${NBSP}${n}${NBSP}${unit}` : `${n}${NBSP}${unit} ago`;
  const m = Math.round(s / 60);
  if (m < 60) return say(m, "min");
  const h = Math.round(m / 60);
  if (h < 24) return say(h, "h");
  const d = Math.round(h / 24);
  if (d < 30) return say(d, "d");
  // Past a month, the day in the site's form ("Nov 10", the year when it isn't this one), as day
  // groups and dates write it (design-head, 2026-12-15), never the raw ISO day: the reader's day.
  return momentDay(ms, now);
}

/** How long something has gone on since `ms`: "for 14 h", and past a month "since Nov 10". */
export function lasting(ms: number, now = Date.now()): string {
  const r = relative(ms, now);
  return r.endsWith(" ago")
    ? `for ${r.slice(0, -" ago".length)}`
    : r === "just now"
      ? r
      : `since ${r}`;
}

/** relative(), in words ("10 days ago", "3 hours ago"): beside a written-out date, where "10 d ago" looks clipped. */
export function relativeWords(ms: number, now = Date.now()): string {
  const ahead = ms > now;
  const s = Math.round(Math.abs(now - ms) / 1000);
  if (s < 45) return "just now"; // either way: a few seconds ahead is clock skew, not a future
  const n = (k: number, unit: string) => {
    const words = `${k}${NBSP}${unit}${k === 1 ? "" : "s"}`;
    return ahead ? `in${NBSP}${words}` : `${words} ago`;
  };
  const m = Math.round(s / 60);
  if (m < 60) return n(m, "minute");
  const h = Math.round(m / 60);
  if (h < 24) return n(h, "hour");
  const d = Math.round(h / 24);
  if (d < 30) return n(d, "day");
  return `on ${longDate(ms)}`;
}

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function hue(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

/** Identity, not status: eight hues that never meet the state colors (no greens, no reds, no
 *  ambers, no olive or tan beside them): teal-slate, slate, steel, indigo, iris, plum, mauve and
 *  rose-mauve. One per name, always the
 *  same, wherever a mark is drawn (IdentityMark, the activity feed). */
const IDENTITY_TONES = [200, 215, 235, 255, 275, 300, 325, 345];
export const identityHue = (name: string): number =>
  pick(IDENTITY_TONES, hue(name));

/** `xs[i mod length]`: a choice from a fixed, non-empty list. */
export function pick<T>(xs: readonly T[], i: number): T {
  const x = xs[i % xs.length];
  if (x === undefined) throw new RangeError(`pick: an empty list`);
  return x;
}

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
/** `plural` with the count grouped for reading: "1,319 commits". */
export const counted = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** What a ref update did; an id is null where it was taken back and the reader can't write. */
export function describeUpdate(
  old: string | null,
  neu: string | null,
): "created" | "deleted" | "updated" {
  if (old !== null && isZero(old)) return "created";
  if (neu !== null && isZero(neu)) return "deleted";
  return "updated";
}

/** The API names clone URLs by the host it was reached on (an internal binding for the UI); show this site's origin. */
export function cloneUrl(url: string, origin: string): string {
  try {
    const u = new URL(url);
    return origin + u.pathname;
  } catch {
    return url;
  }
}

// ---- URLs. Every link in the UI is built here, so moving to GitHub's scheme is one change.
// Routes, GitHub's scheme (docs/contributing/ui.md, "URLs"). `repo` is the repository's handle as the API
// gives it: `name` for acceptance's repositories, `owner/name` for everyone else's. Its pages
// live at `/<owner>/<repo>` (pages/[owner]/[repo]); `/r/<name>` redirects there.

const seg = (s: string) => encodeURIComponent(s);
/** Encode each path segment of an `owner/name`, keeping the slash between them. */
const repoSeg = (repo: string) => repo.split("/").map(seg).join("/");

/** Target: `/` (the dashboard). */
export const dashboardPath = () => "/";
/** The built-in org that owns the acceptance repositories, whose handles are bare names. */
export const ACCEPTANCE = "acceptance";
/** `/<owner>/<repo>`. A bare name is acceptance's. */
export const repoPath = (repo: string) =>
  `/${repoSeg(repo.includes("/") ? repo : `${ACCEPTANCE}/${repo}`)}`;
/** The repository handle a `/<owner>/<repo>/…` page is for: the API's name for it. */
export const repoParam = (p: Record<string, string | undefined>) =>
  p.owner === ACCEPTANCE ? p.repo! : `${p.owner}/${p.repo}`;
/** `/<login>`: a user's profile, as on GitHub, or an organization's. An owned agent's login has its
 *  owner's before a slash (`ada/builder-1`), which nobody else's can: its page is agentPath's, so a
 *  caller that doesn't know whose login it holds still links to a page. */
export const profilePath = (login: string): string =>
  login.includes("/") ? agentPath(login) : `/${seg(login)}`;
/** A login from a route's param. An owned agent's page is `/agents/<owner>/<name>`, and a link that
 *  encodes the slash (`/agents/ada%2Fada-runs`) reaches the same page, its param still encoded. */
export const loginParam = (s: string | undefined): string => {
  try {
    return decodeURIComponent(s ?? "");
  } catch {
    return s ?? "";
  }
};
/**
 * `/agents/<login>`: an agent's page; an owned agent's is `/agents/<owner>/<name>` (pages/agents/
 * [...name].astro). A user's login here answers 301 to profilePath.
 */
export const agentPath = (login: string) => `/agents/${repoSeg(login)}`;
/** An agent's machine: its files and a shell, for a person who may steer it (program#394). */
export const codespacePath = (login: string) => `${agentPath(login)}/codespace`;
/** An agent's Sessions tab, with an optional form or confirmation (`start`, `goal`, `confirm=renew`). Target: `/agents/<name>?tab=sessions…`. */
export const sessionsPath = (login: string, q: Record<string, string> = {}) =>
  `${agentPath(login)}?${new URLSearchParams({ tab: "sessions", ...q })}`;
/** One session's page: its facts and its transcript. Target: `/agents/<name>/sessions/<id>`. */
export const sessionPath = (login: string, id: string) =>
  `${agentPath(login)}/sessions/${seg(id)}`;
/** Runners in settings: yours (`/settings/runners`) or an organization's (`/orgs/<org>/settings/runners`); one runner with `id`. */
export const runnersPath = (org?: string | null, id?: string | null) =>
  `${org !== undefined && org !== null && org !== "" ? `/orgs/${seg(org)}/settings/runners` : "/settings/runners"}${id !== undefined && id !== null && id !== "" ? `/${seg(id)}` : ""}`;
/** An account's page when its kind is known: an agent's at agentPath, anyone else's at profilePath. */
export const accountPath = (login: string, kind?: string | null) =>
  kind === "agent" || kind === "Bot" ? agentPath(login) : profilePath(login);
/** Target: `/<org>`. */
export const orgPath = (org: string) => `/${seg(org)}`;
/** An owner's Projects, GitHub's: `/orgs/<org>/projects` or `/users/<user>/projects`. */
export const ownerProjectsPath = (kind: "orgs" | "users", login: string) =>
  `/${kind}/${seg(login)}/projects`;
/** Target: `/orgs/<org>/teams[/<slug>]`. */
export const teamPath = (org: string, slug?: string) =>
  `/orgs/${seg(org)}/teams${slug !== undefined && slug !== "" ? `/${seg(slug)}` : ""}`;
/** Create a repository: `/new`, optionally `?owner=<org>`. */
/** Create an organization. */
export const newOrgPath = () => "/organizations/new";
export const newRepoPath = (owner?: string) =>
  `/new${owner !== undefined && owner !== "" ? `?${new URLSearchParams({ owner })}` : ""}`;
/** The organizations the signed-in account belongs to (GitHub: /settings/organizations). */
export const yourOrgsPath = () => "/orgs";
/** Target: `/orgs/<org>/people`. */
/** An organization's settings (owners): base role, people, teams. GitHub: /organizations/<org>/settings. */
/** An org's agents (members see them; owners manage them). */
export const orgAgentsPath = (org: string, q?: Record<string, string>) =>
  `/orgs/${seg(org)}/agents${q !== undefined ? `?${new URLSearchParams(q)}` : ""}`;
export const orgSettingsPath = (org: string, q?: Record<string, string>) =>
  `/orgs/${seg(org)}/settings${q !== undefined ? `?${new URLSearchParams(q)}` : ""}`;
/** An organization's agents to manage, its owners' (Settings › Agents). */
export const orgAgentsSettingsPath = (
  org: string,
  q?: Record<string, string>,
) =>
  `/orgs/${seg(org)}/settings/agents${q !== undefined ? `?${new URLSearchParams(q)}` : ""}`;
export const orgPeoplePath = (org: string) => `/orgs/${seg(org)}/people`;
/** The signed-in person's settings: `/settings[/profile|repositories|watching|notifications|sign-in|tokens|connections|agents|runners|plan]`. */
export const settingsPath = (
  section?:
    | "profile"
    | "repositories"
    | "watching"
    | "notifications"
    | "sign-in"
    | "tokens"
    | "connections"
    | "agents"
    | "runners"
    | "billing",
) => `/settings${section !== undefined ? `/${section}` : ""}`;
/** The notifications inbox (platform). */
export const notificationsPath = () => "/notifications";
/** Search (search stream); `q` is the query. */
/** A repository's own search (`/:owner/:repo/search`), with a query and a kind. */
export function repoSearchPath(
  repo: string,
  q?: string,
  type?: string,
): string {
  const p = new URLSearchParams();
  if (q !== undefined && q !== "") p.set("q", q);
  if (type !== undefined && type !== "") p.set("type", type);
  const s = p.toString();
  return `${repoPath(repo)}/search${s !== "" ? `?${s}` : ""}`;
}
/** The page handle for an API full name: acceptance's repositories go by their bare name. */
export const repoHandle = (fullName: string) =>
  fullName.toLowerCase().startsWith(`${ACCEPTANCE}/`)
    ? fullName.slice(ACCEPTANCE.length + 1)
    : fullName;
export function searchPath(q?: string, type?: string): string {
  const p = new URLSearchParams();
  if (q !== undefined && q !== "") p.set("q", q);
  if (type !== undefined && type !== "") p.set("type", type);
  const s = p.toString();
  return `/search${s !== "" ? `?${s}` : ""}`;
}
/** Target: your repositories (GitHub: `/<login>?tab=repositories`). */
export const reposPath = () => "/repos";
/** Pull requests across the repositories you can read. */
export const pullsPath = (state?: string) =>
  `/pulls${state !== undefined && state !== "" ? `?state=${seg(state)}` : ""}`;
/** Agents and people who share a repository with you. */
export const agentsPath = () => "/agents";
/** The live activity feed. */
export const activityPath = () => "/activity";

/** Target: `/<owner>/<repo>/commit/<sha>`. */
export const commitPath = (repo: string, oid: string) =>
  `${repoPath(repo)}/commit/${oid}`;
/**
 * A commit of pull request `pull`: commitPath's page, and for one from a fork the pull's number too,
 * since until it's merged the commit is only in the fork.
 */
export const pullCommitPath = (
  repo: string,
  pull: { number: number; head: { fork?: boolean | undefined } },
  oid: string,
) =>
  commitPath(repo, oid) +
  (pull.head.fork === true ? `?pull=${pull.number}` : "");
/** Target: `/<owner>/<repo>/commits/<ref>`. */
export function commitsPath(
  repo: string,
  q: {
    ref?: string | null | undefined;
    after?: string | null | undefined;
    path?: string | null | undefined;
    cursor?: string | null | undefined;
    /** "1": merge commits listed too (they're left out by default). */
    merges?: string | null | undefined;
  } = {},
): string {
  const p = new URLSearchParams();
  for (const k of ["ref", "path", "after", "cursor", "merges"] as const) {
    const v = q[k];
    if (v !== undefined && v !== null && v !== "") p.set(k, v);
  }
  const s = p.toString();
  return `${repoPath(repo)}/commits${s !== "" ? `?${s}` : ""}`;
}
/** A repository's Activity, GitHub's address for its pushes, merges, branch creations and
 *  deletions, or one ref's (a branch's history of tips), with any of the page's own query
 *  (`before`, `confirm=restore&archive=`). Unfiltered it shows branches and tags; `all` adds every
 *  other ref (queue places, locks, pull requests' refs). */
export const repoActivityPath = (
  repo: string,
  ref: string | null | undefined,
  q: {
    before?: number | undefined;
    confirm?: string;
    archive?: string;
    done?: string;
    failed?: string;
    all?: boolean;
  } = {},
) => {
  const p = new URLSearchParams();
  if (ref !== null && ref !== undefined && ref !== "") p.set("ref", ref);
  else if (q.all === true) p.set("refs", "all");
  if (q.before !== undefined && q.before !== 0)
    p.set("before", String(q.before));
  for (const k of ["confirm", "archive", "done", "failed"] as const) {
    const v = q[k];
    if (v !== undefined && v !== "") p.set(k, v);
  }
  const s = p.toString();
  return `${repoPath(repo)}/activity${s !== "" ? `?${s}` : ""}`;
};
/** A list's filters as a query string (empty values left out). */
function query(q: object): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q))
    if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s !== "" ? `?${s}` : "";
}
export interface ListFilter {
  state?: string | undefined;
  label?: string | undefined;
  assignee?: string | undefined;
  milestone?: string | undefined;
  author?: string | undefined;
  page?: number | undefined;
}
/** Target: `/<owner>/<repo>/pulls`. */
export const repoPullsPath = (repo: string, state?: string | ListFilter) =>
  `${repoPath(repo)}/pulls${query(typeof state === "string" ? { state } : (state ?? {}))}`;
/** Target: `/<owner>/<repo>/pull/<n>` (also the old review pages' successor). */
export const pullPath = (repo: string, id: string | number) =>
  `${repoPath(repo)}/pull/${seg(String(id))}`;
/** Target: `/<owner>/<repo>/pull/<n>/commits`. */
export const pullCommitsPath = (repo: string, id: string | number) =>
  `${pullPath(repo, id)}/commits`;
/** Target: `/<owner>/<repo>/pull/<n>/files`. */
export const pullFilesPath = (repo: string, id: string | number) =>
  `${pullPath(repo, id)}/files`;
/** Today's name for a pull request page. */
export const reviewPath = pullPath;
/** Target: `/<owner>/<repo>/issues`, with filters. */
export const repoIssuesPath = (repo: string, f: ListFilter = {}) =>
  `${repoPath(repo)}/issues${query({ ...f })}`;
/** Target: `/<owner>/<repo>/issues/new`. */
export const newIssuePath = (repo: string) => `${repoPath(repo)}/issues/new`;
/** Target: `/<owner>/<repo>/issues/<n>`. */
export const issuePath = (repo: string, n: string | number) =>
  `${repoPath(repo)}/issues/${seg(String(n))}`;
/** Target: `/<owner>/<repo>/actions` (ci). */
export const repoActionsPath = (repo: string) => `${repoPath(repo)}/actions`;
/** The runs list, filtered (`workflow` id, `branch`, `actor`, `status`, `page`). Target: `/<owner>/<repo>/actions?…`. */
export function actionsPath(
  repo: string,
  q: Record<string, string | number | null | undefined> = {},
): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q))
    if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return `${repoActionsPath(repo)}${s !== "" ? `?${s}` : ""}`;
}
/** A workflow run (an earlier attempt with `attempt`). Target: `/<owner>/<repo>/actions/runs/<id>[/attempts/<n>]`. */
export const runPath = (repo: string, id: string | number, attempt?: number) =>
  `${repoActionsPath(repo)}/runs/${seg(String(id))}${attempt !== undefined && attempt !== 0 ? `?attempt=${attempt}` : ""}`;
/** The GitHub-shaped API of a repository (`/api/v3/repos/<owner>/<name>`); flat names are acceptance's. */
export const ciApiPath = (repo: string) =>
  `/api/v3/repos/${repo.includes("/") ? repoSeg(repo) : `acceptance/${seg(repo)}`}`;
/** An artifact's ZIP, from its run's page (GitHub's URL). */
export const artifactPath = (
  repo: string,
  run: string | number,
  id: string | number,
) => `${runPath(repo, run)}/artifacts/${seg(String(id))}`;
/** A job and its log. Target: `/<owner>/<repo>/actions/runs/<run>/job/<id>`. */
export const jobPath = (repo: string, id: string | number) =>
  `${repoActionsPath(repo)}/jobs/${seg(String(id))}`;
/** A check run reported through the API, and what it wrote (GitHub's html_url). Target: `/<owner>/<repo>/runs/<id>`. */
export const checkPath = (repo: string, id: string | number) =>
  `${repoPath(repo)}/runs/${seg(String(id))}`;

/** What a check's name links to: what it needs of the check. */
export interface CheckLinked {
  readonly id: number;
  readonly details_url: string | null;
  readonly workflow_run_id: number | null;
  readonly output: {
    readonly summary: string | null;
    readonly text: string | null;
    readonly annotations_count: number;
  };
}

/**
 * Where a check's name leads: a workflow job's page; a reported check's own page, when it wrote
 * more than its title; else the tool's own page, an http(s) address only; else nowhere.
 */
export function checkHref(repo: string, c: CheckLinked): string | null {
  if (c.workflow_run_id !== null) return jobPath(repo, c.id);
  const o = c.output;
  const wrote = (t: string | null) => t !== null && t !== "";
  if (wrote(o.summary) || wrote(o.text) || o.annotations_count > 0)
    return checkPath(repo, c.id);
  return c.details_url !== null && /^https?:\/\//.test(c.details_url)
    ? c.details_url
    : null;
}

/**
 * A run's, job's, step's or check's state as one StateLabel key: the conclusion once
 * completed, else the status.
 */
export function ciState(
  status: string,
  conclusion: string | null | undefined,
): string {
  if (status !== "completed")
    return status === "in_progress"
      ? "in_progress"
      : status === "waiting"
        ? "waiting"
        : "queued";
  return conclusion ?? "neutral";
}
/**
 * A finished job's steps as they ended. If the runner went quiet, githost ends the job (failure, or
 * cancelled) but its open step stays "in progress": that step ends with the job, at the job's end.
 */
export function settledSteps<
  S extends {
    status: string;
    conclusion: string | null;
    completed_at: string | null;
  },
>(job: {
  status: string;
  conclusion: string | null;
  completed_at: string | null;
  steps: S[];
}): S[] {
  if (job.status !== "completed") return job.steps;
  return job.steps.map((s) =>
    s.status === "completed"
      ? s
      : {
          ...s,
          status: "completed",
          conclusion:
            s.status === "queued"
              ? "skipped"
              : job.conclusion === "cancelled"
                ? "cancelled"
                : "failure",
          completed_at: s.status === "queued" ? null : job.completed_at,
        },
  );
}
/** What a run's title says: what ran (display_title) when it says more than the workflow's name. */
export const runTitle = (r: {
  name: string;
  run_number: number;
  display_title?: string | undefined;
}) =>
  r.display_title !== undefined &&
  r.display_title !== "" &&
  r.display_title !== r.name
    ? r.display_title
    : `${r.name} #${r.run_number}`;
/** The word a person reads for a ciState. */
export const ciWord = (state: string) =>
  (
    {
      in_progress: "in progress",
      timed_out: "timed out",
      action_required: "needs action",
      cancelled: "canceled",
      success: "success",
      failure: "failure",
    } as Record<string, string>
  )[state] ?? state.replace(/_/g, " ");

/** "1 m 05 s", "42 s", "2 h 03 m": an elapsed time. */
export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0)
    return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} m ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} m`;
}
/** From `start` to `end` (ISO strings), or to `now` while running. */
export function span(
  start: string | null | undefined,
  end: string | null | undefined,
  now = Date.now(),
): string {
  if (start === null || start === undefined || start === "") return "";
  const a = Date.parse(start);
  const b =
    end !== null && end !== undefined && end !== "" ? Date.parse(end) : now;
  return duration(b - a);
}
/** How long a run, job or check took, or "didn't start" for one canceled before it began
 *  (queued and canceled, or a merge group torn down: no start, or under a second): "0 s" would say
 *  it ran. While it runs (`done` false), the time so far. */
export function took(
  start: string | null | undefined,
  end: string | null | undefined,
  done: boolean,
  conclusion?: string | null,
  now = Date.now(),
): string {
  if (
    done &&
    conclusion === "cancelled" &&
    (start === null ||
      start === undefined ||
      start === "" ||
      end === null ||
      end === undefined ||
      end === "" ||
      Date.parse(end) - Date.parse(start) < 1000)
  )
    return DIDNT_START;
  return span(start, done ? end : null, now);
}
export const DIDNT_START = "didn't start";
/** ISO string → milliseconds (for Time). */
export const ms = (at: string | null | undefined): number | null =>
  at !== null && at !== undefined && at !== "" ? Date.parse(at) : null;
/** Target: `/<owner>/<repo>/settings[/access|branches|actions|keys]`. */
export const repoSettingsPath = (
  repo: string,
  section?:
    | "access"
    | "branches"
    | "actions"
    | "keys"
    | "mirror"
    | "security_analysis",
) => `${repoPath(repo)}/settings${section !== undefined ? `/${section}` : ""}`;
/** Target: `/<owner>/<repo>/tree/<ref>/<path>`. */
/** The branches page: every branch, its tip and protection. */
/** A repository's People: everyone with a role on it, and from where (`/<owner>/<repo>/people`). */
export function peoplePath(repo: string, after?: string | null): string {
  return `${repoPath(repo)}/people${after !== undefined && after !== null && after !== "" ? `?${new URLSearchParams({ after })}` : ""}`;
}
/** A repository's rules as anyone who reads it sees them, or one by its ruleset id: GitHub's addresses. */
export const rulesPath = (repo: string, id?: number): string =>
  `${repoPath(repo)}/rules${id === undefined ? "" : `/${String(id)}`}`;
/** A repository's forks, as GitHub's address for them. */
export const forksPath = (repo: string): string => `${repoPath(repo)}/forks`;
/** GitHub's "Create a new fork" page, and where it posts. */
export const forkPath = (repo: string): string => `${repoPath(repo)}/fork`;
/** Where Sync fork posts. */
export const syncForkPath = (repo: string): string => `${repoPath(repo)}/sync`;
export function branchesPath(repo: string): string {
  return `${repoPath(repo)}/branches`;
}
/** New branch, from `from`, going on to its files: the branches page's form (the branch picker's link). */
export function newBranchPath(repo: string, from: string): string {
  return `${branchesPath(repo)}?${new URLSearchParams({ new: "1", next: "files", from })}`;
}

/** The Tags page: tags newest first, each with its commit and release. */
export const tagsPath = (repo: string) => `${repoPath(repo)}/tags`;
/** The Releases list (newest first). */
export const releasesPath = (repo: string) => `${repoPath(repo)}/releases`;
/** The Deployments page: each environment with its newest deployment. */
export const deploymentsPath = (repo: string) =>
  `${repoPath(repo)}/deployments`;
/**
 * An environment's deployments, newest first, as GitHub's environment html_url names the page:
 * `/<owner>/<repo>/deployments/activity_log?environments_filter=<name>`.
 */
export const environmentPath = (repo: string, name: string) =>
  `${deploymentsPath(repo)}/activity_log?${new URLSearchParams({ environments_filter: name })}`;
/** "Draft a new release", its tag filled in when it's given. */
export const newReleasePath = (repo: string, tag?: string) =>
  `${releasesPath(repo)}/new${tag === undefined ? "" : `?${new URLSearchParams({ tag })}`}`;
/** A release's editor, as GitHub's address for it: `/<owner>/<repo>/releases/edit/<tag>`. */
export const editReleasePath = (repo: string, tag: string) =>
  `${releasesPath(repo)}/edit/${tag.split("/").map(encodeURIComponent).join("/")}`;
/** A release's page, as its html_url names it: `/<owner>/<repo>/releases/tag/<tag>` (slashes kept). */
export const releasePath = (repo: string, tag: string) =>
  `${releasesPath(repo)}/tag/${tag.split("/").map(encodeURIComponent).join("/")}`;

export function treePath(repo: string, ref: string, path = ""): string {
  const q = new URLSearchParams({ ref });
  if (path !== "") q.set("path", path);
  return `${repoPath(repo)}/tree?${q}`;
}
/** Target: `/<owner>/<repo>/blob/<ref>/<path>`. */
export function blobPath(repo: string, ref: string, path: string): string {
  return `${repoPath(repo)}/blob?${new URLSearchParams({ ref, path })}`;
}

/** GitHub's pencil: the editor on `path` at `branch` (pages/[owner]/[repo]/edit.astro). */
export function editPath(repo: string, branch: string, path: string): string {
  return `${repoPath(repo)}/edit?${new URLSearchParams({ ref: branch, path })}`;
}
/** "Add file" › "Create new file": the editor on a new file in the folder `dir` at `branch`. */
export function addFilePath(repo: string, branch: string, dir = ""): string {
  const q = new URLSearchParams({ ref: branch, new: "1" });
  if (dir !== "") q.set("path", dir);
  return `${repoPath(repo)}/edit?${q}`;
}
/** "Add file" › "Upload files" into the folder `dir` at `branch`. */
export function uploadPath(repo: string, branch: string, dir = ""): string {
  const q = new URLSearchParams({ ref: branch });
  if (dir !== "") q.set("path", dir);
  return `${repoPath(repo)}/upload?${q}`;
}

/**
 * A ref name shortened in the middle, keeping what differs: `agents/migration/billing-regions`
 * → `agents/…/billing-regions`. Refs in one table usually share a prefix, so cutting the end (a
 * CSS ellipsis) hides the part that tells them apart. Returns the name unchanged when it fits.
 */
export function middleRef(name: string, max = 28): string {
  if (name.length <= max) return name;
  const parts = name.split("/");
  const last = parts.at(-1)!;
  if (parts.length > 2) {
    const s = `${parts[0]}/…/${last}`;
    if (s.length <= max) return s;
  }
  if (last.length + 2 <= max) return `…/${last}`;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  return `${name.slice(0, head)}…${name.slice(name.length - (keep - head))}`;
}
/** Target: `/<owner>/<repo>/blame/<ref>/<path>`. */
export function blamePath(repo: string, ref: string, path: string): string {
  return `${repoPath(repo)}/blame?${new URLSearchParams({ ref, path })}`;
}
/** Target: `/<owner>/<repo>/compare/<base>...<head>`. */
export function comparePath(
  repo: string,
  base?: string | null,
  head?: string | null,
): string {
  const q = new URLSearchParams();
  if (base !== undefined && base !== null && base !== "") q.set("base", base);
  if (head !== undefined && head !== null && head !== "") q.set("head", head);
  const s = q.toString();
  return `${repoPath(repo)}/compare${s !== "" ? `?${s}` : ""}`;
}
/** A download of the tree at `ref`, next to the repository's pages (pages/[owner]/[repo]/archive). */
export function archivePath(
  repo: string,
  ref: string,
  format: "tar.gz" | "zip",
): string {
  return `${repoPath(repo)}/archive/${ref.split("/").map(encodeURIComponent).join("/")}.${format}`;
}
/** The /api listing of a directory at `ref` (JSON; up to 10,000 entries, docs/API.md). */
export function treeApiPath(repo: string, ref: string, path = ""): string {
  const q = new URLSearchParams({ ref });
  if (path !== "") q.set("path", path);
  return `/api/repos/${seg(repo)}/tree?${q}`;
}
/** The raw bytes of a file at `ref`, next to the repository's pages (pages/[owner]/[repo]/raw.ts). */
export function rawPath(repo: string, ref: string, path: string): string {
  return `${repoPath(repo)}/raw?${new URLSearchParams({ ref, path })}`;
}

/** A branch's merge queue page (GitHub's /<owner>/<repo>/queue/<branch>). */
export const queuePath = (repo: string, branch: string) =>
  `${repoPath(repo)}/queue/${branch
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/")}`;

/**
 * An agent's name as it reads beside its owner (design-head): "builder-1" where "for ada" follows
 * or is said, the full "ada/builder-1" anywhere else. `owner` undefined: the full name.
 */
export const agentShown = (login: string, owner: string | undefined): string =>
  owner !== undefined && login.startsWith(`${owner}/`)
    ? login.slice(owner.length + 1)
    : login;

/**
 * Whether whom an agent acts for goes without saying (#392 item 4: "plat-record for githost" on
 * every row): it's the owner of the repository the agent acted in (`where`, "owner/name" or an
 * owner), the viewer, or the account that owns the viewer (an agent's own owner). Anywhere else, an
 * agent from another owner in your repository, the owner is said. Pure.
 */
export function ownerObvious(
  owner: string,
  where: string | undefined,
  me: { readonly name: string; readonly kind: string } | null,
): boolean {
  if (where !== undefined && (where === owner || where.startsWith(`${owner}/`)))
    return true;
  if (me === null) return false;
  if (me.name === owner) return true;
  return me.kind === "agent" && me.name.startsWith(`${owner}/`);
}

/** A Project's page: GitHub's, under its owner's kind. */
export const projectHref = (p: {
  readonly ownerType: "User" | "Organization";
  readonly ownerLogin: string;
  readonly number: number;
}): string =>
  `/${p.ownerType === "Organization" ? "orgs" : "users"}/${encodeURIComponent(p.ownerLogin)}/projects/${p.number}`;

// The issues aspect's request parsing: bodies and query strings read once at the edge into the
// types the ops take. A body this deploy can't read is a 400 contract error, never a guess; unknown
// fields are ignored (tolerant readers). The pulls aspect reuses the field readers.
import { HttpError } from "@githost/lib/http-error";
import { MAX_PAGE } from "../repo/repo.ts";
import type * as CrossRefsPort from "../repo/cross-refs-port.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_MENTION_TEAMS } from "../tenant/reach/reach.ts";
import * as Issues from "./issues.ts";
import type * as IssuesSql from "./issues-sql.ts";

type Body = Readonly<Record<string, unknown>>;

function contract(message: string): never {
  throw new HttpError({ status: 400, type: "contract", message });
}

function isRecord(v: unknown): v is Body {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function record(v: unknown): Body {
  return isRecord(v) ? v : contract("Body must be an object");
}

function str(v: unknown, field: string): string {
  return typeof v === "string" ? v : contract(field + " must be a string");
}

function optStr(v: unknown, field: string): string | undefined {
  return v === undefined ? undefined : str(v, field);
}

function nullableStr(v: unknown, field: string): string | null | undefined {
  return v === null ? null : optStr(v, field);
}

/** An issue type by name or id, null for none; undefined when absent. */
function typeRefOf(v: unknown): Issues.TypeRef | null | undefined {
  if (typeof v === "number") return id(v, "type");
  return nullableStr(v, "type");
}

/** Main's caps on collab strings (gateway issues/http.ts str): past one, 422 before anything is stored. */
const MAX_TEXT = 65_536;
const MAX_PATH = 4096;
const MAX_NAME = 100;
const MAX_LIST = 100;

function within<T extends string | null | undefined>(
  v: T,
  field: string,
  max: number,
): T {
  if (typeof v === "string" && v.length > max)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `${field} is at most ${String(max)} characters`,
    });
  return v;
}

/** A list of short strings (assignees' logins, labels): at most MAX_LIST of at most MAX_NAME each. */
function names(v: string[] | undefined, field: string): string[] | undefined {
  if (v === undefined) return v;
  if (v.length > MAX_LIST)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `${field} has at most ${String(MAX_LIST)} entries`,
    });
  v.forEach((x, i) => within(x, `${field}[${String(i)}]`, MAX_NAME));
  return v;
}

function bool(v: unknown, field: string): boolean {
  return typeof v === "boolean" ? v : contract(field + " must be a boolean");
}

function optBool(v: unknown, field: string): boolean | undefined {
  return v === undefined ? undefined : bool(v, field);
}

function id(v: unknown, field: string): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0
    ? v
    : contract(field + " must be a positive integer");
}

function optId(v: unknown, field: string): number | undefined {
  return v === undefined ? undefined : id(v, field);
}

function millis(v: unknown, field: string): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : contract(field + " must be a time in milliseconds");
}

function ids(v: unknown, field: string): number[] {
  if (!Array.isArray(v)) return contract(field + " must be an array");
  return v.map((x: unknown, i) => id(x, field + "[" + String(i) + "]"));
}

function optIds(v: unknown, field: string): number[] | undefined {
  return v === undefined ? undefined : ids(v, field);
}

/** Mentions a text's notifications count, at most: the rest are ignored, as GitHub does. */
const MENTIONS_MAX = 50;

/** A text's mentions: account ids, each once, the first MENTIONS_MAX of them. */
function mentionIds(v: unknown, field: string): number[] | undefined {
  const all = optIds(v, field);
  return all === undefined
    ? undefined
    : [...new Set(all)].slice(0, MENTIONS_MAX);
}

function strs(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) return contract(field + " must be an array");
  return v.map((x: unknown, i) => str(x, field + "[" + String(i) + "]"));
}

function optStrs(v: unknown, field: string): string[] | undefined {
  return v === undefined ? undefined : strs(v, field);
}

/**
 * The teams a text @mentions, as slugs of the repository owner's org (`@org/slug`): the caller
 * finds them, and notify expands them through the org's Tenant. The first MAX_MENTION_TEAMS.
 */
function teamSlugs(b: Readonly<Record<string, unknown>>): readonly string[] {
  // Past MAX_MENTION_TEAMS the rest are left out, as main's readersOf did.
  return (optStrs(b["mentionedTeams"], "mentionedTeams") ?? []).slice(
    0,
    MAX_MENTION_TEAMS,
  );
}

function oneOf<T extends string>(
  values: readonly T[],
  v: unknown,
  field: string,
): T {
  const found = values.find((x) => x === v);
  return found ?? contract(field + " must be one of " + values.join(", "));
}

function optOneOf<T extends string>(
  values: readonly T[],
  v: unknown,
  field: string,
): T | undefined {
  return v === undefined ? undefined : oneOf(values, v, field);
}

/** A path parameter the route table already matched as digits. */
function param(params: Readonly<Record<string, string>>, name: string): string {
  return params[name] ?? contract("missing path parameter " + name);
}

function numberParam(
  params: Readonly<Record<string, string>>,
  name: string,
): number {
  return id(Number(param(params, name)), name);
}

/** A positive integer from the query string, or undefined when absent. */
function queryInt(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0
    ? n
    : contract(name + " must be a non-negative integer");
}

/** `limit`: at most MAX_PAGE (a larger one is refused, not cut), `fallback` when absent. */
function queryLimit(url: URL, fallback: number): number {
  const limit = queryInt(url, "limit") ?? fallback;
  if (limit < 1 || limit > MAX_PAGE)
    return contract("limit must be between 1 and " + String(MAX_PAGE));
  return limit;
}

/** GET /labels' order: ?sort=name|created (name) and ?direction=asc|desc (asc). */
function labelOrder(url: URL): {
  readonly sort: "name" | "created";
  readonly direction: "asc" | "desc";
} {
  return {
    sort: queryOneOf(url, "sort", ["name", "created"] as const) ?? "name",
    direction: queryOneOf(url, "direction", ["asc", "desc"] as const) ?? "asc",
  };
}

function queryOneOf<T extends string>(
  url: URL,
  name: string,
  values: readonly T[],
): T | undefined {
  const raw = url.searchParams.get(name);
  return raw === null ? undefined : oneOf(values, raw, name);
}

/** `after`: a numeric cursor from a previous page's `next`, 0 when absent. */
function queryAfter(url: URL): number {
  return queryInt(url, "cursor") ?? 0;
}

/**
 * A timeline cursor from `name` (`<at>.<c|e>.<id>.<offset>`, a previous read's `next` or
 * `headNext`): undefined when absent, 400 when it isn't one.
 */
function timelineCursor(
  url: URL,
  name: string,
): Issues.TimelineCursor | undefined {
  const v = url.searchParams.get(name);
  if (v === null) return undefined;
  const c = Issues.parseTimelineCursor(v);
  if (c === undefined)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: name + ": not a timeline cursor (a previous read's next)",
    });
  return c;
}

/** `cursor` on a reactions page: `<at>.<account>.<content>`, a previous page's `next`; 400 otherwise. */
function reactionsCursor(url: URL): Issues.ReactionCursor | undefined {
  const v = url.searchParams.get("cursor");
  if (v === null) return undefined;
  const m = /^(\d{1,16})\.(\d{1,16})\.([a-z0-9_+-]{1,32})$/.exec(v);
  if (m === null)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "cursor must be a previous page's next",
    });
  return { at: Number(m[1]), account: Number(m[2]), content: m[3] ?? "" };
}

const STATES: readonly Issues.State[] = ["open", "closed"];
const LIST_STATES: readonly (Issues.State | "all")[] = [
  "open",
  "closed",
  "all",
];
const STATE_REASONS: readonly Issues.StateReason[] = [
  "completed",
  "not_planned",
  "reopened",
  "duplicate",
];
const LOCK_REASONS: readonly Issues.LockReason[] = [
  "off-topic",
  "too heated",
  "resolved",
  "spam",
];

/** POST /issues. */
function parseIssueOpen(body: unknown): {
  readonly create: Issues.Create;
  readonly mentions: readonly Repo.AccountId[];
  readonly teams: readonly string[];
} {
  const b = record(body);
  const milestone = b["milestone"];
  return {
    create: {
      title: str(b["title"], "title"),
      body: optStr(b["body"], "body"),
      project: optStr(b["project"], "project")?.replace(/^\/+|\/+$/g, ""),
      labels: optStrs(b["labels"], "labels"),
      assignees: optIds(b["assignees"], "assignees"),
      milestone: milestone === null ? null : optId(milestone, "milestone"),
      type: typeRefOf(b["type"]),
    },
    mentions: mentionIds(b["mentions"], "mentions") ?? [],
    teams: teamSlugs(b),
  };
}

/** PATCH /issues/:n. */
function parseIssuePatch(body: unknown): {
  readonly patch: Issues.Patch;
  readonly mentions: readonly Repo.AccountId[];
  readonly teams: readonly string[];
} {
  const b = record(body);
  const milestone = b["milestone"];
  const reason = b["stateReason"];
  return {
    patch: {
      title: optStr(b["title"], "title"),
      titleWas: optStr(b["titleWas"], "titleWas"),
      body: optStr(b["body"], "body"),
      bodyWas: optStr(b["bodyWas"], "bodyWas"),
      state: optOneOf(STATES, b["state"], "state"),
      stateReason:
        reason === null ? null : optOneOf(STATE_REASONS, reason, "stateReason"),
      labels: optStrs(b["labels"], "labels"),
      assignees: optIds(b["assignees"], "assignees"),
      milestone: milestone === null ? null : optId(milestone, "milestone"),
      type: typeRefOf(b["type"]),
    },
    mentions: mentionIds(b["mentions"], "mentions") ?? [],
    teams: teamSlugs(b),
  };
}

/** POST /issues/:n/promote. */
function parsePromotion(body: unknown): {
  readonly promotion: Issues.Promotion;
  readonly mentions: readonly Repo.AccountId[];
  readonly teams: readonly string[];
} {
  const b = record(body);
  return {
    promotion: {
      item: str(b["item"], "item"),
      title: optStr(b["title"], "title"),
      body: optStr(b["body"], "body"),
    },
    mentions: mentionIds(b["mentions"], "mentions") ?? [],
    teams: teamSlugs(b),
  };
}

/** POST /issues/:n/cross-references: the source as another Repo sends it (issues-xref.ts). */
/** The most a cross-reference's words may be (issues-xref.ts MAX_SENTENCE). */
const MAX_SENTENCE = 400;

function parseCrossReference(body: unknown): CrossRefsPort.Source {
  const b = record(body);
  return {
    repoId: id(b["repoId"], "repoId"),
    number: id(b["number"], "number"),
    isPull: bool(b["isPull"], "isPull"),
    said:
      b["said"] === undefined || b["said"] === null
        ? undefined
        : parseSaid(b["said"]),
    ...(b["commentId"] === undefined || b["commentId"] === null
      ? {}
      : { commentId: id(b["commentId"], "commentId") }),
    ...(b["rewrite"] === true ? { rewrite: true } : {}),
    // Only beside a public source's words (CrossRefsPort.Source.by).
    ...(b["by"] === undefined ||
    b["by"] === null ||
    b["said"] === undefined ||
    b["said"] === null
      ? {}
      : { by: parseBy(b["by"]) }),
  };
}

/** A public cross-reference's writer: the account, and an agent's owner. */
function parseBy(v: unknown): { accountId: number; ownerId: number | null } {
  const b = record(v);
  return {
    accountId: id(b["accountId"], "by.accountId"),
    ownerId:
      b["ownerId"] === null || b["ownerId"] === undefined
        ? null
        : id(b["ownerId"], "by.ownerId"),
  };
}

/** A public source's words (absent from a private one's). */
function parseSaid(v: unknown): CrossRefsPort.Said {
  const s = record(v);
  const title = str(s["title"], "said.title");
  if (title.length > Issues.MAX_TITLE)
    contract(
      "said.title is at most " + String(Issues.MAX_TITLE) + " characters",
    );
  return {
    title,
    sentence: str(s["sentence"], "said.sentence").slice(0, MAX_SENTENCE),
  };
}

/** POST /issues/import: `{path}`, an issue file's path in the repository. */
function parseImport(body: unknown): { readonly path: string } {
  const b = record(body);
  const path = str(b["path"], "path");
  if (
    path === "" ||
    path.length > MAX_PATH ||
    path.startsWith("/") ||
    path.split("/").includes("..")
  )
    contract("path must be an issue file's path in the repository");
  return { path };
}

/** PUT /issues/:n/lock (an empty body locks without a reason). */
function parseLock(body: unknown): Issues.Lock {
  const b = body === null ? {} : record(body);
  return {
    locked: true,
    reason: optOneOf(LOCK_REASONS, b["reason"], "reason"),
  };
}

/** A body and its resolved mentions: comments, and edits of a body. */
function parseText(body: unknown): {
  readonly body: string;
  /** On an edit, the text it began from (IssuesOps.mustBeAsRead). */
  readonly bodyWas: string | undefined;
  readonly mentions: readonly Repo.AccountId[];
  readonly teams: readonly string[];
} {
  const b = record(body);
  return {
    body: str(b["body"], "body"),
    bodyWas: optStr(b["bodyWas"], "bodyWas"),
    mentions: mentionIds(b["mentions"], "mentions") ?? [],
    teams: teamSlugs(b),
  };
}

function parseLabelNames(body: unknown): string[] {
  return strs(record(body)["labels"], "labels");
}

function parseAccounts(body: unknown): number[] {
  return ids(record(body)["assignees"], "assignees");
}

/** POST /issues/:n/sub_issues: {sub_issue_id, replace_parent?}, GitHub's own body. */
function parseSubIssueAdd(body: unknown): Issues.SubIssueAdd {
  const b = record(body);
  return {
    subIssue: id(b["sub_issue_id"], "sub_issue_id"),
    replaceParent: optBool(b["replace_parent"], "replace_parent") ?? false,
  };
}

/** DELETE /issues/:n/sub_issue: {sub_issue_id}. */
function parseSubIssueId(body: unknown): number {
  return id(record(body)["sub_issue_id"], "sub_issue_id");
}

/** POST /issues/:n/dependencies/blocked_by: {issue_id}, the issue that blocks it. */
function parseBlockedBy(body: unknown): number {
  return id(record(body)["issue_id"], "issue_id");
}

/** PUT /issues/:n/dependencies/blocked_by: {add?, remove?}, issue numbers, each once. */
function parseBlockedByChange(body: unknown): Issues.BlockedByChange {
  const b = record(body);
  const numbers = (key: "add" | "remove"): number[] => {
    const v = b[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > Issues.MAX_DEPENDENCIES)
      return contract(
        key +
          " must be a list of at most " +
          String(Issues.MAX_DEPENDENCIES) +
          " issue numbers",
      );
    return [...new Set(v.map((n: unknown) => id(n, key)))];
  };
  return { add: numbers("add"), remove: numbers("remove") };
}

/** PATCH /issues/:n/sub_issues/priority: {sub_issue_id, after_id | before_id}, exactly one of the two. */
function parseSubIssueMove(body: unknown): Issues.SubIssueMove {
  const b = record(body);
  // Each named by its number here, or with `*_repo`, in another repository.
  const key = (n: number, repo: string): Issues.SubIssueKey => ({
    repoId: optId(b[repo], repo) ?? null,
    number: n,
  });
  const after = optId(b["after_id"], "after_id");
  const before = optId(b["before_id"], "before_id");
  if ((after === undefined) === (before === undefined))
    return contract("give one of after_id and before_id");
  return {
    subIssue: key(id(b["sub_issue_id"], "sub_issue_id"), "sub_issue_repo"),
    after: after === undefined ? undefined : key(after, "after_repo"),
    before: before === undefined ? undefined : key(before, "before_repo"),
  };
}

/** An issue in another repository, `{repo_id, number}`. */
function parseElsewhere(body: unknown): Issues.Elsewhere {
  const b = record(body);
  return {
    repoId: id(b["repo_id"], "repo_id"),
    number: id(b["number"], "number"),
  };
}

/** PUT /issues/:n/parent-elsewhere: {repo_id, number, replace_parent?}. */
function parseParentElsewhereTake(body: unknown): Issues.ParentElsewhereTake {
  return {
    parent: parseElsewhere(body),
    replaceParent:
      optBool(record(body)["replace_parent"], "replace_parent") ?? false,
  };
}

/** POST /issues/:n/sub-issues-elsewhere: {repo_id, number, below}. */
function parseSubIssueElsewhereAdd(body: unknown): Issues.SubIssueElsewhereAdd {
  return {
    sub: parseElsewhere(body),
    below: id(record(body)["below"], "below"),
  };
}

/** DELETE /issues/:n/sub-issue-link: {end, repo_id, number}, from the other end's repository. */
function parseSubLinkDrop(body: unknown): {
  readonly end: "parent" | "sub";
  readonly other: Issues.Elsewhere;
} {
  return {
    end: oneOf(["parent", "sub"] as const, record(body)["end"], "end"),
    other: parseElsewhere(body),
  };
}

const DEPENDENCY_SIDES = ["blocked_by", "blocking"] as const;

/** PUT /issues/:n/dependencies-elsewhere: {side, repo_id, number, open, other_owner}. */
function parseDependencyElsewhereAdd(
  body: unknown,
): Issues.DependencyElsewhereAdd {
  const b = record(body);
  return {
    side: oneOf(DEPENDENCY_SIDES, b["side"], "side"),
    other: parseElsewhere(body),
    open: bool(b["open"], "open"),
    otherOwner: bool(b["other_owner"], "other_owner"),
    told: optBool(b["told"], "told"),
  };
}

/** DELETE /issues/:n/dependencies-elsewhere: {side, repo_id, number}. */
function parseDependencyElsewhere(body: unknown): {
  readonly side: Issues.DependencySide;
  readonly other: Issues.Elsewhere;
} {
  return {
    side: oneOf(DEPENDENCY_SIDES, record(body)["side"], "side"),
    other: parseElsewhere(body),
  };
}

/** POST /issues/:n/dependency-link: {side, repo_id, number, open: boolean | null}, from the other end. */
function parseDependencyTell(body: unknown): Issues.DependencyTell {
  const b = record(body);
  return {
    side: oneOf(DEPENDENCY_SIDES, b["side"], "side"),
    other: parseElsewhere(body),
    open: b["open"] === null ? null : bool(b["open"], "open"),
  };
}

function parseReaction(body: unknown): Issues.Reaction {
  return oneOf(Issues.REACTIONS, record(body)["content"], "content");
}

function reactionParam(
  params: Readonly<Record<string, string>>,
): Issues.Reaction {
  return oneOf(Issues.REACTIONS, param(params, "content"), "content");
}

/** PUT /labels/:name. */
function parseLabelSave(name: string, body: unknown): Issues.LabelSave {
  const b = record(body);
  return {
    name: within(name, "name", MAX_NAME),
    newName: within(optStr(b["newName"], "newName"), "newName", MAX_NAME),
    color: optStr(b["color"], "color"),
    description: within(
      nullableStr(b["description"], "description"),
      "description",
      MAX_NAME,
    ),
  };
}

/** POST /milestones and PATCH /milestones/:n. */
function parseMilestoneSave(
  number: number | undefined,
  body: unknown,
): Issues.MilestoneSave {
  const b = record(body);
  const due = b["dueOn"];
  return {
    number,
    title: within(optStr(b["title"], "title"), "title", 255),
    description: within(
      nullableStr(b["description"], "description"),
      "description",
      MAX_TEXT,
    ),
    dueOn:
      due === null
        ? null
        : due === undefined
          ? undefined
          : millis(due, "dueOn"),
    state: optOneOf(STATES, b["state"], "state"),
  };
}

function parseRestore(body: unknown): Issues.Restore {
  const b = record(body);
  return {
    thingId: str(b["thingId"], "thingId"),
    version: id(b["version"], "version"),
  };
}

/** GET /issues's query. */
/** A list's `numbers`: comma-separated, at most MAX_PAGE (a search's page); undefined when absent. */
function queryNumbers(url: URL): number[] | undefined {
  const raw = url.searchParams.get("numbers");
  if (raw === null) return undefined;
  const numbers = raw === "" ? [] : raw.split(",").map(Number);
  if (
    numbers.length > MAX_PAGE ||
    numbers.some((n) => !Number.isSafeInteger(n) || n < 1)
  )
    return contract(
      "numbers takes at most " + String(MAX_PAGE) + " issue numbers",
    );
  return numbers;
}

function parseIssueQuery(url: URL): Issues.Query {
  const q = url.searchParams;
  const assignee = q.get("assignee");
  const milestone = q.get("milestone");
  const labels = q.get("labels");
  return {
    numbers: queryNumbers(url),
    state: queryOneOf(url, "state", LIST_STATES),
    labels:
      labels === null
        ? undefined
        : labels.split(",").filter((name) => name !== ""),
    assignee:
      assignee === null
        ? undefined
        : assignee === "none" || assignee === "any"
          ? assignee
          : id(Number(assignee), "assignee"),
    author: queryInt(url, "author"),
    mentioned: queryInt(url, "mentioned"),
    milestone:
      milestone === null
        ? undefined
        : milestone === "none" || milestone === "any"
          ? milestone
          : id(Number(milestone), "milestone"),
    type: q.get("type") ?? undefined,
    since: queryInt(url, "since"),
    sort: queryOneOf(url, "sort", ["created", "updated", "comments"]),
    direction: queryOneOf(url, "direction", ["asc", "desc"]),
    pulls: q.get("pulls") === "true",
    files: q.get("files") === "true",
    cursor: q.get("cursor") ?? undefined,
  };
}

/** GET /issues/link-facts: comma-separated numbers, at most MAX_LINK_NUMBERS. */
function parseLinkNumbers(url: URL): number[] {
  const raw = url.searchParams.get("numbers") ?? "";
  const numbers = raw === "" ? [] : raw.split(",").map(Number);
  if (numbers.length > Issues.MAX_LINK_NUMBERS)
    return contract("numbers takes at most " + String(Issues.MAX_LINK_NUMBERS));
  return numbers;
}

/** GET /issues/texts: comma-separated numbers, at most MAX_TEXTS. */
function parseTextNumbers(url: URL): number[] {
  const raw = url.searchParams.get("numbers") ?? "";
  const numbers = raw === "" ? [] : raw.split(",").map(Number);
  if (numbers.length > Issues.MAX_TEXTS)
    return contract("numbers takes at most " + String(Issues.MAX_TEXTS));
  return numbers;
}

export type { Body };

/** PUT …/subscription's body: {subscribed: boolean}. */
function parseSubscribed(body: unknown): boolean {
  const on: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "subscribed")
      : undefined;
  if (typeof on !== "boolean")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "subscribed is true or false",
    });
  return on;
}

export {
  parseImport,
  parseSubscribed,
  MAX_TEXT,
  MAX_PATH,
  MAX_NAME,
  within,
  names,
  teamSlugs,
  contract,
  record,
  str,
  optStr,
  nullableStr,
  bool,
  optBool,
  id,
  optId,
  ids,
  optIds,
  mentionIds,
  MENTIONS_MAX,
  strs,
  optStrs,
  oneOf,
  optOneOf,
  param,
  numberParam,
  queryInt,
  queryLimit,
  queryNumbers,
  queryOneOf,
  queryAfter,
  reactionsCursor,
  timelineCursor,
  parseIssueOpen,
  parseIssuePatch,
  parsePromotion,
  parseCrossReference,
  parseLock,
  parseText,
  parseLabelNames,
  parseAccounts,
  parseSubIssueAdd,
  parseSubIssueId,
  parseSubIssueMove,
  parseElsewhere,
  parseParentElsewhereTake,
  parseSubIssueElsewhereAdd,
  parseSubLinkDrop,
  parseDependencyElsewhereAdd,
  parseDependencyElsewhere,
  parseDependencyTell,
  parseBlockedBy,
  parseBlockedByChange,
  parseReaction,
  reactionParam,
  parseLabelSave,
  parseMilestoneSave,
  parseRestore,
  parseIssueQuery,
  labelOrder,
  parseLinkNumbers,
  parseTextNumbers,
};

/** The most mentions heard one Inbox tells a repository at once. */
export const MAX_MENTIONS_HEARD = 100;

/** POST /mentions/heard: {heard: [{seq, accountId, at, session}]}, from an agent's Inbox. */
export function parseMentionsHeard(v: unknown): IssuesSql.MentionHeard[] {
  const fail = (): never => {
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "heard is a list of at most " +
        String(MAX_MENTIONS_HEARD) +
        " {seq, accountId, at, session}",
    });
  };
  if (!isRecord(v) || !Array.isArray(v.heard)) return fail();
  if (v.heard.length > MAX_MENTIONS_HEARD) return fail();
  return v.heard.map((h: unknown) => {
    if (!isRecord(h)) return fail();
    const { seq, accountId, at, session } = h;
    if (
      !Number.isSafeInteger(seq) ||
      !Number.isSafeInteger(accountId) ||
      !Number.isSafeInteger(at) ||
      (session !== null && typeof session !== "string") ||
      typeof seq !== "number" ||
      typeof accountId !== "number" ||
      typeof at !== "number"
    )
      return fail();
    return { seq, accountId, at, session };
  });
}

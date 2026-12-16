// The record aspect's HTTP surface: can() once at the edge, then RecordOps' reads.
import { HttpError } from "@githost/lib/http-error";
import * as ViewQuery from "@githost/lib/view-query";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import {
  json,
  openedOf,
  readBody,
  writerOrJob,
} from "../issues/issues-http.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as IssuesHttp from "../issues/issues-http.ts";
import { actingOf } from "../repo/acting.ts";
import { rank } from "../repo/actions.ts";
import { can, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Record_ from "./record.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as RecordAsk from "./record-ask.ts";
import * as RecordBears from "./record-bears.ts";
import type * as RecordBoard from "./record-board.ts";
import * as RecordCounts from "./record-counts.ts";
import * as RecordGuide from "./record-guide.ts";
import * as RecordNumbers from "./record-numbers.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordPeople from "./record-people.ts";
import * as RecordViews from "./record-views.ts";
import * as ViewsFile from "./record-views-file.ts";
import * as RecordWrites from "./record-writes.ts";
import * as RecordProjects from "./record-projects.ts";
import * as RecordSchema from "./record-schema.ts";
import { RECORD_ROUTES } from "./record-routes.ts";

/** An issue file's path as a body gives it, without a leading slash; null for none. */
function issuePath(v: string | null | undefined): string | null {
  const p = (v ?? "").replace(/^\/+/, "");
  return p === "" ? null : p;
}

/**
 * `column` (a state; "" the cards with none) and `offset`: one column's cards from there, a page of
 * them (an agent reading a column past its first page). Null without `column`.
 */
function columnPage(url: URL): RecordBoard.Page | null {
  const column = url.searchParams.get("column");
  if (column === null) return null;
  const raw = url.searchParams.get("offset") ?? "0";
  const offset = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(offset <= Record_.BOARD_SCAN))
    throw new HttpError({
      status: 400,
      type: "validation",
      message: `offset: a whole number up to ${String(Record_.BOARD_SCAN)}`,
    });
  return { column: column === "" ? null : column, offset };
}

/** A project's path as the index keys it: no leading or trailing slash; "" the root. */
function projectParam(url: URL): string {
  return (url.searchParams.get("project") ?? "").replace(/^\/+|\/+$/g, "");
}

function parseFiles(url: URL): Record_.FilesQuery {
  const q = url.searchParams;
  const kind = q.get("kind") ?? "issue";
  if (kind !== "issue" && kind !== "decision")
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "kind: issue or decision",
    });
  const state = q.get("state");
  const is = q.get("is");
  if (is !== null && is !== "" && is !== "open" && is !== "closed")
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "is: open or closed",
    });
  const text = (key: string, max: number): string | null => {
    const v = q.get(key);
    return v === null || v === "" ? null : Parse.within(v, key, max);
  };
  const author = q.get("author");
  if (author !== null && author !== "" && !/^\d{1,15}$/.test(author))
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "author: an account id",
    });
  return {
    kind,
    project: projectParam(url),
    state: state === null || state === "" ? null : state,
    is: is === "open" || is === "closed" ? is : null,
    label: text("label", Parse.MAX_NAME),
    assignee: text("assignee", Parse.MAX_NAME),
    author: author === null || author === "" ? null : Number(author),
    after: q.get("after") ?? "",
    limit: Math.min(
      Record_.PAGE_FILES,
      Math.max(1, Parse.queryInt(url, "per_page") ?? 30),
    ),
  };
}

const OID = /^[0-9a-f]{40}$/;

/** A column's value: a word or a few, on one line, as a front-matter value reads back the same. */
function columnValue(v: unknown, field: string): string {
  const s = Parse.str(v, field).trim();
  if (s.length > 64 || !/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u.test(s))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        field +
        " must be at most 64 characters, starting with a letter or digit, then letters, digits, spaces, _ . or -",
    });
  return s;
}

/** Longest column description (main's detailsIn). */
const COLUMN_DESCRIPTION = 200;
/** Largest column limit (main's detailsIn). */
const COLUMN_LIMIT = 10_000;

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

/**
 * A column's details from a request (PATCH /record/board/columns): each of `color`, `description`
 * and `limit` that's present, null clearing it, as main's detailsIn took them.
 */
function columnSet(b: Readonly<Record<string, unknown>>): Record_.ColumnSet {
  const out: {
    color?: string | null;
    description?: string | null;
    limit?: number | null;
  } = {};
  const { color, description, limit } = b;
  if (color !== undefined)
    out.color =
      color === null
        ? null
        : (RecordSchema.COLUMN_COLORS.find((k) => k === color) ??
          invalid(
            `color must be one of ${RecordSchema.COLUMN_COLORS.join(", ")}, or null`,
          ));
  if (description !== undefined) {
    if (description !== null && typeof description !== "string")
      invalid("description must be a string, or null");
    if (description !== null && description.length > COLUMN_DESCRIPTION)
      invalid(
        `description must be at most ${String(COLUMN_DESCRIPTION)} characters`,
      );
    const d = (description ?? "").trim().replace(/\s+/g, " ");
    out.description = d === "" ? null : d;
  }
  if (limit !== undefined)
    out.limit =
      limit === null
        ? null
        : typeof limit === "number" &&
            Number.isInteger(limit) &&
            limit > 0 &&
            limit <= COLUMN_LIMIT
          ? limit
          : invalid(
              `limit must be a whole number from 1 to ${String(COLUMN_LIMIT)}, or null`,
            );
  return out;
}

const VIEW_STRS = ["layout", "query", "group", "sort", "zoom"] as const;

/** A view's settings as sent: layout, query, group, sort, fields, hide, zoom. */
function viewSettings(
  v: unknown,
  field: string,
): Omit<ViewsFile.SavedView, "slug" | "name"> {
  // A view's settings as asked: one past a limit is refused, never cut short. `was` (a view as the
  // page read it) isn't held to the limits, so a view edited in git past them can still be saved.
  const capped = field !== "was";
  const fit = <T extends string | readonly string[]>(
    x: T,
    max: number,
    name: string,
  ): T => {
    if (capped && x.length > max)
      throw new HttpError({
        status: 422,
        type: "validation",
        message:
          field +
          "." +
          name +
          " is at most " +
          String(max) +
          (typeof x === "string" ? " characters" : " names"),
      });
    return x;
  };
  const b = Parse.record(v);
  const layout = Parse.optStr(b["layout"], field + ".layout") ?? "board";
  if (!(ViewsFile.LAYOUTS as readonly string[]).includes(layout))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: field + ".layout is board, table or roadmap",
    });
  const out: {
    layout: ViewsFile.Layout;
    query: string;
    group?: string;
    sort?: string;
    fields?: string[];
    hide?: string[];
    zoom?: string;
  } = {
    layout: layout as ViewsFile.Layout,
    query: fit(Parse.optStr(b["query"], field + ".query") ?? "", 1024, "query"),
  };
  for (const k of VIEW_STRS) {
    if (k === "layout" || k === "query") continue;
    const s = Parse.optStr(b[k], field + "." + k);
    if (s !== undefined && s !== "") out[k] = fit(s, 64, k);
  }
  const fields = Parse.optStrs(b["fields"], field + ".fields");
  if (fields !== undefined) out.fields = fit(fields, 50, "fields");
  const hide = Parse.optStrs(b["hide"], field + ".hide");
  if (hide !== undefined && hide.length > 0) out.hide = fit(hide, 50, "hide");
  return out;
}

/** POST /record/views's body: one change to the views file. */
function parseViewOp(body: unknown): ViewsFile.ViewOp {
  const b = Parse.record(body);
  const op = Parse.str(b["op"], "op");
  switch (op) {
    case "save":
      return {
        op,
        name: Parse.str(b["name"], "name"),
        was: viewSettings(b["was"], "was"),
        view: viewSettings(b["view"], "view"),
      };
    case "add":
      return {
        op,
        view: {
          ...viewSettings(b["view"], "view"),
          name: Parse.str(Parse.record(b["view"])["name"], "view.name"),
        },
        after: Parse.nullableStr(b["after"], "after") ?? null,
      };
    case "rename":
      return {
        op,
        name: Parse.str(b["name"], "name"),
        to: Parse.str(b["to"], "to"),
      };
    case "move": {
      const by = b["by"];
      if (by !== -1 && by !== 1)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "by is -1 or 1",
        });
      return { op, name: Parse.str(b["name"], "name"), by };
    }
    case "delete":
      return { op, name: Parse.str(b["name"], "name") };
  }
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "op is save, add, rename, move or delete",
  });
}

function oid(v: unknown, field: string): string {
  const s = Parse.str(v, field);
  if (!OID.test(s))
    throw new HttpError({
      status: 400,
      type: "validation",
      message: `${field}: a blob id`,
    });
  return s;
}

/** A list of names (≤100 of ≤100 characters), or null (removes the key), or absent. */
/** One new issue file's fields, in `project`. */
function newIssue(
  project: string,
  b: Readonly<Record<string, unknown>>,
): Record_.NewIssue {
  return {
    project,
    // As main's new conversation: a title of at most 256 characters.
    title: Parse.within(Parse.str(b["title"], "title"), "title", 256),
    body: Parse.within(
      Parse.optStr(b["body"], "body") ?? "",
      "body",
      Parse.MAX_TEXT,
    ),
    state: Parse.nullableStr(b["state"], "state") ?? null,
    parent: issuePath(Parse.nullableStr(b["parent"], "parent")),
    assignees: names(b["assignees"], "assignees") ?? [],
    labels: names(b["labels"], "labels") ?? [],
  };
}

function names(v: unknown, field: string): string[] | null | undefined {
  return v === null ? null : Parse.names(Parse.optStrs(v, field), field);
}

function parseIssueEdit(body: unknown): Record_.IssueEdit {
  const b = Parse.record(body);
  return {
    path: Parse.str(b["path"], "path"),
    base: oid(b["base"], "base"),
    state: Parse.nullableStr(b["state"], "state"),
    assignees: names(b["assignees"], "assignees"),
    labels: names(b["labels"], "labels"),
    body: Parse.within(Parse.optStr(b["body"], "body"), "body", Parse.MAX_TEXT),
  };
}

/** One value of a move, as front matter holds it on its line; `form` is what it may be. */
function placed(
  v: unknown,
  field: string,
  form: RegExp,
): string | null | undefined {
  const s = Parse.nullableStr(v, field);
  if (typeof s === "string" && !form.test(s))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `${field} isn't one a card can have: ${s.slice(0, 64)}`,
    });
  return s;
}
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A board card's path for a numbered issue (`#12`, RecordBoard's BOARD_ITEMS): its number; else null. */
function numberedOf(path: string): number | null {
  return /^#\d+$/.test(path) ? Number(path.slice(1)) : null;
}

/**
 * A move's numbered issues: each one's column, checked against the root board's columns (the issue
 * folder's schema, else the default), rank and assignees (`lanes`, laneAccounts'), through
 * IssuesOps.placeOnBoard. Dates are an issue file's front matter: a numbered issue has none.
 */
/**
 * The accounts a view's `assignee:` terms name, by id, for the board's numbered issues, whose
 * assignees are accounts: the viewer's own for `@me`, and the rest as an issue file's names read
 * (RecordPeople, ≤ 2, none when the query names nobody). A name that's no account matches no
 * numbered issue.
 */
async function queryAccounts(
  access: Repo.ContextAccess,
  q: string,
  me: {
    readonly id: Repo.AccountId | null;
    readonly login: string | undefined;
  },
): Promise<ReadonlyMap<number, string>> {
  const said = ViewQuery.tokenize(q)
    .filter((t) => t.key === "assignee")
    .flatMap((t) => ViewQuery.splitValues(t.value))
    .map((n) => n.replace(/^@(?!me$)/i, "").toLowerCase());
  const ids = new Map<number, string>();
  if (me.id !== null && me.login !== undefined && said.includes("@me"))
    ids.set(me.id, me.login);
  const names = [...new Set(said.filter((n) => n !== "@me" && n !== ""))];
  if (names.length === 0) return ids;
  const people = await RecordPeople.people(access.context, [], names);
  for (const n of names) {
    const id = people.account(n);
    if (id !== null && !ids.has(id)) ids.set(id, n);
  }
  return ids;
}

/**
 * The accounts a move's numbered cards are put in the lanes of: their names (a lane's, as an issue
 * file writes them) as RecordPeople reads them (≤ 2), then main's check of whom an assignee may be
 * (one Tenant read), as the issue's own assignees are. None read when no card changes lanes.
 */
async function laneAccounts(
  access: Repo.ContextAccess,
  cards: readonly Record_.CardMove[],
): Promise<ReadonlyMap<string, Repo.AccountId>> {
  const names = [
    ...new Set(
      cards.flatMap((c) =>
        (c.assignees ?? []).map((n) => n.replace(/^@/, "").toLowerCase()),
      ),
    ),
  ];
  if (names.length === 0) return new Map();
  // As an issue file names them: a bare name is the owner's agent of that name first, then the login.
  const people = await RecordPeople.people(access.context, [], names);
  const ids = new Map(
    names.flatMap((n) => {
      const id = people.account(n);
      return id === null ? [] : [[n, id] as const];
    }),
  );
  const missing = names.filter((n) => !ids.has(n));
  if (missing.length > 0)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `no account named ${missing.join(", ")}`,
    });
  await IssuesHttp.mustAssign(access, "assignees", [...ids.values()]);
  return ids;
}

function placeNumbered(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  cards: readonly Record_.CardMove[],
  lanes: ReadonlyMap<string, Repo.AccountId>,
  now: number,
): void {
  const schema = RecordSchema.effectiveSchema(
    access.context.sql,
    "",
    RecordOps.issuesFolderOf(access.context.sql) ?? "issues",
  );
  IssuesOps.placeOnBoard(
    access,
    acting,
    cards.map((c) => {
      if (c.start !== undefined || c.due !== undefined)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: `${c.path} is a numbered issue, which has no dates`,
        });
      if (
        typeof c.column === "string" &&
        !schema.state.values.includes(c.column)
      )
        throw new HttpError({
          status: 422,
          type: "validation",
          message: `the board has no column ${c.column}: its columns are ${schema.state.values.join(", ")}`,
        });
      return {
        number: numberedOf(c.path) ?? 0,
        column: c.column,
        rank: c.rank,
        assignees: c.assignees?.flatMap(
          (n) => lanes.get(n.replace(/^@/, "").toLowerCase()) ?? [],
        ),
      };
    }),
    {
      closed: schema.state.closed,
      first: schema.state.values.find((v) => v !== schema.state.closed) ?? null,
    },
    now,
  );
}

/** PATCH /record/cards's body: only where a card stands, its dates and whom it's for. */
function parseCardMoves(body: unknown): Record_.CardMoves {
  const b = Parse.record(body);
  const list = b["cards"];
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    list.length > Record_.CARD_MOVES
  )
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `cards must be a list of 1 to ${String(Record_.CARD_MOVES)} cards`,
    });
  const said = Parse.within(Parse.str(b["said"], "said"), "said", 100);
  return {
    said: said.replace(/\s+/g, " ").trim(),
    cards: list.map((item: unknown) => {
      const c = Parse.record(item);
      return {
        path: Parse.str(c["path"], "path"),
        column: placed(c["column"], "column", /^[^\p{C}]{1,64}$/u),
        rank: placed(c["rank"], "rank", /^[\w.+-]{1,64}$/),
        start: placed(c["start"], "start", DAY),
        due: placed(c["due"], "due", DAY),
        assignees: names(c["assignees"], "assignees"),
      };
    }),
  };
}

function invalidProject(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

/** POST /record/projects's body: `name` (≤200, trimmed) and `parent` (a folder's path, or the root). */
function parseNewProject(body: unknown): Record_.NewProject {
  const b = Parse.record(body);
  const name = b["name"];
  const raw = b["parent"] ?? "";
  if (typeof name !== "string" || name.trim() === "" || name.length > 200)
    throw invalidProject(
      "name must be a project's name, at most 200 characters",
    );
  if (typeof raw !== "string" || raw.length > 1024)
    throw invalidProject("parent must be a folder's path");
  const parent = raw.replace(/^\/+|\/+$/g, "");
  if (
    parent !== "" &&
    parent.split("/").some((x) => x === "" || x.startsWith("."))
  )
    throw invalidProject(
      "parent must be a folder's path from the root, such as projects, without . or .. segments or dot-folders",
    );
  return { name: name.trim(), parent };
}

/**
 * A project where `base` takes only pull requests: its status file on a branch of its own, and the
 * pull request proposing it, opened as the caller. That branch's push rules hold as any push's.
 */
async function proposeProject(
  access: Repo.ContextAccess,
  base: string,
  req: Record_.NewProject,
): Promise<Record_.ProjectMade> {
  const branch = RecordProjects.proposalBranch(access, req.name);
  const answer = await can(access, "contents:write", {
    ref: "refs/heads/" + branch,
  });
  const acting = await writerOrJob(access, "pulls:write");
  const made = await RecordProjects.createProject(access, answer, req, branch);
  const here = access.context.entity.repoId;
  const now = Date.now();
  const pull = access.context.storage.transactionSync(() => {
    const p = PullsOps.openPull(
      access,
      acting,
      {
        create: {
          title: "Project: " + req.name,
          body:
            "Starts " +
            req.name +
            ": `" +
            made.path +
            "`, which says it's just started. " +
            base +
            " takes changes by pull request, so it's proposed here; merging it starts the project.",
          head: { ref: branch, repoId: here },
          base: { ref: base, repoId: here },
        },
        mentions: [],
      },
      now,
    );
    MergeOps.opened(access, p.number, p.base.ref, now);
    return p;
  });
  return { ...made, pull: pull.number };
}

const badBearing = (): HttpError =>
  new HttpError({
    status: 422,
    type: "invalid",
    message:
      "{sourceRepoId, path, v, decision: {title, project, answer, because, decidedBy, decidedAt, issues} | null}",
  });

const text = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length <= max;

/** `PUT /record/bearing`'s body, as record-bears.ts sends it: checked, every text bounded. */
function parseBearing(body: unknown): RecordBears.BearingBody {
  if (typeof body !== "object" || body === null) throw badBearing();
  const get = (k: string): unknown => Reflect.get(body, k);
  const sourceRepoId = get("sourceRepoId");
  const path = get("path");
  const v = get("v");
  const d = get("decision");
  if (
    typeof sourceRepoId !== "number" ||
    !Number.isSafeInteger(sourceRepoId) ||
    !text(path, 1000) ||
    typeof v !== "number" ||
    !Number.isSafeInteger(v)
  )
    throw badBearing();
  if (d === null) return { sourceRepoId, path, v, decision: null };
  if (typeof d !== "object") throw badBearing();
  const of = (k: string): unknown => Reflect.get(d, k);
  const title = of("title");
  const project = of("project");
  const answer = of("answer");
  const because = of("because");
  const decidedAt = of("decidedAt");
  const issues = of("issues");
  const by = of("decidedBy");
  const byName: unknown =
    typeof by === "object" && by !== null ? Reflect.get(by, "name") : undefined;
  const byId: unknown =
    typeof by === "object" && by !== null
      ? Reflect.get(by, "accountId")
      : undefined;
  if (
    !text(title, 1000) ||
    !text(project, 1000) ||
    !text(answer, 1000) ||
    !(because === null || text(because, 1000)) ||
    typeof decidedAt !== "number" ||
    !Array.isArray(issues) ||
    issues.length > 20 ||
    !issues.every((n) => typeof n === "number" && Number.isSafeInteger(n)) ||
    !(by === null || text(byName, 200)) ||
    !(by === null || byId === null || typeof byId === "number")
  )
    throw badBearing();
  return {
    sourceRepoId,
    path,
    v,
    decision: {
      title,
      project,
      answer,
      because,
      decidedAt,
      issues: issues.filter((n): n is number => typeof n === "number"),
      decidedBy:
        by === null || typeof byName !== "string"
          ? null
          : { name: byName, accountId: typeof byId === "number" ? byId : null },
    },
  };
}

async function routeRecord(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(RECORD_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  // Another Repo's decision that bears on this one (record-bears.ts), on repo's own claim: no reader.
  if (route.method === "PUT" && route.path === "/record/bearing") {
    RecordBears.received(
      access.context.sql,
      parseBearing(await readBody(request)),
    );
    return new Response(null, { status: 204 });
  }
  if (route.method === "POST" && route.path === "/record/projects") {
    // Making a project is a push: can()'s contents:write on the default branch, before the body.
    const base = access.context.entity.defaultBranch;
    const answer = await can(access, "contents:write", {
      ref: "refs/heads/" + base,
    }).catch((e: unknown) => {
      // A branch that takes only pull requests: the project is proposed on one instead.
      if (e instanceof HttpError && e.code === "branch_protected") return null;
      throw e;
    });
    const req = parseNewProject(await readBody(request));
    if (answer !== null)
      return json(await RecordProjects.createProject(access, answer, req), 201);
    return json(await proposeProject(access, base, req), 201);
  }
  if (route.method !== "GET")
    return routeWrite(access, routing, route.method + " " + route.path);
  // auth's, for a session it's starting: one setting, no file's text, so there's no reader to check.
  if (route.path === "/record/transcripts")
    return json(RecordOps.transcripts(access));
  const reader = await can(access, "contents:read");
  switch (route.method + " " + route.path) {
    case "GET /record":
      return json(
        RecordOps.summary(access, projectParam(url), {
          owner: reader.role === "admin",
          accountId: reader.subject.accountId,
          login: reader.subject.login,
        }),
      );
    case "GET /record/guide":
      return json(
        await RecordGuide.guide(
          access,
          reader,
          url.searchParams.get("role") ?? "",
        ),
      );
    case "GET /record/files":
      return json(RecordOps.files(access, parseFiles(url)));
    case "GET /record/board": {
      const due = url.searchParams.get("due");
      if (due !== null && due !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(due))
        throw new HttpError({
          status: 400,
          type: "validation",
          message: "due: a date, YYYY-MM-DD",
        });
      const q = (url.searchParams.get("q") ?? "").slice(0, 1024);
      // `@me` is the viewer's login, as issue files name assignees: one directory read only when
      // the query asks for it and the seal doesn't carry it.
      const id = reader.subject.accountId;
      const me =
        reader.subject.login ??
        (/@me\b/i.test(q) && id !== null
          ? (await access.context.ports.directory.logins([id])).get(id)
          : undefined);
      // Whether the viewer can move cards (triage) and change columns (a push): a hint, so a refusal
      // here only means they can't.
      const answer = await can(access, "contents:write").then(
        (a) => a,
        (e: unknown) => {
          if (e instanceof HttpError) return null;
          throw e;
        },
      );
      const writes =
        answer !== null ||
        (reader.inside && rank(reader.role) >= rank("triage"))
          ? heldOn(access.context)
          : null;
      const accounts =
        q.trim() === ""
          ? new Map<number, string>()
          : await queryAccounts(access, q, { id, login: me ?? undefined });
      if (url.searchParams.get("layout") === "list") {
        return json(
          await namedList(
            access.context,
            RecordOps.list(access, projectParam(url), Date.now(), {
              q,
              me: me ?? undefined,
              undated: url.searchParams.get("include") === "undated",
              after: url.searchParams.get("after"),
              writes,
              accounts,
            }),
          ),
        );
      }
      return json(
        await namedCards(
          access.context,
          RecordOps.board(
            access,
            projectParam(url),
            due === null || due === "" ? null : due,
            Date.now(),
            q.trim() === ""
              ? null
              : {
                  q,
                  me: me ?? undefined,
                  accounts,
                },
            writes,
            answer === null ? null : pushesTo(access.context, answer),
            columnPage(url),
          ),
        ),
      );
    }
    case "GET /record/schema":
      return json(RecordOps.schema(access, projectParam(url)));
    case "GET /record/counts":
      return json(RecordCounts.readCounts(access, projectParam(url)));
    case "GET /record/views":
      return json(
        await RecordViews.readViews(access, reader, projectParam(url)),
      );
    case "GET /record/similar":
      return json(
        RecordOps.similar(
          access,
          (url.searchParams.get("title") ?? "").slice(0, 256),
        ),
      );
    case "GET /record/projects": {
      const q = url.searchParams;
      return json(
        RecordOps.projects(
          access,
          (q.get("under") ?? "").replace(/^\/+|\/+$/g, ""),
          q.get("after"),
        ),
      );
    }
    case "GET /record/file": {
      const path = url.searchParams.get("path");
      if (path === null || path === "")
        throw new HttpError({
          status: 400,
          type: "validation",
          message: "path: the file's path",
        });
      return json(
        RecordOps.conversation(access, path, reader.role, reader.inside),
      );
    }
  }
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such route",
  });
}

/**
 * Why someone with triage here can't move a card on a branch (null: the default one): they move it
 * themselves where they can push, and githost commits it for them where they can't
 * (RecordNumbers.writerOf), so only a branch that's gone or locked holds it. Each branch once.
 */
/**
 * A board with its numbered issues' assignees named: their account ids (Card.accounts) to logins, in
 * one directory read when any card has one, and none otherwise. An id the directory doesn't find is
 * left out, as a deleted account is from an issue's own assignees.
 */
async function namedCards(
  context: Repo.Context,
  board: Record_.Board,
): Promise<Record_.Board> {
  const name = await namer(
    context,
    board.columns.flatMap((c) => c.cards),
  );
  return {
    ...board,
    columns: board.columns.map((c) => ({ ...c, cards: c.cards.map(name) })),
  };
}

/** A roadmap's list with its numbered issues' assignees named, as namedCards does a board's. */
async function namedList(
  context: Repo.Context,
  list: Record_.BoardList,
): Promise<Record_.BoardList> {
  return { ...list, cards: list.cards.map(await namer(context, list.cards)) };
}

/** Names cards' `accounts` into their `assignees` (one directory read, none when no card has any). */
async function namer(
  context: Repo.Context,
  cards: readonly { readonly accounts?: readonly number[] }[],
): Promise<
  <
    C extends {
      readonly accounts?: readonly number[];
      readonly assignees: readonly string[];
    },
  >(
    card: C,
  ) => Omit<C, "accounts">
> {
  const ids = [...new Set(cards.flatMap((k) => k.accounts ?? []))];
  const logins =
    ids.length === 0
      ? new Map<number, string>()
      : await context.ports.directory.logins(ids);
  return ({ accounts, ...card }) =>
    accounts === undefined
      ? card
      : {
          ...card,
          assignees: accounts.flatMap((id) => logins.get(id) ?? []),
        };
}

function heldOn(context: Repo.Context): RecordBoard.Writes {
  const judged = new Map<string, string | null>();
  return (_path, on) => {
    const branch = on ?? context.entity.defaultBranch;
    let held = judged.get(branch);
    if (held === undefined) {
      held =
        RefsSql.select(context.sql, "refs/heads/" + branch) === undefined
          ? `Its branch, ${branch}, is gone.`
          : RecordWrites.isLocked(context, branch)
            ? `${branch} is locked.`
            : null;
      judged.set(branch, held);
    }
    return held;
  };
}

/** Whether a caller can() let write may push a path to the default branch, where a board's columns are. */
function pushesTo(
  context: Repo.Context,
  answer: CanAnswer,
): (path: string) => boolean {
  const ref = "refs/heads/" + context.entity.defaultBranch;
  return (path) => {
    try {
      answer.on(ref);
    } catch (error) {
      if (error instanceof HttpError) return false;
      throw error;
    }
    return answer.paths.check([path], true).ok;
  };
}

/** A question's parts, each of its type; what they may say is RecordAsk's to judge. */
function questionOf(body: unknown): Record_.Question {
  const b = Parse.record(body);
  const means = b["means"] === undefined ? {} : Parse.record(b["means"]);
  return {
    path: Parse.str(b["path"], "path"),
    title: Parse.str(b["title"], "title"),
    question: Parse.str(b["question"], "question"),
    options: Parse.strs(b["options"], "options"),
    recommend: Parse.optStr(b["recommend"], "recommend") ?? null,
    for: Parse.optStrs(b["for"], "for") ?? [],
    means: new Map(
      Object.entries(means).map(([k, v]) => [k, Parse.str(v, "means." + k)]),
    ),
    message: Parse.optStr(b["message"], "message") ?? null,
  };
}

/** The writes: can()'s contents:write, then one commit on the branch it's to, judged there (record-writes.ts). */
async function routeWrite(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
  key: string,
): Promise<Response> {
  const { request, url } = routing;
  // An issue's comments and state: by one who may push, or by githost for someone with a role here.
  switch (key) {
    case "POST /record/comments": {
      const b = Parse.record(await readBody(request));
      const issue = Parse.str(b["issue"], "issue");
      return json(
        await RecordWrites.comment(
          access,
          await RecordNumbers.speakerOf(access, issue),
          {
            issue,
            body: Parse.within(
              Parse.str(b["body"], "body"),
              "body",
              Parse.MAX_TEXT,
            ),
            mentions: Parse.mentionIds(b["mentions"], "mentions") ?? [],
            reach: IssuesReach.parseReach(b["reach"]),
          },
          Date.now(),
        ),
        201,
      );
    }
    case "POST /record/decisions":
      return json(
        await RecordAsk.ask(
          access,
          questionOf(await readBody(request)),
          Date.now(),
        ),
        201,
      );
    case "PATCH /record/file": {
      const edit = parseIssueEdit(await readBody(request));
      return json(
        await RecordWrites.editIssue(
          access,
          await RecordNumbers.editorOf(access, edit),
          edit,
          Date.now(),
        ),
      );
    }
    case "PATCH /record/cards": {
      const asked = parseCardMoves(await readBody(request));
      const now = Date.now();
      // A card named by number (`#12`, as an agent's update_issue names it) that's an issue file
      // moves as its file: one move, whichever kind the issue is.
      const moves = {
        ...asked,
        cards: asked.cards.map((c) => {
          const n = numberedOf(c.path);
          const file =
            n === null
              ? undefined
              : IssuesSql.selectFilePath(access.context.sql, n);
          return file === undefined ? c : { ...c, path: file };
        }),
      };
      // Issue files move in one commit; numbered issues (`#12`) where they're kept, on the issue.
      const files = moves.cards.filter((c) => numberedOf(c.path) === null);
      const numbered = moves.cards.filter((c) => numberedOf(c.path) !== null);
      if (numbered.length > 0)
        placeNumbered(
          access,
          actingOf(access, await can(access, "issues:write")),
          numbered,
          await laneAccounts(access, numbered),
          now,
        );
      const [file] = files;
      if (file === undefined) {
        const path = numbered[0]?.path ?? "";
        return json({ path, commit: null, number: numberedOf(path) });
      }
      return json(
        await RecordWrites.moveCards(
          access,
          await RecordNumbers.writerOf(access, file.path, "triage"),
          { ...moves, cards: files },
          now,
        ),
      );
    }
    case "DELETE /record/file": {
      const path = url.searchParams.get("path") ?? "";
      return json(
        await RecordWrites.deleteComment(
          access,
          await RecordNumbers.writerOf(access, path, "own"),
          path,
          oid(url.searchParams.get("base"), "base"),
          Date.now(),
        ),
      );
    }
  }
  const answer = await can(access, "contents:write");
  const now = Date.now();
  switch (key) {
    case "POST /record/issues": {
      const b = Parse.record(await readBody(request));
      const project = (Parse.optStr(b["project"], "project") ?? "").replace(
        /^\/+|\/+$/g,
        "",
      );
      // `issues`: several in one commit (the gateway's POST /conversations with issues[]), each
      // in `project`; else the body is the one issue.
      if (b["issues"] !== undefined) {
        const list = b["issues"];
        if (
          !Array.isArray(list) ||
          list.length === 0 ||
          list.length > Record_.ISSUES_BATCH
        )
          throw new HttpError({
            status: 422,
            type: "validation",
            message: `issues must be a list of 1 to ${String(Record_.ISSUES_BATCH)} issues`,
          });
        return json(
          await RecordWrites.openIssues(
            access,
            answer,
            list.map((v: unknown) => newIssue(project, Parse.record(v))),
            now,
          ),
          201,
        );
      }
      return json(
        await RecordWrites.openIssue(access, answer, newIssue(project, b), now),
        201,
      );
    }
    case "POST /record/views":
      return json(
        await RecordViews.changeViews(
          access,
          answer,
          projectParam(url),
          parseViewOp(await readBody(request)),
        ),
        201,
      );
    case "POST /record/board/columns": {
      const b = Parse.record(await readBody(request));
      const before = Parse.nullableStr(b["before"], "before") ?? null;
      return json(
        await RecordWrites.changeColumns(
          access,
          answer,
          projectParam(url),
          { add: columnValue(b["value"], "value"), before },
          now,
        ),
        201,
      );
    }
    case "PATCH /record/board/columns": {
      const b = Parse.record(await readBody(request));
      const to =
        b["to"] === undefined || b["to"] === null
          ? null
          : columnValue(b["to"], "to");
      const set = columnSet(b);
      if (to === null && Object.keys(set).length === 0)
        invalid("send to, color, description or limit");
      return json(
        await RecordWrites.changeColumns(
          access,
          answer,
          projectParam(url),
          { from: Parse.str(b["from"], "from"), to, set },
          now,
        ),
      );
    }
    case "DELETE /record/board/columns":
      return json(
        await RecordWrites.changeColumns(
          access,
          answer,
          projectParam(url),
          {
            remove:
              url.searchParams.get("value") ?? invalid("value is required"),
          },
          now,
        ),
      );
    case "POST /record/promote": {
      const b = Parse.record(await readBody(request));
      const item = Parse.str(b["item"], "item").trim();
      if (item === "" || item.length > 1024)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "item is 1 to 1,024 characters",
        });
      const title = (Parse.optStr(b["title"], "title") ?? item).trim();
      if (title === "" || title.length > 256)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "title is 1 to 256 characters",
        });
      return json(
        await RecordWrites.promote(
          access,
          answer,
          {
            path: Parse.str(b["path"], "path"),
            base: Parse.str(b["base"], "base"),
            item,
            title,
            body: Parse.within(
              Parse.optStr(b["body"], "body") ?? "",
              "body",
              Parse.MAX_TEXT,
            ),
          },
          now,
        ),
        201,
      );
    }
  }
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such route",
  });
}

export { routeRecord };

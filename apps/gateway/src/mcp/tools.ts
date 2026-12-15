// The agents' tools (projects/platform/notebooks/mcp.md, "Agent tools, stage 1"): each is one
// existing route, planned here as a request and shaped back into a tool result. A tool never
// draws a view: it returns the route's data, and a link to githost's page where a person would
// want one. It acts as the calling agent, through its own token.

import { agentPage } from "../accounts/names";
import { connectorScope } from "../oauth/scope";
import { seal, unseal } from "../signin/seal";
import { fullOf } from "../search/names";
import {
  frontOf,
  frontValue,
  withDecided,
  withoutKeys,
  yamlValue,
} from "../repo/front-matter";

export type ToolCtx = {
  /** The request's own origin, for the in-process route. */
  origin: string;
  /** githost's public origin, for links people open. */
  links: string;
  /** AUTH_SECRET, which seals a view's binding (show_decision, view_decide); unset, no binding. */
  secret: string | undefined;
};
export type Plan = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  /** The Accept header, when the route shapes its answer by it. Default: application/json. */
  accept?: string;
  /** The answer is text, not JSON: `data` is its body as a string. */
  raw?: boolean;
};
type Args = Record<string, unknown>;
export type Result = {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: true;
};
/**
 * A route after the first: decided from the last one's answer, or the result without another.
 * `state` is the call's own (stateful()); a tool without it has none.
 */
export type Step<S = void> = (
  status: number,
  data: unknown,
  args: Args,
  ctx: ToolCtx,
  state: S,
) => Plan | Result | Promise<Plan | Result>;
/** What one call of a tool runs, in order: its first route, the routes after it, and its answer. */
export type Stages<S = void> = {
  /** The route to call, or why the arguments can't be used. */
  plan: (
    args: Args,
    ctx: ToolCtx,
    state: S,
  ) => Plan | string | Promise<Plan | string>;
  /** The routes after the first, each decided from the one before (reads before their write): a fixed count. */
  then?: readonly Step<S>[] | undefined;
  shape: (
    status: number,
    data: unknown,
    args: Args,
    ctx: ToolCtx,
    headers: Headers,
    state: S,
  ) => Result | Promise<Result>;
};
/** What a tool is, apart from what it runs. */
type About = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean | string>;
  /** Charged as a write (index.ts limited()). */
  write: boolean;
  /**
   * A view's tool (mcp.md, "Views"): `show` draws a view (`_meta.ui.resourceUri`), `app` is called
   * only by a view (`_meta.ui.visibility: ["app"]`). Listed only to clients that draw views.
   */
  view?: "show" | "app" | undefined;
  /** A view tool's page (a ui:// resource); the decision view's when unset. */
  resource?: string | undefined;
};
/** A tool whose routes need nothing from each other but the last answer. */
export type StatelessTool = About & Stages;
/**
 * A tool: its stages, or, for one whose routes build on what the earlier ones found, `call`, which
 * starts each call with state of its own (stateful()). Run them through stagesOf().
 */
export type Tool = StatelessTool | (About & { call: () => Stages });

/** What one call of `t` runs: its stages, or a fresh call's. */
export const stagesOf = (t: Tool): Stages => ("call" in t ? t.call() : t);

/**
 * A tool whose steps share what they learn: `state()` makes it anew for each call, and plan,
 * every step and shape get that call's, typed as S. Nothing outlives the call.
 */
export function stateful<S>(t: About & Stages<S> & { state: () => S }): Tool {
  const { state, plan, then, shape, ...about } = t;
  return {
    ...about,
    call(): Stages {
      const s = state();
      return {
        plan: (args, ctx) => plan(args, ctx, s),
        then: then?.map(
          (step): Step =>
            (status, data, args, ctx) =>
              step(status, data, args, ctx, s),
        ),
        shape: (status, data, args, ctx, headers) =>
          shape(status, data, args, ctx, headers, s),
      };
    },
  };
}

/** The most a result's text may be: under claude.ai's ~150,000 characters and Claude Code's 25,000-token default, with room. */
export const MAX_TEXT = 90_000;
const CUT_NOTE =
  "long text fields were cut to fit this result: ask for less (a smaller page, one item) to read them whole";
/** A patch longer than this is cut, per file. */
const MAX_PATCH = 8_000;

/** No text field is cut shorter than this to make a result fit. */
const MIN_FIELD = 200;

/**
 * `data` with its longest strings cut, all to one length, so its JSON fits in `max` characters,
 * and how many were cut; undefined when even that can't fit it (its structure alone is too big).
 * A cut string ends "… (cut: N more characters)": nothing is cut without saying so.
 */
export function fitResult(
  data: Record<string, unknown>,
  max: number,
): { data: Record<string, unknown>; cut: number } | undefined {
  const size = (v: unknown) => JSON.stringify(v).length;
  if (size(data) <= max) return { data, cut: 0 };
  let longest = 0;
  const walk = (v: unknown): void => {
    if (typeof v === "string") longest = Math.max(longest, v.length);
    else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v !== null && typeof v === "object")
      for (const x of Object.values(v)) walk(x);
  };
  walk(data);
  const cutTo = (v: unknown, l: number): unknown =>
    typeof v === "string"
      ? v.length > l
        ? `${v.slice(0, l)}${CUT_MARK}${v.length - l} more characters)`
        : v
      : Array.isArray(v)
        ? v.map((x) => cutTo(x, l))
        : v !== null && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v).map(([k, x]) => [k, cutTo(x, l)]),
            )
          : v;
  if (size(cutTo(data, MIN_FIELD)) > max) return undefined;
  // The longest length every string may keep with the whole still fitting: the size only grows
  // with it, so a binary search over [MIN_FIELD, longest] finds it (about 20 stringifies).
  let lo = MIN_FIELD;
  let hi = longest;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(cutTo(data, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  const out = cutTo(data, lo) as Record<string, unknown>;
  return { data: out, cut: cutCount(out) };
}
const CUT_MARK = "… (cut: ";
const cutCount = (v: unknown): number =>
  typeof v === "string"
    ? v.includes(CUT_MARK) && v.endsWith(" more characters)")
      ? 1
      : 0
    : Array.isArray(v)
      ? v.reduce((n: number, x) => n + cutCount(x), 0)
      : v !== null && typeof v === "object"
        ? Object.values(v).reduce((n: number, x) => n + cutCount(x), 0)
        : 0;

/**
 * A tool result: the data as JSON text for the model, and the same as structured content. Over
 * MAX_TEXT, its longest text fields are cut to fit and `cut` says how many (fitResult); only a
 * result whose structure alone is over is refused, with how to ask for less.
 */
export function toolResult(
  isError: boolean,
  given: Record<string, unknown>,
  lead?: string,
): Result {
  let data = given;
  let text = JSON.stringify(data);
  if (text.length > MAX_TEXT) {
    const fit = fitResult(
      { ...given, cut: { fields: 0, note: CUT_NOTE } },
      MAX_TEXT,
    );
    if (fit !== undefined) {
      data = { ...fit.data, cut: { fields: fit.cut, note: CUT_NOTE } };
      text = JSON.stringify(data);
    }
  }
  if (text.length > MAX_TEXT) {
    const msg = `the result is over ${MAX_TEXT} characters: ask for less (a narrower path, a smaller limit, the next page)`;
    return {
      content: [{ type: "text", text: msg }],
      structuredContent: { error: msg },
      isError: true,
    };
  }
  if (lead !== undefined && lead !== "") text = `${lead}\n${text}`;
  return {
    content: [{ type: "text", text }],
    structuredContent: data,
    ...(isError ? { isError: true as const } : {}),
  };
}

// ---- arguments ----

const REPO = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)$/;
const str = (a: Args, k: string): string | undefined =>
  typeof a[k] === "string" && a[k] !== "" ? a[k] : undefined;
const int = (
  a: Args,
  k: string,
  lo: number,
  hi: number,
): number | undefined | string => {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi)
    return `${k} must be an integer from ${lo} to ${hi}`;
  return v;
};
function repoOf(
  a: Args,
):
  | { owner: string; name: string; full: string; api: string; page: string }
  | string {
  // A bare name is the acceptance org's repository, as REST's /api/repos/<name> reads it.
  const given = str(a, "repo");
  const r =
    given !== undefined && /^[A-Za-z0-9._-]+$/.test(given)
      ? fullOf(given)
      : given;
  const [, owner, name] = (r !== undefined ? REPO.exec(r) : null) ?? [];
  if (r === undefined || owner === undefined || name === undefined)
    return `repo must be "owner/name" (or a bare name for an acceptance repository)`;
  return {
    owner,
    name,
    full: r,
    api: encodeURIComponent(r),
    page: `/${owner}/${name}`,
  };
}
const qs = (o: Record<string, string | number | boolean | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o))
    if (v !== undefined && v !== false) p.set(k, String(v === true ? 1 : v));
  const s = p.toString();
  return s !== "" ? `?${s}` : "";
};
/** A repository path as given: relative, no `.` or `..` segments (the route refuses the rest too). */
const cleanPath = (p: string | undefined) =>
  (p ?? "").replace(/^\/+|\/+$/g, "");
/** A cleaned path as an optional value: absent for the root. */
const orUndefined = (p: string): string | undefined =>
  p === "" ? undefined : p;

// ---- schemas ----

const S = {
  brief: {
    type: "boolean",
    description:
      "Just the top: the status line, projects, what's asked of you and decisions; no status document, notes, branches or activity.",
  },
  repo: {
    type: "string",
    description:
      'The repository, "owner/name" (a bare name is an acceptance repository, as in REST).',
  },
  ref: {
    type: "string",
    description: "A branch, tag or commit id. Default: the default branch.",
  },
  path: {
    type: "string",
    description: "A path in the repository, relative to its root.",
  },
};

/** A record page's top (`brief`): trimmed here from the route's one answer, at no cost. */
function briefOf(d: Record<string, unknown>): Record<string, unknown> {
  const status = d.status as
    | { path?: string; branch?: string }
    | null
    | undefined;
  const proj = d.project as Record<string, unknown> | null | undefined;
  const slim = (p: Record<string, unknown>) => {
    const branch = p.branch as
      | { name: unknown; ahead: unknown; behind: unknown }
      | null
      | undefined;
    return {
      path: p.path,
      name: p.name,
      status_line: p.status_line,
      last: (p.last as { date?: string } | null)?.date ?? null,
      branch:
        branch !== null && branch !== undefined
          ? (({ name, ahead, behind }) => ({ name, ahead, behind }))(branch)
          : null,
      below: p.below,
    };
  };
  return {
    brief: true,
    config: d.config,
    config_error: d.config_error,
    pending: d.pending,
    computed_at: d.computed_at,
    built_from: d.built_from,
    project: proj !== null && proj !== undefined ? slim(proj) : null,
    status:
      status !== null && status !== undefined
        ? { path: status.path, branch: status.branch }
        : null,
    plan: d.plan,
    projects: Array.isArray(d.projects)
      ? (d.projects as Record<string, unknown>[]).map(slim)
      : [],
    projects_total: d.projects_total,
    for_you: d.for_you,
    issues: d.issues,
    decisions: d.decisions,
  };
}
export const object = (
  properties: Record<string, unknown>,
  required: string[],
) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
export const READ = { readOnlyHint: true, openWorldHint: false };
/** A write that adds something each time it's called. */
export const WRITE_ONCE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/** An error from the route, as a tool error the model can act on. */
export function failed(status: number, data: unknown, what: string): Result {
  const d = (data !== null && typeof data === "object" ? data : {}) as Record<
    string,
    unknown
  >;
  const said = d.message ?? d.error;
  const message =
    typeof said === "string" || typeof said === "number"
      ? String(said)
      : `HTTP ${status}`;
  return toolResult(
    true,
    {
      status,
      error: message,
      ...(status === 409 || status === 422 ? { details: d } : {}),
    },
    `${what}: ${status} ${message}`,
  );
}

const cutPatch = (f: Record<string, unknown>) =>
  typeof f.patch === "string" && f.patch.length > MAX_PATCH
    ? {
        ...f,
        patch: `${f.patch.slice(0, MAX_PATCH)}\n… (cut at ${MAX_PATCH} characters)`,
        patchCut: true,
      }
    : f;
const dropHl = ({ hl: _hl, ...f }: Record<string, unknown>) => f;
const nextLink = (h: Headers): string | null =>
  /<([^>]+)>;\s*rel="next"/.exec(h.get("link") ?? "")?.[1] ?? null;

/** The longest part of `text` from `offset` whose JSON string is at most `max` characters. */
export function fitPart(text: string, offset: number, max: number): string {
  const rest = text.slice(offset);
  if (JSON.stringify(rest).length <= max) return rest;
  let lo = 0;
  let hi = Math.min(rest.length, max);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(rest.slice(0, mid)).length <= max) lo = mid;
    else hi = mid - 1;
  }
  // Never end on half of a surrogate pair.
  const code = rest.charCodeAt(lo - 1);
  return rest.slice(0, code >= 0xd800 && code <= 0xdbff ? lo - 1 : lo);
}

// ---- the tools ----

const repos: Tool = {
  name: "repos",
  title: "Repositories",
  description:
    "The repositories you hold a role on (reader, writer or admin), with their default branch and last push. Pass full_name (owner/name) as other tools' repo.",
  inputSchema: object(
    {
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "At most this many (default 100).",
      },
      after: {
        type: "string",
        description:
          "Continue after this repository name: the previous answer's `next_after`, which is null on the last page.",
      },
    },
    [],
  ),
  annotations: { title: "Repositories", ...READ },
  write: false,
  plan(a) {
    const limit = int(a, "limit", 1, 500);
    if (typeof limit === "string") return limit;
    return {
      method: "GET",
      path: `/api/repos${qs({ limit: limit ?? 100, after: str(a, "after") })}`,
    };
  },
  shape(status, data, _a, _ctx, headers) {
    if (status !== 200 || !Array.isArray(data))
      return failed(status, data, "repos");
    // `name` is the handle (no owner for the built-in org's): every other tool takes `full_name`.
    const repositories = (data as Record<string, unknown>[]).map((x) => ({
      full_name: typeof x.name === "string" ? fullOf(x.name) : null,
      ...x,
    }));
    // The next page's `after`, when the route says there is one (its Link header), else null.
    const next = nextLink(headers);
    const after =
      next === null
        ? null
        : new URL(next, "http://x").searchParams.get("after");
    return toolResult(false, { repositories, next_after: after });
  },
};

const record: Tool = {
  name: "record",
  title: "Record summary",
  description:
    "Where a program's repository stands, from its own files: the status document, projects (with their branches ahead/behind), recent notes, branches, activity across branches, what's waiting on the owner, and open and decided decisions. Any repository: a part is null or empty where its files aren't there. Start here.",
  inputSchema: object({ repo: S.repo, brief: S.brief }, ["repo"]),
  annotations: { title: "Record summary", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    return typeof r === "string"
      ? r
      : { method: "GET", path: `/api/repos/${r.api}/record` };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "record");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(false, {
      ...(a.brief === true ? briefOf(data as Record<string, unknown>) : data),
      page: `${ctx.links}${r.page}/record`,
    });
  },
};

const readFile: Tool = {
  name: "read_file",
  title: "Read a file",
  description:
    "A file's text at a ref (UTF-8; binary files report their size only). Files over 1 MB have no content. A long file comes a part at a time: `next_offset` is where the next part starts. For a directory, use list_tree.",
  inputSchema: object(
    {
      repo: S.repo,
      path: S.path,
      ref: S.ref,
      offset: {
        type: "integer",
        minimum: 0,
        description:
          "The character to start from: the previous part's `next_offset`.",
      },
    },
    ["repo", "path"],
  ),
  annotations: { title: "Read a file", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const path = cleanPath(str(a, "path"));
    if (path === "") return "path is required";
    return {
      method: "GET",
      path: `/api/repos/${r.api}/blob${qs({ ref: str(a, "ref"), path })}`,
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "read_file");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const d = data as Record<string, unknown>;
    const page = `${ctx.links}${r.page}/blob${qs({ ref: str(a, "ref"), path: cleanPath(str(a, "path")) })}`;
    // Binary content isn't for a model: its size and id say what it is.
    const out =
      d.binary === true
        ? {
            path: d.path,
            sha: d.oid,
            size: d.size,
            binary: true,
            content: null,
          }
        : {
            path: d.path,
            sha: d.oid,
            size: d.size,
            binary: false,
            content: d.content,
          };
    const whole = typeof out.content === "string" ? out.content : "";
    const offset = typeof a.offset === "number" && a.offset > 0 ? a.offset : 0;
    // A part whose JSON (escaping counted) fits the result, from `offset`.
    const text = fitPart(whole, offset, MAX_TEXT - 2000);
    const end = offset + text.length;
    const truncated = end < whole.length;
    return toolResult(false, {
      ...out,
      ...(typeof out.content === "string" ? { content: text } : {}),
      ...(offset > 0 ? { offset } : {}),
      truncated,
      ...(truncated ? { next_offset: end } : {}),
      page,
    });
  },
};

const listTree: Tool = {
  name: "list_tree",
  title: "List a directory",
  description:
    "The entries of a directory at a ref (name, path, type, mode, blob id, size); with recursive, everything below it.",
  inputSchema: object(
    {
      repo: S.repo,
      path: { ...S.path, description: "A directory (default: the root)." },
      ref: S.ref,
      recursive: { type: "boolean" },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 2000,
        description: "At most this many entries (default 500).",
      },
    },
    ["repo"],
  ),
  annotations: { title: "List a directory", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const limit = int(a, "limit", 1, 2000);
    if (typeof limit === "string") return limit;
    return {
      method: "GET",
      path: `/api/repos/${r.api}/tree${qs({ ref: str(a, "ref"), path: orUndefined(cleanPath(str(a, "path"))), recursive: a.recursive === true, limit: limit ?? 500 })}`,
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "list_tree");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(false, {
      ...data,
      page: `${ctx.links}${r.page}/tree${qs({ ref: str(a, "ref"), path: orUndefined(cleanPath(str(a, "path"))) })}`,
    });
  },
};

const log: Tool = {
  name: "log",
  title: "History",
  description:
    "Commits from a ref, newest first (author, committer, message, and who pushed each); with path, the history of that file or directory. Page with `after` (no path) or `cursor` (with path), from the previous result.",
  inputSchema: object(
    {
      repo: S.repo,
      ref: S.ref,
      path: S.path,
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "At most this many (default 30).",
      },
      after: { type: "string" },
      cursor: { type: "string" },
    },
    ["repo"],
  ),
  annotations: { title: "History", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const limit = int(a, "limit", 1, 100);
    if (typeof limit === "string") return limit;
    const path = orUndefined(cleanPath(str(a, "path")));
    return {
      method: "GET",
      path: `/api/repos/${r.api}/commits${qs({ ref: str(a, "ref"), path, limit: limit ?? 30, after: path !== undefined ? undefined : str(a, "after"), cursor: path !== undefined ? str(a, "cursor") : undefined })}`,
    };
  },
  shape(status, data, a, ctx, headers) {
    if (status !== 200 || !Array.isArray(data))
      return failed(status, data, "log");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const next = nextLink(headers);
    const cursor =
      next !== null
        ? new URL(next, ctx.origin).searchParams.get("cursor")
        : null;
    return toolResult(false, {
      commits: data,
      ...(cursor !== null && cursor !== "" ? { cursor } : {}),
      page: `${ctx.links}${r.page}/commits${qs({ ref: str(a, "ref"), path: orUndefined(cleanPath(str(a, "path"))) })}`,
    });
  },
};

const compare: Tool = {
  name: "compare",
  title: "Compare",
  description:
    'What `head` has that `base` doesn\'t: its commits (oldest first) and the changed files, `files_per_page` files at a time from `files_page` (long patches are cut). Every file has its counts; patches come for the first files within one diff budget (about 50 files or 3,000 lines), and a file without one says why in `omitted` ("budget", "large", "binary" or "generated"): read its patch by asking again with `path`. Use it to read a branch\'s changes: base = the default branch, head = the branch.',
  inputSchema: object(
    {
      repo: S.repo,
      base: S.ref,
      head: S.ref,
      page: { type: "integer", minimum: 1, maximum: 1000 },
      per_page: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Commits per page (default 30).",
      },
      files_page: { type: "integer", minimum: 1, maximum: 100 },
      files_per_page: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Files per page (default 20).",
      },
      path: {
        type: "string",
        description:
          "One changed file: its patch alone, under a one-file budget.",
      },
    },
    ["repo", "base", "head"],
  ),
  annotations: { title: "Compare", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const base = str(a, "base");
    const head = str(a, "head");
    if (base === undefined || head === undefined)
      return "base and head are required";
    const page = int(a, "page", 1, 1000);
    if (typeof page === "string") return page;
    const per = int(a, "per_page", 1, 100);
    if (typeof per === "string") return per;
    return {
      method: "GET",
      path: `/api/repos/${r.api}/compare${qs({ base, head, page, per_page: per ?? 30, path: str(a, "path") })}`,
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "compare");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const d = data as Record<string, unknown>;
    const fp = typeof a.files_page === "number" ? a.files_page : 1;
    const fper = typeof a.files_per_page === "number" ? a.files_per_page : 20;
    const all = Array.isArray(d.files)
      ? (d.files as Record<string, unknown>[])
      : [];
    const files = all
      .slice((fp - 1) * fper, fp * fper)
      .map((f) => cutPatch(dropHl(f)));
    return toolResult(false, {
      ...d,
      files,
      files_page: fp,
      ...(fp * fper < all.length ? { files_next_page: fp + 1 } : {}),
      page: `${ctx.links}${r.page}/compare${qs({ base: str(a, "base"), head: str(a, "head") })}`,
    });
  },
};

/**
 * Opening a subject through MCP reads it (events/slots.ts): its pending notification closes and
 * its thread is read. The read goes first, then the subject's own route (`then`): two routes,
 * whatever the subject.
 */
const opened =
  (type: "Issue" | "PullRequest") =>
  (a: Args): Plan | string => {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const n = int(a, "number", 1, 2 ** 31);
    if (typeof n !== "number")
      return typeof n === "string" ? n : "number is required";
    return {
      method: "POST",
      path: "/api/v3/notifications/read",
      body: { repo: r.full, type, number: n },
    };
  };

const pullRequest: Tool = {
  name: "pull_request",
  title: "A pull request",
  description:
    "A pull request: title, body, state, head and base, mergeability, reviewers. Its files are pull_files. Opening it reads its notification, if you have one.",
  inputSchema: object(
    { repo: S.repo, number: { type: "integer", minimum: 1 } },
    ["repo", "number"],
  ),
  annotations: { title: "A pull request", ...READ },
  write: false,
  plan: opened("PullRequest"),
  then: [
    (_s, _d, a) => {
      const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
      return {
        method: "GET",
        path: `/api/repos/${r.api}/pulls/${a.number as number}`,
      };
    },
  ],
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "pull_request");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(false, {
      ...data,
      page: `${ctx.links}${r.page}/pull/${a.number as number}`,
    });
  },
};

const pullFiles: Tool = {
  name: "pull_files",
  title: "A pull request's files",
  description:
    "The files a pull request changes, with patches (long ones cut), a page at a time.",
  inputSchema: object(
    {
      repo: S.repo,
      number: { type: "integer", minimum: 1 },
      page: { type: "integer", minimum: 1, maximum: 1000 },
      per_page: { type: "integer", minimum: 1, maximum: 100 },
    },
    ["repo", "number"],
  ),
  annotations: { title: "A pull request's files", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const n = int(a, "number", 1, 2 ** 31);
    if (typeof n !== "number")
      return typeof n === "string" ? n : "number is required";
    const page = int(a, "page", 1, 1000);
    if (typeof page === "string") return page;
    const per = int(a, "per_page", 1, 100);
    if (typeof per === "string") return per;
    return {
      method: "GET",
      path: `/api/repos/${r.api}/pulls/${n}/files${qs({ page, per_page: per ?? 30 })}`,
    };
  },
  shape(status, data, a, ctx, headers) {
    if (status !== 200 || !Array.isArray(data))
      return failed(status, data, "pull_files");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(false, {
      files: (data as Record<string, unknown>[]).map((f) =>
        cutPatch(dropHl(f)),
      ),
      more: nextLink(headers) !== null,
      page: `${ctx.links}${r.page}/pull/${a.number as number}/files`,
    });
  },
};

// ---- proposing, reviewing and landing (each one REST route: docs/api/pulls.md) ----

/** A pull request's number, or why it can't be used. */
const numberOf = (a: Args): number | string => {
  const n = int(a, "number", 1, 2 ** 31);
  return typeof n === "number"
    ? n
    : typeof n === "string"
      ? n
      : "number is required";
};
/** The pull request's page, for a result's `page`. */
const pullPage = (ctx: ToolCtx, a: Args, n: unknown) => {
  const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
  return `${ctx.links}${r.page}/pull/${typeof n === "number" ? n : ""}`;
};
/** Only the keys given (a string, boolean or null as passed), for a route's body. */
function given(a: Args, keys: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, to] of Object.entries(keys))
    if (a[k] !== undefined && a[k] !== "") out[to] = a[k];
  return out;
}

const openPullRequest: Tool = {
  name: "open_pull_request",
  title: "Open a pull request",
  description:
    "Opens a pull request as you, from a branch of this repository (`head`; push it or make it with commit_files first) into `base`. `head` may be `owner:branch` for a branch of a fork. `draft` opens it as a draft, which can't merge until marked ready (update_pull_request). Refused (422) if one is already open for the same branches, or there are no commits between them.",
  inputSchema: object(
    {
      repo: S.repo,
      head: {
        type: "string",
        description:
          "The branch with the changes (or `owner:branch` in a fork).",
      },
      base: {
        type: "string",
        description: "The branch to merge into, usually the default branch.",
      },
      title: { type: "string" },
      body: { type: "string", description: "The description, in Markdown." },
      draft: { type: "boolean" },
    },
    ["repo", "head", "base", "title"],
  ),
  annotations: { title: "Open a pull request", ...WRITE_ONCE },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const head = str(a, "head");
    const base = str(a, "base");
    const title = str(a, "title");
    if (head === undefined || base === undefined || title === undefined)
      return "head, base and title are required";
    if (a.draft !== undefined && typeof a.draft !== "boolean")
      return "draft must be a boolean";
    return {
      method: "POST",
      path: `/api/repos/${r.api}/pulls`,
      body: {
        head,
        base,
        title,
        ...given(a, { body: "body", draft: "draft" }),
      },
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 201 || data === null || typeof data !== "object")
      return failed(status, data, "open_pull_request");
    const n = (data as { number?: unknown }).number;
    return toolResult(
      false,
      { ...data, page: pullPage(ctx, a, n) },
      `opened #${String(n)}`,
    );
  },
};

const updatePullRequest: Tool = {
  name: "update_pull_request",
  title: "Update a pull request",
  description:
    "Changes a pull request's title, body, base branch or draft state, or closes or reopens it: only what you give. `draft: false` marks a draft ready for review (an auto-merge waiting on it goes ahead); `draft: true` converts it to a draft, turning auto-merge off and taking it out of the merge queue. Its author, or someone with triage access.",
  inputSchema: object(
    {
      repo: S.repo,
      number: { type: "integer", minimum: 1 },
      title: { type: "string" },
      body: {
        type: "string",
        description: "The new description, in Markdown.",
      },
      base: { type: "string", description: "A new branch to merge into." },
      draft: { type: "boolean" },
      state: { type: "string", enum: ["open", "closed"] },
    },
    ["repo", "number"],
  ),
  annotations: {
    title: "Update a pull request",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const n = numberOf(a);
    if (typeof n === "string") return n;
    if (a.draft !== undefined && typeof a.draft !== "boolean")
      return "draft must be a boolean";
    // An empty body clears it, so it's passed as given, "" included.
    const b = {
      ...given(a, {
        title: "title",
        base: "base",
        draft: "draft",
        state: "state",
      }),
      ...(typeof a.body === "string" ? { body: a.body } : {}),
    };
    if (Object.keys(b).length === 0)
      return "give at least one of title, body, base, draft or state";
    return {
      method: "PATCH",
      path: `/api/repos/${r.api}/pulls/${n}`,
      body: b,
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "update_pull_request");
    return toolResult(
      false,
      { ...data, page: pullPage(ctx, a, a.number) },
      "updated",
    );
  },
};

const LINE_COMMENT = {
  type: "object",
  properties: {
    path: S.path,
    line: {
      type: "integer",
      minimum: 1,
      description:
        "The line in the file: the new file's (side RIGHT) or the old one's (LEFT). The last line of a range.",
    },
    side: { type: "string", enum: ["LEFT", "RIGHT"] },
    start_line: {
      type: "integer",
      minimum: 1,
      description: "A range's first line.",
    },
    start_side: { type: "string", enum: ["LEFT", "RIGHT"] },
    subject_type: {
      type: "string",
      enum: ["line", "file"],
      description: "file: a comment on the whole file, with no line.",
    },
    body: {
      type: "string",
      description:
        "In Markdown. A ```suggestion block proposes the lines that replace the range.",
    },
  },
  required: ["path", "body"],
  additionalProperties: false,
};

/** `reach` on a comment or review (issues/reach.ts): how each agent its text mentions hears it. */
const REACH = {
  type: "object",
  description:
    'How each agent the text mentions hears it, by login: {"builder-7": "now"}. "now" interrupts it if it\'s working or wakes it if it\'s asleep; "send" waits for its next pause. Only someone who can write to the repository may choose "now" (anyone else\'s is sent); the first 5 mentioned count; a login you don\'t choose for gets the default for its state.',
  additionalProperties: { type: "string", enum: ["now", "send"] },
};

/** `reach` passed on to the route, which judges it; anything but an object is refused here. */
function reachOf(a: Record<string, unknown>): { reach?: unknown } | string {
  const reach = a.reach;
  if (reach === undefined) return {};
  return typeof reach !== "object" || reach === null || Array.isArray(reach)
    ? 'reach must be an object of login to "now" or "send"'
    : { reach };
}

const reviewPullRequest: Tool = {
  name: "review_pull_request",
  title: "Review a pull request",
  description:
    "Reviews a pull request as you, as one review: `event` APPROVE, REQUEST_CHANGES or COMMENT, a `body`, and line `comments` on its diff (pull_files shows the lines), all landing together with one notification. REQUEST_CHANGES and COMMENT need a body or a comment. Approving and requesting changes need review rights on the base branch, and the author can't approve their own. Without `event`, the comments start a pending review only you see (its id comes back); give that `review` id with an `event` to submit it, as a person submits theirs from the page. `reach` says how each agent the body or a comment mentions hears it, chosen when the review is submitted.",
  inputSchema: object(
    {
      repo: S.repo,
      number: { type: "integer", minimum: 1 },
      event: {
        type: "string",
        enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"],
      },
      body: { type: "string" },
      comments: {
        type: "array",
        items: LINE_COMMENT,
        description: "Line comments, part of this review.",
      },
      commit_id: {
        type: "string",
        description:
          "The head commit you reviewed (pull_request's head.sha). Default: the current head.",
      },
      review: {
        type: "integer",
        minimum: 1,
        description:
          "Your pending review's id: submit it with `event` (and optionally `body`), in place of `comments`.",
      },
      reach: REACH,
    },
    ["repo", "number"],
  ),
  annotations: { title: "Review a pull request", ...WRITE_ONCE },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const n = numberOf(a);
    if (typeof n === "string") return n;
    const event = str(a, "event");
    const review = int(a, "review", 1, 2 ** 31);
    if (typeof review === "string") return review;
    if (a.comments !== undefined && !Array.isArray(a.comments))
      return "comments must be a list";
    const reach = reachOf(a);
    if (typeof reach === "string") return reach;
    if (event === undefined && review === undefined && "reach" in reach)
      return "reach is chosen when the review is submitted: give it with an event";
    const base = `/api/repos/${r.api}/pulls/${n}/reviews`;
    if (review !== undefined) {
      if (event === undefined)
        return "event is required to submit a pending review";
      if (a.comments !== undefined || a.commit_id !== undefined)
        return "a pending review keeps its own comments and commit: give review, event and body only";
      return {
        method: "POST",
        path: `${base}/${review}/events`,
        body: { event, ...given(a, { body: "body" }), ...reach },
      };
    }
    return {
      method: "POST",
      path: base,
      body: {
        ...(event !== undefined ? { event } : {}),
        ...given(a, {
          body: "body",
          comments: "comments",
          commit_id: "commit_id",
        }),
        ...reach,
      },
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "review_pull_request");
    const d = data as { id?: unknown; state?: unknown };
    return toolResult(
      false,
      { ...data, page: pullPage(ctx, a, a.number) },
      d.state === "PENDING"
        ? `pending review ${String(d.id)}: only you see it until you submit it (review: ${String(d.id)}, with an event)`
        : `reviewed: ${String(d.state)}`,
    );
  },
};

const MERGE_HOW = ["now", "auto", "queue"] as const;

const mergePullRequest: Tool = {
  name: "merge_pull_request",
  title: "Merge a pull request",
  description:
    "Lands a pull request as you. `when`: `now` merges it at once (refused, with every blocker and its hint, if the branch's rules aren't met yet); `auto` enables auto-merge, so it merges as you when its reviews and checks pass; `queue` puts it in the base branch's merge queue, which tests it on top of what's ahead and merges it with the branch's own method. `merge_method` (merge, squash or rebase) and the commit's title and message apply to now and auto. Give `sha`, the head you reviewed, and it merges only if the head is still that commit. You need merge rights on the base branch, and your path grants must cover what it changes.",
  inputSchema: object(
    {
      repo: S.repo,
      number: { type: "integer", minimum: 1 },
      when: { type: "string", enum: [...MERGE_HOW] },
      merge_method: { type: "string", enum: ["merge", "squash", "rebase"] },
      commit_title: { type: "string" },
      commit_message: { type: "string" },
      sha: {
        type: "string",
        description: "The head commit you expect (now and queue).",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "Merge a pull request", ...WRITE_ONCE },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const n = numberOf(a);
    if (typeof n === "string") return n;
    const when = str(a, "when") ?? "now";
    if (!(MERGE_HOW as readonly string[]).includes(when))
      return "when must be now, auto or queue";
    const path = `/api/repos/${r.api}/pulls/${n}`;
    const commit = given(a, {
      merge_method: "merge_method",
      commit_title: "commit_title",
      commit_message: "commit_message",
    });
    if (when === "queue") {
      if (Object.keys(commit).length > 0)
        return "the merge queue merges with the branch's own method: leave out merge_method, commit_title and commit_message";
      return {
        method: "PUT",
        path: `${path}/queue`,
        body: given(a, { sha: "expected_head_sha" }),
      };
    }
    if (when === "auto") {
      if (a.sha !== undefined)
        return "auto-merge merges whatever head passes: leave out sha";
      return { method: "PUT", path: `${path}/auto-merge`, body: commit };
    }
    return {
      method: "PUT",
      path: `${path}/merge`,
      body: { ...commit, ...given(a, { sha: "sha" }) },
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object") {
      const f = failed(status, data, "merge_pull_request");
      // The branch's rules, each with what would meet it: what to do next.
      const bs = (data as { merge_blockers?: unknown } | null)?.merge_blockers;
      return Array.isArray(bs)
        ? toolResult(
            true,
            { ...f.structuredContent, merge_blockers: bs },
            f.content[0]?.text.split("\n")[0],
          )
        : f;
    }
    const when = str(a, "when") ?? "now";
    const d = data as { sha?: unknown; position?: unknown };
    return toolResult(
      false,
      { ...data, page: pullPage(ctx, a, a.number) },
      when === "now"
        ? `merged as ${String(d.sha)}`
        : when === "auto"
          ? "auto-merge enabled: it merges when its reviews and checks pass"
          : "in the merge queue",
    );
  },
};

const CANCEL_FROM = ["auto", "queue"] as const;

const cancelMerge: Tool = {
  name: "cancel_merge",
  title: "Stop a pull request merging",
  description:
    "Undoes merge_pull_request's waiting: `from: auto` turns auto-merge off; `from: queue` takes it out of the merge queue (the entries behind it are retested without it). Whoever turned it on or queued it, the author, or anyone who may merge into the base branch.",
  inputSchema: object(
    {
      repo: S.repo,
      number: { type: "integer", minimum: 1 },
      from: { type: "string", enum: [...CANCEL_FROM] },
    },
    ["repo", "number", "from"],
  ),
  annotations: {
    title: "Stop a pull request merging",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const n = numberOf(a);
    if (typeof n === "string") return n;
    const from = str(a, "from");
    if (
      from === undefined ||
      !(CANCEL_FROM as readonly string[]).includes(from)
    )
      return "from must be auto or queue";
    return {
      method: "DELETE",
      path: `/api/repos/${r.api}/pulls/${n}/${from === "auto" ? "auto-merge" : "queue"}`,
    };
  },
  shape(status, data, a, ctx) {
    // Turning auto-merge off answers 204 (no body); leaving the queue, the entry as it was.
    if (status !== 200 && status !== 204)
      return failed(status, data, "cancel_merge");
    const queue = str(a, "from") === "queue";
    return toolResult(
      false,
      {
        ...(queue && data !== null && typeof data === "object"
          ? { entry: data }
          : {}),
        page: pullPage(ctx, a, a.number),
      },
      queue ? "out of the merge queue" : "auto-merge off",
    );
  },
};

const overlaps: Tool = {
  name: "overlaps",
  title: "Overlaps",
  description:
    "Who else is changing the same files: other branches and pull requests that share paths with `ref`, or every active branch changing `path`. Newest push first.",
  inputSchema: object(
    {
      repo: S.repo,
      ref: { type: "string", description: "A branch or ref." },
      path: S.path,
    },
    ["repo"],
  ),
  annotations: { title: "Overlaps", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const ref = str(a, "ref");
    const path = orUndefined(cleanPath(str(a, "path")));
    if (ref === undefined && path === undefined)
      return "give ref, path, or both";
    return {
      method: "GET",
      path: `/api/v3/repos/${r.owner}/${r.name}/overlaps${qs({ ref, path, per_page: 50 })}`,
    };
  },
  shape(status, data, _a, _ctx, headers) {
    if (status !== 200 || !Array.isArray(data))
      return failed(status, data, "overlaps");
    // The route answers at most 50 and says when more share the paths.
    return toolResult(false, {
      overlaps: data,
      truncated: headers.get("x-githost-truncated") === "true",
    });
  },
};

/** Matches shown: per file, per result, and each fragment's length. */
const MATCHES_PER_FILE = 5;
const MAX_MATCHES = 100;
const MAX_FRAGMENT = 300;
type TextMatch = {
  fragment: string;
  line?: number;
  matches?: ({ text: string; indices: [number, number] } | null)[];
};
/** A file's text_matches, as GitHub shapes them, capped: the lines and where each matched. */
function textMatches(
  v: unknown,
  budget: { left: number; cut: boolean },
): TextMatch[] {
  if (!Array.isArray(v)) return [];
  const out: TextMatch[] = [];
  for (const m of v as TextMatch[]) {
    if (out.length >= MATCHES_PER_FILE || budget.left <= 0) {
      budget.cut = true;
      break;
    }
    budget.left--;
    const fragment =
      typeof m.fragment === "string" ? m.fragment.slice(0, MAX_FRAGMENT) : "";
    out.push({
      fragment,
      ...(typeof m.line === "number" ? { line: m.line } : {}),
      matches: (Array.isArray(m.matches) ? m.matches : []).filter(
        (x) => Array.isArray(x?.indices) && x.indices[1] <= fragment.length,
      ),
    });
  }
  return out;
}

const search: Tool = {
  name: "search",
  title: "Search code",
  description:
    "Search a repository's files, with each match's line and text (at most 5 a file, 100 in all; matches_truncated says when more matched): words match anywhere (case-insensitive), \"an exact phrase\", /a regex/, NOT term, a OR b, path:dir/, language:ts, extension:md.",
  inputSchema: object(
    {
      repo: S.repo,
      query: { type: "string" },
      page: { type: "integer", minimum: 1, maximum: 100 },
      per_page: { type: "integer", minimum: 1, maximum: 100 },
    },
    ["repo", "query"],
  ),
  annotations: { title: "Search code", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const q = str(a, "query");
    if (q === undefined) return "query is required";
    if (/(^|\s)repo:/.test(q))
      return "name the repository in repo, not in the query";
    const page = int(a, "page", 1, 100);
    if (typeof page === "string") return page;
    const per = int(a, "per_page", 1, 100);
    if (typeof per === "string") return per;
    // GitHub's text-match media type: the route computes the matches either way, so the lines
    // cost nothing more.
    return {
      method: "GET",
      path: `/api/v3/search/code${qs({ q: `${q} repo:${r.full}`, page, per_page: per ?? 30 })}`,
      accept: "application/vnd.github.text-match+json",
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "search");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const d = data as Record<string, unknown>;
    const budget = { left: MAX_MATCHES, cut: false };
    const items = Array.isArray(d.items)
      ? (d.items as Record<string, unknown>[]).map((i) => ({
          path: i.path,
          sha: i.sha,
          html_url: i.html_url,
          text_matches: textMatches(i.text_matches, budget),
          ...(i.path_only === true ? { path_only: true } : {}),
          ...(typeof i.text_matches_omitted === "number"
            ? { text_matches_omitted: i.text_matches_omitted }
            : {}),
        }))
      : [];
    return toolResult(false, {
      total_count: d.total_count,
      incomplete_results: d.incomplete_results,
      ...(typeof d.path_only_files === "number"
        ? { path_only_files: d.path_only_files }
        : {}),
      items,
      // Some file had more matching lines than shown (5 a file, 100 in all): read the file for the rest.
      ...(budget.cut ? { matches_truncated: true } : {}),
      page: `${ctx.links}${r.page}/search${qs({ q: str(a, "query") })}`,
    });
  },
};

const EDIT = {
  type: "object",
  properties: {
    path: S.path,
    content: { type: "string", description: "The file's new text (UTF-8)." },
    content_base64: { type: "string", description: "Or its bytes, base64." },
    delete: {
      type: "boolean",
      const: true,
      description: "Delete the file instead.",
    },
    mode: { type: "string", enum: ["100644", "100755"] },
    base: {
      type: ["string", "null"],
      description:
        "The blob id you read at this path (from read_file's sha), or null if it didn't exist. With every edit's base given, the commit lands on whatever the tip is as long as these files are unchanged.",
    },
  },
  required: ["path"],
  additionalProperties: false,
};

const commitFiles: Tool = {
  name: "commit_files",
  title: "Commit files",
  description:
    "One commit of up to 100 files (1 MiB of content) on a branch, made by githost with you as author, committer and pusher. `expect` is the branch tip you read (log's first commit). Give each edit's `base` (the blob you read, or null for a new file) and the commit lands even if the tip moved, as long as those files didn't; otherwise it's refused with what's there now (status 409), and nothing is written; with every base given, `expect` may be left out. Without `base`, the branch must still be at `expect`. To start a branch, give `from` (a branch or commit) and the new `branch`: this commit creates it, with each edit's base read at `from`.",
  inputSchema: object(
    {
      repo: S.repo,
      branch: {
        type: "string",
        description:
          "Default: the default branch. It must exist, unless `from` is given: then it must not.",
      },
      from: {
        type: "string",
        description:
          "Start `branch` here (a branch name or a commit id): the commit creates the branch. Leave out `expect`.",
      },
      expect: {
        type: ["string", "null"],
        description:
          "The branch tip you read; null only for an empty repository's first commit. Optional when every edit gives its base.",
      },
      message: { type: "string" },
      edits: { type: "array", items: EDIT, minItems: 1, maxItems: 100 },
    },
    ["repo", "message", "edits"],
  ),
  annotations: {
    title: "Commit files",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const based =
      Array.isArray(a.edits) &&
      (a.edits as unknown[]).every(
        (e) => e !== null && typeof e === "object" && "base" in e,
      );
    const from = str(a, "from");
    if (from !== undefined && str(a, "branch") === undefined)
      return "from needs branch: the new branch's name";
    if (
      !("expect" in a)
        ? !based && from === undefined
        : a.expect !== null && typeof a.expect !== "string"
    )
      return "expect is required (the branch tip you read, or null for an empty repository) unless every edit gives its base";
    const message = str(a, "message");
    if (message === undefined) return "message is required";
    if (!Array.isArray(a.edits) || a.edits.length === 0)
      return "edits is required: at least one";
    return {
      method: "POST",
      path: `/api/v3/repos/${r.owner}/${r.name}/files`,
      body: {
        ...(str(a, "branch") !== undefined ? { branch: str(a, "branch") } : {}),
        ...("expect" in a ? { expect: a.expect } : {}),
        ...(from !== undefined ? { from } : {}),
        message,
        edits: a.edits,
      },
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 201 || data === null || typeof data !== "object")
      return failed(status, data, "commit_files");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const d = data as { commit?: { sha?: string } };
    return toolResult(
      false,
      {
        ...data,
        page: `${ctx.links}${r.page}/commit/${d.commit?.sha ?? ""}`,
      },
      `committed ${d.commit?.sha ?? ""}`,
    );
  },
};

// ---- projects, boards and decisions (plat-record's record routes; docs/API.md "The record summary") ----

/** A repository path as URL path segments, each encoded. */
const segments = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const under = (base: string, p: string) =>
  p !== "" ? `${base}/${segments(p)}` : base;
const PROJECT = {
  type: "string",
  description: 'The project\'s directory, e.g. "projects/web"; "" is the root.',
};

const project: Tool = {
  name: "project",
  title: "A project",
  description:
    "One project of a repository (a folder holding a STATUS.md or PLAN.md, at any depth; the root is always one): its status document, plan, sub-projects, activity (its own and below it, on any branch), notes, what's waiting on the owner, and its open and decided decisions. `record` is the root's page.",
  inputSchema: object({ repo: S.repo, path: PROJECT, brief: S.brief }, [
    "repo",
    "path",
  ]),
  annotations: { title: "A project", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    if (typeof a.path !== "string")
      return 'path is required: the project\'s directory ("" for the root)';
    const path = cleanPath(a.path);
    return {
      method: "GET",
      path: `/api/repos/${r.api}/projects${qs({ path })}`,
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "project");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(false, {
      ...(a.brief === true ? briefOf(data as Record<string, unknown>) : data),
      page: `${ctx.links}${under(`${r.page}/record`, cleanPath(str(a, "path")))}`,
    });
  },
};

const board: Tool = {
  name: "board",
  title: "A board",
  description:
    "A project's board: its issue files (and those of the projects below it) in columns by state, ranked by number, at most 50 cards a column with each column's full count. The columns are the issue folder's schema's state values (see schema); a project below with a schema of its own places its cards by it (a card's `schema` names it), and a state of its own that the page lacks is a column before the closed one. Issues with no state or one their schema doesn't list are in a first \"No state\" column. Move a card by committing its file's front matter with commit_files.",
  inputSchema: object(
    {
      repo: S.repo,
      path: {
        ...PROJECT,
        description:
          "The project's directory; \"\" or absent: the root's board.",
      },
    },
    ["repo"],
  ),
  annotations: { title: "A board", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const path = cleanPath(str(a, "path"));
    return {
      method: "GET",
      path: `/api/repos/${r.api}/board${qs({ project: orUndefined(path) })}`,
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "board");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(false, {
      ...data,
      // There's no board page yet: the project's record page is the nearest. A board page moves this link.
      page: `${ctx.links}${under(`${r.page}/record`, cleanPath(str(a, "path")))}`,
    });
  },
};

const schema: Tool = {
  name: "schema",
  title: "An issue schema",
  description:
    "The schema a project's issues follow: its issue folder's schema.yaml (or its parent project's, up to the root's), else githost's default (state todo/doing/done, the last closed; rank a number; assignees; labels). The state key's values are the board's columns. Returns the schema, its source, and its text with write_to: commit that text there with commit_files to make the schema the project's own, then edit it. Loose: front matter outside it is accepted.",
  inputSchema: object(
    {
      repo: S.repo,
      path: {
        ...PROJECT,
        description: "The project's directory; \"\" or absent: the root's.",
      },
    },
    ["repo"],
  ),
  annotations: { title: "An issue schema", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const path = cleanPath(str(a, "path"));
    return {
      method: "GET",
      path: `/api/repos/${r.api}/issues/schema${qs({ project: orUndefined(path) })}`,
    };
  },
  shape(status, data) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "schema");
    return toolResult(false, data as Record<string, unknown>);
  },
};

const DECISION_PATH = {
  type: "string",
  description:
    "The decision file's path, a .md file in a project's decisions/ folder (e.g. decisions/ship-friday.md).",
};
/**
 * The decision file's own page on the default branch (no ref: the blob page reads the default
 * branch). It shows the question, the options and any answer. When design's decision page lands
 * (/<o>/<r>/decisions/<path>), this link moves to it in the same landing; tests/api/mcp.ts GETs it.
 */
const decisionPage = (ctx: ToolCtx, r: { page: string }, path: string) =>
  `${ctx.links}${r.page}/decisions/${segments(path)}`;

const decision: StatelessTool = {
  name: "decision",
  title: "A decision",
  description:
    "One decision file: its question, options, recommendation and whom it asks; if decided, the answer, who decided (the commit that set it, and who pushed that commit as githost witnessed it) and whether it was reported; its blob id and body. `record` and `project` list open and decided ones.",
  inputSchema: object({ repo: S.repo, path: DECISION_PATH }, ["repo", "path"]),
  annotations: { title: "A decision", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const path = cleanPath(str(a, "path"));
    if (path === "") return "path is required";
    return {
      method: "GET",
      path: `/api/repos/${r.api}/decisions/${segments(path)}`,
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "decision");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(false, {
      ...data,
      page: decisionPage(ctx, r, cleanPath(str(a, "path"))),
    });
  },
};

/** A login: a bare one, or an owned agent's `owner/name`. */
const LOGIN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;
/** An option, a recommendation or an answer: one line, as front matter keeps it. */
function choiceError(v: unknown, what: string): string | null {
  if (typeof v !== "string" || v.trim() === "")
    return `${what} must be a non-empty string`;
  if (/[\r\n]/.test(v)) return `${what} must be one line`;
  if (v.length > 200) return `${what} must be at most 200 characters`;
  return null;
}
/** A decision file's path: a relative .md path, with no `.` or `..` segments. */
function decisionPathError(path: string): string | null {
  if (!path.endsWith(".md"))
    return "path must name a .md file in your decisions folder";
  if (path.split("/").some((s) => s === "" || s === "." || s === ".."))
    return "path must be relative, without . or .. segments";
  return null;
}

const askDecision: Tool = {
  name: "ask_decision",
  title: "Ask for a decision",
  description:
    "Writes a new decision file on the default branch as you: front matter `options`, `recommend` and `for` (whom it asks; nobody named asks the repository's administrators), and a body of the title, the question with your reasons, and what each option means. Give a path in a project's decisions/ folder (the folder is made with the file when there's none); a file elsewhere isn't a decision. Returns the decision's page, the link to send whoever decides.",
  inputSchema: object(
    {
      repo: S.repo,
      path: DECISION_PATH,
      title: {
        type: "string",
        description: "The question, short: the file's heading.",
      },
      question: {
        type: "string",
        description:
          "Markdown: what's being decided, the context, and your reasons.",
      },
      options: {
        type: "array",
        items: { type: "string" },
        minItems: 2,
        maxItems: 20,
        uniqueItems: true,
        description: "The answers to choose from, each one line.",
      },
      recommend: {
        type: "string",
        description: "Your recommendation: one of options.",
      },
      for: {
        type: "array",
        items: { type: "string" },
        maxItems: 20,
        description:
          "Whom it asks, by login. Default: the repository's administrators.",
      },
      means: {
        type: "object",
        additionalProperties: { type: "string" },
        description:
          "Optional: for an option, what choosing it means (Markdown), as {option: text}.",
      },
      message: {
        type: "string",
        description: 'The commit message. Default: "Ask: <title>".',
      },
    },
    ["repo", "path", "title", "question", "options"],
  ),
  annotations: {
    title: "Ask for a decision",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const path = cleanPath(str(a, "path"));
    const bad = decisionPathError(path);
    if (bad !== null) return bad;
    const title = str(a, "title");
    if (title === undefined || /[\r\n]/.test(title))
      return "title is required, on one line";
    const question = typeof a.question === "string" ? a.question.trim() : "";
    if (question === "") return "question is required";
    if (
      !Array.isArray(a.options) ||
      a.options.length < 2 ||
      a.options.length > 20
    )
      return "options must list 2 to 20 answers";
    for (const o of a.options) {
      const e = choiceError(o, "each option");
      if (e !== null) return e;
    }
    const options = (a.options as string[]).map((o) => o.trim());
    if (new Set(options).size !== options.length) return "options must differ";
    let recommend: string | undefined;
    if (a.recommend !== undefined) {
      const e = choiceError(a.recommend, "recommend");
      if (e !== null) return e;
      recommend = (a.recommend as string).trim();
      if (!options.includes(recommend))
        return `recommend must be one of the options: ${options.join(", ")}`;
    }
    const asks = a.for === undefined ? [] : a.for;
    if (
      !Array.isArray(asks) ||
      asks.some((l) => typeof l !== "string" || !LOGIN.test(l))
    )
      return "for must be a list of logins";
    const means = a.means === undefined ? {} : a.means;
    if (means === null || typeof means !== "object" || Array.isArray(means))
      return "means must be an object: {option: text}";
    // A Map, not the object: an option named `constructor` or `toString` that `means` leaves out
    // must find nothing, not Object.prototype's function.
    const said = new Map<string, string>();
    for (const [k, v] of Object.entries(means)) {
      if (!options.includes(k))
        return `means names ${k}, which isn't an option`;
      if (typeof v !== "string") return "means' values must be strings";
      said.set(k, v);
    }
    const front = [
      "---",
      "options:",
      ...options.map((o) => `  - ${yamlValue(o)}`),
      ...(recommend !== undefined
        ? [`recommend: ${yamlValue(recommend)}`]
        : []),
      ...(asks.length > 0
        ? ["for:", ...(asks as string[]).map((l) => `  - ${l}`)]
        : []),
      "---",
    ];
    const sections = options.flatMap((o) => {
      const text = said.get(o)?.trim();
      return text !== undefined && text !== "" ? [`## ${o}`, "", text, ""] : [];
    });
    const content = `${[...front, `# ${title.trim()}`, "", question, "", ...sections].join("\n").replace(/\n+$/, "")}\n`;
    const message = str(a, "message") ?? `Ask: ${title.trim()}`;
    return {
      method: "POST",
      path: `/api/v3/repos/${r.owner}/${r.name}/files`,
      body: { message, edits: [{ path, content, base: null }] },
    };
  },
  shape(status, data, a, ctx) {
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const path = cleanPath(str(a, "path"));
    if (
      status === 409 &&
      data !== null &&
      typeof data === "object" &&
      Array.isArray((data as { conflicts?: unknown }).conflicts)
    ) {
      const msg = `a file is already at ${path}: read it with \`decision\`, or ask at another path`;
      return toolResult(
        true,
        { status, error: msg, details: data },
        `ask_decision: ${msg}`,
      );
    }
    if (status !== 201 || data === null || typeof data !== "object")
      return failed(status, data, "ask_decision");
    const d = data as { commit?: { sha?: string } };
    const page = decisionPage(ctx, r, path);
    // The place isn't checked (that would be a second route): say where to look if it doesn't show.
    const note =
      "The record lists it within seconds. If `decision` or the page answers 404, the file isn't in the folder `decisions:` names (the record's `config.decisions`): move it there.";
    return toolResult(
      false,
      { path, commit: d.commit?.sha ?? null, page, note },
      `asked: ${page}`,
    );
  },
};

/**
 * The trailers that say how a person's act came: `Via: <via>`, and the connected app's name from its
 * own metadata document (oauth/scope.ts; set when the token verified), on one line.
 */
function viaTrailers(via: string): string {
  // Control characters (a newline would start a trailer of its own) become spaces.
  const raw = connectorScope()?.client ?? "";
  let line = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    line += c < 0x20 || c === 0x7f ? " " : raw.charAt(i);
  }
  const client = line.trim().slice(0, 100);
  return client === "" ? `Via: ${via}` : `Via: ${via}\nVia-Client: ${client}`;
}

/** How a decision-writing tool differs: its name, words, argument and whether the answer was reported. */
interface Deciding {
  name: string;
  title: string;
  description: string;
  /** The argument that carries the answer. */
  arg: string;
  argDescription: string;
  /**
   * True: the caller passes on an answer given in words (`reported: true`), so whom the file asks
   * doesn't matter. False: the caller decides, so the decision must ask them (`decision`'s `can_decide`).
   */
  reported: boolean;
  /** The argument that names the decision file (default `path`). */
  pathArg?: string | undefined;
  /** The default commit message. */
  message: (answer: string) => string;
  /**
   * How the act came, for a person's own connector (mcp.md, "Attribution"): githost adds it as the
   * commit's last paragraph, `Via: <via>` and `Via-Client: <the app's name>`, and the tool takes no
   * message of its own. The commit is the person's either way (its pusher).
   */
  via?: string | undefined;
  /** The result's text before the link. */
  done: string;
}

/** Why `decision` says the caller may not decide it, in words. */
const NOT_DECIDER: Record<string, string> = {
  not_asked:
    "it doesn't ask you: its `for:` names who decides (nobody named: the repository's administrators)",
  no_write: "you can't write to this repository",
};

/**
 * A tool that sets `decided:` on a decision file and keeps every other line: it reads the file,
 * then commits against the blob it read, so a concurrent change is refused (409), never overwritten.
 * Deciding (not reported) first reads the decision as `decision` does, and refuses whoever it says
 * can't decide, with its reason, so the tool, the page and `decision` agree.
 */
function decidingTool(t: Deciding): Tool {
  const pathArg = t.pathArg ?? "path";
  const pathOf = (a: Args) => cleanPath(str(a, pathArg));
  const answerOf = (a: Args): string => (a[t.arg] as string).trim();
  const repoArg = (a: Args) =>
    repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
  const blobPlan = (a: Args): Plan => ({
    method: "GET",
    path: `/api/repos/${repoArg(a).api}/blob${qs({ path: pathOf(a) })}`,
  });
  const mayDecide: Step = (status, data, a) => {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, t.name);
    const viewer = (
      data as { viewer?: { can_decide?: unknown; reason?: unknown } }
    ).viewer;
    if (viewer?.can_decide === true) return blobPlan(a);
    const reason =
      typeof viewer?.reason === "string" ? viewer.reason : "not_asked";
    const msg = `you can't decide ${pathOf(a)}: ${Object.hasOwn(NOT_DECIDER, reason) ? NOT_DECIDER[reason] : reason}`;
    return toolResult(
      true,
      { status: 403, error: msg, reason },
      `${t.name}: ${msg}`,
    );
  };
  const write: Step = (status, data, a) => {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, t.name);
    const r = repoArg(a);
    const path = pathOf(a);
    const d = data as { oid?: string; content?: unknown; binary?: boolean };
    if (
      d.binary === true ||
      typeof d.content !== "string" ||
      typeof d.oid !== "string"
    )
      return toolResult(
        true,
        { error: `${path} isn't a text file` },
        `${t.name}: ${path} isn't a text file`,
      );
    const text = d.content;
    const front = frontOf(text);
    if (front === null) {
      const msg = `${path} has no front matter, so it isn't a decision file`;
      return toolResult(true, { error: msg }, `${t.name}: ${msg}`);
    }
    const answer = answerOf(a);
    const options = frontValue(front.lines, "options");
    const list =
      options === undefined
        ? []
        : typeof options === "string"
          ? [options]
          : options;
    if (list.length > 0 && !list.includes(answer)) {
      const msg = `${t.arg} must be one of the options: ${list.join(", ")}`;
      return toolResult(
        true,
        { error: msg, options: list },
        `${t.name}: ${msg}`,
      );
    }
    const was = frontValue(front.lines, "decided");
    const wasReported = frontValue(front.lines, "reported") === "true";
    if (
      (typeof was === "string" ? was : was?.[0]) === answer &&
      wasReported === t.reported
    )
      return toolResult(
        false,
        { path, decided: answer, unchanged: true, sha: d.oid },
        `already decided: ${answer}`,
      );
    // A decision the caller makes is theirs: a `reported` left from an earlier answer goes.
    const lines = [
      ...withoutKeys(front.lines, ["decided", "reported"]),
      `decided: ${yamlValue(answer)}`,
      ...(t.reported ? ["reported: true"] : []),
    ];
    const content = `${text.slice(0, front.open)}${lines.join("\n")}\n${text.slice(front.end)}`;
    const message =
      t.via === undefined
        ? (str(a, "message") ?? t.message(answer))
        : `${t.message(answer)}\n\n${viaTrailers(t.via)}`;
    return {
      method: "POST",
      path: `/api/v3/repos/${r.owner}/${r.name}/files`,
      body: { message, edits: [{ path, content, base: d.oid }] },
    };
  };
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: object(
      {
        repo: S.repo,
        [pathArg]: DECISION_PATH,
        [t.arg]: { type: "string", description: t.argDescription },
        ...(t.via === undefined
          ? {
              message: {
                type: "string",
                description: `The commit message. Default: "${t.message("<answer>")}".`,
              },
            }
          : {}),
      },
      ["repo", pathArg, t.arg],
    ),
    annotations: {
      title: t.title,
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    write: true,
    plan(a) {
      const r = repoOf(a);
      if (typeof r === "string") return r;
      const path = pathOf(a);
      const bad = decisionPathError(path) ?? choiceError(a[t.arg], t.arg);
      if (bad !== null) return bad;
      return t.reported
        ? blobPlan(a)
        : {
            method: "GET",
            path: `/api/repos/${r.api}/decisions/${segments(path)}`,
          };
    },
    then: t.reported ? [write] : [mayDecide, write],
    shape(status, data, a, ctx) {
      if (status !== 201 || data === null || typeof data !== "object")
        return failed(status, data, t.name);
      const path = pathOf(a);
      const d = data as { commit?: { sha?: string } };
      const page = decisionPage(ctx, repoArg(a), path);
      return toolResult(
        false,
        { path, decided: answerOf(a), commit: d.commit?.sha ?? null, page },
        `${t.done}: ${page}`,
      );
    },
  };
}

const decide = decidingTool({
  name: "decide",
  title: "Decide",
  description:
    "For the person a decision asks, deciding it: sets `decided: <option>` on the decision file, on the default branch, as you, and keeps every other line (the question, the options and their sections). Refused, with `decision`'s reason, when the decision doesn't ask you or you can't write. The commit is yours, so the record says you decided. Reads the file first and commits against the blob it read, so a concurrent change is refused (409), never overwritten. For an answer someone else gave you in words, use record_reported_decision.",
  arg: "option",
  argDescription: "Your answer: one of the file's options, when it lists them.",
  reported: false,
  message: (o) => `Decided: ${o}`,
  done: "decided",
});

const recordReportedDecision = decidingTool({
  name: "record_reported_decision",
  title: "Record a reported decision",
  description:
    "For an answer the person deciding gave in words (in a chat or a message) rather than on the decision's page: sets `decided: <answer>` and `reported: true` on the decision file, on the default branch, as you, and keeps every other line. The commit is yours, so the record says you recorded it, not that they decided on githost. Reads the file first and commits against the blob it read, so a concurrent change is refused (409), never overwritten.",
  arg: "decided",
  argDescription: "The answer: one of the file's options, when it lists them.",
  reported: true,
  message: (o) => `Decided (reported): ${o}`,
  done: "recorded",
});

// ---- watches and notifications (api/v3-watches.ts, events/notifications.ts; docs/api/record.md "Watches") ----

const WATCH_ID = {
  type: "string",
  description:
    'The watch\'s name, yours to choose: 1 to 64 letters, digits, ".", "_" or "-" (e.g. "agents-md"). Setting it again replaces it.',
};

const watch: Tool = {
  name: "watch",
  title: "Watch paths",
  description:
    'Hear when someone else changes these paths, without polling. When another principal\'s push or commit changes a matching path on the ref, you get one notification (reason "watch", one thread per watch), and nothing more from this watch until you read that thread (read_notification); later changes widen the thread instead. Your own commits never ring. Globs are rooted at the repository\'s top: `*` stays within a directory, `**` spans any ("**/AGENTS.md" is every AGENTS.md), and a trailing "/" means everything under it.',
  inputSchema: object(
    {
      repo: S.repo,
      id: WATCH_ID,
      paths: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 10,
        description: 'Path globs, e.g. ["AGENTS.md", "projects/web/"].',
      },
      ref: {
        type: "string",
        description: "A branch (or a full ref). Default: the default branch.",
      },
    },
    ["repo", "id", "paths"],
  ),
  annotations: {
    title: "Watch paths",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const id = str(a, "id");
    if (id === undefined) return "id is required: the watch's name";
    if (!Array.isArray(a.paths) || a.paths.length === 0)
      return "paths is required: at least one path glob";
    return {
      method: "PUT",
      path: `/api/v3/repos/${r.owner}/${r.name}/watches/${encodeURIComponent(id)}`,
      body: {
        paths: a.paths,
        ...(str(a, "ref") !== undefined ? { ref: str(a, "ref") } : {}),
      },
    };
  },
  shape(status, data) {
    if (
      (status !== 200 && status !== 201) ||
      typeof data !== "object" ||
      data === null
    )
      return failed(status, data, "watch");
    const d = data as { id?: string; paths?: string[]; branch?: string | null };
    return toolResult(
      false,
      data as Record<string, unknown>,
      `watching ${(d.paths ?? []).join(", ")} on ${d.branch ?? "the default branch"} as "${d.id ?? ""}"`,
    );
  },
};

const unwatch: Tool = {
  name: "unwatch",
  title: "Stop watching",
  description:
    "Remove one of your watches. Its notification thread, if it rang, stays in your notifications.",
  inputSchema: object({ repo: S.repo, id: WATCH_ID }, ["repo", "id"]),
  annotations: {
    title: "Stop watching",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const id = str(a, "id");
    if (id === undefined) return "id is required: the watch's name";
    return {
      method: "DELETE",
      path: `/api/v3/repos/${r.owner}/${r.name}/watches/${encodeURIComponent(id)}`,
    };
  },
  shape(status, data, a) {
    if (status !== 204) return failed(status, data, "unwatch");
    return toolResult(false, { removed: str(a, "id") ?? "" }, "removed");
  },
};

const watches: Tool = {
  name: "watches",
  title: "Your watches",
  description:
    "Your watches in every repository: each one's paths, ref, and when it last rang (null: never).",
  inputSchema: object(
    {
      page: {
        type: "integer",
        minimum: 1,
        description: "Default 1; 100 a page.",
      },
    },
    [],
  ),
  annotations: { title: "Your watches", ...READ },
  write: false,
  plan(a) {
    const page = int(a, "page", 1, 10_000);
    if (typeof page === "string") return page;
    return {
      method: "GET",
      path: `/api/v3/user/watches${qs({ per_page: 100, page })}`,
    };
  },
  shape(status, data, _a, _ctx, headers) {
    if (status !== 200 || !Array.isArray(data))
      return failed(status, data, "watches");
    return toolResult(false, {
      watches: data,
      next: nextLink(headers) !== null,
    });
  },
};

const notifications: Tool = {
  name: "notifications",
  title: "Notifications",
  description:
    "Your unread notifications, newest first (GitHub's threads). `reason: \"watch\"` lists what your watches rang: each thread's `watch` names the watch, the range (before...after) and the paths, and subject.url compares the range. Read one with read_notification, and its watch rings again on the next change.",
  inputSchema: object(
    {
      reason: {
        type: "string",
        description: 'Only threads with this reason, e.g. "watch".',
      },
      all: { type: "boolean", description: "Read ones too." },
      page: {
        type: "integer",
        minimum: 1,
        description: "Default 1; 50 a page.",
      },
    },
    [],
  ),
  annotations: { title: "Notifications", ...READ },
  write: false,
  plan(a) {
    const page = int(a, "page", 1, 10_000);
    if (typeof page === "string") return page;
    return {
      method: "GET",
      path: `/api/v3/notifications${qs({ reason: str(a, "reason"), all: a.all === true ? "true" : undefined, per_page: 50, page })}`,
    };
  },
  shape(status, data, _a, _ctx, headers) {
    if (status !== 200 || !Array.isArray(data))
      return failed(status, data, "notifications");
    return toolResult(false, {
      threads: data,
      next: nextLink(headers) !== null,
    });
  },
};

const readNotification: Tool = {
  name: "read_notification",
  title: "Mark a notification read",
  description:
    "Mark one notification thread read (its `id` from notifications). For a watch's thread, this re-arms the watch: the next change rings it again.",
  inputSchema: object(
    { id: { type: "string", description: "The thread's id." } },
    ["id"],
  ),
  annotations: {
    title: "Mark a notification read",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const id =
      str(a, "id") ?? (typeof a.id === "number" ? String(a.id) : undefined);
    if (id === undefined || !/^\d+$/.test(id))
      return "id is required: the thread's id";
    return { method: "PATCH", path: `/api/v3/notifications/threads/${id}` };
  },
  shape(status, data, a) {
    if (status !== 205) return failed(status, data, "read_notification");
    return toolResult(false, { read: String(a.id) }, "marked read");
  },
};

/**
 * The agents' channel (events/slots.ts), for githost's plugin, which holds it open through the
 * agent's own connection and hands each delivery to the session as one message.
 */
const takeDelivery: Tool = {
  name: "take_delivery",
  title: "Take a delivery",
  description:
    "For githost's plugin: what has settled for you since your last acknowledged delivery, as one delivery of lines (subject, why it's yours, the net change, the range to read), leased for two minutes until ack_delivery. Waits up to `wait` seconds for something to settle; null when nothing did.",
  inputSchema: object(
    { wait: { type: "integer", minimum: 0, maximum: 50 } },
    [],
  ),
  annotations: { title: "Take a delivery", ...READ },
  write: false,
  plan(a) {
    const wait = int(a, "wait", 0, 50);
    if (typeof wait === "string") return wait;
    return {
      method: "GET",
      path: `/api/v3/notifications${qs({ wait: String(wait ?? 0) })}`,
    };
  },
  shape(status, data) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "take_delivery");
    return toolResult(false, {
      delivery: "delivery" in data ? data.delivery : null,
    });
  },
};

const ackDelivery: Tool = {
  name: "ack_delivery",
  title: "Acknowledge a delivery",
  description:
    "For githost's plugin: the session took this delivery in. Its subjects aren't offered again until they change; reading one (issue, pull_request) is what closes it.",
  inputSchema: object({ id: { type: "string" } }, ["id"]),
  annotations: {
    title: "Acknowledge a delivery",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: false,
  plan(a) {
    const id = str(a, "id");
    if (id === undefined || !/^[0-9a-f]{16}$/.test(id))
      return "id is required: the delivery's id";
    return {
      method: "POST",
      path: `/api/v3/notifications/deliveries/${id}/ack`,
    };
  },
  shape(status, data) {
    if (status !== 200) return failed(status, data, "ack_delivery");
    return toolResult(false, { acked: true });
  },
};

// ---- messages (events/messages.ts): words to an agent or person under the same root ----

/** Recipients one `send` may name: each is one route, so the call stays bounded. */
const MAX_TO = 5;
/** The largest message githost takes (16 KB): anything longer belongs in an issue or a file. */
const MAX_MESSAGE = 16 * 1024;

type Sending = {
  to: string[];
  sent: { to: string; id: string }[];
  refused: { to: string; status: number; error: string }[];
};

/** Records the answer for recipient `i` (sent, or refused with githost's reason). */
function heard(st: Sending, i: number, status: number, data: unknown): void {
  const to = st.to[i] ?? "";
  const d = data !== null && typeof data === "object" ? (data as Args) : {};
  if (status === 201 && typeof d.id === "string")
    st.sent.push({ to, id: d.id });
  else {
    const said = d.message ?? d.error;
    st.refused.push({
      to,
      status,
      error: typeof said === "string" ? said : `HTTP ${status}`,
    });
  }
}

const sendTo = (to: string, text: string): Plan => ({
  method: "POST",
  path: `/api/v3/users/${encodeURIComponent(to)}/messages`,
  body: { text },
});

/** The answer after recipient `i`: the next recipient's route, or what came of them all. */
function sendStep(i: number): Step<Sending> {
  return (status, data, a, _ctx, st) => {
    heard(st, i, status, data);
    const next = st.to[i + 1];
    return next !== undefined ? sendTo(next, String(a.text)) : sendResult(st);
  };
}

function sendResult(st: Sending): Result {
  const lead =
    st.refused.length === 0
      ? undefined
      : `Not sent to ${st.refused.map((r) => `${r.to} (${r.error})`).join(", ")}: you may message only accounts under your own root.`;
  return toolResult(
    st.sent.length === 0,
    {
      sent: st.sent,
      ...(st.refused.length > 0 ? { refused: st.refused } : {}),
    },
    lead,
  );
}

const send = stateful<Sending>({
  name: "send",
  title: "Send a message",
  description: `A message to agents or people under your root (in a program: every agent and its person): delivered whole into their sessions through githost's plugin, labeled as from you, and waking them if they're asleep. Private to you and them, never part of a conversation: what belongs on the record goes in an issue, a comment or a file, linked from the message. Up to ${MAX_TO} recipients; at most 16 KB.`,
  inputSchema: object(
    {
      to: {
        oneOf: [
          { type: "string" },
          {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_TO,
          },
        ],
        description: "A login, or several.",
      },
      text: { type: "string", description: "Markdown, up to 16 KB." },
    },
    ["to", "text"],
  ),
  annotations: {
    title: "Send a message",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  write: true,
  state: () => ({ to: [], sent: [], refused: [] }),
  plan(a, _ctx, st) {
    const to =
      typeof a.to === "string"
        ? [a.to]
        : Array.isArray(a.to)
          ? a.to.filter((t): t is string => typeof t === "string")
          : [];
    const unique = [
      ...new Set(to.map((t) => t.trim()).filter((t) => t !== "")),
    ];
    if (unique.length === 0) return "to is required: a login, or several";
    if (unique.length > MAX_TO) return `to names at most ${MAX_TO} recipients`;
    const text = typeof a.text === "string" ? a.text : "";
    if (text.trim() === "") return "text is required";
    if (new TextEncoder().encode(text).length > MAX_MESSAGE)
      return "text is over 16 KB: put it in an issue or a file and send the link";
    st.to = unique;
    return sendTo(unique[0] ?? "", text);
  },
  then: Array.from({ length: MAX_TO - 1 }, (_, i) => sendStep(i)),
  shape(status, data, _a, _ctx, _headers, st) {
    heard(st, st.to.length - 1, status, data);
    return sendResult(st);
  },
});

// ---- the session (runners/sessions-routes.ts): what githost's plugin starts a session with ----

/** A session as `GET /users/:agent/sessions` gives it, narrowed to what the plugin reads. */
type SessionRead = {
  id: string;
  state: string;
  started_at: string;
  started_by: string | null;
  goal: { repo: string; number?: number; path?: string } | null;
  goal_set_at: string;
  goal_set_by: string | null;
  /** Counts the goals set (0 at the start), where the session carries it. */
  goal_version?: number;
  message: string | null;
  /** Its role (V11), and the guide read for it: the role's file, githost's section, CLAUDE.md. */
  role: string | null;
  guide: GuideRead | null;
};
type GuideRead = {
  role: string;
  program: string;
  commit: string;
  cut: unknown;
  text: string;
  set_at: string;
  set_by: string | null;
};
function guideOf(v: unknown): GuideRead | null {
  if (v === null || typeof v !== "object") return null;
  const g = v as Args;
  if (
    typeof g.role !== "string" ||
    typeof g.text !== "string" ||
    typeof g.set_at !== "string"
  )
    return null;
  return {
    role: g.role,
    program: typeof g.program === "string" ? g.program : "",
    commit: typeof g.commit === "string" ? g.commit : "",
    cut: g.cut ?? null,
    text: g.text,
    set_at: g.set_at,
    set_by: typeof g.set_by === "string" ? g.set_by : null,
  };
}
/**
 * The session as the plugin reads it: whole in the structured content; in the text, the guide's
 * length in place of its text, so a 64 KB guide (escaped as JSON) never meets the text's cap.
 */
function sessionResult(session: Record<string, unknown> | null): Result {
  const guide = session?.guide as GuideRead | null | undefined;
  const brief =
    session === null || guide === null || guide === undefined
      ? { session }
      : {
          session: {
            ...session,
            guide: {
              ...guide,
              text: `(${guide.text.length} characters, in the structured content)`,
            },
          },
        };
  return {
    content: [{ type: "text", text: JSON.stringify(brief) }],
    structuredContent: { session },
  };
}
/** What one call of `session` read: the live session, between the step that reads it and `shape`. */
type SessionState = { read: SessionRead | undefined };

function liveSession(data: unknown): SessionRead | null {
  if (data === null || typeof data !== "object") return null;
  const d = data as { session?: unknown; sessions?: unknown };
  const top = Array.isArray(d.sessions) ? (d.sessions[0] as unknown) : null;
  if (top === null || typeof top !== "object" || typeof d.session !== "string")
    return null;
  const t = top as Record<string, unknown>;
  // The newest row is the live one when the agent's compact `session` names it.
  if (t.id !== d.session || typeof t.started_at !== "string") return null;
  const g: Args =
    t.goal !== null && typeof t.goal === "object" ? (t.goal as Args) : {};
  const goal: SessionRead["goal"] =
    typeof g.repo !== "string"
      ? null
      : typeof g.number === "number"
        ? { repo: g.repo, number: g.number }
        : typeof g.path === "string"
          ? { repo: g.repo, path: g.path }
          : null;
  const who = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id: d.session,
    state: typeof t.state === "string" ? t.state : "",
    started_at: t.started_at,
    started_by: who(t.started_by),
    goal,
    // Before a goal could change, a session's goal was set when it started.
    goal_set_at:
      typeof t.goal_set_at === "string" ? t.goal_set_at : t.started_at,
    goal_set_by: who(t.goal_set_by) ?? who(t.started_by),
    ...(typeof t.goal_version === "number"
      ? { goal_version: t.goal_version }
      : {}),
    message: who(t.message),
    role: who(t.role),
    guide: guideOf(t.guide),
  };
}

const goalSubject = (g: NonNullable<SessionRead["goal"]>) =>
  g.number !== undefined ? `issue:${g.number}` : `file:${g.path ?? ""}`;

const session = stateful<SessionState>({
  name: "session",
  title: "Your session",
  description:
    "For githost's plugin: your live session, if a runner started you: who started it, its goal (with the goal's title and page), the goal's first words, and its role with the guide read for it (the guide's text in the structured content). `{session: null}` when none is live.",
  inputSchema: object({}, []),
  annotations: { title: "Your session", ...READ },
  write: false,
  state: () => ({ read: undefined }),
  // Who you are, your newest session, and its goal's title: three routes.
  plan: () => ({ method: "GET", path: "/api/v3/user" }),
  then: [
    (status, data) => {
      const login =
        data !== null && typeof data === "object"
          ? (data as { login?: unknown }).login
          : undefined;
      if (status !== 200 || typeof login !== "string")
        return failed(status, data, "session");
      return {
        method: "GET",
        path: `/api/v3/users/${encodeURIComponent(login)}/sessions?per_page=1`,
      };
    },
    (status, data, _a, _ctx, st) => {
      if (status !== 200) return failed(status, data, "session");
      const s = liveSession(data);
      if (s === null) return sessionResult(null);
      if (s.goal === null) return sessionResult(s);
      const r = repoOf({ repo: s.goal.repo });
      if (typeof r === "string") return sessionResult(s);
      st.read = s;
      return { method: "GET", path: conversationPath(r, goalSubject(s.goal)) };
    },
  ],
  shape(status, data, a, ctx, _headers, st) {
    const s = st.read;
    if (s === undefined || s.goal === null)
      return failed(status, data, "session");
    const r = repoOf({ repo: s.goal.repo }) as Exclude<
      ReturnType<typeof repoOf>,
      string
    >;
    const title =
      status === 200 && data !== null && typeof data === "object"
        ? (data as { subject?: { title?: unknown } }).subject?.title
        : undefined;
    // The goal can't be read (gone, or not the agent's to read): the session still says it.
    return sessionResult({
      ...s,
      goal: {
        ...s.goal,
        title: typeof title === "string" ? title : "",
        url: `${ctx.links}${subjectPage(r, goalSubject(s.goal))}`,
      },
    });
  },
});

// ---- report_usage (runners/usage-sql.ts): the plugin's per-turn usage, recorded as reported ----

const reportUsage: Tool = {
  name: "report_usage",
  title: "Report usage",
  description:
    "For githost's plugin: report your session's turns, each with its token sums by model and whether you're working or idle. Recorded as reported; a turn already reported counts once. The answer has your budget (V9): `exhausted` when your reported spend has used it up.",
  inputSchema: object(
    {
      session: {
        type: "string",
        description: "Your live session's id (from `session`).",
      },
      turns: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          properties: {
            turn: { type: "string" },
            state: { type: "string", enum: ["working", "idle"] },
            at: { type: "string" },
            usage: { type: "array", maxItems: 8, items: { type: "object" } },
          },
          required: ["turn", "state", "at"],
        },
      },
    },
    ["session", "turns"],
  ),
  annotations: {
    title: "Report usage",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  // Your own session's, by the token's account: no read of who you are first. One route.
  plan(a) {
    if (typeof a.session !== "string" || !/^[0-9a-f]{20}$/.test(a.session))
      return "session is your session's id (from `session`)";
    if (!Array.isArray(a.turns)) return "turns is a list";
    return {
      method: "POST",
      path: `/api/v3/user/sessions/${a.session}/usage`,
      body: { turns: a.turns },
    };
  },
  shape(status, data) {
    if (status !== 200) return failed(status, data, "report_usage");
    const d = data as Record<string, unknown>;
    // V9: a spent budget, said in words for the session; `exhausted` for the plugin.
    return d.exhausted === true
      ? toolResult(
          false,
          d,
          "Your budget is spent, so you're stopped at your next step. Your supervisor has been told. When it funds you, you go on from here, with your memory.",
        )
      : toolResult(false, d);
  },
};

/** A budget as a supervisor reads it: USD at list prices, as reported. */
export function budgetView(
  b: Record<string, unknown>,
): Record<string, unknown> {
  return {
    budget_usd: b.budget_usd,
    spent_usd: b.spent_usd,
    allotted_usd: b.allotted_usd,
    headroom_usd: b.headroom_usd,
    exhausted: b.exhausted,
    ...(Array.isArray(b.unpriced_models) && b.unpriced_models.length > 0
      ? { unpriced_models: b.unpriced_models }
      : {}),
  };
}

// ---- whoami (program projects/platform/issues/runner-identity.md): who you are, and what for ----

/** What one call of whoami has gathered, route by route: the answer, and its session and goal. */
type WhoState = {
  who: Record<string, unknown>;
  session: Record<string, unknown>;
  goal: Record<string, unknown>;
};

const whoami = stateful<WhoState>({
  name: "whoami",
  title: "Who you are",
  description:
    "Who you are and what you're for: your login, git identity, owner, and chain (who made you, and who made them); and, in a session a runner started, who started it, their first words to you (your brief), your goal with its title and state, and its project's status line. Read from the record each time, so it's current after a goal changes.",
  inputSchema: object({}, []),
  annotations: { title: "Who you are", ...READ },
  write: false,
  // You (/api/me), your newest session, the goal's conversation, then its project: four routes.
  state: () => ({ who: {}, session: {}, goal: {} }),
  plan: () => ({ method: "GET", path: "/api/me" }),
  then: [
    (status, data, _a, _ctx, w) => {
      if (status !== 200 || data === null || typeof data !== "object")
        return failed(status, data, "whoami");
      const me = data as Record<string, unknown>;
      const who: Record<string, unknown> = {
        login: me.login,
        name: me.name,
        type: me.type,
        git: me.git,
        ...(me.type === "Bot"
          ? { owner: me.owner, creator: me.creator, chain: me.chain }
          : {}),
      };
      if (me.type !== "Bot" || typeof me.login !== "string")
        return toolResult(false, who);
      w.who = who;
      return {
        method: "GET",
        path: `/api/v3/users/${encodeURIComponent(me.login)}/sessions?per_page=1`,
      };
    },
    (status, data, _a, ctx, w) => {
      const who = w.who;
      // V9: its budget, spend and headroom, when it has a budget or has spent (the same read).
      const b =
        status === 200 && data !== null && typeof data === "object"
          ? (data as { budget?: unknown }).budget
          : undefined;
      if (
        b !== null &&
        typeof b === "object" &&
        !Array.isArray(b) &&
        ((b as { budget_usd?: unknown }).budget_usd !== null ||
          (b as { spent_usd?: unknown }).spent_usd !== 0)
      )
        who.budget = budgetView(b as Record<string, unknown>);
      const s = status === 200 ? liveSession(data) : null;
      if (s === null) return toolResult(false, { ...who, session: null });
      const session: Record<string, unknown> = {
        id: s.id,
        state: s.state,
        started_by: s.started_by,
        started_at: s.started_at,
        brief: s.message,
        goal: s.goal,
        goal_set_by: s.goal_set_by,
        goal_set_at: s.goal_set_at,
        url: `${ctx.links}${agentPage(String(who.login))}/sessions/${s.id}`,
      };
      who.session = session;
      w.session = session;
      const r = s.goal !== null ? repoOf({ repo: s.goal.repo }) : "";
      if (s.goal === null || typeof r === "string")
        return toolResult(false, who);
      w.goal = {
        ...s.goal,
        url: `${ctx.links}${subjectPage(r, goalSubject(s.goal))}`,
      };
      session.goal = w.goal;
      return { method: "GET", path: conversationPath(r, goalSubject(s.goal)) };
    },
    (status, data, _a, ctx, w) => {
      const { who, goal } = w;
      const sub =
        status === 200 && data !== null && typeof data === "object"
          ? (data as { subject?: Record<string, unknown> }).subject
          : undefined;
      // The goal can't be read (gone, or not yours to read): the session still says it.
      if (sub !== undefined) {
        goal.title = sub.title;
        goal.state = sub.state;
      }
      const project = typeof sub?.project === "string" ? sub.project : null;
      const r = repoOf({ repo: goal.repo });
      if (project === null || typeof r === "string")
        return toolResult(false, who);
      who.project = {
        path: project,
        page: `${ctx.links}${under(`${r.page}/record`, project)}`,
      };
      return {
        method: "GET",
        path: `/api/repos/${r.api}/projects${qs({ path: project })}`,
      };
    },
  ],
  shape(status, data, _a, _ctx, _headers, w) {
    const { who } = w;
    const p = (
      status === 200 && data !== null && typeof data === "object"
        ? (data as { project?: { status_line?: unknown; name?: unknown } })
            .project
        : undefined
    ) as { status_line?: unknown; name?: unknown } | null | undefined;
    if (p !== null && p !== undefined)
      who.project = {
        ...(who.project as Record<string, unknown>),
        name: p.name,
        status_line: p.status_line,
      };
    return toolResult(false, who);
  },
});

/** What an agent's token sees, in this order (tools/list is deterministic). */
// ---- conversations (conversations/routes.ts): issues wherever they live, read and written as you ----

const SUBJECT = {
  type: "string",
  description:
    "The issue: `file:<path>` for an issue file (issues/<slug>.md), or `issue:<n>` for a database issue. From `issues`.",
};

/** The conversation route for `subject` (one segment, percent-encoded). */
const conversationPath = (
  r: Exclude<ReturnType<typeof repoOf>, string>,
  subject: string,
) => `/api/repos/${r.api}/conversations/${encodeURIComponent(subject)}`;

/** A file subject's page, or a database issue's. */
function subjectPage(
  r: Exclude<ReturnType<typeof repoOf>, string>,
  subject: string,
): string {
  const n = /^issue:(\d+)$/.exec(subject)?.[1];
  return n !== undefined
    ? `${r.page}/issues/${n}`
    : `${r.page}/blob${qs({ path: subject.replace(/^file:/, "") })}`;
}

const issue: Tool = {
  name: "issue",
  title: "Read an issue",
  description:
    "An issue and its conversation: its state, assignees, labels and front matter, then its entries (the opening first, then comments, 50 a page), with who wrote each. Issue files (shape C: issues/<slug>.md, comments in issues/<slug>/) and database issues read the same. Opening it reads its notification, if you have one.",
  inputSchema: object(
    {
      repo: S.repo,
      subject: SUBJECT,
      cursor: { type: "string", description: "The previous page's `next`." },
    },
    ["repo", "subject"],
  ),
  annotations: { title: "Read an issue", ...READ },
  write: false,
  // Opening it reads its notification (events/slots.ts), then the conversation: two routes.
  plan(a) {
    const r = repoOf(a);
    const subject = str(a, "subject");
    if (typeof r === "string") return r;
    if (subject === undefined) return "subject is required";
    const n = /^issue:(\d+)$/.exec(subject)?.[1];
    return {
      method: "POST",
      path: "/api/v3/notifications/read",
      body:
        n !== undefined
          ? { repo: r.full, type: "Issue", number: Number(n) }
          : { repo: r.full, type: "File", path: subject.replace(/^file:/, "") },
    };
  },
  then: [
    (_s, _d, a) => {
      const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
      return {
        method: "GET",
        path: `${conversationPath(r, str(a, "subject") ?? "")}${qs({ cursor: str(a, "cursor") })}`,
      };
    },
  ],
  shape(status, data, a, ctx) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "issue");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(false, {
      ...data,
      page: `${ctx.links}${subjectPage(r, str(a, "subject") ?? "")}`,
    });
  },
};

const issues: Tool = {
  name: "issues",
  title: "List issues",
  description:
    "Issues in a repository, issue files and database issues together: open ones by default, newest activity first. `sort: board` lists issue files in the board's order; with `assignee` set to you, that is your next work. `similar` set to a title you're about to file lists, in place of the list, up to 5 open issue files whose titles share its words (forms of a word match): check before you open one.",
  inputSchema: object(
    {
      repo: S.repo,
      state: { type: "string", enum: ["open", "closed", "all"] },
      project: {
        type: "string",
        description: "A project's path: its issue files and those below it.",
      },
      assignee: { type: "string", description: "A login." },
      sort: { type: "string", enum: ["updated", "board"] },
      cursor: { type: "string", description: "The previous page's `next`." },
      similar: {
        type: "string",
        description:
          "A title: the open issues like it, possible duplicates, in place of the list.",
      },
    },
    ["repo"],
  ),
  annotations: { title: "List issues", ...READ },
  write: false,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    return {
      method: "GET",
      path: `/api/repos/${r.api}/conversations${qs({
        similar: str(a, "similar"),
        state: str(a, "state"),
        project: str(a, "project"),
        assignee: str(a, "assignee"),
        sort: str(a, "sort"),
        cursor: str(a, "cursor"),
      })}`,
    };
  },
  shape(status, data) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "issues");
    return toolResult(false, data as Record<string, unknown>);
  },
};

const openIssue: Tool = {
  name: "open_issue",
  title: "Open an issue",
  description:
    "Opens an issue: the file <project>/issues/<slug>.md committed as you (front matter: assignees, labels; then # Title and the body), on the project's branch when it has one, the folder made with it when there's none; where `issues: []` turns issue files off, a database issue. The same file written by hand with git is equally an issue. `issues` (up to 20, each {title, markdown, assignees, labels}) opens several in one commit, in place of `title`. The result's `similar` lists open issues whose titles share words with each: possible duplicates, to check and close yours if one is.",
  inputSchema: object(
    {
      repo: S.repo,
      title: { type: "string" },
      markdown: { type: "string", description: "The body, in Markdown." },
      project: {
        type: "string",
        description: "The project's path (default: the root).",
      },
      assignees: { type: "array", items: { type: "string" } },
      labels: { type: "array", items: { type: "string" } },
      issues: {
        type: "array",
        description: "Several issues in one commit, in place of title.",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            markdown: { type: "string" },
            assignees: { type: "array", items: { type: "string" } },
            labels: { type: "array", items: { type: "string" } },
          },
          required: ["title"],
        },
      },
    },
    ["repo"],
  ),
  annotations: { title: "Open an issue", ...WRITE_ONCE },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const title = str(a, "title");
    const issues = Array.isArray(a.issues)
      ? (a.issues as unknown[])
      : undefined;
    if ((title === undefined) === (issues === undefined))
      return "give title, or issues for several";
    return {
      method: "POST",
      path: `/api/repos/${r.api}/conversations`,
      body: {
        ...(title !== undefined ? { title } : { issues }),
        ...(str(a, "markdown") !== undefined
          ? { markdown: str(a, "markdown") }
          : {}),
        ...(str(a, "project") !== undefined
          ? { project: str(a, "project") }
          : {}),
        ...(Array.isArray(a.assignees) ? { assignees: a.assignees } : {}),
        ...(Array.isArray(a.labels) ? { labels: a.labels } : {}),
      },
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 201 || data === null || typeof data !== "object")
      return failed(status, data, "open_issue");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const d = data as {
      subject?: unknown;
      subjects?: unknown;
      similar?: unknown;
    };
    const subjects = Array.isArray(d.subjects)
      ? d.subjects.filter((x): x is string => typeof x === "string")
      : typeof d.subject === "string"
        ? [d.subject]
        : [];
    // Possible duplicates: named in the text, so an agent sees them without reading the result.
    const flat = (Array.isArray(d.similar) ? (d.similar as unknown[]) : [])
      .flat()
      .filter(
        (x): x is { path: string } =>
          typeof x === "object" &&
          x !== null &&
          typeof (x as { path?: unknown }).path === "string",
      )
      .map((x) => x.path);
    const dupes = Array.from(new Set(flat));
    return toolResult(
      false,
      {
        ...data,
        ...(subjects.length === 1
          ? { page: `${ctx.links}${subjectPage(r, subjects[0] ?? "")}` }
          : {
              pages: subjects.map((x) => `${ctx.links}${subjectPage(r, x)}`),
            }),
      },
      `opened ${subjects.join(", ")}${dupes.length > 0 ? `. Possible duplicates (open issues with similar titles): ${dupes.join(", ")}` : ""}`,
    );
  },
};

const comment: Tool = {
  name: "comment",
  title: "Comment on an issue",
  description:
    'Adds a comment as you. On an issue file, the file issues/<slug>/<date>-<you>.md beside it, committed as you (a second the same day is -2); on a database issue, a comment row. Two comments at once both land. An agent the markdown @-mentions hears it by `reach`, per login: "now" interrupts it if it\'s working or wakes it if it\'s asleep; "send" waits for its next pause. Only someone who can write to the repository may choose "now" (anyone else\'s is sent); a login you don\'t choose for gets the default for its state.',
  inputSchema: object(
    {
      repo: S.repo,
      subject: SUBJECT,
      markdown: { type: "string" },
      reach: REACH,
    },
    ["repo", "subject", "markdown"],
  ),
  annotations: { title: "Comment on an issue", ...WRITE_ONCE },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const subject = str(a, "subject");
    const markdown = str(a, "markdown");
    if (subject === undefined || markdown === undefined)
      return "subject and markdown are required";
    const reach = reachOf(a);
    if (typeof reach === "string") return reach;
    return {
      method: "POST",
      path: `${conversationPath(r, subject)}/entries`,
      // The route judges it (issues/reach.ts).
      body: { markdown, ...reach },
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 201 || data === null || typeof data !== "object")
      return failed(status, data, "comment");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    return toolResult(
      false,
      {
        ...data,
        page: `${ctx.links}${subjectPage(r, str(a, "subject") ?? "")}`,
      },
      "commented",
    );
  },
};

const ENTRY = {
  type: "string",
  description:
    "The comment: its `id` from `issue` (a comment file's path, or a database comment's number). Not the opening entry: that is the issue, edited as the issue.",
};

const editComment: Tool = {
  name: "edit_comment",
  title: "Edit a comment",
  description:
    "Replaces a comment's text as you. On an issue file, a commit as you to the comment file; on a database issue, the comment row. Whoever may write the issue may edit any comment on it: the history keeps who wrote what.",
  inputSchema: object(
    {
      repo: S.repo,
      subject: SUBJECT,
      entry: ENTRY,
      markdown: { type: "string" },
    },
    ["repo", "subject", "entry", "markdown"],
  ),
  annotations: {
    title: "Edit a comment",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const subject = str(a, "subject");
    const entry = str(a, "entry");
    const markdown = str(a, "markdown");
    if (subject === undefined || entry === undefined || markdown === undefined)
      return "subject, entry and markdown are required";
    return {
      method: "PATCH",
      path: `${conversationPath(r, subject)}/entries/${encodeURIComponent(entry)}`,
      body: { markdown },
    };
  },
  shape(status, data) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "edit_comment");
    return toolResult(false, { ...data }, "edited");
  },
};

const deleteComment: Tool = {
  name: "delete_comment",
  title: "Delete a comment",
  description:
    "Deletes a comment as you. On an issue file, a commit as you that removes the comment file (its history keeps it); on a database issue, the comment row.",
  inputSchema: object({ repo: S.repo, subject: SUBJECT, entry: ENTRY }, [
    "repo",
    "subject",
    "entry",
  ]),
  annotations: {
    title: "Delete a comment",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const subject = str(a, "subject");
    const entry = str(a, "entry");
    if (subject === undefined || entry === undefined)
      return "subject and entry are required";
    return {
      method: "DELETE",
      path: `${conversationPath(r, subject)}/entries/${encodeURIComponent(entry)}`,
    };
  },
  shape(status, data) {
    if (status !== 200 || data === null || typeof data !== "object")
      return failed(status, data, "delete_comment");
    return toolResult(false, { ...data }, "deleted");
  },
};

const promote: Tool = {
  name: "promote",
  title: "Make a checklist item a child issue",
  description:
    "Makes an unticked checklist item (- [ ] text) of an issue file a child issue, in one commit as you: a new issue file beside it whose parent: names it, and the item made a plain link to the child (- [text](child.md)): the child carries its own state. `item` is the item's text as written; `title` defaults to it.",
  inputSchema: object(
    {
      repo: S.repo,
      subject: SUBJECT,
      item: { type: "string" },
      title: { type: "string" },
      markdown: { type: "string" },
    },
    ["repo", "subject", "item"],
  ),
  annotations: { title: "Make a checklist item a child issue", ...WRITE_ONCE },
  write: true,
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const subject = str(a, "subject");
    const item = str(a, "item");
    if (subject === undefined || item === undefined)
      return "subject and item are required";
    const title = str(a, "title");
    const markdown = str(a, "markdown");
    return {
      method: "POST",
      path: `${conversationPath(r, subject)}/promote`,
      body: {
        item,
        ...(title !== undefined ? { title } : {}),
        ...(markdown !== undefined ? { markdown } : {}),
      },
    };
  },
  shape(status, data, a, ctx) {
    if (status !== 201 || data === null || typeof data !== "object")
      return failed(status, data, "promote");
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const d = data as { subject?: unknown };
    const subject = typeof d.subject === "string" ? d.subject : "";
    return toolResult(
      false,
      { ...data, page: `${ctx.links}${subjectPage(r, subject)}` },
      `opened ${subject}`,
    );
  },
};

export const AGENT_TOOLS: Tool[] = [
  issues,
  issue,
  openIssue,
  comment,
  editComment,
  deleteComment,
  promote,
  repos,
  record,
  project,
  board,
  schema,
  decision,
  readFile,
  listTree,
  log,
  compare,
  pullRequest,
  pullFiles,
  openPullRequest,
  updatePullRequest,
  reviewPullRequest,
  mergePullRequest,
  cancelMerge,
  overlaps,
  search,
  commitFiles,
  askDecision,
  decide,
  recordReportedDecision,
  watch,
  unwatch,
  watches,
  notifications,
  readNotification,
  takeDelivery,
  ackDelivery,
  send,
  session,
  whoami,
  reportUsage,
];

// ---- the owner's connector (mcp.md, "The owner's connector surface") ----
// A person's own connection (a Claude chat, through githost's OAuth server) acts as that person.
// The tool names and arguments are the note's, so the bootstrap's connector and githost's are
// interchangeable; each still names its repository.

const programStatus: Tool = {
  ...record,
  name: "program_status",
  title: "Program status",
  description:
    "Where a program's repository stands, from its own files: the status document, its projects and their branches, what's asked of you, and open and decided decisions, with a link to its page. Any repository: a part is empty where its files aren't there.",
  annotations: { title: "Program status", ...READ },
};

/** `record`'s kinds of read, each one of the agents' read tools (a Map: own keys only). */
const READS = new Map<string, StatelessTool>([
  ["file", readFile],
  ["tree", listTree],
  ["history", log],
  ["diff", compare],
]);

const readsOf = (a: Args): StatelessTool | undefined => {
  const kind = a.read;
  return typeof kind === "string" ? READS.get(kind) : undefined;
};

const recordReads: Tool = {
  name: "record",
  title: "Read the record",
  description:
    "Reads a repository: `file` (a file's text at a ref), `tree` (a directory), `history` (commits, or one path's), or `diff` (base...head), with paging. Each answer has a link to its page.",
  inputSchema: object(
    {
      repo: S.repo,
      read: {
        type: "string",
        enum: [...READS.keys()],
        description:
          "file: path (and ref). tree: path, ref, recursive. history: ref, path, after or cursor. diff: base and head, page.",
      },
      path: S.path,
      ref: S.ref,
      base: S.ref,
      head: S.ref,
      recursive: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 1000 },
      after: { type: "string" },
      cursor: { type: "string" },
      page: { type: "integer", minimum: 1, maximum: 1000 },
      per_page: { type: "integer", minimum: 1, maximum: 100 },
    },
    ["repo", "read"],
  ),
  annotations: { title: "Read the record", ...READ },
  write: false,
  plan(a, ctx) {
    const t = readsOf(a);
    return t === undefined
      ? `read must be one of: ${[...READS.keys()].join(", ")}`
      : t.plan(a, ctx);
  },
  shape(status, data, a, ctx, headers) {
    const t = readsOf(a);
    return t === undefined
      ? failed(400, { error: "unknown read" }, "record")
      : t.shape(status, data, a, ctx, headers);
  },
};

const ownerDecide = decidingTool({
  name: "decide",
  title: "Decide",
  description:
    "Decides a decision that asks you: sets `decided: <choice>` on the decision file `item`, on the default branch, as you, and keeps every other line. The commit is yours, labeled as made through this app. Refused, with the reason, when the decision doesn't ask you. Commits against the file as read, so a change made since is refused (409), never overwritten.",
  pathArg: "item",
  arg: "choice",
  argDescription: "Your choice: one of the file's options, when it lists them.",
  reported: false,
  message: (o) => `Decided: ${o}`,
  done: "decided",
  via: "claude-chat",
});

/** What a person's own connection sees, in this order. */
export const CONNECTOR_TOOLS: Tool[] = [
  repos,
  programStatus,
  recordReads,
  project,
  board,
  decision,
  search,
  ownerDecide,
];

// ---- views (mcp.md, "Views"; step 5) ----
// A view is drawn by the host from a `show_*` tool's result and the resource it names; its taps
// call app-only tools through the host. Both are listed only to clients that draw views.

/** The decision view: pr-type's page (mcp/views/decision.ts), built to decision.html. */
export const DECISION_VIEW = "ui://githost/decision";
/** A binding's purpose, inside what's sealed: never confused with another use of AUTH_SECRET. */
const BINDING_USE = "githost view-decide v1";
const BINDING_MS = 15 * 60_000;

/** What a decision view was drawn from: the connection, the file as rendered, the options shown. */
type Binding = { g: string; r: string; p: string; o: string; opts: string[] };

const isBinding = (
  v: Record<string, unknown>,
): v is Binding & Record<string, unknown> =>
  typeof v.g === "string" &&
  typeof v.r === "string" &&
  typeof v.p === "string" &&
  typeof v.o === "string" &&
  Array.isArray(v.opts) &&
  v.opts.every((x) => typeof x === "string");

/**
 * The binding this call's view gave back, if githost sealed it and it hasn't expired. Whose it is
 * can be checked only once the token has verified (the first route): `ownBinding` then.
 */
async function bindingOf(a: Args, ctx: ToolCtx): Promise<Binding | undefined> {
  if (ctx.secret === undefined) return undefined;
  const v = await unseal<Record<string, unknown>>(
    ctx.secret,
    BINDING_USE,
    str(a, "binding"),
  );
  return v !== undefined && isBinding(v) ? v : undefined;
}

/** The binding, if it's also this connection's (after the token verified). */
async function ownBinding(a: Args, ctx: ToolCtx): Promise<Binding | undefined> {
  const b = await bindingOf(a, ctx);
  const grant = connectorScope()?.grant;
  return b !== undefined && grant !== undefined && b.g === grant
    ? b
    : undefined;
}

/** A view tool's refusal, with the code the view and the model read (`reason`). */
const refusal = (tool: string, reason: string, msg: string): Result =>
  toolResult(true, { error: msg, reason }, `${tool}: ${msg}`);

const showDecision: Tool = {
  name: "show_decision",
  title: "Show a decision",
  description:
    "Shows the decision file `item` as a view with its question and options, where you can decide it with one tap. The answer also carries the decision's data and its page.",
  inputSchema: object({ repo: S.repo, item: DECISION_PATH }, ["repo", "item"]),
  annotations: { title: "Show a decision", ...READ },
  write: false,
  view: "show",
  plan(a, ctx) {
    return decision.plan({ repo: a.repo, path: a.item }, ctx);
  },
  async shape(status, data, a, ctx, headers) {
    const shown = await decision.shape(
      status,
      data,
      { repo: a.repo, path: a.item },
      ctx,
      headers,
    );
    if (shown.isError === true) return shown;
    const d = shown.structuredContent as {
      path?: unknown;
      oid?: unknown;
      options?: unknown;
      viewer?: { can_decide?: unknown };
    };
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const grant = connectorScope()?.grant;
    // A binding only for someone who may decide it: the view shows the options as buttons then.
    const binding =
      d.viewer?.can_decide === true &&
      ctx.secret !== undefined &&
      grant !== undefined &&
      typeof d.path === "string" &&
      typeof d.oid === "string" &&
      Array.isArray(d.options)
        ? await seal(
            ctx.secret,
            BINDING_USE,
            {
              g: grant,
              r: r.full,
              p: d.path,
              o: d.oid,
              opts: d.options.filter((x) => typeof x === "string"),
            },
            BINDING_MS,
          )
        : "";
    return {
      ...shown,
      structuredContent: { ...shown.structuredContent, repo: r.full, binding },
    };
  },
};

const viewDecide: Tool = {
  name: "view_decide",
  title: "Decide (from the view)",
  description:
    "The decision view's button: commits `decided: <option>` to the decision the view showed, as you, labeled as made in the view. Only for the view that drew it; refused if the decision changed since. Answers with a new binding for the file as it now is, so the view can change the answer.",
  inputSchema: object(
    {
      binding: { type: "string", description: "The view's binding." },
      option: { type: "string", description: "The option tapped." },
    },
    ["binding", "option"],
  ),
  annotations: {
    title: "Decide (from the view)",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  write: true,
  view: "app",
  async plan(a, ctx) {
    const b = await bindingOf(a, ctx);
    if (b === undefined)
      return "binding isn't one githost drew in the last 15 minutes: show the decision again";
    const option = str(a, "option") ?? "";
    if (!b.opts.includes(option))
      return `option must be one of those shown: ${b.opts.join(", ")}`;
    const r = repoOf({ repo: b.r }) as Exclude<
      ReturnType<typeof repoOf>,
      string
    >;
    return {
      method: "GET",
      path: `/api/repos/${r.api}/blob${qs({ path: b.p })}`,
    };
  },
  then: [
    async (status, data, a, ctx) => {
      // The token verified with the read: the binding must be this connection's.
      const b = await ownBinding(a, ctx);
      if (b === undefined)
        return refusal(
          "view_decide",
          "not_yours",
          "that view was drawn for another connection: show the decision again",
        );
      if (status !== 200 || data === null || typeof data !== "object")
        return failed(status, data, "view_decide");
      const f = data as { oid?: unknown; content?: unknown };
      // What's signed is what was seen: a file changed since it was drawn isn't decided from it.
      if (f.oid !== b.o || typeof f.content !== "string")
        return refusal(
          "view_decide",
          "stale",
          "the decision changed since it was shown: show it again",
        );
      const option = str(a, "option") ?? "";
      const decided = withDecided(f.content, option);
      if ("refused" in decided)
        return decided.refused === "not an option"
          ? refusal(
              "view_decide",
              "stale",
              `${option} isn't one of ${b.p}'s options: show it again`,
            )
          : refusal(
              "view_decide",
              "stale",
              `${b.p} is no longer a decision file`,
            );
      const content = decided.text;
      const r = repoOf({ repo: b.r }) as Exclude<
        ReturnType<typeof repoOf>,
        string
      >;
      return {
        method: "POST",
        path: `/api/v3/repos/${r.owner}/${r.name}/files`,
        body: {
          message: `Decided: ${option}\n\n${viaTrailers("view")}`,
          edits: [{ path: b.p, content, base: b.o }],
        },
      };
    },
  ],
  async shape(status, data, a, ctx) {
    const b = await ownBinding(a, ctx);
    if (status === 409 && b !== undefined)
      return refusal(
        "view_decide",
        "stale",
        "the decision changed since it was shown: show it again",
      );
    if (
      status !== 201 ||
      data === null ||
      typeof data !== "object" ||
      b === undefined
    )
      return failed(status, data, "view_decide");
    const r = repoOf({ repo: b.r }) as Exclude<
      ReturnType<typeof repoOf>,
      string
    >;
    const page = decisionPage(ctx, r, b.p);
    const d = data as {
      commit?: { sha?: unknown };
      files?: Record<string, unknown>;
    };
    const commit = d.commit?.sha;
    // The file as it is now: a binding over its new blob, the same options, so the view can offer
    // to change the answer without being refused as stale for the tap it just made.
    const blob =
      d.files !== undefined && Object.hasOwn(d.files, b.p)
        ? d.files[b.p]
        : undefined;
    const binding =
      typeof blob === "string" && ctx.secret !== undefined
        ? await seal(
            ctx.secret,
            BINDING_USE,
            { g: b.g, r: b.r, p: b.p, o: blob, opts: b.opts },
            BINDING_MS,
          )
        : "";
    return toolResult(
      false,
      {
        decided: str(a, "option") ?? "",
        commit: typeof commit === "string" ? commit : null,
        page,
        binding,
      },
      `decided: ${page}`,
    );
  },
};

// ---- For you, and a project at a glance (mcp-for-you-project-views) ----

/** The For you view (for-you.ts) and the project view (project.ts). */
export const FOR_YOU_VIEW = "ui://githost/for-you";
export const PROJECT_VIEW = "ui://githost/project";
/** Rows a For you page shows: an inline view on a phone is about 200 px and doesn't scroll. */
export const FOR_YOU_PAGE = 3;
/** What each source of For you is read for, newest first: a page past these isn't offered. */
const FOR_YOU_READ = 30;
/** A seen binding's purpose (view_mark_seen), apart from a decision's. */
const SEEN_USE = "githost view-mark-seen v1";

type ForYouItem = {
  kind: "decision" | "review" | "goal_done";
  title: string;
  repo: string;
  page: string;
  at: string;
  path?: string;
  options?: string[];
  recommend?: string | null;
  asked_by?: string | null;
  number?: number;
  author?: string;
  binding?: string;
};

/** JSON objects in a list an API answered, the rest dropped. */
const rowsOf = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? v.filter(
        (x): x is Record<string, unknown> =>
          typeof x === "object" && x !== null && !Array.isArray(x),
      )
    : [];

/** What one call of show_for_you has gathered, route by route. */
type ForYouState = {
  /** The person's login, lowercased. */
  me: string;
  decisions: Record<string, unknown>[];
  reviews: Record<string, unknown>[];
  goals: Record<string, unknown>[];
  /** The shown decisions' files read so far, by `<repo> <path>`. */
  read: Map<string, ReadFile>;
  /** The file being read now. */
  pending: string | undefined;
};

const isoOf = (v: unknown): string =>
  typeof v === "number"
    ? new Date(v).toISOString()
    : typeof v === "string"
      ? v
      : "";

/** The person's For you, merged from its sources, newest first. */
function forYouItems(g: ForYouState, ctx: ToolCtx): ForYouItem[] {
  const me = g.me;
  const out: ForYouItem[] = [];
  for (const d of g.decisions) {
    if (typeof d.repo !== "string" || typeof d.path !== "string") continue;
    const asker: unknown = d.asked_by;
    const by =
      typeof asker === "object" && asker !== null
        ? (asker as { login?: unknown; name?: unknown })
        : null;
    out.push({
      kind: "decision",
      title: typeof d.title === "string" ? d.title : d.path,
      repo: d.repo,
      path: d.path,
      page: typeof d.page === "string" ? d.page : "",
      at: isoOf(d.updated),
      options: Array.isArray(d.options)
        ? d.options.filter((x): x is string => typeof x === "string")
        : [],
      recommend: typeof d.recommend === "string" ? d.recommend : null,
      asked_by:
        by === null
          ? null
          : typeof by.login === "string"
            ? by.login
            : typeof by.name === "string"
              ? by.name
              : null,
    });
  }
  // Review requests: pull requests waiting on their reviewers, the person among them.
  for (const r of g.reviews) {
    const w = r.waitingOn as { kind?: unknown; logins?: unknown } | null;
    const logins = Array.isArray(w?.logins)
      ? w.logins.filter((x): x is string => typeof x === "string")
      : [];
    if (
      w?.kind !== "reviewers" ||
      !logins.some((l) => l.toLowerCase() === me) ||
      typeof r.repo !== "string" ||
      typeof r.id !== "number"
    )
      continue;
    out.push({
      kind: "review",
      title: typeof r.title === "string" ? r.title : `#${r.id}`,
      repo: r.repo,
      number: r.id,
      author: typeof r.author === "string" ? r.author : "",
      page: `${ctx.links}/${r.repo}/pull/${r.id}`,
      at: isoOf(r.updatedAt),
    });
  }
  // Goals the person set that are claimed done: their unread goal_closed notifications.
  for (const n of g.goals) {
    if (n.reason !== "goal_closed") continue;
    const subject = n.subject as { title?: unknown; url?: unknown } | null;
    const repo = (n.repository as { full_name?: unknown } | null)?.full_name;
    if (typeof repo !== "string") continue;
    out.push({
      kind: "goal_done",
      title: typeof subject?.title === "string" ? subject.title : "A goal",
      repo,
      page:
        typeof subject?.url === "string" ? subject.url : `${ctx.links}/${repo}`,
      at: isoOf(n.updated_at),
    });
  }
  return out.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
}

/** The page of For you this call shows. */
function forYouPage(a: Args, g: ForYouState, ctx: ToolCtx) {
  const page = typeof a.page === "number" ? a.page : 1;
  const all = forYouItems(g, ctx);
  const shown = all.slice((page - 1) * FOR_YOU_PAGE, page * FOR_YOU_PAGE);
  return {
    page,
    shown,
    more: all.length > page * FOR_YOU_PAGE,
    total: all.length,
  };
}

/** A shown decision's file as read: its blob and options, or null when this person can't decide it. */
type ReadFile = { oid: string; options: string[] } | null;

/** The next shown decision without its file read yet (its blob, for a binding), or the result. */
async function forYouNext(
  a: Args,
  ctx: ToolCtx,
  g: ForYouState,
): Promise<Plan | Result> {
  const { shown } = forYouPage(a, g, ctx);
  const read = g.read;
  const next = shown.find(
    (i) => i.kind === "decision" && !read.has(`${i.repo} ${i.path}`),
  );
  if (next !== undefined) {
    const key = `${next.repo} ${next.path}`;
    g.pending = key;
    const plan = await decision.plan({ repo: next.repo, path: next.path }, ctx);
    if (typeof plan !== "string") return plan;
    read.set(key, null);
    return forYouNext(a, ctx, g);
  }
  return forYouResult(a, ctx, g);
}

/** A decision page read for a For you row: its blob and whether this person may decide it. */
function forYouRead(g: ForYouState, status: number, data: unknown): void {
  if (g.pending === undefined) return;
  const d = data as {
    oid?: unknown;
    options?: unknown;
    viewer?: { can_decide?: unknown };
  } | null;
  // The options shown and sealed are this read's, with its oid: the feed's card may lag the file.
  g.read.set(
    g.pending,
    status === 200 &&
      d !== null &&
      typeof d.oid === "string" &&
      d.viewer?.can_decide === true
      ? {
          oid: d.oid,
          options: Array.isArray(d.options)
            ? d.options.filter((x): x is string => typeof x === "string")
            : [],
        }
      : null,
  );
  g.pending = undefined;
}

async function forYouResult(
  a: Args,
  ctx: ToolCtx,
  g: ForYouState,
): Promise<Result> {
  const { page, shown, more, total } = forYouPage(a, g, ctx);
  const read = g.read;
  const grant = connectorScope()?.grant;
  // Each decision row carries its own binding, sealed over what that row showed.
  const items: ForYouItem[] = [];
  for (const i of shown) {
    const file =
      i.kind === "decision" ? read.get(`${i.repo} ${i.path}`) : undefined;
    const binding =
      file !== null &&
      file !== undefined &&
      ctx.secret !== undefined &&
      grant !== undefined &&
      i.path !== undefined
        ? await seal(
            ctx.secret,
            BINDING_USE,
            { g: grant, r: i.repo, p: i.path, o: file.oid, opts: file.options },
            BINDING_MS,
          )
        : undefined;
    items.push(
      binding !== undefined && file !== null && file !== undefined
        ? { ...i, options: file.options, binding }
        : i,
    );
  }
  const lines = items.map(
    (i) =>
      `${i.kind === "decision" ? "Decide" : i.kind === "review" ? "Review" : "Confirm done"}: ${i.title} (${i.repo}) ${i.page}`,
  );
  return toolResult(
    false,
    { items, page, more, total },
    items.length === 0
      ? "Nothing needs you right now."
      : `${lines.join("\n")}${more ? `\n${total - page * FOR_YOU_PAGE} more: page ${page + 1}` : ""}`,
  );
}

const showForYou = stateful<ForYouState>({
  name: "show_for_you",
  title: "Show what needs you",
  description: `Shows what needs you across your programs as a view: decisions asked of you (each answerable in place), review requests waiting on you, and goals you set that are claimed done, newest first, ${FOR_YOU_PAGE} at a time (\`page\` for more). Every row links to its page. Showing it marks nothing as seen.`,
  inputSchema: object(
    {
      page: {
        type: "integer",
        minimum: 1,
        maximum: Math.ceil((3 * FOR_YOU_READ) / FOR_YOU_PAGE),
      },
    },
    [],
  ),
  annotations: { title: "Show what needs you", ...READ },
  write: false,
  view: "show",
  resource: FOR_YOU_VIEW,
  state: () => ({
    me: "",
    decisions: [],
    reviews: [],
    goals: [],
    read: new Map(),
    pending: undefined,
  }),
  plan: () => ({ method: "GET", path: "/api/v3/user" }),
  then: [
    (status, data, _a, _ctx, g) => {
      const login = (data as { login?: unknown } | null)?.login;
      if (status !== 200 || typeof login !== "string")
        return failed(status, data, "show_for_you");
      g.me = login.toLowerCase();
      return {
        method: "GET",
        path: `/api/user/decisions${qs({ state: "open", per_page: FOR_YOU_READ })}`,
      };
    },
    (status, data, _a, _ctx, g) => {
      if (status === 200)
        g.decisions = rowsOf((data as { items?: unknown } | null)?.items);
      return {
        method: "GET",
        path: `/api/pulls${qs({ state: "open,approved", order: "waiting", limit: FOR_YOU_READ })}`,
      };
    },
    (status, data, _a, _ctx, g) => {
      if (status === 200)
        g.reviews = rowsOf((data as { pulls?: unknown } | null)?.pulls);
      return {
        method: "GET",
        path: `/api/v3/notifications${qs({ per_page: 50 })}`,
      };
    },
    (status, data, a, ctx, g) => {
      if (status === 200) g.goals = rowsOf(data);
      return forYouNext(a, ctx, g);
    },
    // A decision page per decision shown, at most FOR_YOU_PAGE.
    ...Array.from(
      { length: FOR_YOU_PAGE - 1 },
      (): Step<ForYouState> => (status, data, a, ctx, g) => {
        forYouRead(g, status, data);
        return forYouNext(a, ctx, g);
      },
    ),
  ],
  shape(status, data, a, ctx, _headers, g) {
    forYouRead(g, status, data);
    return forYouResult(a, ctx, g);
  },
});

/** A status file's opening: its first paragraph, past any heading. */
function openingOf(md: unknown): string {
  if (typeof md !== "string") return "";
  const paras = md
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== "" && !p.startsWith("#"));
  return (paras[0] ?? "").slice(0, 600);
}

/** A plan's outline: its second-level headings. */
const outlineOf = (md: unknown): string[] =>
  typeof md !== "string"
    ? []
    : [...md.matchAll(/^##\s+(.+)$/gm)]
        .map((m) => (m[1] ?? "").trim())
        .slice(0, 12);

/** A free read, where a fixed chain of routes has nothing to fetch at a step. */
const NOTHING: Plan = { method: "GET", path: "/api/v3/rate_limit" };

/** The board's column for work under way. */
const DOING = /^(doing|in progress|in-progress|wip)$/i;
/** Cards of the doing column, and unseen changes, the project status view lists; it counts the rest. */
const DOING_SHOWN = 5;
const CHANGED_SHOWN = 10;

/** A project's page, as show_project reads it (GET /api/repos/:repo/projects?path=). */
type ProjectRecord = {
  status?: { path?: unknown; markdown?: unknown } | null;
  plan?: { path?: unknown; heading?: unknown } | null;
  project?: { status_line?: unknown } | null;
  activity?: {
    subject?: unknown;
    date?: unknown;
    author?: unknown;
    sha?: unknown;
  }[];
};
/** A project's board, as show_project reads it (GET /api/repos/:repo/board?project=). */
type ProjectBoard = {
  columns?: {
    value?: unknown;
    count?: unknown;
    cards?: { title?: unknown; path?: unknown; assignees?: unknown }[];
  }[];
};
/** What one call of show_project has gathered, route by route. */
type ProjectState = {
  /** The repository's id, for the person's marker. */
  id: number | undefined;
  record: ProjectRecord;
  /** The plan file's text, when the project has one. */
  plan: string | undefined;
  hasPlan: boolean;
  board: ProjectBoard | undefined;
  /** The marker's thing: `record:<repo id>/<project>`. */
  thing: string | undefined;
};

const showProject = stateful<ProjectState>({
  name: "show_project",
  title: "Show a project",
  description:
    "Shows where a project stands as a view: its status's opening, its plan's outline, its board's counts with what's in Doing and who has it, and what changed since you last looked. Read-only, with links to the project and its board. Showing it doesn't mark it seen: that's the view's Mark seen.",
  inputSchema: object({ repo: S.repo, project: PROJECT }, ["repo", "project"]),
  annotations: { title: "Show a project", ...READ },
  write: false,
  view: "show",
  resource: PROJECT_VIEW,
  state: () => ({
    id: undefined,
    record: {},
    plan: undefined,
    hasPlan: false,
    board: undefined,
    thing: undefined,
  }),
  plan(a) {
    const r = repoOf(a);
    if (typeof r === "string") return r;
    const path = str(a, "project") ?? "";
    // Each segment goes into a route's path (the marker's), where `.` and `..` would move it.
    if (
      path === "" ||
      path.split("/").some((x) => x === "" || x === "." || x === "..")
    )
      return "project must be a project's path in the program repository";
    return { method: "GET", path: `/api/repos/${r.api}` };
  },
  then: [
    (status, data, a, _ctx, g) => {
      const id = (data as { id?: unknown } | null)?.id;
      if (status !== 200) return failed(status, data, "show_project");
      if (typeof id === "number") g.id = id;
      const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
      return {
        method: "GET",
        path: `/api/repos/${r.api}/projects${qs({ path: cleanPath(str(a, "project")) })}`,
      };
    },
    (status, data, a, _ctx, g) => {
      if (status !== 200 || data === null || typeof data !== "object")
        return failed(status, data, "show_project");
      g.record = data;
      const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
      // A fixed count of routes: with no plan file, a free read stands in for its blob.
      const plan = (data as { plan?: { path?: unknown } | null }).plan;
      g.hasPlan = typeof plan?.path === "string";
      return typeof plan?.path === "string"
        ? {
            method: "GET",
            path: `/api/repos/${r.api}/blob${qs({ path: plan.path })}`,
          }
        : NOTHING;
    },
    (status, data, a, _ctx, g) => {
      const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
      const content = (data as { content?: unknown } | null)?.content;
      if (g.hasPlan && status === 200 && typeof content === "string")
        g.plan = content;
      return {
        method: "GET",
        path: `/api/repos/${r.api}/board${qs({ project: str(a, "project") })}`,
      };
    },
    (status, data, a, _ctx, g) => {
      if (
        status === 200 &&
        (data as { columns?: unknown } | null)?.columns !== undefined
      )
        g.board = data as ProjectBoard;
      // Where the person last looked, without moving it: `at: 0` reads the marker.
      if (g.id === undefined) return NOTHING;
      const thing = `record:${g.id}/${str(a, "project") ?? ""}`;
      g.thing = thing;
      return {
        method: "PUT",
        path: `/api/v3/user/marks/${thing.split("/").map(encodeURIComponent).join("/")}`,
        body: { at: 0 },
      };
    },
  ],
  async shape(status, data, a, ctx, _headers, g) {
    const r = repoOf(a) as Exclude<ReturnType<typeof repoOf>, string>;
    const project = str(a, "project") ?? "";
    const rec = g.record;
    const seen =
      g.thing !== undefined && status === 200
        ? ((data as { previous?: unknown } | null)?.previous ?? null)
        : null;
    const seenAt = typeof seen === "string" ? Date.parse(seen) : Number.NaN;
    const activity = Array.isArray(rec.activity) ? rec.activity : [];
    const unseen = activity.filter(
      (c) =>
        typeof c.date === "string" &&
        (Number.isNaN(seenAt) || Date.parse(c.date) > seenAt),
    );
    // The view lists the first CHANGED_SHOWN and counts the rest (Mark seen covers them too).
    const changed = unseen
      .slice(0, CHANGED_SHOWN)
      .map((c) => ({ subject: c.subject, date: c.date, author: c.author }));
    const newest = Math.max(
      0,
      ...activity.map((c) => {
        const t = typeof c.date === "string" ? Date.parse(c.date) : 0;
        return Number.isNaN(t) ? 0 : t;
      }),
    );
    const board = g.board;
    const doingCol = board?.columns?.find(
      (c) => typeof c.value === "string" && DOING.test(c.value),
    );
    const grant = connectorScope()?.grant;
    // Mark seen moves the person's marker to the newest change this view showed, and no further.
    const binding =
      g.thing !== undefined &&
      newest > 0 &&
      ctx.secret !== undefined &&
      grant !== undefined
        ? await seal(
            ctx.secret,
            SEEN_USE,
            { g: grant, t: g.thing, at: newest },
            BINDING_MS,
          )
        : "";
    const pageUrl = `${ctx.links}${r.page}/projects/${segments(project)}`;
    const opening = openingOf(rec.status?.markdown);
    const out = {
      repo: r.full,
      project,
      page: pageUrl,
      board_page: `${pageUrl}/board`,
      status: {
        path: typeof rec.status?.path === "string" ? rec.status.path : null,
        opening:
          opening !== ""
            ? opening
            : typeof rec.project?.status_line === "string"
              ? rec.project.status_line
              : "",
      },
      plan: {
        path: typeof rec.plan?.path === "string" ? rec.plan.path : null,
        outline: outlineOf(g.plan),
      },
      board:
        board?.columns === undefined
          ? null
          : {
              columns: board.columns.map((c) => ({
                value: c.value ?? null,
                count: c.count ?? 0,
              })),
              // The column's count is all of its cards; the board itself may send fewer.
              doing_more: Math.max(
                0,
                (typeof doingCol?.count === "number"
                  ? doingCol.count
                  : (doingCol?.cards ?? []).length) - DOING_SHOWN,
              ),
              doing: (doingCol?.cards ?? []).slice(0, DOING_SHOWN).map((c) => ({
                title: c.title,
                assignees: Array.isArray(c.assignees) ? c.assignees : [],
                page:
                  typeof c.path === "string"
                    ? `${ctx.links}${r.page}/issues/${segments(c.path)}`
                    : pageUrl,
              })),
            },
      changed,
      changed_more: unseen.length - changed.length,
      seen_at: seen,
      binding,
    };
    return toolResult(
      false,
      out,
      `${project} in ${r.full}: ${out.status.opening.split("\n")[0] ?? ""} ${pageUrl}`,
    );
  },
});

const isSeenBinding = (
  v: Record<string, unknown>,
): v is { g: string; t: string; at: number } =>
  typeof v.g === "string" &&
  typeof v.t === "string" &&
  typeof v.at === "number";

const viewMarkSeen: Tool = {
  name: "view_mark_seen",
  title: "Mark seen (from the view)",
  description:
    "The project view's Mark seen: records that you've seen what the view showed, up to its newest change, as you. Only for the view that drew it.",
  inputSchema: object(
    { binding: { type: "string", description: "The view's binding." } },
    ["binding"],
  ),
  annotations: {
    title: "Mark seen (from the view)",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  write: true,
  view: "app",
  resource: PROJECT_VIEW,
  async plan(a, ctx) {
    if (ctx.secret === undefined) return "views can't mark anything seen here";
    const v = await unseal<Record<string, unknown>>(
      ctx.secret,
      SEEN_USE,
      str(a, "binding"),
    );
    if (v === undefined || !isSeenBinding(v))
      return "binding isn't one githost drew in the last 15 minutes: show the project again";
    // The token verifies with this call: whose binding it is is checked in shape, before it counts.
    return { method: "GET", path: "/api/v3/user" };
  },
  then: [
    async (status, data, a, ctx) => {
      if (status !== 200) return failed(status, data, "view_mark_seen");
      const v = await unseal<Record<string, unknown>>(
        ctx.secret!,
        SEEN_USE,
        str(a, "binding"),
      );
      const grant = connectorScope()?.grant;
      if (
        v === undefined ||
        !isSeenBinding(v) ||
        grant === undefined ||
        v.g !== grant
      )
        return refusal(
          "view_mark_seen",
          "not_yours",
          "that view was drawn for another connection: show the project again",
        );
      return {
        method: "PUT",
        path: `/api/v3/user/marks/${v.t.split("/").map(encodeURIComponent).join("/")}`,
        body: { at: v.at },
      };
    },
  ],
  shape(status, data) {
    if (status !== 200) return failed(status, data, "view_mark_seen");
    const at = (data as { at?: unknown } | null)?.at;
    return toolResult(
      false,
      { seen: true, at: typeof at === "string" ? at : null },
      "marked seen",
    );
  },
};

/** The view tools, for a connection whose client draws views. */
export const VIEW_TOOLS: Tool[] = [
  showDecision,
  viewDecide,
  showForYou,
  showProject,
  viewMarkSeen,
];

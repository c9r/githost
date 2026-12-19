// The refs aspect's routes.
// `GET /refs?prefix=&after=&limit=` and `GET /refs/counts` (contents:read): web's ref picker and the
// repository home's counts. `GET /refs/branches` (contents:read): GitHub's branch list and one branch,
// each with whether a protection rule covers it. Review refs (refs/reviews/*) are the server's and are listed like any.
//
// `GET /log`: the ref log, read three ways.
// - `?format=acceptance` (api's `acceptance` seal only): the whole log as the acceptance interface's
//   JSON array, `[{agent, ref, old, new}]`, oldest first, streamed from this object in pages of
//   ACCEPTANCE_PAGE rows. One call whatever the log's size, and no lookup per account: each row
//   names who made it as their seal did (ref_log.login).
// - `?after=&limit=`, oldest first: acceptance's complete record (api's `acceptance` seal), or a reader
//   catching up.
// - `?before=&limit=`, newest first: the API's and web's history (`contents:read`, as the gateway's
//   `GET /log`), with `?ref=` for one ref's. Each update says whether the tip it replaced is kept,
//   and the pull request that proposed the commit it moved to, if one did.
//
// `GET /refs/kept` and `POST /refs/kept/:seq/restore`: kept tips (refs-sql.ts), the undo for a
// deletion or a force push, for RESTORE_WINDOW_DAYS. `POST /refs/kept/expire` (api's `kept-expire`
// seal): an administrator's expiry of them now (RefsSql.askExpireKept), the gateway's
// /api/admin/repos/:r/kept/expire. An expiry isn't a removal of commits: what the last scan found
// reachable through the tips may still be read by its SHA until the next scan, which it brings
// forward (ReclaimOps.noteExpired). Taking a commit out at once is the removals flow (removal-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import type { OpenedClaims } from "@githost/lib/claims";
import { requireService } from "@githost/lib/claims";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import * as RemovalOps from "../packs/removal-ops.ts";
import { allows, can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_PAGE } from "../repo/repo.ts";
import type * as Refs from "./refs.ts";
import {
  isRefName,
  leadingNames,
  LOG_LIMIT_DEFAULT,
  LOG_LIMIT_MAX,
} from "./refs.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as RefsOps from "./refs-ops.ts";
import * as RefsSql from "./refs-sql.ts";

const ACCEPTANCE = { iss: ["api"], purpose: "acceptance" } as const;
/** An administrator's expiry of kept tips: api's, once auth has said they're a site administrator. */
const KEPT_EXPIRE = { iss: ["api"], purpose: "kept-expire" } as const;

/** The built-in acceptance org (the directory's account 1): agents it owns are named bare. */
const ACCEPTANCE_ORG_ID = 1;
/**
 * The person auth holds the acceptance agents under (auth's names.ts ACCEPTANCE_AGENTS): a reserved
 * login only that holder takes, so an update by `acceptance-agents/<name>` is an acceptance agent's.
 */
const ACCEPTANCE_HOLDER = "acceptance-agents/";
/** Rows read and written per pull of the acceptance stream. */
const ACCEPTANCE_PAGE = 1000;

/** Who made an update, as the acceptance interface names them: an acceptance agent by its bare name. */
function acceptanceAgent(row: RefsSql.AcceptanceLogRow): string {
  if (row.login === null) return "";
  const slash = row.login.indexOf("/");
  const acceptance =
    row.agentOwnerId === ACCEPTANCE_ORG_ID ||
    row.login.toLowerCase().startsWith(ACCEPTANCE_HOLDER);
  return acceptance && slash !== -1 ? row.login.slice(slash + 1) : row.login;
}

/**
 * The whole log as one JSON array, written a page at a time as the reader takes it: up to the last
 * update when the call began, so a push meanwhile doesn't stretch it.
 */
function acceptanceLog(sql: SqlStorage): Response {
  const upTo = RefsSql.lastLogSeq(sql);
  const encoder = new TextEncoder();
  let after = 0;
  let first = true;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("["));
    },
    pull(controller) {
      const rows = RefsSql.selectAcceptanceLog(
        sql,
        after,
        upTo,
        ACCEPTANCE_PAGE,
      );
      const parts: string[] = [];
      for (const row of rows) {
        parts.push(
          (first ? "" : ",") +
            JSON.stringify({
              agent: acceptanceAgent(row),
              ref: row.ref,
              old: row.old,
              new: row.new,
            }),
        );
        first = false;
        after = row.seq;
      }
      if (parts.length > 0) controller.enqueue(encoder.encode(parts.join("")));
      if (rows.length < ACCEPTANCE_PAGE) {
        controller.enqueue(encoder.encode("]"));
        controller.close();
      }
    },
  });
  return new Response(body, {
    headers: { "Content-Type": "application/json" },
  });
}

/** A non-negative integer query parameter, `fallback` when absent or empty; 400 otherwise. */
function intParam(
  url: URL,
  name: string,
  fallback: number | null,
): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: `${name} must be a non-negative integer`,
    });
  return n;
}

function logQuery(url: URL): Refs.LogQuery {
  const limit = intParam(url, "limit", LOG_LIMIT_DEFAULT) ?? LOG_LIMIT_DEFAULT;
  if (limit < 1 || limit > LOG_LIMIT_MAX)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: `limit must be 1 to ${String(LOG_LIMIT_MAX)}`,
    });
  const skip = skipParam(url);
  const after = intParam(url, "after", null);
  const ref = url.searchParams.get("ref");
  return after !== null
    ? { after, limit, skip }
    : {
        before: intParam(url, "before", null),
        limit,
        skip,
        ref: ref === null || ref === "" ? undefined : ref,
        work: url.searchParams.get("work") === "true" ? true : undefined,
      };
}

/** `GET /log`. */
async function routeLog(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
  opened: OpenedClaims | undefined,
): Promise<Response> {
  if (!isPathEnd(routing.path))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  if (routing.request.method !== "GET")
    throw new HttpError({
      status: 405,
      type: "contract",
      message: "Method Not Allowed",
    });
  if (opened?.claims.kind === "service") requireService(opened, ACCEPTANCE);
  else await allows(access, "contents:read");
  if (routing.url.searchParams.get("format") === "acceptance") {
    if (opened?.claims.kind !== "service")
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "format=acceptance is the acceptance interface's",
      });
    return acceptanceLog(access.context.sql);
  }
  const q = logQuery(routing.url);
  const updates = RefsSql.selectLog(access.context.sql, q);
  // Who the reader is gets asked only when there's something to leave out, so most reads stay off
  // the owner's Tenant.
  const without =
    opened?.claims.kind === "service"
      ? undefined
      : RefsOps.withoutTakenBack(access.context.sql, updates);
  const items =
    without === undefined || (await RefsOps.mayWrite(access))
      ? updates
      : without;
  const last = items.at(-1);
  const proposed = PullsSql.selectProposedAt(
    access.context.sql,
    items.map((u) => u.new),
  );
  const page: Repo.Page<Repo.RefUpdate> = {
    items: items.map((u) => {
      const pull = proposed.get(u.new);
      return pull === undefined ? u : { ...u, pull };
    }),
    next:
      items.length === q.limit && last !== undefined ? String(last.seq) : null,
  };
  return Response.json(page);
}

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "contract",
    message: "Method Not Allowed",
  });
};

/** POST /refs/kept/:seq/restore's body: `{}`, or `{"ref"}` for a new ref. */
function parseKeptRestore(body: unknown): Refs.KeptRestore {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body must be an object",
    });
  const ref: unknown = (body as Record<string, unknown>)["ref"];
  const name: unknown = (body as Record<string, unknown>)["name"];
  if (
    (ref !== undefined && typeof ref !== "string") ||
    (name !== undefined && typeof name !== "string")
  )
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "ref and name must be strings",
    });
  return { ref, name };
}

/** POST /refs/kept/expire's body: `{}` (now), or `{"before"}` in ms, at most now. */
function parseKeptExpire(body: unknown, now: number): number {
  const before: unknown =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? Reflect.get(body, "before")
      : undefined;
  if (before === undefined || before === null) return now;
  if (typeof before !== "number" || !Number.isSafeInteger(before))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "before must be a time in milliseconds",
    });
  return Math.min(before, now);
}

/** A page of kept tips or of removals: below `before`, at most `limit` of them. */
function keptPage(url: URL): {
  readonly before: number | null;
  readonly limit: number;
} {
  const limit = intParam(url, "limit", MAX_PAGE) ?? MAX_PAGE;
  if (limit < 1 || limit > MAX_PAGE)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: `limit must be 1 to ${String(MAX_PAGE)}`,
    });
  return { before: intParam(url, "before", null), limit };
}

/**
 * `/refs/kept`, `/refs/kept/expire`, `/refs/kept/removed`, `/refs/kept/removals` (removing a
 * commit for good, by an administrator: packs/removal-ops.ts), `/refs/kept/:seq`,
 * `/refs/kept/:seq/restore`.
 */
async function routeKept(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
  path: string,
  opened: OpenedClaims | undefined,
): Promise<Response> {
  const [segment, rest] = nextPathSegment(path);
  if (segment === "expire" && isPathEnd(rest)) {
    if (routing.request.method !== "POST") return notAllowed();
    requireService(opened, KEPT_EXPIRE);
    const now = Date.now();
    // Unreadable is refused, not read as `{}`: here a default expires everything now.
    const text = await routing.request.text();
    let body: unknown = {};
    if (text.trim() !== "")
      try {
        body = JSON.parse(text);
      } catch {
        throw new HttpError({
          status: 400,
          type: "contract",
          message: "Body must be JSON",
        });
      }
    const before = parseKeptExpire(body, now);
    const { context } = access;
    const kept = context.storage.transactionSync(() => {
      const tips = RefsSql.askExpireKept(context.sql, before, null, now);
      if (tips > 0) ReclaimOps.noteExpired(context.sql, now);
      return tips;
    });
    const answer: Refs.KeptExpired = {
      before: new Date(before).toISOString(),
      kept,
    };
    return Response.json(answer, { status: 202 });
  }
  if (segment === "removals") {
    const [id, tail] = nextPathSegment(rest);
    const { method } = routing.request;
    if (id === undefined) {
      if (method !== "POST") return notAllowed();
      const body: unknown = await routing.request.json().catch(() => {
        throw new HttpError({
          status: 400,
          type: "contract",
          message: "Body must be JSON",
        });
      });
      return Response.json(await RemovalOps.askAt(access, body, Date.now()), {
        status: 202,
      });
    }
    if (isPathEnd(tail)) {
      if (method !== "GET") return notAllowed();
      return Response.json(await RemovalOps.stateAt(access, id));
    }
    const [action, end] = nextPathSegment(tail);
    if (action === "confirm" && isPathEnd(end)) {
      if (method !== "POST") return notAllowed();
      return Response.json(await RemovalOps.confirmAt(access, id, Date.now()), {
        status: 202,
      });
    }
    return notFound();
  }
  if (segment === "removed" && isPathEnd(rest)) {
    if (routing.request.method !== "GET") return notAllowed();
    await can(access, "contents:write");
    const { before, limit } = keptPage(routing.url);
    const items = RefsSql.selectKeptRemovals(access.context.sql, before, limit);
    const last = items.at(-1);
    return Response.json({
      items,
      next:
        items.length === limit && last !== undefined ? String(last.id) : null,
    } satisfies Repo.Page<Refs.KeptRemoval>);
  }
  if (segment === undefined && routing.request.method === "DELETE") {
    const removed = await RefsOps.removeAllKept(access, Date.now());
    return Response.json({ removed } satisfies Refs.KeptRemoved, {
      status: 202,
    });
  }
  if (segment === undefined) {
    if (routing.request.method !== "GET") return notAllowed();
    // A list of what was taken back: for whoever could put it back.
    await can(access, "contents:write");
    const url = routing.url;
    const { before, limit } = keptPage(url);
    if (url.searchParams.get("deleted") === "1") {
      const deleted = RefsSql.selectKeptDeleted(
        access.context.sql,
        before,
        limit,
        skipParam(url),
      );
      const page: Repo.Page<Refs.KeptVal> = {
        items: deleted.items,
        next: deleted.next === null ? null : String(deleted.next),
      };
      return Response.json(page);
    }
    const ref = url.searchParams.get("ref");
    const items = RefsSql.selectKeptMany(access.context.sql, {
      ref: ref === null || ref === "" ? null : ref,
      before,
      limit,
      skip: skipParam(url),
    });
    const last = items.at(-1);
    const page: Repo.Page<Refs.KeptVal> = {
      items,
      next:
        items.length === limit && last !== undefined ? String(last.seq) : null,
    };
    return Response.json(page);
  }
  if (
    /^\d+$/.test(segment) &&
    isPathEnd(rest) &&
    routing.request.method === "DELETE"
  ) {
    const name = routing.url.searchParams.get("name") ?? undefined;
    await RefsOps.removeKept(access, Number(segment), name, Date.now());
    return Response.json({ removed: 1 } satisfies Refs.KeptRemoved, {
      status: 202,
    });
  }
  const [action, end] = nextPathSegment(rest);
  if (!/^\d+$/.test(segment) || action !== "restore" || !isPathEnd(end))
    return notFound();
  if (routing.request.method !== "POST") return notAllowed();
  const body: unknown = await routing.request.json().catch(() => ({}));
  const restored = await RefsOps.restoreKept(
    access,
    Number(segment),
    parseKeptRestore(body),
    Date.now(),
  );
  return Response.json(restored);
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** `GET /refs/branches`: `?name=` for one branch (404 when there's none), else `?page=&per_page=&protected=`. */
function branchesOf(sql: SqlStorage, url: URL): Refs.Branch | Refs.BranchPage {
  const name = url.searchParams.get("name");
  if (name !== null) {
    if (!isRefName("refs/heads/" + name))
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Branch not found",
      });
    return RefsOps.branch(sql, name);
  }
  const page = intParam(url, "page", 1) ?? 1;
  const perPage = intParam(url, "per_page", MAX_PAGE) ?? MAX_PAGE;
  if (page < 1) contract("page must be at least 1");
  if (perPage < 1 || perPage > MAX_PAGE)
    contract(`per_page must be 1 to ${String(MAX_PAGE)}`);
  const want = url.searchParams.get("protected");
  if (!(want === null || want === "true" || want === "false"))
    contract("protected must be true or false");
  return RefsOps.branches(sql, {
    page,
    perPage,
    protected: want === null ? null : want === "true",
  });
}

/** `/refs` (and `DELETE /refs?ref=`), `/refs/branches`, `/refs/counts`, `/refs/kept…`. */
async function routeRefs(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
  opened: OpenedClaims | undefined,
): Promise<Response> {
  const [segment, rest] = nextPathSegment(routing.path);
  if (segment === "kept") return routeKept(access, routing, rest, opened);
  if (segment === undefined && routing.request.method === "DELETE") {
    const ref = routing.url.searchParams.get("ref") ?? "";
    return Response.json(await RefsOps.deleteRef(access, ref, Date.now()));
  }
  if (routing.request.method !== "GET") return notAllowed();
  if (segment === "branches" && isPathEnd(rest)) {
    await allows(access, "contents:read");
    return Response.json(branchesOf(access.context.sql, routing.url));
  }
  if (segment === "counts" && isPathEnd(rest)) {
    await allows(access, "contents:read");
    return Response.json(RefsSql.count(access.context.sql));
  }
  if (segment !== undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  await allows(access, "contents:read");
  const url = routing.url;
  const leads = url.searchParams.get("leads");
  if (leads !== null) {
    const page: Repo.Page<Refs.Val> = {
      items: RefsSql.selectNamed(access.context.sql, leadingNames(leads)),
      next: null,
    };
    return Response.json(page);
  }
  const limit = intParam(url, "limit", MAX_PAGE) ?? MAX_PAGE;
  if (limit < 1 || limit > MAX_PAGE)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: `limit must be 1 to ${String(MAX_PAGE)}`,
    });
  if (url.searchParams.get("order") === "recent") {
    if (url.searchParams.has("after") || url.searchParams.has("skip"))
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "order=recent is one page: after and skip don't apply",
      });
    const { sql, entity } = access.context;
    const found = RefsSql.selectRecent(
      sql,
      url.searchParams.get("prefix") ?? "",
      "refs/heads/" + entity.defaultBranch,
      limit + 1,
    );
    const listed = found.slice(0, limit);
    const page: Repo.Page<Refs.Val> = {
      items: listed,
      next: found.length > limit ? (listed.at(-1)?.name ?? null) : null,
    };
    return Response.json(page);
  }
  const items = RefsSql.selectMany(access.context.sql, {
    prefix: url.searchParams.get("prefix") ?? "",
    after: url.searchParams.get("after") ?? "",
    descending: url.searchParams.get("order") === "desc",
    limit,
    skip: skipParam(url),
  });
  const last = items.at(-1);
  const page: Repo.Page<Refs.Val> = {
    items,
    next: items.length === limit && last !== undefined ? last.name : null,
  };
  return Response.json(page);
}

export { routeLog, routeRefs };

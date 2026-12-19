// The protection aspect's handlers: every route of PROTECTION_ROUTES, matched within its own table.
// can(rules:admin) once at the route; ProtectionOps writes, ProtectionSql reads. A body this
// deploy can't read is a 400 contract error; a value out of range is 422 validation.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody, writer } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { allows, can } from "../repo/can.ts";
import { mostSpecific, validPattern } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import type * as Protection from "./protection.ts";
import { MAX_BYPASS, MAX_CHECKS } from "./protection.ts";
import * as ProtectionOps from "./protection-ops.ts";
import { PROTECTION_ROUTES } from "./protection-routes.ts";
import * as ProtectionSql from "./protection-sql.ts";

type Body = Readonly<Record<string, unknown>>;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

const optFlag = (b: Body, field: string): boolean =>
  Parse.optBool(b[field], field) ?? false;

const intIn = (v: unknown, field: string, lo: number, hi: number): number => {
  if (typeof v !== "number") return Parse.contract(field + " must be a number");
  return Number.isInteger(v) && v >= lo && v <= hi
    ? v
    : invalid(
        field + " must be an integer from " + String(lo) + " to " + String(hi),
      );
};

/** A nullable object field: null or absent is null. */
const optObject = (b: Body, field: string): Body | null =>
  b[field] === undefined || b[field] === null ? null : Parse.record(b[field]);

function parseReviews(r: Body | null): Protection.Reviews | null {
  if (r === null) return null;
  return {
    count:
      r["count"] === undefined ? 1 : intIn(r["count"], "reviews.count", 0, 6),
    dismissStale: optFlag(r, "dismissStale"),
    lastPush: optFlag(r, "lastPush"),
    codeOwners: optFlag(r, "codeOwners"),
  };
}

/** A list of check contexts: each 1 to 255 characters, duplicates dropped. */
function contexts(v: unknown, field: string): string[] {
  const list = v === undefined ? [] : Parse.strs(v, field);
  if (list.some((c) => c.length === 0 || c.length > 255))
    invalid(field + ": each context is 1 to 255 characters");
  return [...new Set(list)];
}

function parseChecks(c: Body | null): Protection.RequiredChecks | null {
  if (c === null) return null;
  const runner = contexts(c["runner"], "checks.runner");
  // A context githost's runner must produce is required too.
  const all = [
    ...new Set([...contexts(c["contexts"], "checks.contexts"), ...runner]),
  ];
  if (all.length > MAX_CHECKS)
    invalid("at most " + String(MAX_CHECKS) + " required checks");
  return {
    strict: optFlag(c, "strict"),
    contexts: all,
    runner,
  };
}

const METHODS: readonly Protection.QueueConfig["method"][] = [
  "MERGE",
  "SQUASH",
  "REBASE",
];

function parseQueue(q: Body | null): Protection.QueueConfig | null {
  if (q === null) return null;
  const f = (k: string): string => "mergeQueue." + k;
  const grouping = Parse.oneOf(
    ["ALLGREEN", "HEADGREEN"] as const,
    q["grouping"] ?? "ALLGREEN",
    f("grouping"),
  );
  // Each entry lands only on its own group's checks, so HEADGREEN has nothing it could mean yet.
  if (grouping === "HEADGREEN")
    invalid(
      "mergeQueue.grouping HEADGREEN isn't supported: each entry merges only on its own group's checks. Use ALLGREEN",
    );
  return {
    timeout: intIn(q["timeout"], f("timeout"), 1, 360),
    grouping: "ALLGREEN",
    maxBuild: intIn(q["maxBuild"], f("maxBuild"), 0, 100),
    maxMerge: intIn(q["maxMerge"], f("maxMerge"), 0, 100),
    minMerge: intIn(q["minMerge"], f("minMerge"), 0, 100),
    minWait: intIn(q["minWait"], f("minWait"), 0, 360),
    method: Parse.oneOf(METHODS, q["method"], f("method")),
  };
}

/** PUT /protection/:pattern's body. Absent flags are false; absent or null parts are off. */
function parseRuleWrite(body: unknown): Protection.RuleWrite {
  const b = Parse.record(body);
  const bypass = [...new Set(Parse.optIds(b["bypass"], "bypass") ?? [])];
  const teams = [
    ...new Set(
      (b["bypassTeams"] === undefined
        ? []
        : Parse.strs(b["bypassTeams"], "bypassTeams")
      ).map((t) => t.toLowerCase()),
    ),
  ];
  if (bypass.length > MAX_BYPASS || teams.length > MAX_BYPASS)
    invalid(
      "at most " + String(MAX_BYPASS) + " bypass accounts and as many teams",
    );
  if (teams.some((t) => t.length === 0 || t.length > 100))
    invalid("bypassTeams: each slug is 1 to 100 characters");
  const from =
    b["from"] === undefined ? undefined : Parse.str(b["from"], "from");
  return {
    ...(from === undefined ? {} : { from }),
    reviews: parseReviews(optObject(b, "reviews")),
    checks: parseChecks(optObject(b, "checks")),
    enforceAdmins: optFlag(b, "enforceAdmins"),
    linearHistory: optFlag(b, "linearHistory"),
    forcePushes: optFlag(b, "forcePushes"),
    deletions: optFlag(b, "deletions"),
    ...(b["blockCreations"] === undefined
      ? {}
      : { blockCreations: optFlag(b, "blockCreations") }),
    lock: optFlag(b, "lock"),
    conversationResolution: optFlag(b, "conversationResolution"),
    bypass,
    bypassTeams: teams,
    mergeQueue: parseQueue(optObject(b, "mergeQueue")),
  };
}

/** The route's pattern: a branch name or ref pattern (`main`, `release/*`, `refs/tags/v*`). */
function patternOf(params: Readonly<Record<string, string>>): string {
  const p = Parse.param(params, "pattern");
  return validPattern(p)
    ? p
    : invalid(
        "pattern must be 1 to 256 characters, without spaces or backslashes",
      );
}

/** Whether the caller may change the rules (rules:admin): a refusal is a no, never an error. */
async function mayChange(access: Repo.ContextAccess): Promise<boolean> {
  try {
    await can(access, "rules:admin");
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return false;
    throw error;
  }
}

async function routeProtection(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    PROTECTION_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql } = access.context;
  const now = Date.now();
  switch (route.method + " " + route.path) {
    case "GET /rules": {
      await allows(access, "contents:read");
      const rules: Protection.Rules = {
        rules: ProtectionSql.list(sql),
        actors:
          url.searchParams.get("actors") === "1" && (await mayChange(access)),
      };
      return json(rules);
    }
    case "GET /protection": {
      await can(access, "rules:admin");
      return json(ProtectionSql.list(sql));
    }
    case "GET /protection/:pattern": {
      const pattern = patternOf(params);
      await can(access, "rules:admin");
      return json(
        ProtectionSql.select(sql, pattern) ??
          // A branch's protection, as GitHub reads it: the most specific rule that applies to it,
          // a wildcard's (release/*) when that's the only one.
          (/[*?[]/.test(pattern)
            ? null
            : mostSpecific(
                "refs/heads/" + pattern.replace(/^refs\/heads\//, ""),
                ProtectionSql.list(sql),
              )) ??
          (() => {
            throw new HttpError({
              status: 404,
              type: "not-found",
              message: pattern + " isn't protected",
            });
          })(),
      );
    }
    case "PUT /protection/:pattern": {
      const pattern = patternOf(params);
      const write = parseRuleWrite(await readBody(request));
      const acting = await writer(access, "rules:admin");
      return json(
        await ProtectionOps.putRule(access, acting, pattern, write, now),
      );
    }
    case "DELETE /protection/:pattern": {
      const pattern = patternOf(params);
      const acting = await writer(access, "rules:admin");
      ProtectionOps.removeRule(access, acting, pattern, now);
      return new Response(null, { status: 204 });
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export { routeProtection, parseRuleWrite };

// The push hooks aspect's HTTP surface: can() at the edge, over one Tenant answer
// (readerMayWrite), then local SQL.
import type { Registration } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { readerMayWrite } from "../releases/releases-ops.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { PUSH_HOOKS_ROUTES } from "./pushhooks-routes.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSchedule from "./pushhooks-schedule.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as PushHooksStart from "./pushhooks-start.ts";
import type { Landed, Landing, Listing } from "./pushhooks.ts";

/** A page of runs, when per_page doesn't say (main's). */
const PER_PAGE = 30;

/** `per_page` clamped to 1..100 (default 30), and `before` a safe integer or absent, else 422. */
function pageOf(url: URL): { limit: number; before: number | null } {
  const per = Number(url.searchParams.get("per_page") ?? PER_PAGE);
  const limit =
    Number.isFinite(per) && per >= 1
      ? Math.min(Math.floor(per), PushHooksSql.RUNS_PAGE_MAX)
      : PER_PAGE;
  const b = url.searchParams.get("before");
  const before = b === null ? null : Number(b);
  if (before !== null && !Number.isSafeInteger(before))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "before must be a run id",
    });
  return { limit, before };
}

/** How the registration landed, as its readers see it: names, never a credential. */
function landedOf(
  registration: Registration | null,
  landing: Landing | null,
): Landed | null {
  return landing === null || landing.act.accountId === null
    ? null
    : {
        by: landing.act.login,
        pull: landing.pull,
        startProblem:
          registration?.hooks.some((h) => h.start !== undefined) === true
            ? PushHooksLanding.cannotStart(landing.act)
            : null,
      };
}

async function routePushHooks(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(PUSH_HOOKS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  if (route.path === "/push-hooks/start-answer") {
    const answer = PushHooksStart.parseAnswer(await request.json());
    if (answer === null)
      throw new HttpError({ status: 400, message: "Not a start's answer" });
    PushHooksStart.answerStart(access.context, answer, Date.now());
    return new Response(null, { status: 204 });
  }
  const writes = await readerMayWrite(access);
  const { limit, before } = pageOf(url);
  const { sql } = access.context;
  const registration =
    PushHooksSql.selectRegistration(sql)?.registration ?? null;
  const listing: Listing = {
    registration,
    permissions:
      registration === null
        ? null
        : PushHooksLanding.permissionsOf(registration),
    landed: landedOf(registration, PushHooksSql.selectLanding(sql)),
    registering: PushHooksSql.selectRegistering(sql, Date.now()),
    schedules: PushHooksSchedule.scheduled(sql),
    runs: PushHooksSql.selectRuns(sql, limit, before, writes),
    limit,
  };
  return json(listing, 200);
}

export { pageOf, routePushHooks };

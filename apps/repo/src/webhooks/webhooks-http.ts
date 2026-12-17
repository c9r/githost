// The webhooks aspect's handlers: every route of WEBHOOKS_ROUTES, matched within its own table.
// A hook route is hooks:admin, and anyone it refuses (a reader, a writer, a signed-out caller) gets
// Not Found, as GitHub and main's hooks/api.ts:193 answer, so a hook's existence never shows. A
// body this deploy can't read is a 400 contract error; a value out of range is 422 validation.
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import type * as Issues from "../issues/issues.ts";
import { json, openedOf, readBody, writer } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import type * as Webhooks from "./webhooks.ts";
import { MAX_DELIVERY_PAGE } from "./webhooks.ts";
import * as WebhooksOps from "./webhooks-ops.ts";
import { HOOK_DELIVERIES, WEBHOOKS_ROUTES } from "./webhooks-routes.ts";
import * as WebhooksSql from "./webhooks-sql.ts";

/** A delivery page's size when the caller gives none (GitHub's per_page default). */
const DEFAULT_PAGE = 30;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * The caller as hooks:admin, or Not Found: a refusal for want of the role, or for want of signing
 * in, never says the hooks are there. An agent's stale or expired grant keeps its 401.
 */
async function admin(access: Repo.ContextAccess): Promise<Issues.Acting> {
  try {
    return await writer(access, "hooks:admin");
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 ||
        (error.status === 401 && error.type === "unauthenticated"))
    )
      return notFound();
    throw error;
  }
}

/** A positive id from a `(\d+)` parameter; 0 or past a safe integer is no hook's, so 404. */
function idParam(
  params: Readonly<Record<string, string>>,
  name: string,
): number {
  const n = Number(Parse.param(params, name));
  return Number.isSafeInteger(n) && n > 0 ? n : notFound();
}

const CONTENT_TYPES = ["json", "form"] as const;

/** POST and PATCH /webhooks' body. */
function parseWrite(body: unknown): Webhooks.Write {
  const b = Parse.record(body);
  const secret = b["secret"];
  return {
    active: Parse.optBool(b["active"], "active"),
    events: optStrs(b["events"], "events"),
    addEvents: optStrs(b["addEvents"], "addEvents"),
    removeEvents: optStrs(b["removeEvents"], "removeEvents"),
    url: b["url"] === undefined ? undefined : str(b["url"], "url"),
    contentType:
      b["contentType"] === undefined
        ? undefined
        : Parse.oneOf(CONTENT_TYPES, b["contentType"], "contentType"),
    insecureSsl: Parse.optBool(b["insecureSsl"], "insecureSsl"),
    secret:
      secret === undefined || secret === null ? secret : str(secret, "secret"),
  };
}

function str(v: unknown, field: string): string {
  return typeof v === "string"
    ? v
    : Parse.contract(field + " must be a string");
}

function optStrs(v: unknown, field: string): string[] | undefined {
  return v === undefined ? undefined : Parse.strs(v, field);
}

function nullableStr(v: unknown, field: string): string | null {
  return v === null ? null : str(v, field);
}

function nullableInt(v: unknown, field: string): number | null {
  return v === null ? null : int(v, field);
}

function int(v: unknown, field: string): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : Parse.contract(field + " must be a non-negative integer");
}

function headers(v: unknown, field: string): Record<string, string> {
  const b = Parse.record(v);
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(b)) out[k] = str(x, field + "." + k);
  return out;
}

/** A githost-hook-deliveries message, for this hook of this repository. */
function parseMessage(
  v: unknown,
  repoId: number,
  webhookId: number,
): Webhooks.DeliveryMessage {
  const b = Parse.record(v);
  const m: Webhooks.DeliveryMessage = {
    repoId: int(b["repoId"], "repoId"),
    webhookId: int(b["webhookId"], "webhookId"),
    event: str(b["event"], "event"),
    action: nullableStr(b["action"], "action"),
    eventSeq: nullableInt(b["eventSeq"], "eventSeq"),
    guid: str(b["guid"], "guid"),
    redeliver: nullableInt(b["redeliver"], "redeliver"),
  };
  if (m.repoId !== repoId || m.webhookId !== webhookId)
    Parse.contract("the message names another hook");
  return m;
}

function parseResult(
  v: unknown,
  repoId: number,
  webhookId: number,
): Webhooks.DeliveryResult {
  const b = Parse.record(v);
  const request = Parse.record(b["request"]);
  const response = Parse.record(b["response"]);
  return {
    message: parseMessage(b["message"], repoId, webhookId),
    attempt: int(b["attempt"], "attempt"),
    statusCode: int(b["statusCode"], "statusCode"),
    status: str(b["status"], "status"),
    durationMs: int(b["durationMs"], "durationMs"),
    request: {
      headers: headers(request["headers"], "request.headers"),
      payload: str(request["payload"], "request.payload"),
    },
    response: {
      headers: headers(response["headers"], "response.headers"),
      payload: nullableStr(response["payload"], "response.payload"),
    },
  };
}

/** `?limit`: 1 to MAX_DELIVERY_PAGE; `?cursor`: the last delivery id a page gave. */
function pageOf(url: URL): { limit: number; before: number | null } {
  const l = url.searchParams.get("limit");
  const c = url.searchParams.get("cursor");
  const limit = l === null ? DEFAULT_PAGE : Number(l);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DELIVERY_PAGE)
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "limit must be an integer from 1 to " + String(MAX_DELIVERY_PAGE),
    });
  if (c !== null && !/^\d{1,15}$/.test(c))
    Parse.contract("cursor must be a delivery id");
  return { limit, before: c === null ? null : Number(c) };
}

function hookOr404(
  access: Repo.ContextAccess,
  webhookId: number,
): Webhooks.Val {
  return (
    WebhooksSql.select(
      access.context.sql,
      access.context.entity.repoId,
      webhookId,
    )?.val ?? notFound()
  );
}

async function routeWebhooks(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    WEBHOOKS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql, entity } = access.context;
  const now = Date.now();
  switch (route.method + " " + route.path) {
    case "GET /webhooks": {
      await admin(access);
      return json(WebhooksSql.list(sql, entity.repoId).map((h) => h.val));
    }
    case "POST /webhooks": {
      const write = parseWrite(await readBody(request));
      const acting = await admin(access);
      return json(
        await WebhooksOps.createHook(access, acting, write, now),
        201,
      );
    }
    case "GET /webhooks/:webhook_id(\\d+)": {
      const id = idParam(params, "webhook_id");
      await admin(access);
      return json(hookOr404(access, id));
    }
    case "PATCH /webhooks/:webhook_id(\\d+)": {
      const id = idParam(params, "webhook_id");
      const write = parseWrite(await readBody(request));
      const acting = await admin(access);
      return json(await WebhooksOps.updateHook(access, acting, id, write, now));
    }
    case "DELETE /webhooks/:webhook_id(\\d+)": {
      const id = idParam(params, "webhook_id");
      const acting = await admin(access);
      WebhooksOps.deleteHook(access, acting, id, now);
      return new Response(null, { status: 204 });
    }
    case "POST /webhooks/:webhook_id(\\d+)/pings": {
      const id = idParam(params, "webhook_id");
      await admin(access);
      await WebhooksOps.ping(access, hookOr404(access, id));
      return new Response(null, { status: 204 });
    }
    case "GET /webhooks/:webhook_id(\\d+)/deliveries": {
      const id = idParam(params, "webhook_id");
      const page = pageOf(url);
      await admin(access);
      hookOr404(access, id);
      const items = WebhooksSql.listDeliveries(
        sql,
        entity.repoId,
        id,
        page.before,
        page.limit,
        now,
      );
      const last = items.at(-1);
      const out: Repo.Page<Webhooks.DeliverySummary> = {
        items,
        next:
          items.length === page.limit && last !== undefined
            ? String(last.deliveryId)
            : null,
      };
      return json(out);
    }
    case "GET /webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)": {
      const id = idParam(params, "webhook_id");
      const deliveryId = idParam(params, "delivery_id");
      await admin(access);
      hookOr404(access, id);
      return json(WebhooksOps.delivery(access, id, deliveryId, now));
    }
    case "POST /webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)/attempts": {
      const id = idParam(params, "webhook_id");
      const deliveryId = idParam(params, "delivery_id");
      await admin(access);
      await WebhooksOps.redeliver(access, id, deliveryId, now);
      return json({}, 202);
    }
    case "POST /webhooks/:webhook_id(\\d+)/prepare": {
      requireService(openedOf(access), HOOK_DELIVERIES);
      const id = idParam(params, "webhook_id");
      const m = parseMessage(await readBody(request), entity.repoId, id);
      const prepared = await WebhooksOps.prepare(access, m, now);
      return prepared === null
        ? new Response(null, { status: 204 })
        : json(prepared);
    }
    case "POST /webhooks/:webhook_id(\\d+)/deliveries": {
      requireService(openedOf(access), HOOK_DELIVERIES);
      const id = idParam(params, "webhook_id");
      const result = parseResult(await readBody(request), entity.repoId, id);
      const deliveryId = WebhooksOps.recordDelivery(access, result, now);
      return deliveryId === null
        ? new Response(null, { status: 204 })
        : json({ deliveryId }, 201);
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export { routeWebhooks, parseWrite };

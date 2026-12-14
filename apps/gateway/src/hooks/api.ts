// `/api/v3/repos/:owner/:repo/hooks[...]`: GitHub's repository webhook REST API, gated as
// `hooks:admin`. Hooks and their delivery log live in the Repo DO (src/hooks/store.ts).

import { hookTargetRefusal } from "./target";
import { isJsonObject, type Json, type JsonObject, parseJson } from "../json";
import { ghFail, ghJson, routeRepo, type Route, type V3Ctx } from "../api/v3";
import { linkNext, perPage } from "../events/paging";
import { keyedQueue } from "../events/shards";
import type {
  DeliveryMessage,
  DeliveryRow,
  HookConfig,
  HookRow,
} from "./store";

const iso = (ms: number) => new Date(ms).toISOString();

function base(c: V3Ctx): string {
  return `${c.origin}/api/v3/repos/${routeRepo(c).owner}/${routeRepo(c).name}/hooks`;
}

export function hookOut(c: V3Ctx, h: HookRow) {
  const url = `${base(c)}/${h.id}`;
  return {
    type: "Repository",
    id: h.id,
    name: h.name,
    active: h.active,
    events: h.events,
    config: configOut(h.config),
    updated_at: iso(h.updated_at),
    created_at: iso(h.created_at),
    url,
    test_url: `${url}/test`,
    ping_url: `${url}/pings`,
    deliveries_url: `${url}/deliveries`,
    last_response: h.last_response,
  };
}

const configOut = (cfg: HookConfig) => ({
  content_type: cfg.content_type,
  insecure_ssl: cfg.insecure_ssl,
  url: cfg.url,
  ...(cfg.secret !== null ? { secret: "********" } : {}),
});

function deliveryOut(c: V3Ctx, d: DeliveryRow, full: boolean) {
  const out: Record<string, unknown> = {
    id: d.id,
    guid: d.guid,
    delivered_at: iso(d.delivered_at),
    redelivery: d.redelivery,
    duration: d.duration,
    status: d.status,
    status_code: d.status_code,
    event: d.event,
    action: d.action,
    installation_id: null,
    repository_id: 0,
    throttled_at: null,
  };
  if (full) {
    let payload: unknown = d.request.payload;
    try {
      payload = JSON.parse(d.request.payload);
    } catch {
      // stored cut short (past 64 KB): shown as text, ending in a marker that says so
    }
    out.url = `${base(c)}/${d.hook_id}/deliveries/${d.id}`;
    out.request = { headers: d.request.headers, payload };
    out.response = { headers: d.response.headers, payload: d.response.payload };
  }
  return out;
}

async function body(req: Request): Promise<JsonObject> {
  try {
    const v = parseJson(await req.text());
    if (isJsonObject(v)) return v;
  } catch {
    // fall through
  }
  return ghFail(400, "Problems parsing JSON");
}

const unprocessable = (msg: string): never =>
  ghFail(422, `Validation Failed: ${msg}`);

function parseConfig(
  c: V3Ctx,
  v: Json | undefined,
  prev: HookConfig | undefined,
): HookConfig {
  if (v === undefined && prev !== undefined) return prev;
  if (typeof v !== "object" || v === null)
    return unprocessable("config is required");
  // GitHub-style leniency kept: a list is a config with nothing set.
  const o: JsonObject = Array.isArray(v) ? {} : v;
  const url = o.url ?? prev?.url;
  if (typeof url !== "string") return unprocessable("config.url is required");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return unprocessable("config.url is not a URL");
  }
  const refused = hookTargetRefusal(u, c.env);
  if (refused !== null) unprocessable(`config.url ${refused}`);
  const ct = o.content_type ?? prev?.content_type ?? "form";
  if (ct !== "json" && ct !== "form")
    unprocessable("config.content_type must be json or form");
  const rawInsecure = o.insecure_ssl ?? prev?.insecure_ssl ?? "0";
  const insecure =
    typeof rawInsecure === "string" || typeof rawInsecure === "number"
      ? String(rawInsecure)
      : "0";
  const secret =
    o.secret === undefined
      ? (prev?.secret ?? null)
      : o.secret === null || o.secret === ""
        ? null
        : typeof o.secret === "string" ||
            typeof o.secret === "number" ||
            typeof o.secret === "boolean"
          ? String(o.secret)
          : unprocessable("config.secret must be a string");
  if (secret !== null && secret.length > 1000)
    unprocessable("config.secret is too long");
  return {
    url,
    content_type: ct as "json" | "form",
    insecure_ssl: insecure === "1" ? "1" : "0",
    secret,
  };
}

function parseEvents(v: unknown): string[] {
  if (
    !Array.isArray(v) ||
    !v.every((x) => typeof x === "string" && /^[a-z_*]{1,64}$/.test(x)) ||
    v.length > 100
  )
    return unprocessable("events must be a list of event names");
  return [...new Set(v as string[])];
}

const hookId = (c: V3Ctx) => {
  const n = Number(c.params.hook_id);
  return Number.isInteger(n) && n > 0 ? n : ghFail(404, "Not Found");
};

/** The `:delivery_id` parameter; a non-number is 0, which no delivery has. */
const deliveryId = (c: V3Ctx): number => {
  const n = Number(c.params.delivery_id);
  return Number.isNaN(n) ? 0 : n;
};

async function hook(c: V3Ctx): Promise<HookRow> {
  const h = await c.repo.getHook(hookId(c));
  return h ?? ghFail(404, "Not Found");
}

/** Update a hook read just before; deleted meanwhile is a 404, as GitHub answers. */
async function updated(
  c: V3Ctx,
  id: number,
  u: Parameters<V3Ctx["repo"]["updateHook"]>[1],
): Promise<HookRow> {
  return (await c.repo.updateHook(id, u)) ?? ghFail(404, "Not Found");
}

/** Queue a ping or a redelivery: one send to `hook-deliveries`, the owner's shard's. */
async function enqueue(c: V3Ctx, m: DeliveryMessage): Promise<void> {
  const queue = keyedQueue(c.env, "HOOK_DELIVERIES", {
    login: routeRepo(c).owner,
  });
  if (queue === undefined)
    return ghFail(503, "webhook deliveries are not configured");
  await queue.send(m, { contentType: "json" });
}

const ping = (c: V3Ctx, h: HookRow) =>
  enqueue(c, {
    repo: routeRepo(c).full,
    hook: h.id,
    seq: null,
    event: "ping",
    action: null,
    guid: crypto.randomUUID(),
  });

const P = "/repos/:owner/:repo/hooks";

/**
 * A repository's hooks are Not Found to anyone who can't administer them, as on GitHub: the
 * router checks that the caller reads the repository, the handler checks hooks:admin.
 */
const admin = (r: Route): Route => ({
  ...r,
  handler: (c) =>
    c.can("hooks:admin").ok
      ? r.handler(c)
      : Promise.resolve(
          ghJson(
            {
              message: "Not Found",
              documentation_url: "https://docs.github.com/rest/repos/webhooks",
            },
            404,
          ),
        ),
});

const table: Route[] = [
  {
    method: "GET",
    pattern: P,
    action: "metadata:read",
    handler: async (c) =>
      ghJson(
        ((await c.repo.listHooks()) as HookRow[]).map((h) => hookOut(c, h)),
      ),
  },
  {
    method: "POST",
    pattern: P,
    action: "metadata:read",
    handler: async (c) => {
      const v = await body(c.req);
      if (v.name !== undefined && v.name !== "web")
        unprocessable("name must be web");
      const config = parseConfig(c, v.config, undefined);
      const events = v.events === undefined ? ["push"] : parseEvents(v.events);
      const active = v.active === undefined ? true : v.active === true;
      const h = await c.repo.createHook(routeRepo(c).full, {
        name: "web",
        active,
        events,
        config,
      });
      if ("error" in h) return unprocessable(h.error);
      // GitHub pings a new hook.
      if (h.active) await ping(c, h);
      return ghJson(hookOut(c, h), 201, { location: `${base(c)}/${h.id}` });
    },
  },
  {
    method: "GET",
    pattern: `${P}/:hook_id`,
    action: "metadata:read",
    handler: async (c) => ghJson(hookOut(c, await hook(c))),
  },
  {
    method: "PATCH",
    pattern: `${P}/:hook_id`,
    action: "metadata:read",
    handler: async (c) => {
      const h = await hook(c);
      const v = await body(c.req);
      let events = v.events === undefined ? h.events : parseEvents(v.events);
      if (v.add_events !== undefined)
        events = [...new Set([...events, ...parseEvents(v.add_events)])];
      if (v.remove_events !== undefined) {
        const rm = new Set(parseEvents(v.remove_events));
        events = events.filter((e) => !rm.has(e));
      }
      const u = {
        events,
        active: v.active === undefined ? h.active : v.active === true,
        config: parseConfig(c, v.config, h.config),
      };
      return ghJson(hookOut(c, await updated(c, h.id, u)));
    },
  },
  {
    method: "DELETE",
    pattern: `${P}/:hook_id`,
    action: "metadata:read",
    handler: async (c) => {
      if (!(await c.repo.deleteHook(hookId(c)))) ghFail(404, "Not Found");
      return new Response(null, { status: 204 });
    },
  },
  {
    method: "GET",
    pattern: `${P}/:hook_id/config`,
    action: "metadata:read",
    handler: async (c) => ghJson(configOut((await hook(c)).config)),
  },
  {
    method: "PATCH",
    pattern: `${P}/:hook_id/config`,
    action: "metadata:read",
    handler: async (c) => {
      const h = await hook(c);
      const config = parseConfig(c, await body(c.req), h.config);
      return ghJson(configOut((await updated(c, h.id, { config })).config));
    },
  },
  {
    method: "POST",
    pattern: `${P}/:hook_id/pings`,
    action: "metadata:read",
    handler: async (c) => {
      await ping(c, await hook(c));
      return new Response(null, { status: 204 });
    },
  },
  {
    method: "GET",
    pattern: `${P}/:hook_id/deliveries`,
    action: "metadata:read",
    handler: async (c) => {
      const h = await hook(c);
      const n = perPage(c.url);
      const cursor = c.url.searchParams.get("cursor");
      const before =
        cursor !== null && /^\d+$/.test(cursor) ? Number(cursor) : null;
      const rows = (await c.repo.hookDeliveries(
        h.id,
        n,
        before,
      )) as DeliveryRow[];
      const last = rows.at(-1);
      const headers =
        rows.length === n && last !== undefined
          ? linkNext(c.url, "cursor", String(last.id))
          : {};
      return ghJson(
        rows.map((d) => deliveryOut(c, d, false)),
        200,
        headers,
      );
    },
  },
  {
    method: "GET",
    pattern: `${P}/:hook_id/deliveries/:delivery_id`,
    action: "metadata:read",
    handler: async (c) => {
      const d = await c.repo.hookDelivery(hookId(c), deliveryId(c));
      return d !== undefined
        ? ghJson(deliveryOut(c, d, true))
        : ghFail(404, "Not Found");
    },
  },
  {
    method: "POST",
    pattern: `${P}/:hook_id/deliveries/:delivery_id/attempts`,
    action: "metadata:read",
    handler: async (c) => {
      const d = await c.repo.hookDelivery(hookId(c), deliveryId(c));
      if (d === undefined) return ghFail(404, "Not Found");
      if (d.redeliverable === false)
        ghFail(
          422,
          "This delivery's payload was longer than githost stores (64 KB), and its event is past the 7 days events are kept, so it can't be sent again.",
        );
      await enqueue(c, {
        repo: routeRepo(c).full,
        hook: d.hook_id,
        seq: d.event_seq,
        event: d.event,
        action: d.action,
        guid: d.guid,
        redeliver: d.id,
      });
      return ghJson({}, 202);
    },
  },
];

export const routes: Route[] = table.map(admin);

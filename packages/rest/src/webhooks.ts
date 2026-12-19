// Repository webhooks (GitHub's /repos/:owner/:repo/hooks): held by the Repo object, which decides
// who may (hooks:admin, Not Found to anyone else) and checks every field a hook stores: its URL
// (public http(s) only), its secret, its events, at most 20 hooks. rest reads GitHub's body (a
// hook's `name` must be "web"; `config.url` is required to create one; a secret may come as a
// number or a boolean, as GitHub takes it) into Repo's Write, and shapes Repo's answers.
//
// Each function: the directory's row (1), then one Repo call (1).

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import type { Shaping } from "@githost/github-shapes/people";
import { deliveryShape, hookShape } from "@githost/github-shapes/webhooks";
import * as Client from "@githost/repo/webhooks-client";
import type * as Webhooks from "@githost/repo/webhooks";
import { flag, invalid, record, texts, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  limitOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: the directory's row and one Repo call. */
export const BOUNDS = {
  listHooks: 2,
  createHook: 2,
  getHook: 2,
  updateHook: 2,
  deleteHook: 2,
  getHookConfig: 2,
  updateHookConfig: 2,
  pingHook: 2,
  listDeliveries: 2,
  getDelivery: 2,
  redeliver: 2,
} as const;

export type { Body } from "./body.ts";

async function found(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/**
 * A body read for a write, after the caller is known to be allowed it, as GitHub answers: 401 signed out,
 * 404 to a reader without hooks:admin, and only then 422 for what's wrong in the body. A body that reads
 * goes on to the write, whose own call decides; one that doesn't asks Repo for the hooks (the same
 * hooks:admin) and answers with its refusal if it has one, so still one Repo call.
 */
async function bodyOf<T>(
  deps: Deps,
  d: DirectoryRepo,
  read: () => T,
): Promise<T> {
  try {
    return read();
  } catch (e) {
    await Client.listHooks(deps.collab, d.id);
    throw e;
  }
}

const shaping = (deps: Deps, d: DirectoryRepo): Shaping => ({
  origin: deps.origin,
  repo: { id: d.id, owner: d.owner, name: d.name },
  // A hook's and a delivery's shapes name nobody.
  people: (id) => ({ id, login: "ghost", type: "User" }),
});

/** A path's hook or delivery id: a positive integer, else Not Found (main's api.ts:147). */
export function idOf(raw: string): number {
  const n = Number(raw);
  if (!/^\d{1,15}$/.test(raw) || !Number.isSafeInteger(n) || n <= 0)
    throw notFound();
  return n;
}

/** `insecure_ssl`: "0" or "1", or a number; anything else reads as "0", as main read it. */
function insecureOf(c: Body): boolean | undefined {
  const v = c["insecure_ssl"];
  if (v === undefined || v === null) return undefined;
  return (typeof v === "string" || typeof v === "number") && String(v) === "1";
}

/** `secret`: a string, number or boolean, as GitHub takes it; null or "" removes it. */
function secretOf(c: Body): string | null | undefined {
  const v = c["secret"];
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    return String(v);
  throw invalid("config.secret must be a string");
}

/** A hook's `config` as Repo's Write: what's absent is kept. */
function configOf(c: Body): Webhooks.Write {
  const url = c["url"];
  if (url !== undefined && typeof url !== "string")
    throw invalid("config.url must be a string");
  const ct = c["content_type"];
  if (ct !== undefined && ct !== null && ct !== "json" && ct !== "form")
    throw invalid("config.content_type must be json or form");
  return {
    url,
    contentType: ct === "json" || ct === "form" ? ct : undefined,
    insecureSsl: insecureOf(c),
    secret: secretOf(c),
  };
}

/** A hook's body (POST and PATCH): `name`, `active`, `events`, `add_events`, `remove_events`, `config`. */
function writeOf(b: Body, creating: boolean): Webhooks.Write {
  const n = b["name"];
  if (n !== undefined && n !== null && n !== "web")
    throw invalid("name must be web");
  const config = record(b, "config");
  if (creating && config === undefined) throw invalid("config is required");
  if (creating && config !== undefined && typeof config["url"] !== "string")
    throw invalid("config.url is required");
  return {
    ...(config === undefined ? {} : configOf(config)),
    active: flag(b, "active"),
    events: texts(b, "events"),
    addEvents: texts(b, "add_events"),
    removeEvents: texts(b, "remove_events"),
  };
}

/** `GET /repos/:owner/:repo/hooks`. */
export async function listHooks(deps: Deps, owner: string, name: string) {
  const d = await found(deps, owner, name);
  const hooks = await Client.listHooks(deps.collab, d.id);
  return hooks.map((h) => hookShape(shaping(deps, d), h));
}

/** `POST /repos/:owner/:repo/hooks {name?, config, events?, active?}`: 201; an active hook is pinged. */
export async function createHook(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const d = await found(deps, owner, name);
  const write = await bodyOf(deps, d, () => writeOf(b, true));
  return hookShape(
    shaping(deps, d),
    await Client.createHook(deps.collab, d.id, write),
  );
}

/** `GET /repos/:owner/:repo/hooks/:hook_id`. */
export async function getHook(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
) {
  const d = await found(deps, owner, name);
  return hookShape(
    shaping(deps, d),
    await Client.getHook(deps.collab, d.id, hookId),
  );
}

/** `PATCH /repos/:owner/:repo/hooks/:hook_id {config?, events?, add_events?, remove_events?, active?}`. */
export async function updateHook(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
  b: Body,
) {
  const d = await found(deps, owner, name);
  const write = await bodyOf(deps, d, () => writeOf(b, false));
  return hookShape(
    shaping(deps, d),
    await Client.updateHook(deps.collab, d.id, hookId, write),
  );
}

/** `DELETE /repos/:owner/:repo/hooks/:hook_id`. */
export async function deleteHook(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
): Promise<void> {
  const d = await found(deps, owner, name);
  await Client.deleteHook(deps.collab, d.id, hookId);
}

/** `GET /repos/:owner/:repo/hooks/:hook_id/config`: the secret masked. */
export async function getHookConfig(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
) {
  return (await getHook(deps, owner, name, hookId)).config;
}

/** `PATCH /repos/:owner/:repo/hooks/:hook_id/config {url?, content_type?, secret?, insecure_ssl?}`. */
export async function updateHookConfig(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
  b: Body,
) {
  const d = await found(deps, owner, name);
  const write = await bodyOf(deps, d, () => configOf(b));
  return hookShape(
    shaping(deps, d),
    await Client.updateHook(deps.collab, d.id, hookId, write),
  ).config;
}

/** `POST /repos/:owner/:repo/hooks/:hook_id/pings`: 204. */
export async function pingHook(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
): Promise<void> {
  const d = await found(deps, owner, name);
  await Client.pingHook(deps.collab, d.id, hookId);
}

/** `GET /repos/:owner/:repo/hooks/:hook_id/deliveries`: newest first, keyset-paged by id. */
export async function listDeliveries(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
  q: PageQuery,
): Promise<Page<ReturnType<typeof deliveryShape>>> {
  const limit = limitOf(q);
  const after = idKeyOf(q);
  const d = await found(deps, owner, name);
  const page = await Client.listDeliveries(deps.collab, d.id, hookId, {
    limit,
    cursor: after === 0 ? null : String(after),
  });
  return {
    items: page.items.map((x) =>
      deliveryShape(shaping(deps, d), deliveryFacts(x), false),
    ),
    next: page.next === null ? null : cursorOf("id", page.next),
  };
}

/** A summary as the shape reads it: no request or response in a list. */
const deliveryFacts = (x: Webhooks.DeliverySummary) => ({
  ...x,
  request: { headers: {}, payload: null, cut: null },
  response: { headers: {}, payload: null, cut: null },
});

/** `GET /repos/:owner/:repo/hooks/:hook_id/deliveries/:delivery_id`: with its request and response. */
export async function getDelivery(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
  deliveryId: number,
) {
  const d = await found(deps, owner, name);
  return deliveryShape(
    shaping(deps, d),
    await Client.getDelivery(deps.collab, d.id, hookId, deliveryId),
    true,
  );
}

/**
 * `POST /repos/:owner/:repo/hooks/:hook_id/deliveries/:delivery_id/attempts`: 202. 422 when its
 * body was cut and its event has gone (main's api.ts:349).
 */
export async function redeliver(
  deps: Deps,
  owner: string,
  name: string,
  hookId: number,
  deliveryId: number,
): Promise<void> {
  const d = await found(deps, owner, name);
  await Client.redeliver(deps.collab, d.id, hookId, deliveryId);
}

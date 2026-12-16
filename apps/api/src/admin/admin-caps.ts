// The caps on what one account makes, whatever its plan (auth's caps aspect; docs/using/limits.md),
// as a site administrator reads and raises them:
// - `GET /api/v3/admin/accounts/:login/caps` → {account, caps, changes}: each cap's `limit` in force,
//   its `default`, and the change that set it; the latest changes, newest first.
// - `PUT /api/v3/admin/accounts/:login/caps {organizations?, agents?, tokens?, runners?,
//   repositories?, requests?, reason?}`: each a whole number up to its ceiling, or null for the default. Only
//   in a web session the administrator signed in to (auth refuses a token, 403 sign-in-required);
//   each change is kept with who made it. Answers as GET.
// 404 for anyone not a site administrator, as the plan routes answer.

import * as CapsClient from "@githost/auth/caps-client";
import type * as Caps from "@githost/auth/caps";
import { HttpError } from "@githost/lib/http-error";
import { accountAccess, idOf, siteAdminOr404 } from "./admin-account-backup.ts";
import type { AdminCall } from "./admin-ops.ts";

const NAMES: readonly Caps.Name[] = [
  "organizations",
  "agents",
  "tokens",
  "runners",
  "repositories",
  "requests",
];

const isName = (v: string): v is Caps.Name =>
  (NAMES as readonly string[]).includes(v);

const iso = (ms: number): string => new Date(ms).toISOString();

/** A change on the wire: which cap, the limit it set (null: the default), who, why, when. */
function changeShape(c: Caps.Change) {
  return {
    cap: c.name,
    limit: c.cap,
    by: c.byLogin,
    reason: c.reason,
    at: iso(c.at),
  };
}

function viewShape(login: string, view: Caps.View) {
  const entry = (e: Caps.Entry) => ({
    limit: e.cap,
    default: e.default,
    changed: e.changed === null ? null : changeShape(e.changed),
  });
  return {
    account: login,
    caps: {
      organizations: entry(view.caps.organizations),
      agents: entry(view.caps.agents),
      tokens: entry(view.caps.tokens),
      runners: entry(view.caps.runners),
      repositories: entry(view.caps.repositories),
      requests: entry(view.caps.requests),
    },
    changes: view.changes.map(changeShape),
  };
}

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

/** PUT's body as auth takes it: the caps named, and the reason. auth checks each number. */
async function setOf(request: Request): Promise<Caps.Set> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return invalid("body must be a JSON object");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return invalid("body must be a JSON object");
  const caps: Partial<Record<Caps.Name, number | null>> = {};
  let reason: string | null = null;
  const entries: [string, unknown][] = Object.entries(v);
  for (const [key, value] of entries) {
    if (key === "reason") {
      if (value !== null && typeof value !== "string")
        invalid("reason must be a string");
      reason = typeof value === "string" ? value : null;
      continue;
    }
    // A cap misspelled is refused, never silently left at its default.
    if (!isName(key))
      return invalid(`no cap ${key}; use ${NAMES.join(", ")}, and reason`);
    if (value !== null && typeof value !== "number")
      return invalid(`${key} must be a whole number, or null for the default`);
    caps[key] = value;
  }
  return { caps, reason };
}

/** @route GET /api/v3/admin/accounts/:login/caps */
async function getAdminCaps(call: AdminCall, login: string): Promise<Response> {
  const { caller } = await siteAdminOr404(call);
  const accountId = await idOf(call, login);
  return json(
    viewShape(
      login,
      await CapsClient.getCaps(accountAccess(call, caller), { accountId }),
    ),
  );
}

/** @route PUT /api/v3/admin/accounts/:login/caps */
async function putAdminCaps(call: AdminCall, login: string): Promise<Response> {
  const { caller } = await siteAdminOr404(call);
  const set = await setOf(call.request);
  const accountId = await idOf(call, login);
  return json(
    viewShape(
      login,
      await CapsClient.setCaps(accountAccess(call, caller), { accountId }, set),
    ),
  );
}

export { getAdminCaps, putAdminCaps };

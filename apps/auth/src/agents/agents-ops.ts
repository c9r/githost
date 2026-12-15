// The agents aspect's ops, the grant part: an agent's grant at its own object, made with the agent
// at version 0 and only ever narrowed after, each change delivered whole to the agent's home Tenant
// on the Account stream before it answers (system-design.md, claims). Every narrowing bumps the
// version, so a seal minted before it is refused at repo (401 grant-stale).
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as Agents from "./agents.ts";
import * as AgentsSql from "./agents-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notAnAgent = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not an agent" });

/** A grant as a body gives it: its shape, its caps, and an expiry still ahead. */
function parseGrant(value: unknown, now: number): Agents.Grant {
  const grant = Agents.readGrant(value);
  if (typeof grant === "string") throw invalid(grant);
  if (grant.expiresAt !== null && grant.expiresAt <= now)
    throw invalid("grant.expiresAt: in the future");
  return grant;
}

/** PUT /grant's body. */
function parseGrantBody(body: unknown, now: number): Agents.GrantBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  return { grant: parseGrant(body.grant, now) };
}

/** The grant's lists that narrow by entry; null in them is "every". */
const NARROWED_LISTS: readonly ("refs" | "paths")[] = ["refs", "paths"];

/** What `next` allows beyond `current`, each as `field: value`; empty when it narrows. */
function excessOf(current: Agents.Grant | null, next: Agents.Grant): string[] {
  if (current === null) return [];
  const excess: string[] = [];
  for (const [name, level] of Object.entries(next.scopes)) {
    const held = current.scopes[name];
    if (held === undefined || (held === "read" && level === "write"))
      excess.push(name + ": " + level);
  }
  if (current.repos !== "all") {
    const held = new Set(current.repos);
    if (next.repos === "all") excess.push("repos: all");
    else
      for (const id of next.repos)
        if (!held.has(id)) excess.push("repos: " + String(id));
  }
  for (const field of NARROWED_LISTS) {
    const held = current[field];
    if (held === null) continue;
    const given = next[field];
    if (given === null) excess.push(field + ": every");
    else
      for (const entry of given)
        if (!held.includes(entry)) excess.push(field + ": " + entry);
  }
  if (
    current.expiresAt !== null &&
    (next.expiresAt === null || next.expiresAt > current.expiresAt)
  )
    excess.push("expiresAt: later");
  return excess;
}

/**
 * An agent's grant as its construction makes it: version 0, and its account/grant fact recorded in
 * the same stretch as the row. The construction delivers it.
 */
function constructGrant(
  context: Account.Context,
  grant: Agents.Grant | null,
  now: number,
): void {
  const { sql, entity } = context;
  AgentsSql.upsertGrant(sql, entity.accountId, { version: 0, grant });
  StreamOps.record(
    context,
    { type: "account/grant", accountId: entity.accountId, version: 0, grant },
    now,
  );
}

/** May the caller see or change this agent's grant: the agent itself (see only), or its person owner. */
function requireGrantReader(access: Account.ContextAccess): void {
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access)) return;
  // An organization's agent's grant is its owners' to change: they're the Tenant's to say, and that
  // check comes with the tree aspect.
  throw new HttpError({ status: 403, message: "Forbidden" });
}

/** GET /grant: the agent's grant and its version. */
function getGrant(access: Account.ContextAccess): Agents.GrantView {
  const { context } = access;
  if (context.entity.type !== "Bot") throw notAnAgent();
  requireGrantReader(access);
  const view = AgentsSql.selectGrant(context.sql, context.entity.accountId);
  if (view === undefined) throw notAnAgent();
  return view;
}

/**
 * PUT /grant: narrow the agent's grant. A wider one is 422, naming the excess. The version goes up,
 * the fact is recorded with the row, and the home Tenant is delivered it before this answers. When
 * that call fails, the change stands and its delivery is queued. Until it lands, the agent's seals
 * carry a version newer than its home's, which repo refuses (503 grant-pending): the agent is
 * paused, never left with the wider grant. The caller is told so (503).
 */
async function setGrant(
  access: Account.ContextAccess,
  body: Agents.GrantBody,
  now: number,
): Promise<Agents.GrantView> {
  const { context } = access;
  if (context.entity.type !== "Bot") throw notAnAgent();
  if (!AccountOps.isPersonOwner(access))
    throw new HttpError({
      status: 403,
      message: "Only the agent's owner may change its grant",
    });
  const { sql, entity } = context;
  const current = AgentsSql.selectGrant(sql, entity.accountId);
  if (current === undefined) throw notAnAgent();
  const excess = excessOf(current.grant, body.grant);
  if (excess.length > 0)
    throw invalid("grant: wider than the agent's (" + excess.join(", ") + ")");
  const view = AgentsSql.upsertGrant(sql, entity.accountId, {
    version: current.version + 1,
    grant: body.grant,
  });
  StreamOps.record(
    context,
    {
      type: "account/grant",
      accountId: entity.accountId,
      version: view.version,
      grant: view.grant,
    },
    now,
  );
  if ((await StreamOps.deliverNow(context, access.rid)) === "failed")
    throw new HttpError({
      status: 503,
      type: "grant-undelivered",
      message:
        "The grant is saved. The agent is paused until this change reaches its home; we're retrying",
    });
  return view;
}

/**
 * The agent's grant version for its seal, refusing one whose grant has expired (401 grant-expired);
 * null for a person or an organization.
 */
function sealGrantVersion(
  context: Account.Context,
  now: number,
): number | null {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return null;
  const view = AgentsSql.selectGrant(sql, entity.accountId);
  if (view === undefined)
    throw new HttpError({
      status: 500,
      message: "An agent without a grant row",
    });
  const expiresAt = view.grant?.expiresAt ?? null;
  if (expiresAt !== null && expiresAt <= now)
    throw new HttpError({
      status: 401,
      type: "grant-expired",
      message: "This agent's grant has expired",
    });
  return view.version;
}

export {
  constructGrant,
  excessOf,
  getGrant,
  parseGrant,
  parseGrantBody,
  sealGrantVersion,
  setGrant,
};

// The Network Domain's Durable Object (backend-domain): a fork network's ledger, `n<rootRepoId>`
// (forks.md, "The ledger"). Off the read and push paths: written at a fork's creation, a refs copy
// step that met a newer pack, and a purge, never on a push or a read.
//
// No explicit construction: explicit construction keeps an outsider from allocating state by
// guessing names, and nothing outside repo can reach this class (no other Worker binds it) and
// every route takes repo's own `network` seal. The first borrow makes the tables. No queue and no
// alarm: each call is one transaction, and the caller does the deleting.
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { Schema } from "@githost/lib/migrate";
import type { Env } from "../cloudflare.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import * as Network from "./network.ts";
import { NETWORK_ROUTES } from "./network-routes.ts";
import * as NetworkSql from "./network-sql.ts";
import { meterRows } from "@githost/lib/row-meter";

const NETWORK_SEAL = { iss: ["repo"], purpose: "network" } as const;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** A holding's body: a repository id and ≤ MAX_LEDGER_KEYS pack keys. */
function parseHolding(body: Record<string, unknown>): Network.Holding {
  const holder = body["holder"];
  const keys = body["keys"];
  if (typeof holder !== "number" || !Number.isSafeInteger(holder) || holder < 1)
    return contract("holder must be a repository id");
  if (
    !Array.isArray(keys) ||
    keys.length > Network.MAX_LEDGER_KEYS ||
    !keys.every(
      (k) => typeof k === "string" && Network.ownerOf(k) !== undefined,
    )
  )
    return contract(
      `keys must be at most ${String(Network.MAX_LEDGER_KEYS)} pack keys`,
    );
  return { holder, keys: keys as string[] };
}

class NetworkDomain extends DurableObject<Env> {
  /**
   * Checked once per wake (lib/migrate.ts Schema). A network has no construction of its own: its
   * first write (a borrow) builds it, and a read of one nothing was written to
   * answers as an empty one would, writing nothing.
   */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.schema = new Schema(ctx.storage, NetworkSql.migrations);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === 500)
        console.error(error);
      return toHttpErrorResponse(error);
    } finally {
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
    }
  }

  async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, { keys, self: "repo" });
    const { route } = matchRoute(NETWORK_ROUTES, request.method, url.pathname);
    requireAccepted(route, opened);
    requireService(opened, NETWORK_SEAL);
    const body = await readObject(request);
    const sql = this.ctx.storage.sql;
    const built = this.schema.built();
    const holding = parseHolding(body);
    const now = Date.now();
    if (route.path === "/borrow") {
      this.schema.build();
      this.ctx.storage.transactionSync(() =>
        NetworkSql.borrow(sql, holding.holder, holding.keys, now),
      );
      return new Response(null, { status: 204 });
    }
    // Nothing was ever borrowed here: what the holder owns is deletable, and nothing else is.
    const deletable = built
      ? this.ctx.storage.transactionSync(() =>
          NetworkSql.release(sql, holding.holder, holding.keys, now),
        )
      : NetworkSql.releaseUnborrowed(holding.holder, holding.keys);
    const answer: Network.Released = { deletable };
    return new Response(JSON.stringify(answer), {
      headers: { "Content-Type": "application/json" },
    });
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(NetworkDomain);

export { NetworkDomain };

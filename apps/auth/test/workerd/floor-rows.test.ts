// The object floor's rows per authenticated request (MECHANISMS.md §0, rules 2 and 3): a rate-limit
// charge reads and writes no row, and a credential's use writes none until an hour has passed. Counted
// as Cloudflare bills them (row-meter's way): every cursor an Account's SQL makes during the request,
// its rowsRead and rowsWritten summed once the request has ended.
import type { SqlStorage } from "@cloudflare/workers-types";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import { RATELIMIT_FIXTURES } from "../fixtures/ratelimit.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  stubOf,
} from "./replay.ts";

interface Rows {
  readonly read: number;
  readonly written: number;
}

type Cursor = ReturnType<SqlStorage["exec"]>;

/** Every cursor the agent's Account makes from now on, kept to be summed. */
async function countAgentRows(): Promise<() => Rows> {
  const cursors: { readonly query: string; readonly cursor: Cursor }[] = [];
  await runInDurableObject(stubOf("agent"), (instance, state) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const sql = instance.context?.sql ?? state.storage.sql;
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]): Cursor => {
        const cursor = exec(query, ...bindings);
        cursors.push({ query, cursor });
        return cursor;
      },
    });
  });
  return () => {
    const rows = cursors.reduce(
      (sum, { cursor }) => ({
        read: sum.read + cursor.rowsRead,
        written: sum.written + cursor.rowsWritten,
      }),
      { read: 0, written: 0 },
    );
    // By statement, so what the floor's other steps remove (the schema scans) shows apart.
    const by = new Map<string, Rows>();
    for (const { query, cursor } of cursors) {
      const key = query.replace(/\s+/g, " ").slice(0, 70);
      const was = by.get(key) ?? { read: 0, written: 0 };
      by.set(key, {
        read: was.read + cursor.rowsRead,
        written: was.written + cursor.rowsWritten,
      });
    }
    for (const [query, r] of by)
      console.log(
        "  " + String(r.read) + " R " + String(r.written) + " W  " + query,
      );
    cursors.length = 0;
    return rows;
  };
}

/** The agent's personal token's SHA-256, hex: what a front holding its seal sends. */
async function hashOf(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** One of the agent's requests, charged as a front does on the seal it holds. */
async function charge(credential: string, write: boolean): Promise<void> {
  const seal = await serviceSeal("api", "rate", {
    on: await principalSeal("agent", "session"),
  });
  const response = await stubOf("agent").fetch("https://auth/rate/charge", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      meter: { resource: "core", cost: 1, write, conditional: false },
      credential,
    }),
  });
  expect(response.status).toBe(200);
  await response.arrayBuffer();
}

/** One of the agent's requests, verified from its raw token as a front does first. */
async function verify(raw: string): Promise<void> {
  const response = await stubOf("agent").fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + raw,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      aud: ["repo"],
      rid: "rows",
      meter: { resource: "core", cost: 1, write: false, conditional: false },
    }),
  });
  expect(response.status).toBe(200);
  await response.arrayBuffer();
}

/** Rows per request over `n` requests after the first (the first wakes, leases and touches). */
async function perRequest(
  n: number,
  request: () => Promise<void>,
): Promise<Rows> {
  await request();
  const rows = await countAgentRows();
  for (let i = 0; i < n; i++) await request();
  const total = rows();
  console.log(
    "rows per request: " +
      String(total.read / n) +
      " read, " +
      String(total.written / n) +
      " written",
  );
  return { read: total.read / n, written: total.written / n };
}

describe("an authenticated request's rows on the object floor", () => {
  it("charges a front's request without writing", async () => {
    await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
    const credential = await hashOf(await rawToken("agent", "personal", null));
    const rows = await perRequest(20, () => charge(credential, false));
    expect(rows.written).toBe(0);
  });

  it("charges a content-creating write without writing", async () => {
    await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
    const credential = await hashOf(await rawToken("agent", "personal", null));
    const rows = await perRequest(20, () => charge(credential, true));
    expect(rows.written).toBe(0);
  });

  it("verifies a token used again within the hour without writing", async () => {
    await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
    const raw = await rawToken("agent", "personal", null);
    const rows = await perRequest(20, () => verify(raw));
    expect(rows.written).toBe(0);
  });
});

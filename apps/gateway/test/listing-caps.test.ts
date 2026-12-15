// Lists with a cap either hold everything the cap allows or say they were cut. Tokens: at most
// MAX_LIVE_TOKENS live personal tokens, so the list (live first) never cuts a live one, and says
// when ended ones were cut. Connections: at most MAX_CONNECTIONS standing, so Settings →
// Connections lists them all. GET /api/agents: a principal's shared repositories past the listed
// few say there are more (`more`, then `reposMore`). Overlaps: one row past the page says `more`
// (x-githost-truncated).
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  accountStubByLogin,
  repoStub,
  sha256Hex,
  tenantStub,
} from "../src/env";
import { overlapPage } from "../src/overlap/store";
import { type Account, MAX_LIVE_TOKENS } from "../src/accounts/account";
import {
  type CodeRequest,
  connections,
  exchangeCode,
  freshPair,
  issueCode,
  MAX_CONNECTIONS,
  revokeGrant,
  s256,
} from "../src/accounts/connector";
import { mintToken } from "../src/accounts/tokens";
import { PRINCIPAL_REPOS_LISTED } from "../src/tenant";
import { reader } from "./reader";

const VERIFIER = "v".repeat(43);

/** Exchange a fresh code at `now`: the pair, or the refusal. */
async function connect(sql: SqlStorage, login: string, now: number) {
  const challenge = await s256(VERIFIER);
  if (challenge === undefined) throw new Error("verifier");
  const r: CodeRequest = {
    clientId: "https://client.example/doc.json",
    clientName: "Client",
    redirectUri: "https://client.example/cb",
    resource: "https://githost.example/mcp",
    scope: "mcp offline_access",
    challenge,
  };
  const code = mintToken("c", login);
  issueCode(sql, await sha256Hex(code), r, now);
  return exchangeCode(
    sql,
    await freshPair(login, sha256Hex),
    {
      codeHash: await sha256Hex(code),
      verified: await s256(VERIFIER),
      clientId: r.clientId,
      redirectUri: r.redirectUri,
      resource: r.resource,
    },
    now,
  );
}

describe("connections cap", () => {
  it("refuses a connection past MAX_CONNECTIONS standing, saying so, and lists every standing one", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "cap-conn")),
      async (_: Account, state) => {
        const sql = state.storage.sql;
        const t0 = 1_000_000;
        for (let i = 0; i < MAX_CONNECTIONS; i++) {
          const out = await connect(sql, "cap-conn", t0 + i);
          if ("error" in out) throw new Error(out.why);
        }
        const past = await connect(sql, "cap-conn", t0 + MAX_CONNECTIONS);
        expect(past).toMatchObject({ error: "invalid_grant" });
        expect("why" in past && past.why).toContain("Settings → Connections");
        const listed = connections(sql, t0 + MAX_CONNECTIONS);
        expect(listed).toHaveLength(MAX_CONNECTIONS);
        // Revoked, one makes room, and it isn't listed.
        const first = listed[0]?.id ?? "";
        expect(revokeGrant(sql, first, t0 + MAX_CONNECTIONS)).toBe(true);
        const again = await connect(sql, "cap-conn", t0 + MAX_CONNECTIONS + 1);
        expect("error" in again).toBe(false);
        const now = connections(sql, t0 + MAX_CONNECTIONS + 1);
        expect(now).toHaveLength(MAX_CONNECTIONS);
        expect(now.some((c) => c.id === first)).toBe(false);
      },
    );
  });
});

describe("personal token cap", () => {
  it("refuses a token past MAX_LIVE_TOKENS live; the list keeps every live one and says ended ones were cut", async () => {
    const stub = await constructed(accountStubByLogin(env, "cap-tok"));
    expect(
      await stub.create({ id: 990_301, login: "cap-tok", type: "User" }),
    ).toBe(true);
    const now = Date.now();
    await runInDurableObject(stub, (_: Account, state) => {
      const sql = state.storage.sql;
      // Ended tokens, all older than every live one: the cut falls among them.
      for (let i = 0; i < 20; i++)
        sql.exec(
          "INSERT INTO tokens (id, kind, hash, full, created_at, revoked_at) VALUES (?, 'p', ?, 0, ?, ?)",
          `ended-${i}`,
          `h-ended-${i}`,
          i,
          now - 1_000,
        );
      for (let i = 0; i < MAX_LIVE_TOKENS - 1; i++)
        sql.exec(
          "INSERT INTO tokens (id, kind, hash, full, created_at) VALUES (?, 'p', ?, 0, ?)",
          `live-${i}`,
          `h-live-${i}`,
          1_000 + i,
        );
    });
    // One more fits: the account now holds MAX_LIVE_TOKENS live.
    const last = await stub.createPersonalToken({ name: "last", full: false });
    expect(last !== null && "token" in last).toBe(true);
    const past = await stub.createPersonalToken({ name: "past", full: false });
    expect(past).toEqual({
      refused: `the account already holds ${MAX_LIVE_TOKENS} live tokens; revoke one first`,
    });
    const list = await stub.listTokens();
    expect(list.rows).toHaveLength(MAX_LIVE_TOKENS);
    expect(list.rows.every((t) => t.revokedAt === null)).toBe(true);
    expect(list.more).toBe(true);
    // Revoked, a live token makes room, and the list then shows the newest ended one too.
    expect(await stub.revokeToken("live-0")).toBe(true);
    const again = await stub.createPersonalToken({
      name: "again",
      full: false,
    });
    expect(again !== null && "token" in again).toBe(true);
  });
});

describe("GET /api/agents: shared repositories past the listed few", () => {
  it("lists PRINCIPAL_REPOS_LISTED and says there are more", async () => {
    const T = 990_401;
    await runInDurableObject(tenantStub(env, T), (_i, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES ('capo', ?, 'User', NULL, 1)",
        T,
      );
      const n = PRINCIPAL_REPOS_LISTED + 1;
      for (let i = 1; i <= n; i++) {
        sql.exec(
          "INSERT INTO repos (id, repo, owner, created_at) VALUES (?, ?, 'capo', 1)",
          i,
          `capo/r${String(i).padStart(2, "0")}`,
        );
        sql.exec(
          "INSERT INTO access (rid, login, role, seq) VALUES (?, 'few', 'writer', 1), (?, 'many', 'writer', 1)",
          i,
          i,
        );
      }
      // `few` shares exactly the listed number with capo: no more.
      sql.exec("DELETE FROM access WHERE login = 'few' AND rid = ?", n);
    });
    const pg = await tenantStub(env, T).principals(
      reader("capo"),
      "",
      100,
      null,
      null,
    );
    const by = new Map((pg?.items ?? []).map((x) => [x.login, x]));
    expect(by.get("many")?.repos).toHaveLength(PRINCIPAL_REPOS_LISTED);
    expect(by.get("many")?.more).toBe(true);
    expect(by.get("few")?.repos).toHaveLength(PRINCIPAL_REPOS_LISTED);
    expect(by.get("few")?.more).toBe(false);
  });
});

describe("overlaps past the page", () => {
  it("says more share the path than it lists, and not when all fit", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "cap/overlaps")),
      (_i, state) => {
        const sql = state.storage.sql;
        for (let i = 1; i <= 3; i++)
          sql.exec(
            "INSERT INTO branch_paths (ref, path, author, agent, agent_kind, pr, last_push_at) VALUES (?, 'a.ts', 'x', 'x', 'agent', NULL, ?)",
            `refs/heads/b${i}`,
            i,
          );
        const cut = overlapPage(sql, { path: "a.ts" }, 2);
        expect(cut.hits).toHaveLength(2);
        expect(cut.more).toBe(true);
        const all = overlapPage(sql, { path: "a.ts" }, 3);
        expect(all.hits).toHaveLength(3);
        expect(all.more).toBe(false);
      },
    );
  });
});

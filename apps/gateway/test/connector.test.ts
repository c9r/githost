// The owner's connector's time rules (src/accounts/connector.ts), over an Account DO's own SQL with
// the clock given: codes last 60 s, access tokens an hour; the replaced refresh token may be retried
// once within 60 s, and not after; a grant ends after 30 days unused or a year after it was granted,
// and refreshing never moves the year. tests/api/oauth.ts covers the flow over HTTP.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin, sha256Hex } from "../src/env";
import type { Account } from "../src/accounts/account";
import {
  ACCESS_MS,
  CODE_MS,
  type CodeRequest,
  exchangeCode,
  freshPair,
  GRANT_MS,
  IDLE_MS,
  issueCode,
  refresh,
  REFRESH_GRACE_MS,
  s256,
  standing,
  type TokenPair,
} from "../src/accounts/connector";
import { mintToken } from "../src/accounts/tokens";

const RESOURCE = "https://githost.example/mcp";
const VERIFIER = "v".repeat(43);

/** A code for the test client, and the request it was bound to. */
async function codeFor(sql: SqlStorage, login: string, now: number) {
  const challenge = await s256(VERIFIER);
  if (challenge === undefined) throw new Error("verifier");
  const r: CodeRequest = {
    clientId: "https://client.example/doc.json",
    clientName: "Client",
    redirectUri: "https://client.example/cb",
    resource: RESOURCE,
    scope: "mcp offline_access",
    challenge,
  };
  const code = mintToken("c", login);
  issueCode(sql, await sha256Hex(code), r, now);
  return { code, r };
}

/** The first pair from a fresh code at `now`. */
async function connect(
  sql: SqlStorage,
  login: string,
  now: number,
): Promise<TokenPair> {
  const { code, r } = await codeFor(sql, login, now);
  const out = exchangeCode(
    sql,
    await freshPair(login, sha256Hex),
    {
      codeHash: await sha256Hex(code),
      verified: await s256(VERIFIER),
      clientId: r.clientId,
      redirectUri: r.redirectUri,
      resource: RESOURCE,
    },
    now,
  );
  if ("error" in out) throw new Error(out.why);
  return out;
}

const use = async (sql: SqlStorage, login: string, rt: string, now: number) =>
  refresh(
    sql,
    await freshPair(login, sha256Hex),
    {
      refreshHash: await sha256Hex(rt),
      clientId: "https://client.example/doc.json",
      resource: undefined,
    },
    now,
  );

const live = async (sql: SqlStorage, t: TokenPair, now: number) =>
  standing(sql, await sha256Hex(t.access_token), RESOURCE, now) !== undefined;

describe("connector time rules", () => {
  it("a code lasts CODE_MS; an access token ACCESS_MS, for its resource only", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "conn-t1")),
      async (_: Account, state) => {
        const sql = state.storage.sql;
        const t0 = 1_000_000;
        const { code, r } = await codeFor(sql, "conn-t1", t0);
        const late = exchangeCode(
          sql,
          await freshPair("conn-t1", sha256Hex),
          {
            codeHash: await sha256Hex(code),
            verified: await s256(VERIFIER),
            clientId: r.clientId,
            redirectUri: r.redirectUri,
            resource: undefined,
          },
          t0 + CODE_MS,
        );
        expect(late).toEqual({ error: "invalid_grant", why: "code expired" });
        const t = await connect(sql, "conn-t1", t0);
        expect(await live(sql, t, t0 + ACCESS_MS - 1)).toBe(true);
        expect(await live(sql, t, t0 + ACCESS_MS)).toBe(false);
        expect(
          standing(
            sql,
            await sha256Hex(t.access_token),
            "https://githost.example/mcp/",
            t0,
          ),
        ).toBeUndefined();
      },
    );
  });

  it("the replaced refresh token: one retry within the grace, revoked after it", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "conn-t2")),
      async (_: Account, state) => {
        const sql = state.storage.sql;
        const t0 = 2_000_000;
        const a = await connect(sql, "conn-t2", t0);
        const b = await use(sql, "conn-t2", a.refresh_token, t0 + 1000);
        if ("error" in b) throw new Error(b.why);
        // Past the grace: reuse revokes the grant, and every token on it.
        const late = await use(
          sql,
          "conn-t2",
          a.refresh_token,
          t0 + 1000 + REFRESH_GRACE_MS,
        );
        expect("error" in late && late.error).toBe("invalid_grant");
        expect(await live(sql, b, t0 + 2000)).toBe(false);

        const c = await connect(sql, "conn-t2", t0);
        const d = await use(sql, "conn-t2", c.refresh_token, t0 + 1000);
        if ("error" in d) throw new Error(d.why);
        // The successor already used: the old one is no retry, so it revokes.
        const e = await use(sql, "conn-t2", d.refresh_token, t0 + 2000);
        if ("error" in e) throw new Error(e.why);
        const stale = await use(sql, "conn-t2", c.refresh_token, t0 + 3000);
        expect("error" in stale && stale.error).toBe("invalid_grant");
        expect(await live(sql, e, t0 + 4000)).toBe(false);
      },
    );
  });

  it("a grant ends after IDLE_MS unused, and GRANT_MS after it was granted however it's used", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "conn-t3")),
      async (_: Account, state) => {
        const sql = state.storage.sql;
        const t0 = 3_000_000;
        const idle = await connect(sql, "conn-t3", t0);
        const tooLate = await use(
          sql,
          "conn-t3",
          idle.refresh_token,
          t0 + IDLE_MS,
        );
        expect("error" in tooLate && tooLate.why).toBe(
          "the connection has ended",
        );

        let pair = await connect(sql, "conn-t3", t0);
        // Refreshed every 20 days: never idle, and still over at the year.
        let at = t0;
        while (at + 20 * 86_400_000 < t0 + GRANT_MS) {
          at += 20 * 86_400_000;
          const next = await use(sql, "conn-t3", pair.refresh_token, at);
          if ("error" in next)
            throw new Error(`${next.why} at day ${(at - t0) / 86_400_000}`);
          pair = next;
        }
        const atYear = await use(
          sql,
          "conn-t3",
          pair.refresh_token,
          t0 + GRANT_MS,
        );
        expect("error" in atYear && atYear.why).toBe(
          "the connection has ended",
        );
      },
    );
  });
});

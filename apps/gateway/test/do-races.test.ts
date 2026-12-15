// Interleavings across a Durable Object's awaits (program projects/platform/notebooks/do-concurrency.md).
// Each test builds the interleaving deterministically: it patches the object's binding so that,
// inside the await the race needs, the call another request would make at that moment runs on the
// same instance, as the runtime would deliver it once the input gate opens.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Account } from "../src/accounts/account";
import { envOf, patchEnv } from "./interleave";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
type H = Record<string, string>;
type J = Record<string, unknown>;
const as = (token: string): H => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

async function ok(
  method: string,
  path: string,
  body?: unknown,
  headers: H = ADMIN,
): Promise<J> {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  expect(r.status, `${method} ${path}: ${r.status} ${text}`).toBeLessThan(300);
  return (text === "" ? {} : JSON.parse(text)) as J;
}
const me = async (who: H) =>
  (await SELF.fetch("http://h/api/v3/user", { headers: who })).status;
const tokenFor = async (login: string) =>
  as(
    String(
      (await ok("POST", `/api/principals/${encodeURIComponent(login)}/token`))
        .token,
    ),
  );

describe("Account: the revoke cascade", () => {
  it("reaches a child that joins the revoked account's list while a page of the cascade awaits its children", async () => {
    const ines = as(
      String((await ok("POST", "/api/users", { login: "dr-ines" })).token),
    );
    // L is made first, so its id is below A's children's: a child that moves in (a retirement's
    // reparent, accounts/retire.ts) keeps its old, lower id.
    await ok(
      "POST",
      "/api/repos",
      { owner: "dr-ines", name: "app", visibility: "private" },
      ines,
    );
    const grant = {
      permissions: { contents: "read", metadata: "read" },
      repositories: ["dr-ines/app"],
    };
    const l = await ok("POST", "/api/v3/user/agents", { login: "dr-l" }, ines);
    const lLogin = String(l.login);
    const lToken = await tokenFor(lLogin);
    const aLogin = String(
      (await ok("POST", "/api/v3/user/agents", { login: "dr-a" }, ines)).login,
    );
    const aToken = await tokenFor(aLogin);
    for (const n of ["dr-c1", "dr-c2"])
      await ok("POST", "/api/v3/user/agents", { login: n, grant }, aToken);
    const a = env.ACCOUNT.get(env.ACCOUNT.idFromName(aLogin.toLowerCase()));

    // While A's cascade page awaits its children's revokeTree, L arrives in A's list (the RPC
    // reparent makes: A.addChild), once.
    await runInDurableObject(a, (inst: Account) => {
      const real = envOf(inst).ACCOUNT;
      let moved = false;
      patchEnv(inst, {
        ACCOUNT: {
          idFromName: (n: string) => real.idFromName(n),
          get: (id: DurableObjectId) => {
            const child = real.get(id);
            return {
              revokeTree: async (
                ...args: Parameters<Account["revokeTree"]>
              ) => {
                if (!moved) {
                  moved = true;
                  await inst.addChild(Number(l.id), lLogin);
                }
                return child.revokeTree(...args);
              },
            };
          },
        },
      });
    });

    const del = await SELF.fetch(
      `http://h/api/v3/user/agents/${encodeURIComponent(aLogin)}`,
      { method: "DELETE", headers: ines },
    );
    expect(del.status).toBe(204);
    // Let A's alarm run whatever cascade it still has.
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(a);
    const cascade = await runInDurableObject(
      a,
      (_i: Account, s) =>
        s.storage.sql
          .exec<{ cascade: string | null }>("SELECT cascade FROM account")
          .toArray()[0]?.cascade ?? null,
    );
    const children = await runInDurableObject(a, (_i: Account, s) =>
      s.storage.sql
        .exec<{ login: string }>("SELECT login FROM children ORDER BY id")
        .toArray()
        .map((r) => r.login),
    );
    expect(children).toContain(lLogin);
    expect(cascade).toBeNull();
    // L is in revoked A's list, so A's revoke must reach it.
    expect(await me(lToken)).toBe(401);
  });
});

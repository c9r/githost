// V2-2 (program agents-tree.md "V2-2 revocation, as decided"): a revoke reaches everything below,
// pushed from each Account DO's own children list. A small subtree stops before the revoke
// answers; a wide one stops a page per alarm on every DO at once, in about its depth in hops.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ADMIN = { authorization: "Bearer test-admin", "content-type": "application/json" };
const as = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
type H = Record<string, string>;
type J = Record<string, unknown>;

async function call(method: string, path: string, body?: unknown, headers: H = ADMIN) {
  const r = await SELF.fetch(`http://h${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: r.status, json: json as J & J[] };
}
const ok = async (method: string, path: string, body?: unknown, headers?: H) => {
  const r = await call(method, path, body, headers);
  expect(r.status, `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`).toBeLessThan(300);
  return r.json;
};
const user = async (login: string) => as(String((await ok("POST", "/api/users", { login })).token));
const tokenFor = async (agent: string) => as(String((await ok("POST", `/api/principals/${agent}/token`)).token));
/** An agent's own request: 200 while it stands, 401 once revoked. */
const me = async (who: H) => (await call("GET", "/api/v3/user", undefined, who)).status;
async function until<T>(f: () => Promise<T>, done: (v: T) => boolean, what: string): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (done(v)) return v;
    if (Date.now() - t0 > 15_000) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const GRANT = (repo: string) => ({ permissions: { contents: "read", metadata: "read" }, repositories: [repo] });

describe("a revoke reaches everything below", () => {
  it("three levels: the revoked agent's child and grandchild are refused on the next request", async () => {
    const ines = await user("rc-ines");
    await ok("POST", "/api/repos", { owner: "rc-ines", name: "app", visibility: "private" }, ines);
    await ok("POST", "/api/v3/user/agents", { login: "rc-a" }, ines);
    const a = await tokenFor("rc-a");
    await ok("POST", "/api/v3/user/agents", { login: "rc-b", grant: GRANT("rc-ines/app") }, a);
    const b = await tokenFor("rc-b");
    await ok("POST", "/api/v3/user/agents", { login: "rc-c", grant: GRANT("rc-ines/app") }, b);
    const c = await tokenFor("rc-c");
    expect([await me(a), await me(b), await me(c)]).toEqual([200, 200, 200]);

    // Its person revokes the middle one: it and its child stop before the revoke answers.
    const rv = await call("DELETE", "/api/v3/user/agents/rc-b", undefined, ines);
    expect(rv.status).toBe(204);
    expect([await me(a), await me(b), await me(c)]).toEqual([200, 401, 401]);
    // Listed revoked in its owner's list, and nothing left to page.
    const list = (await ok("GET", "/api/v3/user/agents", undefined, ines)) as J[];
    expect(Object.fromEntries(list.map((x) => [x.login, x.revoked]))).toMatchObject({ "rc-a": false, "rc-b": true, "rc-c": true });
    expect((await ok("GET", "/api/v3/users/rc-b", undefined, ines)).cascade ?? null).toBeNull();

    // Restoring the middle one brings back only it: undoing a stop is per agent.
    await ok("POST", "/api/v3/user/agents/rc-b/restore", undefined, ines);
    expect(await me(await tokenFor("rc-b"))).toBe(200);
    expect(await me(c)).toBe(401);
  });

  it("a subtree wider than a page: every agent is refused within a few alarm hops, and the cascade shows while it runs", async () => {
    const ines = await user("rw-ines");
    await ok("POST", "/api/repos", { owner: "rw-ines", name: "app", visibility: "private" }, ines);
    await ok("POST", "/api/v3/user/agents", { login: "rw-root" }, ines);
    const root = await tokenFor("rw-root");
    const tokens: H[] = [];
    for (let i = 0; i < 20; i++) {
      await ok("POST", "/api/v3/user/agents", { login: `rw-k${i}`, grant: GRANT("rw-ines/app") }, root);
      const k = await tokenFor(`rw-k${i}`);
      await ok("POST", "/api/v3/user/agents", { login: `rw-g${i}`, grant: GRANT("rw-ines/app") }, k);
      tokens.push(k, await tokenFor(`rw-g${i}`));
    }

    const t0 = Date.now();
    expect((await call("DELETE", "/api/v3/user/agents/rw-root", undefined, ines)).status).toBe(204);
    const answered = Date.now() - t0;
    expect(await me(root)).toBe(401);
    // More than the request's budget is below it (20 children, 8 reached before the answer): the
    // rest goes on the alarms, visibly, unless they've already finished.
    const shown = (await ok("GET", "/api/v3/users/rw-root", undefined, ines)) as J;
    expect("cascade" in shown).toBe(true);
    if (shown.cascade !== null) expect(shown.cascade).toMatchObject({ kind: "revoke", started_at: expect.any(String), remaining: expect.any(Number) });

    let live = tokens.length;
    for (;;) {
      live = (await Promise.all(tokens.map(me))).filter((s) => s === 200).length;
      if (live === 0 || Date.now() - t0 > 15_000) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const stopped = Date.now() - t0;
    console.log(`cascade 20×2: revoke answered in ${answered} ms; all 40 below refused after ${stopped} ms`);
    expect(live).toBe(0);
    expect(stopped).toBeLessThan(15_000);
    await until(async () => (await ok("GET", "/api/v3/users/rw-root", undefined, ines)).cascade, (x) => x === null, "the cascade clears");
  }, 60_000);

  it("a child that reaches its creator's list after the revoke (made in the race) is revoked within an alarm hop", async () => {
    const ines = await user("rr-ines");
    await ok("POST", "/api/v3/user/agents", { login: "rr-a" }, ines);
    expect((await call("DELETE", "/api/v3/user/agents/rr-a", undefined, ines)).status).toBe(204);
    // Its cascade has run and cleared; then a child it made in the race arrives in its list.
    const late = (await ok("POST", "/api/v3/user/agents", { login: "rr-late" }, ines)) as J;
    const lateT = await tokenFor("rr-late");
    expect(await me(lateT)).toBe(200);
    const e = env as unknown as { ACCOUNT: DurableObjectNamespace };
    const stub = e.ACCOUNT.get(e.ACCOUNT.idFromName("rr-a")) as unknown as { addChild(id: number, login: string): Promise<void> };
    await stub.addChild(Number(late.id), "rr-late");
    const t0 = Date.now();
    while ((await me(lateT)) === 200 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
    expect(await me(lateT)).toBe(401);
  });

  it("an administrator's revoke of a person reaches the agents they made", async () => {
    const pat = await user("rp-pat");
    await ok("POST", "/api/v3/user/agents", { login: "rp-a" }, pat);
    const a = await tokenFor("rp-a");
    expect((await call("DELETE", "/api/principals/rp-pat/token")).status).toBe(204);
    expect(await me(pat)).toBe(401);
    expect(await me(a)).toBe(401);
  });
});

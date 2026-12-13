// H4 (managed hardening.md): every authenticated route is charged through verify(), anonymous
// ones through ANON_LIMITER. Legacy /api/* and git are metered as /api/v3 is; the UI's writes are
// charged; credentials that don't verify count against the IP; a token naming a login no account
// could have is refused with no Account DO call.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoName } from "../src/accounts/names";
import { authorize } from "../src/auth/authorize";
import { asUi, metered } from "../src/auth/meter";
import type { Meter } from "../src/accounts/ratelimit";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const basic = (name: string, token: string) =>
  `Basic ${btoa(`${name}:${token}`)}`;

async function agent(name: string): Promise<string> {
  const r = await SELF.fetch("http://h/acceptance/agents", {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ name }),
  });
  return ((await r.json()) as { token: string }).token;
}

describe("H4: rate limits everywhere", () => {
  it("legacy /api/* and git are charged to the account, with GitHub's headers", async () => {
    const t = await agent("h4-acct");
    await SELF.fetch("http://h/acceptance/repos", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ name: "h4-repo", writers: ["h4-acct"] }),
    });
    const a = await SELF.fetch("http://h/api/repos/h4-repo", {
      headers: { authorization: `Bearer ${t}` },
    });
    expect(a.status).toBe(200);
    expect(a.headers.get("x-ratelimit-resource")).toBe("core");
    const used = Number(a.headers.get("x-ratelimit-used"));
    const g = await SELF.fetch(
      "http://h/h4-repo.git/info/refs?service=git-upload-pack",
      { headers: { authorization: basic("h4-acct", t) } },
    );
    expect(g.status).toBe(200);
    expect(Number(g.headers.get("x-ratelimit-used"))).toBe(used + 1);
    await g.body?.cancel();
  });

  it("anonymous git is limited per IP, refused in plain text git prints", async () => {
    const u = (await (
      await SELF.fetch("http://h/api/users", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ login: "h4-pat" }),
      })
    ).json()) as { token: string };
    const made = await SELF.fetch("http://h/api/repos", {
      method: "POST",
      headers: {
        authorization: `Bearer ${u.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        owner: "h4-pat",
        name: "pub",
        visibility: "public",
      }),
    });
    expect(made.status).toBe(201);
    const ip = { "cf-connecting-ip": "203.0.113.41" };
    let last: Response | null = null;
    for (let i = 0; i < 61; i++) {
      last = await SELF.fetch(
        "http://h/h4-pat/pub.git/info/refs?service=git-upload-pack",
        { headers: ip },
      );
      if (last.status !== 200) break;
      await last.body?.cancel();
    }
    expect(last!.status).toBe(403);
    expect(last!.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await last!.text()).toMatch(
      /rate limit exceeded for your IP address/,
    );
  });

  it("git's credential probe isn't charged: every authenticated git command starts with it", async () => {
    const ip = { "cf-connecting-ip": "203.0.113.43" };
    for (let i = 0; i < 70; i++) {
      const r = await SELF.fetch(
        "http://h/h4-repo.git/info/refs?service=git-upload-pack",
        { headers: ip },
      );
      expect(r.status).toBe(401);
      await r.body?.cancel();
    }
  });

  it("credentials that don't verify count against the IP (4a), malformed or well-formed", async () => {
    const ip = { "cf-connecting-ip": "203.0.113.42" };
    const bad = `ghp_${"A".repeat(43)}h4-nobody`;
    let status = 0;
    for (let i = 0; i < 61; i++) {
      const r = await SELF.fetch("http://h/api/repos/h4-repo", {
        headers: {
          ...ip,
          authorization: `Bearer ${i % 2 === 1 ? bad : "not-a-token"}`,
        },
      });
      status = r.status;
      await r.body?.cancel();
      if (status !== 401) break;
    }
    expect(status).toBe(403);
  });

  it("a token naming a login no account could have is refused before any DO call (4b)", async () => {
    const auth = await authorize(
      env,
      new Request("http://h/x", {
        headers: { authorization: `Bearer ghp_${"A".repeat(43)}no such/login` },
      }),
      repoName("acceptance", "h4-repo"),
    );
    expect(auth.badCredentials).toBe(true);
  });

  it("the UI's reads aren't charged; its writes are (3)", async () => {
    const t = await agent("h4-ui");
    const h = new Request("http://h/x", {
      headers: { authorization: `Bearer ${t}` },
    });
    const rn = repoName("acceptance", "h4-repo");
    const m = (write: boolean): Meter => ({
      resource: "core",
      cost: 1,
      write,
      conditional: false,
    });
    const read = await asUi(() =>
      metered(m(false), async (c) => (await authorize(env, h, rn), c)),
    );
    expect(read.rate).toBeUndefined();
    const write = await asUi(() =>
      metered(m(true), async (c) => (await authorize(env, h, rn), c)),
    );
    expect(write.rate?.core.used).toBe(1);
  });
});

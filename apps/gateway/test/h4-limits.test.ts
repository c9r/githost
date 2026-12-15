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
  return (await r.json<{ token: string }>()).token;
}

/**
 * Wait, if need be, until the IP limiter's window has `needMs` left. The local limiter (miniflare's,
 * as Cloudflare's) counts in fixed windows on the clock: a 60 s period's count is for
 * floor(now / 60 s), and starts over at each minute. A test that spends the limit's 60 requests
 * and expects the 61st refused sees no refusal if its loop crosses a minute (a loaded gate's slow
 * requests made that likely: issues/h4-limits-window.md). So the loop starts with the window's
 * time on its side, not by chance.
 */
async function freshWindow(needMs = 40_000): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < needMs)
    await new Promise((resolve) => setTimeout(resolve, left + 250));
}

/** Anonymous git's conversations begun (GET info/refs) per IP per 10 s (GitStartLimiter in wrangler.jsonc). */
const GIT_STARTS = 100;

/** freshWindow for GitLimiter's 10 s window: start with at least 8 s of it left. */
async function freshGitWindow(): Promise<void> {
  const left = 10_000 - (Date.now() % 10_000);
  if (left < 8_000)
    await new Promise((resolve) => setTimeout(resolve, left + 100));
}

/** A test that waits out a window: the wait plus its requests. */
const WINDOW_TEST_MS = 150_000;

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

  it(
    "anonymous git has its own per-IP limit, apart from the API's: 429 with Retry-After, in plain text git prints",
    async () => {
      const u = await (
        await SELF.fetch("http://h/api/users", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ login: "h4-pat" }),
        })
      ).json<{ token: string }>();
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
      // The API's anonymous limit, spent first, leaves git's alone.
      await freshWindow();
      for (let i = 0; i < 61; i++) {
        const r = await SELF.fetch("http://h/api/v3/users/h4-pat", {
          headers: ip,
        });
        await r.body?.cancel();
      }
      const api = await SELF.fetch("http://h/api/v3/users/h4-pat", {
        headers: ip,
      });
      await api.body?.cancel();
      expect(api.status).toBe(403);
      // Git's own window is 10 s: start it with most of that left.
      await freshGitWindow();
      let last: Response | null = null;
      let served = 0;
      for (let i = 0; i < GIT_STARTS + 1; i++) {
        last = await SELF.fetch(
          "http://h/h4-pat/pub.git/info/refs?service=git-upload-pack",
          { headers: ip },
        );
        if (last.status !== 200) break;
        served++;
        // Served anonymous git isn't on the API's meter.
        expect(last.headers.get("x-ratelimit-limit")).toBeNull();
        await last.body?.cancel();
      }
      expect(served).toBe(GIT_STARTS);
      expect(last!.status).toBe(429);
      const wait = Number(last!.headers.get("retry-after"));
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(10);
      expect(last!.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(last!.headers.get("x-ratelimit-limit")).toBeNull();
      // Refused on the GET that begins a conversation, whose body git prints ("remote: …").
      expect(await last!.text()).toMatch(
        /^This host begins at most 100 anonymous git clones, fetches or ls-remotes in 10 s from one address\. Try again in \d+ s, or sign in\./,
      );
      // The POSTs that follow a begun conversation have a bucket of their own, so one begun just
      // before the limit isn't cut off halfway.
      const pkt = (line: string): string =>
        (line.length + 4).toString(16).padStart(4, "0") + line;
      const post = await SELF.fetch("http://h/h4-pat/pub.git/git-upload-pack", {
        method: "POST",
        headers: {
          ...ip,
          "content-type": "application/x-git-upload-pack-request",
          "git-protocol": "version=2",
        },
        body: pkt("command=ls-refs\n") + "0000",
      });
      await post.body?.cancel();
      expect(post.status).toBe(200);
    },
    WINDOW_TEST_MS,
  );

  it(
    "signed-out git is charged before the repository is asked, the credential probe too: past the bucket, 429 rather than a challenge",
    async () => {
      const ip = { "cf-connecting-ip": "203.0.113.43" };
      await freshGitWindow();
      const statuses: number[] = [];
      for (let i = 0; i < GIT_STARTS + 1; i++) {
        const r = await SELF.fetch(
          "http://h/h4-repo.git/info/refs?service=git-upload-pack",
          { headers: ip },
        );
        statuses.push(r.status);
        await r.body?.cancel();
      }
      // A private repository's probe is challenged while the bucket lasts, then refused outright:
      // a burst from one address never reaches the repository's object (chargeAnonymousGit).
      expect(statuses.slice(0, GIT_STARTS).every((s) => s === 401)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
    },
    WINDOW_TEST_MS,
  );

  it(
    "credentials that don't verify count against the IP (4a), malformed or well-formed",
    async () => {
      const ip = { "cf-connecting-ip": "203.0.113.42" };
      const bad = `ghp_${"A".repeat(43)}h4-nobody`;
      await freshWindow();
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
    },
    WINDOW_TEST_MS,
  );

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

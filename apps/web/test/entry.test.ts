// web's entry (src/entry): www to the apex, git's infix paths to git unchanged, the rest Astro's.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CodeVersion } from "@githost/lib/code-version";
import type { DomainRequestInit } from "@githost/lib/domain-fetch";
import { apexLocation, isGitPath } from "../src/entry/paths.ts";
import { receive } from "../src/entry/receive.ts";
import { answered } from "./fake-domain.ts";

/** A namespace whose objects nothing should call. */
const uncalled = {
  getByName: (name: string) => ({
    fetch: (): never => {
      throw new Error(`${name} was called`);
    },
  }),
};

/** A namespace whose objects answer `answer(name, url)`, each call kept in `calls`. */
function objects(
  answer: (name: string, url: string) => Response,
  calls: string[],
) {
  return {
    getByName: (name: string) => ({
      fetch: (url: string, init?: DomainRequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${name} ${url}`);
        return Promise.resolve(answered(answer(name, url)));
      },
    }),
  };
}

const versionOf = (tag: string) =>
  Response.json({ tag, id: "v-" + tag } satisfies CodeVersion, {
    status: 200,
  });

void describe("web's entry", () => {
  void it("takes git's smart HTTP paths, with or without .git, owned or not", () => {
    for (const p of [
      "/alice/tools.git/info/refs",
      "/alice/tools/info/refs",
      "/alice/tools.git/git-upload-pack",
      "/alice/tools.git/git-receive-pack",
      "/tools.git/info/refs",
      "/acceptance/battery.git/git-receive-pack",
    ])
      strictEqual(isGitPath(p), true, p);
  });

  void it("leaves a repository's pages to Astro, even where they end like git's", () => {
    for (const p of [
      "/",
      "/alice/tools",
      "/alice/tools/tree/main/info/refs",
      "/alice/tools/blob/main/git-upload-pack",
      "/alice",
      "/-/img/abc",
    ])
      strictEqual(isGitPath(p), false, p);
  });

  void it("sends www to the apex, path and query kept, and leaves the apex alone", () => {
    const apex = "githost.example";
    strictEqual(
      apexLocation(
        new URL("https://www.githost.example/alice/tools?tab=code"),
        apex,
      ),
      "https://githost.example/alice/tools?tab=code",
    );
    strictEqual(
      apexLocation(new URL("https://githost.example/alice"), apex),
      undefined,
    );
    strictEqual(
      apexLocation(new URL("http://localhost:7800/"), "localhost"),
      undefined,
    );
    // Another www host, or an instance that lives at a www. host itself: no redirect.
    strictEqual(
      apexLocation(new URL("https://www.other.example/"), apex),
      undefined,
    );
    strictEqual(
      apexLocation(new URL("https://www.example.org/alice"), "www.example.org"),
      undefined,
    );
  });

  void it("hands git's request to git as it came, and the rest to the pages", async () => {
    const seen: Request[] = [];
    const env = {
      PUBLIC_ORIGIN: "https://githost.example",
      TenantDomain: uncalled,
      RepoDomain: uncalled,
      GitService: {
        fetch: (r: Request) => {
          seen.push(r);
          return Promise.resolve(new Response("git"));
        },
      },
    };
    const pages = () => Promise.resolve(new Response("page"));
    const push = new Request(
      "https://githost.example/a/b.git/git-receive-pack",
      { method: "POST", body: "pack", headers: { authorization: "Basic x" } },
    );
    strictEqual(await (await receive(push, env, pages)).text(), "git");
    strictEqual(seen[0], push);
    strictEqual(
      await (
        await receive(new Request("https://githost.example/a/b"), env, pages)
      ).text(),
      "page",
    );
    const www = await receive(
      new Request("https://www.githost.example/a"),
      env,
      pages,
    );
    strictEqual(www.status, 301);
    strictEqual(www.headers.get("location"), "https://githost.example/a");
    strictEqual(
      await (
        await receive(
          new Request("https://githost.example/healthz"),
          env,
          pages,
        )
      ).text(),
      "ok\n",
    );
  });

  void describe("/healthz/version", () => {
    const pages = () => Promise.resolve(new Response("page"));
    const git = { fetch: () => Promise.resolve(new Response("git")) };
    const ask = async (
      path: string,
      env: Parameters<typeof receive>[1],
    ): Promise<{ status: number; body: unknown }> => {
      const r = await receive(
        new Request("https://githost.example" + path),
        env,
        pages,
      );
      strictEqual(r.headers.get("cache-control") ?? "no-store", "no-store");
      return { status: r.status, body: await r.json() };
    };

    void it("answers web's own tag, calling nothing when no object is named", async () => {
      const got = await ask("/healthz/version", {
        PUBLIC_ORIGIN: "https://githost.example",
        GitService: git,
        TenantDomain: uncalled,
        RepoDomain: uncalled,
        VERSION: { id: "v1", tag: "bf9140698abc" },
      });
      deepStrictEqual(got, {
        status: 200,
        body: { web: "bf9140698abc", tenant: null, repo: null },
      });
    });

    void it("asks the Tenant and the Repo named, unsigned, one call each", async () => {
      const calls: string[] = [];
      const got = await ask("/healthz/version?tenant=7&repo=42", {
        PUBLIC_ORIGIN: "https://githost.example",
        GitService: git,
        TenantDomain: objects(() => versionOf("bf9140698abc"), calls),
        RepoDomain: objects(() => versionOf("c00ff5a64def"), calls),
        VERSION: { id: "v1", tag: "bf9140698abc" },
      });
      deepStrictEqual(got, {
        status: 200,
        body: {
          web: "bf9140698abc",
          tenant: "bf9140698abc",
          repo: "c00ff5a64def",
        },
      });
      deepStrictEqual(calls.sort(), [
        "GET r42 https://repo.local/version",
        "GET t7 https://tenant.local/version",
      ]);
    });

    void it("reads an object's 404, its code older than the route, as null", async () => {
      const calls: string[] = [];
      const got = await ask("/healthz/version?tenant=7", {
        PUBLIC_ORIGIN: "https://githost.example",
        GitService: git,
        TenantDomain: objects(
          () =>
            Response.json(
              { type: "not-found", message: "Not found" },
              { status: 404 },
            ),
          calls,
        ),
        RepoDomain: uncalled,
      });
      deepStrictEqual(got, {
        status: 200,
        body: { web: null, tenant: null, repo: null },
      });
    });

    void it("refuses an id that isn't one positive number, and calls nothing", async () => {
      const env = {
        PUBLIC_ORIGIN: "https://githost.example",
        GitService: git,
        TenantDomain: uncalled,
        RepoDomain: uncalled,
      };
      for (const q of [
        "?tenant=x",
        "?tenant=0",
        "?tenant=-1",
        "?tenant=1.5",
        "?tenant=",
        "?repo=1&repo=2",
        "?tenant=99999999999999999999",
      ])
        strictEqual((await ask("/healthz/version" + q, env)).status, 400, q);
    });

    void it("is a 502 when an object fails otherwise", async () => {
      const got = await ask("/healthz/version?repo=3", {
        PUBLIC_ORIGIN: "https://githost.example",
        GitService: git,
        TenantDomain: uncalled,
        RepoDomain: objects(
          () => Response.json({ message: "Internal error" }, { status: 500 }),
          [],
        ),
      });
      strictEqual(got.status, 502);
    });
  });
});

// web's entry (src/entry): www to the apex, git's infix paths to git unchanged, the rest Astro's.
import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { apexLocation, isGitPath } from "../src/entry/paths.ts";
import { receive } from "../src/entry/receive.ts";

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
});

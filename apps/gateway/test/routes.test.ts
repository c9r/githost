// Top-level routing ahead of GitHub-style UI URLs (/<owner>/<repo>/…): only the acceptance
// interface's three endpoints are the admin API; every other /acceptance/… path is the acceptance
// org's repositories (git here, pages in the UI). Reserved logins can't be taken as owners.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};

describe("routing for /<owner>/<repo>", () => {
  it("keeps the acceptance interface's three endpoints admin-only", async () => {
    expect(
      (
        await SELF.fetch("http://h/acceptance/agents", {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await SELF.fetch("http://h/acceptance/repos", {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect((await SELF.fetch("http://h/acceptance/repos/x/log")).status).toBe(
      401,
    );
  });

  it("sends other /acceptance/… paths to git or the UI, not the admin API", async () => {
    expect(
      (
        await SELF.fetch("http://h/acceptance/agents", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ name: "rt-agent" }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await SELF.fetch("http://h/acceptance/repos", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ name: "rt-repo", writers: ["rt-agent"] }),
        })
      ).status,
    ).toBe(201);
    // A repository page (the UI; no WEB binding in tests): not the admin API's 401.
    const page = await SELF.fetch("http://h/acceptance/rt-repo");
    expect(page.status).not.toBe(401);
    // git at the GitHub-style URL reaches the same repository as /<name>.git.
    for (const url of [
      "http://h/acceptance/rt-repo.git/info/refs?service=git-upload-pack",
      "http://h/rt-repo.git/info/refs?service=git-upload-pack",
    ]) {
      const r = await SELF.fetch(url, {
        headers: { authorization: `Bearer test-admin` },
      });
      expect(r.status, url).toBe(200);
      expect(r.headers.get("content-type")).toBe(
        "application/x-git-upload-pack-advertisement",
      );
      await r.arrayBuffer();
    }
  });

  it("refuses reserved logins (UI pages and GitHub's top-level paths) as owners", async () => {
    for (const login of [
      "pulls",
      "seen",
      "issues",
      "user",
      "settings",
      "favicon.svg",
      "docs",
      "github-actions",
      "GitHub-Actions",
      // Every avatar_url is /avatars/<login>.
      "avatars",
    ]) {
      const r = await SELF.fetch("http://h/api/users", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ login }),
      });
      expect(r.status, login).toBe(400);
      const a = await SELF.fetch("http://h/acceptance/agents", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ name: login }),
      });
      expect(a.status, login).toBe(400);
    }
  });

  it("says why a reserved login is refused (any case keeps the caller's spelling); other bad names stay plain", async () => {
    const a = await SELF.fetch("http://h/acceptance/agents", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ name: "GitHub-Actions" }),
    });
    expect([a.status, await a.json()]).toEqual([
      400,
      { error: 'invalid name: "GitHub-Actions" is reserved' },
    ]);
    const u = await SELF.fetch("http://h/api/users", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ login: "github-actions" }),
    });
    expect([u.status, await u.json()]).toEqual([
      400,
      { error: 'invalid name: "github-actions" is reserved' },
    ]);
    const o = await SELF.fetch("http://h/api/orgs", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ login: "settings" }),
    });
    expect([o.status, await o.json()]).toEqual([
      400,
      { error: 'invalid login: "settings" is reserved' },
    ]);
    const bad = await SELF.fetch("http://h/acceptance/agents", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ name: "has space" }),
    });
    expect([bad.status, await bad.json()]).toEqual([
      400,
      { error: "invalid name" },
    ]);
  });
});

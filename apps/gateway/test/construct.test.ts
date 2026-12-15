// A made-up name writes nothing (src/construct.ts): each path an outsider can drive with a name
// of their choosing reaches the Durable Object that name would have, which answers "absent"
// and leaves its storage as it found it. Before construction was explicit, each of these made
// a DO's tables, so guessing names filled storage nobody could delete.
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin, repoStub } from "../src/env";

const ADMIN = { authorization: "Bearer test-admin" };
const forged = (login: string) => `ghp_${"A".repeat(43)}${login}`;
const basic = (name: string, secret: string) =>
  `Basic ${btoa(`${name}:${secret}`)}`;

/** The tables a DO's code made, and its key-value storage: both empty for a name nothing created. */
async function leftBehind(stub: DurableObjectStub): Promise<string[]> {
  return runInDurableObject(stub, async (_o: unknown, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' " +
          "AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' " +
          "AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map((r) => r.name);
    const keys = [...(await state.storage.list({ limit: 10 })).keys()];
    return [...tables, ...keys.map((k) => `kv:${k}`)];
  });
}

async function send(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number }> {
  const res = await SELF.fetch(`http://h${path}`, init);
  await res.arrayBuffer();
  return { status: res.status };
}

describe("a made-up name writes nothing", () => {
  it("git, REST, search and the API read nothing into being for a repository nobody made", async () => {
    const statuses = [
      await send("/gx-owner/gx-clone.git/info/refs?service=git-upload-pack"),
      await send("/gx-owner/gx-push.git/info/refs?service=git-receive-pack", {
        headers: { authorization: basic("admin", "test-admin") },
      }),
      await send("/gx-owner/gx-push.git/git-receive-pack", {
        method: "POST",
        headers: {
          authorization: basic("admin", "test-admin"),
          "content-type": "application/x-git-receive-pack-request",
        },
        body: "0000",
      }),
      await send("/api/v3/repos/gx-owner/gx-rest"),
      await send("/api/v3/repos/gx-owner/gx-rest/issues", { headers: ADMIN }),
      await send("/api/v3/search/issues?q=repo:gx-owner/gx-search+bug"),
    ];
    for (const s of statuses) expect(s.status).toBeGreaterThanOrEqual(400);
    for (const name of [
      "gx-owner/gx-clone",
      "gx-owner/gx-push",
      "gx-owner/gx-rest",
      "gx-owner/gx-search",
    ])
      expect(await leftBehind(repoStub(env, name)), name).toEqual([]);
  });

  it("a forged token, Basic credentials, a profile and a sign-in for an account nobody made", async () => {
    const statuses = [
      await send("/api/v3/user", {
        headers: { authorization: `Bearer ${forged("gx-forged")}` },
      }),
      await send("/gx-owner/gx-any.git/info/refs?service=git-upload-pack", {
        headers: { authorization: basic("gx-basic", forged("gx-basic")) },
      }),
      await send("/api/v3/users/gx-profile"),
      await send("/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "gx-signin", token: forged("gx-signin") }),
      }),
      await send("/api/v3/users/gx-profile/repos"),
    ];
    for (const s of statuses) expect(s.status).toBeGreaterThanOrEqual(400);
    for (const login of ["gx-forged", "gx-basic", "gx-profile", "gx-signin"])
      expect(await leftBehind(accountStubByLogin(env, login)), login).toEqual(
        [],
      );
    expect(await leftBehind(repoStub(env, "gx-owner/gx-any"))).toEqual([]);
  });

  it("a repository that exists is constructed, and stays so", async () => {
    const r = await send("/acceptance/repos", {
      method: "POST",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ name: "gx-real", writers: [], readers: [] }),
    });
    expect(r.status).toBeLessThan(300);
    expect(await leftBehind(repoStub(env, "acceptance/gx-real"))).toContain(
      "_migrations",
    );
  });
});

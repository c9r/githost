// The org-facts cache (program reads.md, "org facts"; repo.ts access()): a Repo DO keeps the
// owner's view of each subject for up to a minute, so a busy org's Account DO is asked at most
// once a minute per repository and subject. A refusal on cached facts is asked again, fresh, so a
// member added seconds ago isn't refused; a removal takes effect within the minute (API.md).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { OWNER_FACTS_MS, type Repo } from "../src/repo";

const ADMIN = { authorization: "Bearer test-admin" };

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = ADMIN) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function user(login: string) {
  const r = await call("POST", "/api/users", { login });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { login, auth: { authorization: `Bearer ${r.json.token}` } };
}

/** Make every cached owner view in the repository's DO older than the cache keeps them. */
const age = (full: string) =>
  runInDurableObject(repoStub(env, full), (r: Repo) => {
    for (const f of (r as unknown as { facts: Map<string, { at: number }> }).facts.values()) f.at -= OWNER_FACTS_MS + 1;
  });

describe("org facts, cached in the Repo DO", () => {
  it("asks the owner once a minute per subject; a new member isn't refused; a removal lands within the minute", async () => {
    const owner = await user("of-owner");
    const mem = await user("of-mem");
    expect((await call("POST", "/api/orgs", { login: "of-org" }, owner.auth)).status).toBe(201);
    expect((await call("POST", "/api/repos", { owner: "of-org", name: "svc", visibility: "private" }, owner.auth)).status).toBe(201);
    expect((await call("PATCH", "/api/orgs/of-org", { baseRole: "read" }, owner.auth)).status).toBe(200);
    const repo = "/api/repos/of-org%2Fsvc";

    // Not a member: refused, and the refusal's answer is now cached.
    expect((await call("GET", repo, undefined, mem.auth)).status).toBe(404);
    const stub = repoStub(env, "of-org/svc");
    expect((await stub.access("of-mem")).cached).toBe(true);

    // Added: the cached "not a member" refuses, so authorize() asks again, fresh, at once.
    expect((await call("PUT", "/api/orgs/of-org/members/of-mem", { role: "member" }, owner.auth)).status).toBe(200);
    expect((await call("GET", repo, undefined, mem.auth)).status).toBe(200);
    // And from then on the cache answers.
    const a = await stub.access("of-mem");
    expect([a.cached, a.owner?.membership?.role]).toEqual([true, "member"]);

    // Removed: the cache still lets them read for up to a minute, then not.
    expect((await call("DELETE", "/api/orgs/of-org/members/of-mem", undefined, owner.auth)).status).toBe(204);
    expect((await call("GET", repo, undefined, mem.auth)).status).toBe(200);
    await age("of-org/svc");
    expect((await call("GET", repo, undefined, mem.auth)).status).toBe(404);
  });

  it("git: a push by a member added seconds ago is allowed (the re-ask covers contents:write)", async () => {
    const owner = await user("of-gowner");
    const dev = await user("of-dev");
    await call("POST", "/api/orgs", { login: "of-gorg" }, owner.auth);
    await call("POST", "/api/repos", { owner: "of-gorg", name: "app", visibility: "private" }, owner.auth);
    await call("PATCH", "/api/orgs/of-gorg", { baseRole: "write" }, owner.auth);
    const info = () => SELF.fetch("http://h/of-gorg/app.git/info/refs?service=git-receive-pack", { headers: dev.auth });
    expect((await info()).status).toBe(404);
    expect((await call("PUT", "/api/orgs/of-gorg/members/of-dev", { role: "member" }, owner.auth)).status).toBe(200);
    expect((await info()).status).toBe(200);
  });

  it("keeps a bounded number of subjects", async () => {
    const { OWNER_FACTS_MAX } = await import("../src/repo");
    expect(OWNER_FACTS_MAX).toBe(1000);
    await call("POST", "/api/repos", { name: "of-many" });
    await runInDurableObject(repoStub(env, "acceptance/of-many"), async (r: Repo) => {
      for (let i = 0; i < OWNER_FACTS_MAX + 5; i++) await r.ownerFacts("acceptance", `nobody-${i}`);
      const facts = (r as unknown as { facts: Map<string, unknown> }).facts;
      expect(facts.size).toBe(OWNER_FACTS_MAX);
      expect(facts.has("acceptance\nnobody-0")).toBe(false);
      expect(facts.has(`acceptance\nnobody-${OWNER_FACTS_MAX + 4}`)).toBe(true);
    });
  });
});

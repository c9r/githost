// The org-facts cache (program reads.md, "org facts"; repo.ts access()): a Repo DO keeps the
// owner's view of each subject for up to a minute, so a busy org's Account DO is asked at most
// once a minute per repository and subject. A refusal on cached facts is asked again, fresh, so a
// member added seconds ago isn't refused; a removal takes effect within the minute (API.md).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { OWNER_FACTS_MS, type Repo } from "../src/repo";

const ADMIN = { authorization: "Bearer test-admin" };

async function call<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  return {
    status: res.status,
    json: (text !== "" ? JSON.parse(text) : null) as T,
  };
}

async function user(login: string) {
  const r = await call<{ token: string }>("POST", "/api/users", { login });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { login, auth: { authorization: `Bearer ${r.json.token}` } };
}

/** Invite `who` to `org` as a member and accept as them (threat review H6: people join by accepting). */
async function join(
  org: string,
  who: { login: string; auth: Record<string, string> },
  by: Record<string, string>,
) {
  expect(
    (
      await call(
        "PUT",
        `/api/orgs/${org}/members/${who.login}`,
        { role: "member" },
        by,
      )
    ).status,
  ).toBe(201);
  const ok = await call(
    "PATCH",
    `/api/v3/user/memberships/orgs/${org}`,
    { state: "active" },
    who.auth,
  );
  expect(ok.status, JSON.stringify(ok.json)).toBe(200);
}

/** Make every cached owner view in the repository's DO older than the cache keeps them. */
const age = (full: string) =>
  runInDurableObject(repoStub(env, full), (r: Repo) => {
    for (const f of r["facts"].values()) f.at -= OWNER_FACTS_MS + 1;
  });

describe("org facts, cached in the Repo DO", () => {
  it("asks the owner once a minute per subject; a new member isn't refused; a removal lands within the minute", async () => {
    const owner = await user("of-owner");
    const mem = await user("of-mem");
    expect(
      (await call("POST", "/api/orgs", { login: "of-org" }, owner.auth)).status,
    ).toBe(201);
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "of-org", name: "svc", visibility: "private" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          "PATCH",
          "/api/orgs/of-org",
          { baseRole: "read" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    // A read that decides from the cache (the repository's own GET asks fresh: Want.fresh).
    const repo = "/api/v3/repos/of-org/svc/issues";

    // Not a member: refused, and the refusal's answer is now cached.
    expect((await call("GET", repo, undefined, mem.auth)).status).toBe(404);
    const stub = repoStub(env, "of-org/svc");
    expect((await stub.access("of-mem")).cached).toBe(true);

    // Added (invited, and accepted): the cached "not a member" refuses, so authorize() asks again, fresh, at once.
    await join("of-org", mem, owner.auth);
    expect((await call("GET", repo, undefined, mem.auth)).status).toBe(200);
    // And from then on the cache answers.
    const a = await stub.access("of-mem");
    expect([a.cached, a.owner?.membership?.role]).toEqual([true, "member"]);

    // Removed: the cache still lets them read for up to a minute, then not.
    expect(
      (
        await call(
          "DELETE",
          "/api/orgs/of-org/members/of-mem",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    expect((await call("GET", repo, undefined, mem.auth)).status).toBe(200);
    await age("of-org/svc");
    expect((await call("GET", repo, undefined, mem.auth)).status).toBe(404);
  });

  it("git: a push by a member added seconds ago is allowed (the re-ask covers contents:write)", async () => {
    const owner = await user("of-gowner");
    const dev = await user("of-dev");
    await call("POST", "/api/orgs", { login: "of-gorg" }, owner.auth);
    await call(
      "POST",
      "/api/repos",
      { owner: "of-gorg", name: "app", visibility: "private" },
      owner.auth,
    );
    await call("PATCH", "/api/orgs/of-gorg", { baseRole: "write" }, owner.auth);
    const info = () =>
      SELF.fetch(
        "http://h/of-gorg/app.git/info/refs?service=git-receive-pack",
        { headers: dev.auth },
      );
    expect((await info()).status).toBe(404);
    await join("of-gorg", dev, owner.auth);
    expect((await info()).status).toBe(200);
  });

  it("/api writes: a role given within the minute isn't refused by the handler's later check", async () => {
    const owner = await user("of-wowner");
    const ops = await user("of-ops");
    await call("POST", "/api/orgs", { login: "of-worg" }, owner.auth);
    await call(
      "POST",
      "/api/repos",
      { owner: "of-worg", name: "cfg", visibility: "private" },
      owner.auth,
    );
    await call("PATCH", "/api/orgs/of-worg", { baseRole: "read" }, owner.auth);
    await join("of-worg", ops, owner.auth);
    // Cached as a member (read): the repository answers from it.
    expect(
      (await call("GET", "/api/repos/of-worg%2Fcfg", undefined, ops.auth))
        .status,
    ).toBe(200);
    expect(
      (
        await call(
          "PUT",
          "/api/repos/of-worg%2Fcfg/protected",
          { patterns: ["main"] },
          ops.auth,
        )
      ).status,
    ).toBe(403);
    // Made an owner (admin on every repository): the very next write works.
    expect(
      (
        await call(
          "PUT",
          "/api/orgs/of-worg/members/of-ops",
          { role: "owner" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    const w = await call(
      "PUT",
      "/api/repos/of-worg%2Fcfg/protected",
      { patterns: ["main"] },
      ops.auth,
    );
    expect(w.status, JSON.stringify(w.json)).toBe(200);
  });

  it("search (subjectHere): a member added seconds ago can search the org's repository", async () => {
    const owner = await user("of-sowner");
    const reader = await user("of-sreader");
    await call("POST", "/api/orgs", { login: "of-sorg" }, owner.auth);
    await call(
      "POST",
      "/api/repos",
      { owner: "of-sorg", name: "notes", visibility: "private" },
      owner.auth,
    );
    await call("PATCH", "/api/orgs/of-sorg", { baseRole: "read" }, owner.auth);
    expect(
      (
        await call(
          "POST",
          "/api/v3/repos/of-sorg/notes/issues",
          { title: "Wombat burrow" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    const search = () =>
      call<{ total_count: number } | null>(
        "GET",
        "/api/v3/search/issues?q=wombat+repo:of-sorg/notes",
        undefined,
        reader.auth,
      );
    expect((await search()).status).toBe(422);
    await join("of-sorg", reader, owner.auth);
    const r = await search();
    expect([r.status, r.json?.total_count]).toEqual([200, 1]);
  });

  it("the repository's own GET reports the caller's role as it is now (a raised base role, at once)", async () => {
    const owner = await user("of-rowner");
    const mem = await user("of-rmem");
    await call("POST", "/api/orgs", { login: "of-rorg" }, owner.auth);
    await call(
      "POST",
      "/api/repos",
      { owner: "of-rorg", name: "lib", visibility: "private" },
      owner.auth,
    );
    await call("PATCH", "/api/orgs/of-rorg", { baseRole: "read" }, owner.auth);
    await join("of-rorg", mem, owner.auth);
    const legacy = () =>
      call<{ permission: string }>(
        "GET",
        "/api/repos/of-rorg%2Flib",
        undefined,
        mem.auth,
      );
    const v3 = () =>
      call<{ permissions: { push: boolean } }>(
        "GET",
        "/api/v3/repos/of-rorg/lib",
        undefined,
        mem.auth,
      );
    expect((await legacy()).json.permission).toBe("read");
    expect((await v3()).json.permissions.push).toBe(false);
    // Cached as read by now; the base role goes to write: both GETs say so at once.
    expect((await repoStub(env, "of-rorg/lib").access("of-rmem")).cached).toBe(
      true,
    );
    expect(
      (
        await call(
          "PATCH",
          "/api/orgs/of-rorg",
          { baseRole: "write" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect((await legacy()).json.permission).toBe("write");
    expect((await v3()).json.permissions.push).toBe(true);
  });

  it("concurrent misses share one call to the owner", async () => {
    await call("POST", "/api/repos", { name: "of-hot" });
    await runInDurableObject(
      repoStub(env, "acceptance/of-hot"),
      async (r: Repo) => {
        let calls = 0;
        const real = r["env"].ACCOUNT;
        r["env"] = {
          ...r["env"],
          ACCOUNT: {
            idFromName: (n: string) => real.idFromName(n),
            get: (id: DurableObjectId) => {
              const stub = real.get(id);
              return {
                ownerView: (login: string | null) => (
                  calls++,
                  stub.ownerView(login)
                ),
              };
            },
          },
        } as typeof env;
        const views = await Promise.all(
          Array.from({ length: 10 }, () =>
            r.ownerFacts("acceptance", "someone"),
          ),
        );
        expect(calls).toBe(1);
        expect(views.every((v) => v.cached === false)).toBe(true);
        expect((await r.ownerFacts("acceptance", "someone")).cached).toBe(true);
        expect(calls).toBe(1);
        // Expired: a second burst, again one call.
        for (const f of r["facts"].values()) f.at -= OWNER_FACTS_MS + 1;
        await Promise.all(
          Array.from({ length: 10 }, () =>
            r.ownerFacts("acceptance", "someone"),
          ),
        );
        expect(calls).toBe(2);
        r["env"] = { ...r["env"], ACCOUNT: real };
      },
    );
  });

  // Real work at scale (keeps subjects past the cap, one DO call each): about 3 s alone, so the gate's
  // parallel load can pass the 5 s default; its own timeout instead
  // (program projects/platform/issues/ci-test-times-out-under-load.md).
  it("keeps a bounded number of subjects", async () => {
    const { OWNER_FACTS_MAX } = await import("../src/repo");
    expect(OWNER_FACTS_MAX).toBe(1000);
    await call("POST", "/api/repos", { name: "of-many" });
    await runInDurableObject(
      repoStub(env, "acceptance/of-many"),
      async (r: Repo) => {
        for (let i = 0; i < OWNER_FACTS_MAX + 5; i++)
          await r.ownerFacts("acceptance", `nobody-${i}`);
        const facts = r["facts"];
        expect(facts.size).toBe(OWNER_FACTS_MAX);
        expect(facts.has("acceptance\nnobody-0")).toBe(false);
        expect(facts.has(`acceptance\nnobody-${OWNER_FACTS_MAX + 4}`)).toBe(
          true,
        );
      },
    );
  }, 30_000);
});

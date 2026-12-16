// The engine's question about a saved key at api (src/runner/key-ops.ts): passed on whole to the keys
// object its id names, on the engine's own claim, and refused before any call for anyone else. What the
// object answers is repo's (apps/repo/test/keys-domain.test.ts).
import { describe, expect, it } from "vitest";
import {
  fakeWorld,
  jobKeySeal,
  keyUseSeal,
  mirrorKeySeal,
  reportSeal,
} from "./fakes.ts";
import { call } from "./http.ts";

const PATH = "/api/runner/keys/use";
const USE = {
  key: "r501.7",
  host: "api.example.com",
  method: "PUT",
  path: "/sites/maps",
  headers: [{ header: "authorization", how: "bearer" }],
};
const ASKED = { uses: [USE, { ...USE, key: "r501.8" }] };

describe("the engine's question about a key", () => {
  it("goes to the key's repository's object, once, on the engine's claim", async () => {
    const no = {
      may: false,
      message: "SITE_TOKEN goes only to a.example.com",
    };
    const answer = { answers: [no, no] };
    const w = fakeWorld({ keys: () => ({ status: 200, body: answer }) });
    const seal = await keyUseSeal(77);
    const r = await call(w, "POST", PATH, {
      auth: "Bearer " + seal,
      body: ASKED,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(answer);
    expect(
      w.sent.map((s) => [
        s.to,
        s.name,
        s.method,
        s.path,
        s.authorization,
        s.body,
      ]),
    ).toEqual([["keys", "r501", "POST", "/use", "Bearer " + seal, ASKED]]);
  });

  it("is refused before any call for anyone but the engine, and for a key that isn't a repository's", async () => {
    const w = fakeWorld({
      keys: () => ({ status: 200, body: { answers: [] } }),
    });
    const status = async (
      auth: string | undefined,
      body: unknown = ASKED,
      method = "POST",
    ) =>
      (
        await call(w, method, PATH, {
          ...(auth === undefined ? {} : { auth }),
          ...(method === "GET" ? {} : { body }),
        })
      ).status;
    const engine = "Bearer " + (await keyUseSeal(77));
    expect(await status(undefined)).toBe(401);
    expect(await status("Bearer " + (await reportSeal(501, 7)))).toBe(403);
    expect(
      await status("Bearer " + (await keyUseSeal(77, { iss: "repo" }))),
    ).toBe(403);
    expect(
      await status("Bearer " + (await keyUseSeal(77, { purpose: "packs" }))),
    ).toBe(403);
    for (const key of ["a5.1", "r501", "r501.7/../x", 7, undefined])
      expect(await status(engine, { uses: [{ ...USE, key }] })).toBe(400);
    for (const body of [
      USE,
      { uses: [] },
      { uses: USE },
      { uses: [USE, { ...USE, key: "r502.7" }] },
    ])
      expect(await status(engine, body)).toBe(400);
    expect(
      await status(engine, {
        uses: [{ ...USE, path: "/" + "x".repeat(300_000) }],
      }),
    ).toBe(413);
    expect(await status(engine, undefined, "GET")).toBe(405);
    expect(w.sent).toEqual([]);
  });
});

describe("a CI job's question about a key", () => {
  it("goes to the key's repository's object whole, job and all, on the engine's job claim", async () => {
    const answer = { answers: [{ may: false, message: "no" }] };
    const w = fakeWorld({ keys: () => ({ status: 200, body: answer }) });
    const seal = await jobKeySeal();
    const body = { job: 12, uses: [USE] };
    const r = await call(w, "POST", PATH, { auth: "Bearer " + seal, body });
    expect(r.body).toEqual(answer);
    expect(
      w.sent.map((s) => [s.name, s.path, s.authorization, s.body]),
    ).toEqual([["r501", "/use", "Bearer " + seal, body]]);
  });

  it("goes to the key's repository's object whole on the engine's mirror claim, which lists nothing", async () => {
    const answer = { answers: [{ may: false, message: "no" }] };
    const w = fakeWorld({ keys: () => ({ status: 200, body: answer }) });
    const seal = await mirrorKeySeal();
    const body = { mirror: true, uses: [USE] };
    const r = await call(w, "POST", PATH, { auth: "Bearer " + seal, body });
    expect(r.body).toEqual(answer);
    expect(
      w.sent.map((s) => [s.name, s.path, s.authorization, s.body]),
    ).toEqual([["r501", "/use", "Bearer " + seal, body]]);
    const listed = await call(w, "GET", "/api/runner/keys?repo=501", {
      auth: "Bearer " + seal,
    });
    expect(listed.status).toBe(403);
    expect(w.sent).toHaveLength(1);
  });

  it("can't list an agent's keys", async () => {
    const w = fakeWorld({});
    const auth = "Bearer " + (await jobKeySeal());
    expect(
      (await call(w, "GET", "/api/runner/keys?repo=501", { auth })).status,
    ).toBe(403);
    expect(w.sent).toEqual([]);
  });
});

describe("the keys an agent may use, as its container starts", () => {
  const LIST = "/api/runner/keys?repo=501";

  it("come from that repository's object, once, on the engine's claim", async () => {
    const answer = {
      keys: [
        {
          key: "r501.7",
          name: "SITE_TOKEN",
          shape: { prefix: "", length: 40 },
          hosts: ["api.example.com"],
        },
      ],
      more: false,
    };
    const w = fakeWorld({ keys: () => ({ status: 200, body: answer }) });
    const auth = "Bearer " + (await keyUseSeal(77));
    const r = await call(w, "GET", LIST, { auth });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(answer);
    expect(
      w.sent.map((s) => [s.to, s.name, s.method, s.path, s.authorization]),
    ).toEqual([["keys", "r501", "GET", "/held", auth]]);
  });

  it("are refused before any call for anyone but the engine, and with no repository", async () => {
    const w = fakeWorld({ keys: () => ({ status: 200, body: {} }) });
    const auth = "Bearer " + (await keyUseSeal(77));
    expect((await call(w, "GET", LIST, {})).status).toBe(401);
    for (const other of [
      await keyUseSeal(77, { iss: "repo" }),
      await keyUseSeal(77, { purpose: "packs" }),
    ])
      expect(
        (await call(w, "GET", LIST, { auth: "Bearer " + other })).status,
      ).toBe(403);
    for (const repo of ["?repo=", "?repo=0", "?repo=501/x", "?repo=9e99"])
      expect(
        (await call(w, "GET", "/api/runner/keys" + repo, { auth })).status,
      ).toBe(400);
    expect((await call(w, "POST", LIST, { auth, body: {} })).status).toBe(405);
    expect(w.sent).toEqual([]);
  });
});

describe("the keys an agent may use, as its session starts", () => {
  /** An agent's id: past the people's. */
  const AGENT = 2 ** 40 + 5;
  const held = (repoId: number, n: number, more = false) => ({
    keys: Array.from({ length: n }, (_, i) => ({
      key: "r" + String(repoId) + "." + String(i + 1),
      name: "KEY_" + String(i),
      shape: { prefix: "", length: 40 },
      hosts: ["api.example.com"],
    })),
    more,
  });

  it("come from each repository its home says gave it one, on the engine's claim, a fixed number of calls", async () => {
    const repoIds = Array.from({ length: 10 }, (_, i) => 600 + i);
    const w = fakeWorld({
      tenant: (s) =>
        s.path === "/reach/agent-keys/" + String(AGENT)
          ? { status: 200, body: { repoIds, more: false, below: false } }
          : undefined,
      keys: (s) => ({ status: 200, body: held(Number(s.name.slice(1)), 5) }),
    });
    const auth = "Bearer " + (await keyUseSeal(AGENT));
    const r = await call(w, "GET", "/api/runner/keys", { auth });
    expect(r.status).toBe(200);
    const body = r.body as { keys: { key: string }[]; more: boolean };
    // Eight repositories asked, five keys each, cut to 32; and more past both.
    expect(body.keys.length).toBe(32);
    expect(body.keys[0]?.key).toBe("r600.1");
    expect(body.more).toBe(true);
    expect(w.sent.map((s) => s.to)).toEqual([
      "directory",
      "tenant",
      ...Array.from({ length: 8 }, () => "keys"),
    ]);
    const asked = w.sent.filter((s) => s.to === "keys");
    expect(asked.map((s) => [s.name, s.path, s.authorization])).toEqual(
      repoIds.slice(0, 8).map((id) => ["r" + String(id), "/held", auth]),
    );
    expect(w.sent.find((s) => s.to === "tenant")?.name).toBe("t501");
  });

  it("are all of them, with nothing more, when they fit", async () => {
    const w = fakeWorld({
      tenant: (s) =>
        s.path === "/reach/agent-keys/" + String(AGENT)
          ? {
              status: 200,
              body: { repoIds: [600, 601], more: false, below: false },
            }
          : undefined,
      keys: (s) => ({ status: 200, body: held(Number(s.name.slice(1)), 2) }),
    });
    const auth = "Bearer " + (await keyUseSeal(AGENT));
    const r = await call(w, "GET", "/api/runner/keys", { auth });
    expect(r.body).toMatchObject({ more: false });
    expect((r.body as { keys: unknown[] }).keys.length).toBe(4);
  });

  it("are none, with no call past the directory, for an account that isn't an agent", async () => {
    const w = fakeWorld({});
    const auth = "Bearer " + (await keyUseSeal(77));
    const r = await call(w, "GET", "/api/runner/keys", { auth });
    expect(r.body).toEqual({ keys: [], more: false });
    expect(w.sent).toEqual([]);
  });
});

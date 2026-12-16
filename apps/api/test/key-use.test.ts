// The engine's question about a saved key at api (src/runner/key-ops.ts): passed on whole to the keys
// object its id names, on the engine's own claim, and refused before any call for anyone else. What the
// object answers is repo's (apps/repo/test/keys-domain.test.ts).
import { describe, expect, it } from "vitest";
import { dispatchSeal, fakeWorld, keyUseSeal } from "./fakes.ts";
import { call } from "./http.ts";

const PATH = "/api/runner/keys/use";
const ASKED = {
  key: "r501.7",
  host: "api.example.com",
  method: "PUT",
  path: "/sites/maps",
  headers: [{ header: "authorization", how: "bearer" }],
};

describe("the engine's question about a key", () => {
  it("goes to the key's repository's object, once, on the engine's claim", async () => {
    const answer = {
      may: false,
      message: "SITE_TOKEN goes only to a.example.com",
    };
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
    const w = fakeWorld({ keys: () => ({ status: 200, body: { may: true } }) });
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
    expect(await status("Bearer " + (await dispatchSeal(501, "d-1")))).toBe(
      403,
    );
    expect(
      await status("Bearer " + (await keyUseSeal(77, { iss: "repo" }))),
    ).toBe(403);
    expect(
      await status("Bearer " + (await keyUseSeal(77, { purpose: "packs" }))),
    ).toBe(403);
    for (const key of ["a5.1", "r501", "r501.7/../x", 7, undefined])
      expect(await status(engine, { ...ASKED, key })).toBe(400);
    expect(
      await status(engine, { ...ASKED, path: "/" + "x".repeat(70_000) }),
    ).toBe(413);
    expect(await status(engine, undefined, "GET")).toBe(405);
    expect(w.sent).toEqual([]);
  });
});

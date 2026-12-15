// A repository's export through api (src/rest/export-ops.ts): both name forms (owner%2Fname as
// backup.ts sends it, and the owner form), S(api, export) on the caller's seal on the one
// RepoService call, an object's bytes passed through, and 401 before any call.
import { describe, expect, it } from "vitest";
import { claimAt, fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const ID = "00000000-0000-4000-8000-000000000002";

describe("export", () => {
  it("starts, reads a manifest, a page, objects and an object, and ends, on S(api, export), in both name forms", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const base of [
      "/api/repos/acme%2Fpin/export",
      "/api/repos/acme/pin/export",
    ]) {
      expect(await call(w, "POST", base, { auth })).toMatchObject({
        status: 201,
        body: { id: ID, format: 2 },
      });
      expect((await call(w, "GET", `${base}/${ID}`, { auth })).status).toBe(
        200,
      );
      expect(
        (await call(w, "GET", `${base}/${ID}/tables/refs?after=5`, { auth }))
          .body,
      ).toEqual({ columns: ["name"], rows: [["main"]], next: null });
      expect(
        (
          await call(w, "GET", `${base}/${ID}/objects?prefix=1&cursor=c`, {
            auth,
          })
        ).body,
      ).toEqual({ objects: [], cursor: null });
      const object = await call(
        w,
        "GET",
        `${base}/${ID}/object?path=${encodeURIComponent("packs/{key}/1.pack")}`,
        { auth },
      );
      expect(object.status).toBe(200);
      expect(object.body).toBe("PACK");
      expect((await call(w, "DELETE", `${base}/${ID}`, { auth })).status).toBe(
        204,
      );
    }
    const sent = w.sent.filter((s) => s.to === "repo-service");
    expect(sent.map((s) => s.method + " " + s.path)).toEqual(
      [1, 2].flatMap(() => [
        "POST /export/acme/pin",
        `GET /export/acme/pin/${ID}`,
        `GET /export/acme/pin/${ID}/tables/refs?after=5`,
        `GET /export/acme/pin/${ID}/objects?prefix=1&cursor=c`,
        `GET /export/acme/pin/${ID}/object?path=packs%2F%7Bkey%7D%2F1.pack`,
        `DELETE /export/acme/pin/${ID}`,
      ]),
    );
    for (const s of sent)
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "export",
        acting: "on",
      });
  });

  it("answers 401 to a stranger and 405 to a method a route doesn't take, before any call", async () => {
    const w = fakeWorld();
    expect((await call(w, "POST", "/api/repos/acme%2Fpin/export")).status).toBe(
      401,
    );
    const auth = "Bearer " + w.accounts.person.token;
    expect(
      (await call(w, "GET", "/api/repos/acme%2Fpin/export", { auth })).status,
    ).toBe(405);
    expect(
      (await call(w, "PUT", `/api/repos/acme%2Fpin/export/${ID}`, { auth }))
        .status,
    ).toBe(405);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
  });

  it("takes a site administrator's export and restore on S(api, admin) acting for them, and anyone else's on their own seal", async () => {
    const w = fakeWorld();
    const admin = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "POST", "/api/repos/acme%2Fpin/export", { auth: admin }))
        .status,
    ).toBe(201);
    await call(w, "POST", "/api/repos/acme%2Fpin/restore", {
      auth: admin,
      body: { manifest: {} },
    });
    const sent = w.sent.filter((s) => s.to === "repo-service");
    expect(sent.map((s) => s.method + " " + s.path)).toEqual([
      "POST /export/acme/pin",
      "POST /restore/acme/pin",
    ]);
    for (const s of sent)
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "admin",
        acting: "for",
      });
    // auth was asked, for her, before each.
    expect(w.sent.filter((s) => s.path === "/service/site-admin")).toHaveLength(
      2,
    );
    // A person auth says isn't one goes on their seal, and the Repo asks for the repository's admins.
    const p = fakeWorld();
    await call(p, "POST", "/api/repos/acme%2Fpin/export", {
      auth: "Bearer " + p.accounts.person.token,
    });
    const theirs = p.sent.filter((s) => s.to === "repo-service");
    expect(theirs).toHaveLength(1);
    const [only] = theirs;
    if (only === undefined) throw new Error("no export call");
    expect(await claimAt(only, "repo")).toEqual({
      iss: "api",
      purpose: "export",
      acting: "on",
    });
  });
});

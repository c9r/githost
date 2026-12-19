// The instance's scheduled backup (src/admin/instance-export.ts): the engine's claim, with no
// credential behind it, reads what a backup reads as the instance's first site administrator, mona
// (101), whom auth confirms; anything else it asks is 403 before any route; another issuer's,
// purpose's or acting's claim is refused; with no administrator, it says so.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import {
  claimAt,
  fakeWorld,
  instanceExportSeal,
  openAt,
  type FakeWorld,
  type Sent,
} from "./fakes.ts";
import { call } from "./http.ts";

const ID = "00000000-0000-4000-8000-000000000002";

/** The route's declared bound. */
function bound(method: string, path: string): number {
  const r = API_ROUTES.find((x) => x.method === method && x.path === path);
  if (r === undefined) throw new Error("no route " + method + " " + path);
  return r.subrequests;
}

/** Whom a service claim a fake received acts for: an id, or the kind it is instead. */
async function actingAt(
  s: Sent,
  self: "auth" | "repo",
): Promise<number | string> {
  const opened = await openAt(s.authorization, self);
  if (opened?.claims.kind !== "service") throw new Error("not a service claim");
  const { acting } = opened.claims;
  return acting.kind === "for" ? acting.id : acting.kind;
}

/** Every call to auth, a Repo, RepoService or a Tenant: what a refusal must not have made. */
const calls = (w: FakeWorld): Sent[] =>
  w.sent.filter((s) => s.to !== "directory");

describe("the scheduled backup's reads", () => {
  it("reads every list and account a backup reads, as the first site administrator, auth confirming her, within each bound", async () => {
    const reads = [
      ["/api/admin/export/accounts?limit=500", "/api/admin/export/accounts"],
      ["/api/admin/repos?limit=500", "/api/admin/repos"],
      ["/api/admin/signin", "/api/admin/signin"],
      ["/api/admin/accounts/mona", "/api/admin/accounts/:name"],
      ["/api/admin/accounts/mona%2Fscout", "/api/admin/accounts/:name"],
      [
        "/api/v3/admin/accounts/mona/plan",
        "/api/v3/admin/accounts/:login/plan",
      ],
      [
        "/api/orgs/acceptance/members?limit=100&after=",
        "/api/orgs/:org/members",
      ],
      ["/api/orgs/acceptance/teams?limit=100&after=", "/api/orgs/:org/teams"],
      [
        "/api/orgs/acceptance/teams/core/members?limit=100&after=",
        "/api/orgs/:org/teams/:slug/members",
      ],
    ] as const;
    for (const [path, route] of reads) {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + (await instanceExportSeal()),
      });
      expect([path, r.status]).toEqual([path, 200]);
      expect(w.subrequests()).toBeLessThanOrEqual(bound("GET", route));
      // No credential to verify; one bucket for the instance's backup; auth asked once, for her.
      expect(
        w.sent.filter((s) => s.path === "/service/credentials/verify"),
      ).toEqual([]);
      expect(w.credentials.keys).toEqual(["cred:instance-export"]);
      const asked = w.sent.filter((s) => s.path === "/service/site-admin");
      expect(asked).toHaveLength(1);
      // Every call after it acts for her: auth's, her Account reads', the Tenant's.
      for (const s of calls(w))
        expect([
          path,
          s.to,
          s.path,
          await actingAt(s, s.to === "tenant" ? "repo" : "auth"),
        ]).toEqual([path, s.to, s.path, 101]);
    }
  });

  it("reads an account whole, as her own seal would: the Account on S(api, admin), an agent's tree on S(api, tree)", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/accounts/mona%2Fscout", {
      auth: "Bearer " + (await instanceExportSeal()),
    });
    expect(r.body).toMatchObject({
      login: "mona/scout",
      owner: "mona",
      creator: "mona",
      grant: { repositories: ["acceptance/pin"] },
    });
    const account = w.sent.filter((s) => s.to === "account");
    expect(account.map((s) => s.method + " " + s.path).sort()).toEqual([
      "GET /",
      "GET /grant",
      "GET /rate",
      "GET /tree",
    ]);
    for (const s of account)
      expect(await claimAt(s, "auth")).toEqual({
        iss: "api",
        purpose: s.path === "/tree" ? "tree" : "instance-export",
        acting: "for",
      });
  });

  it("exports a repository on S(api, admin) acting for her, and says who has access", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + (await instanceExportSeal());
    const base = "/api/repos/acme%2Fpin/export";
    expect((await call(w, "POST", base, { auth })).status).toBe(201);
    for (const path of [
      `${base}/${ID}`,
      `${base}/${ID}/tables/refs?after=5`,
      `${base}/${ID}/objects?prefix=1&cursor=c`,
      `${base}/${ID}/object?path=${encodeURIComponent("packs/{key}/1.pack")}`,
    ])
      expect([path, (await call(w, "GET", path, { auth })).status]).toEqual([
        path,
        200,
      ]);
    expect((await call(w, "DELETE", `${base}/${ID}`, { auth })).status).toBe(
      204,
    );
    const at = `/api/repos/acceptance%2Fpin/export/${ID}`;
    for (const what of ["collaborators", "teams", "shut-out"])
      expect((await call(w, "GET", `${at}/${what}`, { auth })).status).toBe(
        200,
      );
    const sent = w.sent.filter(
      (s) => s.to === "repo-service" || s.to === "tenant",
    );
    expect(sent).toHaveLength(9);
    for (const s of sent) {
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "admin",
        acting: "for",
      });
      expect(await actingAt(s, "repo")).toBe(101);
    }
    // Her standing was never asked of a repository or a Tenant: auth's word, once a request.
    expect(w.sent.filter((s) => s.path === "/service/site-admin")).toHaveLength(
      9,
    );
  });

  it("reads a repository's saved keys, as backup.ts's exportKeys does: keys, then users and used a page at a time", async () => {
    const auth = "Bearer " + (await instanceExportSeal());
    const at = `/api/repos/acme%2Fpin/export/${ID}/keys`;
    for (const path of [
      `${at}/keys`,
      `${at}/users?after=`,
      `${at}/used?after=k1`,
      `${at}/secrets?after=DEPLOY_TOKEN`,
    ]) {
      const r = await call(fakeWorld(), "GET", path, { auth });
      // Past the reader: whatever the route answers, it isn't refused as outside a backup's reads.
      expect([
        path,
        r.status === 403 ? JSON.stringify(r.body) : "past",
      ]).toEqual([path, "past"]);
    }
    for (const path of [`${at}/other`, `${at}/keys/x`, `${at}`]) {
      const w = fakeWorld();
      expect([path, (await call(w, "GET", path, { auth })).status]).toEqual([
        path,
        403,
      ]);
      expect([path, calls(w)]).toEqual([path, []]);
    }
  });

  it("reads the version the instance runs, as backupAll does first", async () => {
    const r = await call(fakeWorld(), "GET", "/api/instance", {
      auth: "Bearer " + (await instanceExportSeal()),
    });
    expect(r.status).toBe(200);
  });

  it("refuses anything a backup doesn't read 403, before any call", async () => {
    const asks = [
      ["POST", "/api/repos/acme%2Fpin/restore"],
      ["POST", `/api/repos/acme%2Fpin/restore/${ID}/commit`],
      ["POST", "/api/repos/acme%2Fpin/restore/publish"],
      ["PUT", "/api/admin/accounts/mona%2Fscout/grant"],
      ["PUT", "/api/v3/admin/accounts/mona/plan"],
      ["GET", "/api/v3/user"],
      ["GET", "/api/instance/x"],
      ["GET", "/api/admin/backup"],
      ["POST", "/api/admin/backup"],
      ["POST", "/api/instance"],
      ["GET", "/api/v3/admin/accounts/mona/caps"],
      ["POST", "/api/admin/repos"],
      ["GET", "/api/v3/users/mona/projectsV2/1/items"],
      ["POST", "/api/admin/projects/restore"],
      ["POST", `/api/admin/projects/7/restore/${ID}/commit`],
      ["GET", "/api/admin/projects/7%2F8/export/x"],
      ["PUT", "/api/admin/signin"],
      ["POST", "/api/orgs/acceptance/teams"],
      ["GET", "/api/repos?limit=500"],
      // The owner form, whose second segment is another route's `:repo`; a `..` for an id.
      ["GET", `/api/repos/acme/pin/export/${ID}`],
      ["GET", "/api/repos/acme%2Fpin/export/../keys"],
      ["GET", "/api/repos/acme%2Fpin/export/%2E%2E/keys"],
      ["HEAD", "/api/admin/repos"],
      ["GET", "/api/admin/repos/acme%2Fpin/check"],
      ["GET", "/acceptance/repos/pin/log"],
    ] as const;
    for (const [method, path] of asks) {
      const w = fakeWorld();
      const r = await call(w, method, path, {
        auth: "Bearer " + (await instanceExportSeal()),
      });
      expect([method, path, r.status]).toEqual([method, path, 403]);
      expect([method, path, calls(w)]).toEqual([method, path, []]);
      expect(w.credentials.keys).toEqual([]);
    }
  });

  it("refuses another issuer's claim for this purpose 403, the engine's for another 401, one acting for someone 403, an expired one 401", async () => {
    const path = "/api/admin/export/accounts";
    for (const [seal, status] of [
      [await instanceExportSeal({ iss: "web" }), 403],
      [await instanceExportSeal({ iss: "repo" }), 403],
      [await instanceExportSeal({ purpose: "instance-import" }), 401],
      [await instanceExportSeal({ purpose: "key", forId: 101 }), 401],
      [await instanceExportSeal({ forId: 101 }), 403],
      [await instanceExportSeal({ exp: Date.now() - 60_000 }), 401],
    ] as const) {
      const w = fakeWorld();
      const r = await call(w, "GET", path, { auth: "Bearer " + seal });
      expect(r.status).toBe(status);
      // The engine's for another purpose isn't this door's: it goes where any bearer goes, to
      // auth's verify, which refuses it. Nothing is asked for an administrator.
      expect(
        calls(w).filter((s) => s.path !== "/service/credentials/verify"),
      ).toEqual([]);
    }
  });

  it("says so when the instance has no site administrator (409), or auth doesn't confirm the directory's (503)", async () => {
    const none = fakeWorld({ siteAdmins: [] });
    const r = await call(none, "GET", "/api/admin/export/accounts", {
      auth: "Bearer " + (await instanceExportSeal()),
    });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain("no site administrator");
    expect(calls(none)).toEqual([]);
    // acceptance-agents (2) is flagged in the directory, but auth's row says otherwise.
    const stale = fakeWorld({ siteAdmins: [2] });
    const s = await call(stale, "GET", "/api/admin/export/accounts", {
      auth: "Bearer " + (await instanceExportSeal()),
    });
    expect(s.status).toBe(503);
    expect(s.headers.get("retry-after")).not.toBeNull();
    expect(
      stale.sent.filter((x) => x.to === "auth").map((x) => x.path),
    ).toEqual(["/service/site-admin"]);
  });
});

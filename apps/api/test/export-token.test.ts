// A backup job's token (program#375): which principals api reads as one. Whether its person is an
// administrator now is auth's answer, asked by exportReader; here, only the seal's shape.
import type { Principal } from "@githost/lib/claims";
import { describe, expect, it } from "vitest";
import { exportTokenHolder } from "../src/admin/export-token.ts";
import { claimAt, fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const BACKUP: Principal = {
  kind: "user",
  id: 7,
  login: "root",
  owner: null,
  chain: [],
  grantVersion: null,
  token: {
    id: "t-backup",
    scopes: { instance_export: "read" },
    repos: [],
    refs: null,
    paths: null,
    expiresAt: Date.now() + 3600_000,
    agentsOrg: null,
  },
  credential: {
    kind: "token",
    id: "t-backup",
    expiresAt: Date.now() + 3600_000,
    madeSignedIn: true,
  },
  session: null,
};

describe("exportTokenHolder", () => {
  it("names the administrator who made a backup's token", () => {
    expect(exportTokenHolder(BACKUP)).toBe(7);
  });

  it("reads nothing else as one", () => {
    const token = BACKUP.token;
    if (token === null) throw new Error("no token");
    const others: readonly Principal[] = [
      { ...BACKUP, token: null },
      { ...BACKUP, kind: "agent", owner: 1 },
      { ...BACKUP, token: { ...token, scopes: { contents: "read" } } },
      { ...BACKUP, token: { ...token, expiresAt: null } },
      {
        ...BACKUP,
        credential: { kind: "token", id: "t-backup", expiresAt: null },
      },
      { ...BACKUP, credential: { kind: "signed-in" } },
      {
        ...BACKUP,
        credential: {
          kind: "token",
          id: "t-other",
          expiresAt: null,
          madeSignedIn: true,
        },
      },
    ];
    for (const p of others) expect(exportTokenHolder(p)).toBeUndefined();
  });
});

describe("a backup's token on api", () => {
  const ID = "00000000-0000-4000-8000-000000000002";
  /** A Project's object, answering its export's routes. */
  const project = (s: Sent): Answer | undefined => {
    if (s.method === "POST" && s.path === "/export")
      return { status: 201, body: { id: ID, tables: [] } };
    if (s.method === "DELETE" && s.path === `/export/${ID}`)
      return { status: 204, body: undefined };
    if (s.method === "GET" && s.path === `/export/${ID}`)
      return { status: 200, body: { id: ID, tables: [] } };
    if (s.method === "GET" && s.path.startsWith(`/export/${ID}/tables/fields`))
      return { status: 200, body: { columns: [], rows: [], next: null } };
    return undefined;
  };

  it("reads what a backup reads, as the administrator who made it, auth confirming her", async () => {
    for (const path of [
      "/api/admin/export/accounts?limit=500",
      "/api/admin/repos?limit=500",
      "/api/admin/accounts/mona",
      "/api/orgs/acceptance/members?limit=100&after=",
    ]) {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.backup.token,
      });
      expect([path, r.status]).toEqual([path, 200]);
      expect(
        w.sent.filter((s) => s.path === "/service/site-admin"),
      ).toHaveLength(1);
    }
  });

  it("reads an account on S(api, instance-export), as the scheduled backup does", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/accounts/mona", {
      auth: "Bearer " + w.accounts.backup.token,
    });
    expect(r.status).toBe(200);
    const account = w.sent.filter((s) => s.to === "account");
    expect(account.length).toBeGreaterThan(0);
    for (const s of account)
      expect(await claimAt(s, "auth")).toEqual({
        iss: "api",
        purpose: "instance-export",
        acting: "for",
      });
  });

  it("starts, reads and ends a repository's export, acting for her", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.backup.token;
    const base = "/api/repos/acme%2Fpin/export";
    expect((await call(w, "POST", base, { auth })).status).toBe(201);
    expect((await call(w, "GET", `${base}/${ID}`, { auth })).status).toBe(200);
    expect((await call(w, "DELETE", `${base}/${ID}`, { auth })).status).toBe(
      204,
    );
    const exported = w.sent.filter((s) => s.path.startsWith("/export/"));
    expect(exported.length).toBeGreaterThan(0);
    for (const s of exported)
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "admin",
        acting: "for",
      });
  });

  it("lists the instance's Projects, and starts, reads and ends one's export, acting for her and recorded as its own kind", async () => {
    const w = fakeWorld({ project });
    const auth = "Bearer " + w.accounts.backup.token;
    const listed = await call(w, "GET", "/api/admin/projects?limit=500", {
      auth,
    });
    expect([listed.status, listed.body]).toEqual([
      200,
      [
        { id: 7, owner: "mona", number: 1 },
        { id: 8, owner: "acceptance", number: 1 },
      ],
    ]);
    const base = "/api/admin/projects/7/export";
    for (const [method, path, status] of [
      ["POST", base, 201],
      ["GET", `${base}/${ID}`, 200],
      ["GET", `${base}/${ID}/tables/fields?after=0`, 200],
      ["DELETE", `${base}/${ID}`, 204],
    ] as const)
      expect([
        method,
        path,
        (await call(w, method, path, { auth })).status,
      ]).toEqual([method, path, status]);
    const asked = w.sent.filter((s) => s.to === "project");
    expect(asked).toHaveLength(4);
    for (const s of asked)
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "admin",
        acting: "for",
      });
    expect(
      w.sent.filter((s) => s.path.endsWith("/exported")).map((s) => s.body),
    ).toEqual([{ project: 7 }]);
  });

  it("is refused everywhere else, before any route runs", async () => {
    for (const [method, path] of [
      ["GET", "/api/v3/user"],
      ["GET", "/api/v3/notifications"],
      ["GET", "/api/v3/repos/acme/pin"],
      ["PUT", "/api/v3/user/starred/acme/pin"],
      ["POST", "/api/admin/pitr"],
      ["GET", "/api/admin/backup"],
      ["POST", "/api/admin/backup"],
      ["POST", "/api/repos/acme%2Fpin/restore"],
      ["POST", "/api/admin/signin/links"],
      // A Project's export is all a backup has of one: not its own routes, and not a restore.
      ["GET", "/api/v3/users/mona/projectsV2"],
      ["GET", "/api/v3/users/mona/projectsV2/1"],
      ["GET", "/api/v3/users/mona/projectsV2/1/items"],
      ["POST", "/api/v3/users/mona/projectsV2/1/items"],
      ["DELETE", "/api/v3/users/mona/projectsV2/1/items/1"],
      ["POST", "/api/admin/projects/restore"],
      ["POST", `/api/admin/projects/7/restore/${ID}/commit`],
      ["DELETE", `/api/admin/projects/7/restore/${ID}`],
      ["POST", "/api/admin/projects/seven/export"],
      ["DELETE", "/api/admin/projects/7"],
      // The owner form of a repository isn't one a backup sends.
      ["POST", "/api/repos/acme/pin/export"],
    ] as const) {
      const w = fakeWorld();
      const r = await call(w, method, path, {
        auth: "Bearer " + w.accounts.backup.token,
        ...(method === "GET" ? {} : { body: {} }),
      });
      expect([method, path, r.status]).toEqual([method, path, 403]);
      expect(
        w.sent.filter((s) => s.to !== "directory" && s.to !== "auth"),
      ).toEqual([]);
    }
  });

  it("is refused by GraphQL, a read and a write alike", async () => {
    for (const query of [
      "{ viewer { login } }",
      'mutation { updateProjectV2(input: { projectId: "UHJvamVjdFYyXzc", title: "x" }) { projectV2 { id } } }',
    ]) {
      const w = fakeWorld({ project });
      const r = await call(w, "POST", "/api/graphql", {
        auth: "Bearer " + w.accounts.backup.token,
        body: { query },
      });
      expect([query, r.status]).toEqual([query, 403]);
      expect(w.sent.filter((s) => s.to === "project")).toEqual([]);
    }
  });

  it("reads nothing once its maker isn't a site administrator", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/export/accounts", {
      auth: "Bearer " + w.accounts.lapsed.token,
    });
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).toContain("no longer a site administrator");
  });

  it("records each export it starts in her audit log, through the token, and nothing else", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.backup.token;
    const base = "/api/repos/acme%2Fpin/export";
    expect((await call(w, "POST", base, { auth })).status).toBe(201);
    expect(
      (await call(w, "GET", "/api/admin/export/accounts", { auth })).status,
    ).toBe(200);
    // A later page, a read of the export, and its end write nothing.
    expect(
      (await call(w, "GET", "/api/admin/export/accounts?after=mona", { auth }))
        .status,
    ).toBe(200);
    expect((await call(w, "GET", `${base}/${ID}`, { auth })).status).toBe(200);
    const recorded = w.sent.filter((s) => s.path.endsWith("/exported"));
    expect(recorded.map((s) => [s.path, s.body])).toEqual([
      ["/tokens/t-backup/exported", { repository: 501 }],
      ["/tokens/t-backup/exported", { repository: null }],
    ]);
    for (const s of recorded) {
      expect(s.to).toBe("account");
      expect(await claimAt(s, "auth")).toEqual({
        iss: "api",
        purpose: "instance-export",
        acting: "for",
      });
    }
  });
});

// Each route's subrequest bound (routes.ts): its worst case, driven through the service against the
// fakes, makes no more calls than the table says (resources.ts declares the table's most).
import { describe, expect, it } from "vitest";
import { API_ROUTES, apiMaxSubrequests } from "../src/routes.ts";
import {
  READER_ID,
  WRITER_ID,
  fakeWorld,
  update,
  type FakeWorld,
} from "./fakes.ts";
import { ADMIN_AUTH, call } from "./http.ts";

function boundOf(method: string, path: string): number {
  const route = API_ROUTES.find((r) => r.method === method && r.path === path);
  if (route === undefined) throw new Error("no route " + method + " " + path);
  return route.subrequests;
}

interface Case {
  readonly method: string;
  readonly route: string;
  readonly name: string;
  /** Exactly the bound: the worst case reaches it. */
  readonly exact: boolean;
  run(): Promise<FakeWorld>;
}

const CASES: readonly Case[] = [
  {
    method: "POST",
    route: "/acceptance/agents",
    name: "a new agent",
    exact: true,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/acceptance/agents", {
        auth: ADMIN_AUTH,
        body: { name: "acc-bound" },
      });
      return w;
    },
  },
  {
    method: "POST",
    route: "/acceptance/repos",
    name: "a repository with writers and readers, its grants tried twice",
    exact: true,
    async run() {
      const w = fakeWorld({ grantFailures: 1 });
      await call(w, "POST", "/acceptance/repos", {
        auth: ADMIN_AUTH,
        body: { name: "acc-bound", writers: ["w"], readers: ["r"] },
      });
      return w;
    },
  },
  {
    method: "GET",
    route: "/acceptance/repos/:name/log",
    name: "a log of every page it reads, named",
    exact: true,
    async run() {
      const w = fakeWorld({
        log: Array.from({ length: 4999 }, (_, i) =>
          update(i + 1, i % 2 === 0 ? WRITER_ID : READER_ID),
        ),
      });
      await call(w, "GET", "/acceptance/repos/pin/log", { auth: ADMIN_AUTH });
      return w;
    },
  },
  {
    method: "GET",
    route: "/acceptance/repos/:name/log",
    name: "a log longer than it reads",
    exact: false,
    async run() {
      const w = fakeWorld({
        log: Array.from({ length: 6000 }, (_, i) => update(i + 1, WRITER_ID)),
      });
      await call(w, "GET", "/acceptance/repos/pin/log", { auth: ADMIN_AUTH });
      return w;
    },
  },
  {
    method: "POST",
    route: "/api/admin/signin/links",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "POST", "/api/admin/signin/links", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { login: "hubot" },
      });
      return w;
    },
  },
  {
    method: "DELETE",
    route: "/api/admin/signin/links/:login",
    name: "a caller not yet verified",
    exact: false,
    async run() {
      const w = fakeWorld();
      await call(w, "DELETE", "/api/admin/signin/links/hubot", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      return w;
    },
  },
];

describe("each route's subrequest bound", () => {
  for (const c of CASES)
    it(c.method + " " + c.route + ": " + c.name, async () => {
      const w = await c.run();
      const bound = boundOf(c.method, c.route);
      if (c.exact) expect(w.subrequests()).toBe(bound);
      else expect(w.subrequests()).toBeLessThanOrEqual(bound);
    });

  it("every route in the table has a case", () => {
    const covered = new Set(CASES.map((c) => c.method + " " + c.route));
    for (const r of API_ROUTES)
      expect(covered.has(r.method + " " + r.path), r.path).toBe(true);
  });

  it("the bounds: agents 1, repos 4, log 7, sign-in links 4; api's limit is the most", () => {
    expect(
      Object.fromEntries(
        API_ROUTES.map((r) => [r.method + " " + r.path, r.subrequests]),
      ),
    ).toEqual({
      "POST /acceptance/agents": 1,
      "POST /acceptance/repos": 4,
      "GET /acceptance/repos/:name/log": 7,
      "POST /api/admin/signin/links": 4,
      "DELETE /api/admin/signin/links/:login": 4,
    });
    expect(apiMaxSubrequests()).toBe(7);
  });
});

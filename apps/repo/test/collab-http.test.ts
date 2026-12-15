// The issues and pulls handlers through the Domain's fetch: the route table matched, can() asked
// once, Acting built from its answer, one op. Tenant and the directory are fakes on the ports.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import type * as Issues from "../src/issues/issues.ts";
import type * as Merge from "../src/merge/merge.ts";
import type * as Decisions from "../src/decisions/decisions.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { CI_FIXTURES } from "./fixtures/ci.ts";
import { COLLAB_FIXTURES } from "./fixtures/collab.ts";
import { COMMITS_FIXTURES } from "./fixtures/commits.ts";
import { ACCOUNTS, REPOS, type Caller } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";

const OWNER = 11;
const OTHER = 22;
const MEMBER = 33;

interface Fakes {
  readonly calls: string[];
  readonly ports: Repo.Ports;
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
): Fakes {
  const calls: string[] = [];
  return {
    calls,
    ports: {
      tenant: {
        role: async (_t, q) => {
          calls.push(`role ${String(q.accountId)}`);
          return {
            role: roles.get(q.accountId) ?? null,
            epoch: 1,
            refs: [],
            paths: [],
            // Production's answer for an unrestricted agent (and ignored for a person).
            grantVersion: 0,
            grant: null,
            teams: [],
          };
        },
        reserve: async () => ({ ok: true, reservationId: "res-1" }),
        settle: async (_t, s) => {
          calls.push(`settle ${s.id}`);
        },
        teamIds: async () => [],
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
        unlist: async (_t, repoId) => {
          calls.push(`unlist ${String(repoId)}`);
        },
      },
      engine: noEngine,
      inbox: {
        deliver: async (_a, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
      directory: {
        restore: async (repoId) => {
          calls.push(`restore ${String(repoId)}`);
        },
        markDeleted: async (repoId) => {
          calls.push(`markDeleted ${String(repoId)}`);
        },
        release: async (repoId) => {
          calls.push(`release ${String(repoId)}`);
        },
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        logins: async () => new Map(),
        move: async () => {},
      },
    },
  };
}

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  session: null,
});

let next = 1000;

async function repo(
  visibility: Repo.Visibility,
  f: Fakes,
): Promise<{
  stub: DurableObjectStub<RepoDomain>;
  name: string;
  repoId: number;
}> {
  const repoId = next++;
  const name = "r" + String(repoId);
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = f.ports;
  });
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "web",
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return { stub, name, repoId };
}

async function as(id: number | null): Promise<Record<string, string>> {
  if (id === null) return {};
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: user(id),
  });
  return { Authorization: "Bearer " + seal };
}

async function call(
  stub: DurableObjectStub<RepoDomain>,
  who: number | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await stub.fetch("https://repo" + path, {
    method,
    headers: {
      ...(await as(who)),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: parsed };
}

const A = "a".repeat(40);
const B = "b".repeat(40);

describe("issues over HTTP", () => {
  it("opens, reads a page anonymously, keeps literals out of :number, and refuses a stranger's edit", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "The header overlaps",
      body: "On 390 px.",
      labels: ["bug"],
    });
    expect(opened.status).toBe(201);
    const issue = opened.body as Issues.Val;
    expect(issue.labels.map((l) => l.name)).toEqual(["bug"]);
    expect(f.calls).toEqual([]);

    const page = await call(stub, null, "GET", "/issues/1/page");
    expect(page.status).toBe(200);
    const read = page.body as Issues.PageRead;
    expect(read.viewer.account).toBeNull();
    expect(read.viewer.can.comment.allowed).toBe(false);
    expect(read.labels.total).toBe(1);

    const commented = await call(stub, OTHER, "POST", "/issues/1/comments", {
      body: "Me too.",
    });
    expect(commented.status).toBe(201);
    const edit = await call(stub, OTHER, "PATCH", "/issues/1", {
      title: "Mine now",
    });
    expect(edit.status).toBe(403);

    expect(
      (await call(stub, OWNER, "PATCH", "/issues/1", { body: "Fixed." }))
        .status,
    ).toBe(200);
    const versions = await call(
      stub,
      OWNER,
      "GET",
      "/issues/versions?thing=issue/1/body",
    );
    expect(versions.status).toBe(200);
    expect((versions.body as { items: unknown[] }).items).toHaveLength(1);
    expect(
      (await call(stub, OWNER, "PATCH", "/issues/versions", {})).status,
    ).toBe(405);
    // A history holds what was replaced: only who may change the thing reads it (its author,
    // or triage and up, which a write member has).
    expect(
      (await call(stub, OTHER, "GET", "/issues/versions?thing=issue/1/body"))
        .status,
    ).toBe(404);
    expect(
      (await call(stub, MEMBER, "GET", "/issues/versions?thing=issue/1/body"))
        .status,
    ).toBe(200);
    expect((await call(stub, OWNER, "GET", "/issues/abc")).status).toBe(404);
    expect(
      (await call(stub, OWNER, "POST", "/issues", { title: 3 })).status,
    ).toBe(400);

    const list = await call(stub, null, "GET", "/issues?state=all");
    expect((list.body as Issues.List<Issues.Val>).counts).toEqual({
      open: 1,
      closed: 0,
    });
    const facts = await call(
      stub,
      null,
      "GET",
      "/issues/link-facts?numbers=1,2",
    );
    expect(facts.body).toEqual({ issues: [{ number: 1, pull: false }] });
  });
});

describe("pulls over HTTP", () => {
  it("opens a pull, takes a member's approval, and reads the page and the commit's pulls", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    expect(opened.status).toBe(201);
    const number = (opened.body as Pulls.Stored).issue.number;
    const own = await call(
      stub,
      OWNER,
      "POST",
      "/pulls/" + String(number) + "/reviews",
      {
        event: "APPROVE",
      },
    );
    expect(own.status).toBe(422);
    const approved = await call(
      stub,
      MEMBER,
      "POST",
      "/pulls/" + String(number) + "/reviews",
      { event: "APPROVE" },
    );
    expect(approved.status).toBe(201);
    const page = await call(
      stub,
      OWNER,
      "GET",
      "/pulls/" + String(number) + "/page",
    );
    expect(page.status).toBe(200);
    const read = page.body as Pulls.PageRead;
    expect(read.pull.reviewState).toBe("approved");
    expect(read.reviews).toHaveLength(1);
    expect(read.viewer.pull.approve.allowed).toBe(false);
    const commits = await call(stub, null, "GET", "/commits/" + B + "/pulls");
    expect(commits.status).toBe(200);
    expect(
      (commits.body as { items: Pulls.Stored[] }).items.map(
        (p) => p.issue.number,
      ),
    ).toEqual([number]);
    // The issue page of a pull reads through the pulls action, and the same window.
    expect(
      (await call(stub, null, "GET", "/issues/" + String(number) + "/page"))
        .status,
    ).toBe(200);
  });
});

describe("merge over HTTP", () => {
  it("reads the merge box, turns auto-merge on where allowed, shows it on the pull, and closing turns it off", async () => {
    const { stub, repoId } = await repo("public", fakes(new Map()));
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = String((opened.body as Pulls.Stored).issue.number);
    const box = await call(stub, OWNER, "GET", "/pulls/" + n + "/merge");
    expect(box.status).toBe(200);
    expect((box.body as Merge.MergeBox).canAutoMerge).toBe(false);
    const refused = await call(
      stub,
      OWNER,
      "PUT",
      "/pulls/" + n + "/auto-merge",
      {
        method: "squash",
      },
    );
    expect(refused.status).toBe(422);
    const allowed = await call(stub, OWNER, "PATCH", "/", {
      settings: { allowAutoMerge: true },
    });
    expect(allowed.status).toBe(200);
    const on = await call(stub, OWNER, "PUT", "/pulls/" + n + "/auto-merge", {
      method: "squash",
    });
    expect(on.status).toBe(200);
    const pull = await call(stub, null, "GET", "/pulls/" + n);
    expect((pull.body as Pulls.Val).autoMerge?.method).toBe("squash");
    const closed = await call(stub, OWNER, "PATCH", "/issues/" + n, {
      state: "closed",
    });
    expect(closed.status).toBe(200);
    const after = await call(stub, null, "GET", "/pulls/" + n);
    expect((after.body as Pulls.Val).autoMerge).toBeNull();
  });
});

describe("triage and branch reads over HTTP", () => {
  it("narrows the pickers with q, shows an issue's picks, and lists open pulls for a page of branches", async () => {
    const { stub, repoId } = await repo("public", fakes(new Map()));
    const ms = await call(stub, OWNER, "POST", "/milestones", {
      title: "Spring release",
    });
    expect(ms.status).toBe(201);
    await call(stub, OWNER, "POST", "/milestones", { title: "Autumn" });
    const issue = await call(stub, OWNER, "POST", "/issues", {
      title: "The header overlaps",
      labels: ["bug", "header"],
      milestone: 1,
    });
    const n = String((issue.body as Issues.Val).number);
    const lists = await call(stub, null, "GET", "/issues/" + n + "/lists?q=bu");
    expect(lists.status).toBe(200);
    expect(lists.body).toMatchObject({
      labels: { items: [{ name: "bug" }], total: 1 },
      milestones: { items: [], total: 0 },
      picked: { labels: ["bug", "header"], milestone: 1, assignees: [] },
    });
    const picked = await call(stub, null, "GET", "/milestones?q=spr");
    expect(picked.body).toMatchObject({
      items: [{ title: "Spring release" }],
      total: 1,
    });
    for (const ref of ["wrap", "trim"])
      await call(stub, OWNER, "POST", "/pulls", {
        title: "Change " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
    const heads = await call(
      stub,
      null,
      "GET",
      "/pulls/heads?refs=wrap,gone,trim",
    );
    expect(heads.status).toBe(200);
    const items = (heads.body as { items: Pulls.Stored[] }).items;
    expect(items.map((p) => p.head.ref)).toEqual(["trim", "wrap"]);
    const tooMany = await call(
      stub,
      null,
      "GET",
      "/pulls/heads?refs=" +
        Array.from({ length: 101 }, (_, i) => "b" + String(i)).join(","),
    );
    expect(tooMany.status).toBe(400);
  });
});

describe("decisions over HTTP", () => {
  it("asks a requested reviewer, lists it for them, takes their approval as the review, and reads it anonymously", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "write"]])),
    );
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = (opened.body as Pulls.Stored).issue.number;
    const requested = await call(
      stub,
      OWNER,
      "POST",
      "/pulls/" + String(n) + "/requested_reviewers",
      { reviewers: [MEMBER] },
    );
    expect(requested.status).toBe(200);
    const mine = await call(stub, MEMBER, "GET", "/decisions?for=me");
    expect(mine.status).toBe(200);
    const page = mine.body as Decisions.Page;
    expect(page.total).toBe(1);
    const d = page.items[0];
    expect(d).toMatchObject({ kind: "review", subject: n, holder: MEMBER });
    expect(d?.viewer?.approve).toEqual({ allowed: true, counts: true });
    const id = String(d?.id);
    const bad = await call(stub, MEMBER, "POST", "/decisions/" + id, {
      action: "decide",
    });
    expect(bad.status).toBe(400);
    const approved = await call(stub, MEMBER, "POST", "/decisions/" + id, {
      action: "approve",
      note: "Reads well.",
    });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ state: "approved", counts: true });
    const reviews = await call(
      stub,
      null,
      "GET",
      "/pulls/" + String(n) + "/reviews",
    );
    expect(reviews.body).toMatchObject({
      items: [{ state: "APPROVED", body: "Reads well.", delegatedBy: [] }],
    });
    const anon = await call(stub, null, "GET", "/decisions/" + id);
    expect(anon.status).toBe(200);
    expect(anon.body).toMatchObject({ state: "approved", viewer: null });
    const asked = await call(stub, OWNER, "POST", "/decisions", {
      kind: "ask",
      subject: n,
      askedOf: MEMBER,
      question: "Ship before the freeze?",
    });
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ kind: "ask", holder: MEMBER });
  });
});

describe("the collab fixtures, replayed against the Domain", () => {
  const W = ACCOUNTS;
  const sealOf = async (caller: Caller): Promise<Record<string, string>> => {
    if (caller.kind !== "seal") return {};
    const owner = caller.as === "agent" ? W.person : null;
    const sub: Principal = {
      kind: owner === null ? "user" : "agent",
      id: W[caller.as],
      login: caller.as,
      owner,
      chain: [],
      token: null,
      grantVersion: owner === null ? null : 0,
      session: null,
    };
    return {
      Authorization:
        "Bearer " +
        (await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub })),
    };
  };
  const send = async (
    stub: DurableObjectStub<RepoDomain>,
    caller: Caller,
    method: string,
    path: string,
    body: unknown,
  ): Promise<Response> =>
    stub.fetch("https://repo" + path, {
      method,
      headers: {
        ...(await sealOf(caller)),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });

  /**
   * personRepo, public and person's, seeded as the fixtures' world says. Built once: the object
   * outlives a test, so the fixtures run in order over one world (each matches only what doesn't
   * depend on the ones before it).
   */
  let built: Promise<DurableObjectStub<RepoDomain>> | undefined;
  const world = (): Promise<DurableObjectStub<RepoDomain>> =>
    (built ??= build());

  async function build(): Promise<DurableObjectStub<RepoDomain>> {
    const f = fakes(new Map([[W.agent, "write"]]));
    const stub = env.RepoDomain.getByName(
      "r" + String(REPOS.personRepo),
    ) as DurableObjectStub<RepoDomain>;
    await runInDurableObject(stub, (instance: RepoDomain) => {
      instance.ports = f.ports;
    });
    const construct = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "construct", anonymous: true },
    });
    const made = await stub.fetch("https://repo/", {
      method: "POST",
      headers: { Authorization: "Bearer " + construct },
      body: JSON.stringify({
        repoId: REPOS.personRepo,
        ownerId: W.person,
        tenantId: W.person,
        name: "web",
        visibility: "public",
      }),
    });
    expect(made.status).toBe(201);
    const person: Caller = { kind: "seal", as: "person" };
    const seeds: readonly [Caller, string, string, unknown][] = [
      [
        person,
        "POST",
        "/issues",
        { title: "The header overlaps on narrow screens", labels: ["bug"] },
      ],
      [
        { kind: "seal", as: "agent" },
        "POST",
        "/pulls",
        {
          title: "Wrap the header",
          head: {
            ref: "wrap-header",
            oid: "d".repeat(40),
            repoId: REPOS.personRepo,
          },
          base: { ref: "main", oid: "a".repeat(40), repoId: REPOS.personRepo },
        },
      ],
      [person, "PATCH", "/issues/1", { body: "On 390 px." }],
      [person, "POST", "/issues/1/comments", { body: "The token is hunter2." }],
      [person, "PATCH", "/issues/comments/1", { body: "(token removed)" }],
    ];
    for (const [caller, method, path, body] of seeds) {
      const res = await send(stub, caller, method, path, body);
      expect(res.status, method + " " + path).toBeLessThan(300);
      await res.body?.cancel();
    }
    return stub;
  }

  for (const f of [
    ...Object.values(COLLAB_FIXTURES),
    ...Object.values(CI_FIXTURES),
    ...Object.values(COMMITS_FIXTURES),
  ]) {
    it(f.name, async () => {
      const stub = await world();
      await expectFixtureAnswer(
        f,
        await send(stub, f.caller, f.method, f.path, f.body),
      );
    });
  }
});

describe("the record over HTTP", () => {
  it("reads as pending before the first pass; a missing file is 404, a bad kind 400, a private record refused to outsiders", async () => {
    const pub = await repo("public", fakes());
    const page = await call(pub.stub, null, "GET", "/record");
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ pending: true, projects: [] });
    const files = await call(pub.stub, null, "GET", "/record/files");
    expect(files.body).toEqual({ items: [], next: null });
    expect(
      (await call(pub.stub, null, "GET", "/record/file?path=issues%2Fx.md"))
        .status,
    ).toBe(404);
    expect(
      (await call(pub.stub, null, "GET", "/record/files?kind=pulls")).status,
    ).toBe(400);
    const priv = await repo("private", fakes());
    expect((await call(priv.stub, null, "GET", "/record")).status).toBe(404);
  });
});

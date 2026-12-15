// A Tenant DO's index semantics (src/tenant.ts): what the Index's tests held it to, now that the
// tenants are the only cross-repository store (program reads.md "Tenants", step 4's expand).
// Deletion and recreation by repository id, public repositories, org facts as can() says them,
// team mentions, and a Bot's owner.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin, tenantStub } from "../src/env";
import { SYSTEM } from "../src/accounts/account";
import { constructed } from "./construct";
import { GAP_MS, type Tenant } from "../src/tenant";
import migration12 from "../migrations/tenant/0012-access-login-case.sql";
import type {
  OrgEvent,
  QueueBody,
  RepoEvent,
  StateMessage,
} from "../src/events/emit";
import type { JsonObject } from "../src/json";
import type { Reader } from "../src/events/feed";
import { reader } from "./reader";

const e = env;
const A = "a".repeat(40);
const B = "b".repeat(40);
const at = () => new Date().toISOString();
const who = (name: string) => reader(name);

type Fields = Record<string, unknown>;
const isFields = (x: unknown): x is Fields =>
  typeof x === "object" && x !== null;
/**
 * A page of the feed as it comes over RPC. OutEvent's open index signature (`[k: string]: unknown`)
 * isn't Serializable, so the stub types the result as never: check the shape the tests read.
 */
function eventPage(x: unknown): { events: Fields[] } {
  const events = isFields(x) ? x.events : undefined;
  if (!Array.isArray(events))
    throw new Error(`not a page of events: ${JSON.stringify(x)}`);
  const out: Fields[] = [];
  for (const ev of events) {
    if (!isFields(ev)) throw new Error(`not an event: ${JSON.stringify(ev)}`);
    out.push(ev);
  }
  return { events: out };
}

/** One tenant's calls, as the consumers and reads make them. */
const tenant = (t: number) => {
  const s = () => tenantStub(e, t);
  return {
    ingest: (bodies: QueueBody[]) => s().ingest(t, bodies, {}),
    names: async (login: string) =>
      (await s().repoPage(who(login), "", 100)).map((r) => r.name),
    role: async (login: string, repo: string) =>
      (await s().repoPage(who(login), "", 100)).find((r) => r.name === repo)
        ?.role ?? null,
    readers: async (repo: string, logins: string[], admins: string[] = []) => {
      const list = (await s().readersOf([{ repo, logins }], admins))[repo];
      if (list === undefined) throw new Error(`readersOf left out ${repo}`);
      return list.sort();
    },
    events: async (p: Reader, repo: string) => {
      // The stub's type for events() is never (its payloads are unknown); it is the page eventPage reads.
      const page: Promise<Parameters<typeof eventPage>[0]> = s().events(t, p, {
        after: 0,
        limit: 500,
        repo,
      });
      return eventPage(await page);
    },
    reviews: (p: Reader, repo: string) =>
      s().reviewPage(p, {
        states: undefined,
        repo,
        kind: undefined,
        order: "recent",
        after: undefined,
        limit: 10,
      }),
    stub: s,
  };
};

describe("tenant index: repository deleted", () => {
  const T = tenant(9001);
  const ev = (
    seq: number,
    type: string,
    action: string | null,
    payload: JsonObject,
    rid = 9,
  ): RepoEvent => ({
    seq,
    id: `${rid}:${seq}`,
    repo: {
      id: rid,
      full_name: "acme/gone",
      visibility: "private",
      tenant: 9001,
    },
    type,
    action,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload,
  });
  const state = (v: number, rid = 9): StateMessage => ({
    type: "githost.state",
    id: `${rid}:state:${v}`,
    v,
    repo: {
      id: rid,
      full_name: "acme/gone",
      visibility: "private",
      tenant: 9001,
    },
    summary: {
      head: "main",
      refs: 1,
      updatedAt: 1,
      lastPush: null,
      openReviews: 0,
    },
    reviews: [],
  });

  it("drops the repository's access and summary, ignores late grants, and a recreated repository starts afresh", async () => {
    await T.ingest([
      ev(1, "repository", "created", {
        collaborators: [{ login: "ann", role: "admin", refs: null }],
      }),
      ev(2, "member", "added", { member: { login: "bob" }, role: "write" }),
      state(3),
    ]);
    expect(await T.names("bob")).toContain("acme/gone");
    await T.ingest([ev(5, "repository", "deleted", {})]);
    expect(await T.names("ann")).not.toContain("acme/gone");
    expect(await T.names("bob")).not.toContain("acme/gone");
    expect(await T.readers("acme/gone", ["ann", "bob"])).toEqual([]);
    // Late and redelivered events from before the deletion grant nothing.
    await T.ingest([
      ev(4, "member", "added", { member: { login: "cat" }, role: "write" }),
      ev(1, "repository", "created", {
        collaborators: [{ login: "ann", role: "admin", refs: null }],
      }),
    ]);
    expect(await T.names("cat")).not.toContain("acme/gone");
    expect(await T.names("ann")).not.toContain("acme/gone");
    // Recreated under the same name (a new id): its own rows, its state versions from the start.
    await T.ingest([
      ev(
        1,
        "repository",
        "created",
        { collaborators: [{ login: "dan", role: "admin", refs: null }] },
        10,
      ),
      state(1, 10),
    ]);
    expect(await T.names("dan")).toContain("acme/gone");
    expect(await T.names("bob")).not.toContain("acme/gone");
  });
});

describe("tenant index: rows keyed by repository id", () => {
  const T = tenant(9002);
  const ev = (
    rid: number,
    seq: number,
    type: string,
    action: string | null,
    payload: JsonObject,
  ): RepoEvent => ({
    seq,
    id: `${rid}:${seq}`,
    repo: {
      id: rid,
      full_name: "acme/reused",
      visibility: "private",
      tenant: 9002,
    },
    type,
    action,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload,
  });
  const made = (rid: number, seq: number, login: string) =>
    ev(rid, seq, "repository", "created", {
      collaborators: [{ login, role: "admin", refs: null }],
    });
  const state = (
    rid: number,
    v: number,
    title: string,
    head: string,
  ): StateMessage => ({
    type: "githost.state",
    id: `${rid}:state:${v}`,
    v,
    repo: {
      id: rid,
      full_name: "acme/reused",
      visibility: "private",
      tenant: 9002,
    },
    summary: { head, refs: 1, updatedAt: 1, lastPush: null, openReviews: 1 },
    reviews: [
      {
        kind: "pull",
        id: 1,
        state: "open",
        updated_at: Date.now(),
        data: { title },
      },
    ],
  });
  const view = async (name: string) => ({
    marks: (await T.events(who(name), "acme/reused")).events.map((x) => x.mark),
    reviews: (await T.reviews(who(name), "acme/reused")).reviews.map((r) =>
      "title" in r ? r.title : undefined,
    ),
    listed: (await T.stub().repoPage(who(name), "", 100))
      .filter((r) => r.name === "acme/reused")
      .map((r) => r.defaultBranch),
  });

  it("a repository recreated under a used name (a new id) shares nothing with the old one, even with no deletion seen", async () => {
    await T.ingest([
      made(101, 1, "ann"),
      ev(101, 2, "issues", "opened", { mark: "old" }),
      state(101, 5, "old pr", "old-main"),
    ]);
    expect(await view("ann")).toEqual({
      marks: ["old"],
      reviews: ["old pr"],
      listed: ["old-main"],
    });
    // The old one's deletion never arrives first: the new id takes the name over.
    await T.ingest([
      made(102, 1, "bob"),
      ev(102, 2, "issues", "opened", { mark: "new" }),
      state(102, 1, "new pr", "new-main"),
    ]);
    expect(await view("bob")).toEqual({
      marks: ["new"],
      reviews: ["new pr"],
      listed: ["new-main"],
    });
    expect(await view("ann")).toEqual({ marks: [], reviews: [], listed: [] });
    // Late events and state of the old one change nothing that reads the name.
    await T.ingest([
      ev(101, 3, "member", "added", {
        member: { login: "cat" },
        role: "write",
      }),
      ev(101, 4, "issues", "edited", { mark: "late" }),
      state(101, 9, "late pr", "late-main"),
      ev(101, 6, "repository", "deleted", {}),
    ]);
    expect(await view("cat")).toEqual({ marks: [], reviews: [], listed: [] });
    expect(await view("bob")).toEqual({
      marks: ["new"],
      reviews: ["new pr"],
      listed: ["new-main"],
    });
    expect(await T.readers("acme/reused", ["ann", "bob", "cat"])).toEqual([
      "bob",
    ]);
  });
});

describe("tenant index: renames and recreations, in any order", () => {
  const ev = (
    t: number,
    rid: number,
    full: string,
    seq: number,
    type: string,
    action: string | null,
    payload: JsonObject,
  ): RepoEvent => ({
    seq,
    id: `${rid}:${seq}`,
    repo: { id: rid, full_name: full, visibility: "private", tenant: t },
    type,
    action,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload,
  });
  const made = (t: number, rid: number, full: string, login: string) =>
    ev(t, rid, full, 1, "repository", "created", {
      collaborators: [{ login, role: "admin", refs: null }],
    });
  const state = (
    t: number,
    rid: number,
    full: string,
    v: number,
  ): StateMessage => ({
    type: "githost.state",
    id: `${rid}:state:${v}`,
    v,
    repo: { id: rid, full_name: full, visibility: "private", tenant: t },
    summary: {
      head: "main",
      refs: 1,
      updatedAt: 1,
      lastPush: null,
      openReviews: 0,
    },
    reviews: [],
  });

  it("a live repository renamed onto a deleted one's name keeps working (only a live newer row holds a name)", async () => {
    const T = tenant(9005);
    await T.ingest([
      made(9005, 5, "a/foo", "xan"),
      state(9005, 5, "a/foo", 1),
      made(9005, 9, "a/bar", "yul"),
      state(9005, 9, "a/bar", 1),
    ]);
    await T.ingest([ev(9005, 9, "a/bar", 2, "repository", "deleted", {})]);
    // X (5) renamed to a/bar, after Y (9, a/bar) was deleted: X's events under the new name count.
    await T.ingest([
      ev(9005, 5, "a/bar", 2, "repository", "renamed", {
        changes: { repository: { name: { from: "foo" } } },
      }),
      ev(9005, 5, "a/bar", 3, "issues", "opened", { mark: "x" }),
      state(9005, 5, "a/bar", 2),
    ]);
    expect(await T.names("xan")).toEqual(["a/bar"]);
    expect(
      (await T.events(who("xan"), "a/bar")).events
        .map((x) => x.mark)
        .filter(Boolean),
    ).toEqual(["x"]);
    expect(await T.readers("a/bar", ["xan", "yul"])).toEqual(["xan"]);
  });

  it("a recreation that arrives before the old repository's rename hides it by name, and deletes nothing", async () => {
    const T = tenant(9006);
    await T.ingest([made(9006, 5, "a/foo", "xan"), state(9006, 5, "a/foo", 1)]);
    // Z (12) is created as a/foo; X's rename to a/bar hasn't arrived yet.
    await T.ingest([
      made(9006, 12, "a/foo", "zed"),
      state(9006, 12, "a/foo", 1),
    ]);
    expect(await T.names("zed")).toEqual(["a/foo"]);
    expect(await T.names("xan")).toEqual([]);
    expect(await T.readers("a/foo", ["xan", "zed"])).toEqual(["zed"]);
    // The rename arrives: X is alive under its new name, with its grants; Z keeps a/foo.
    await T.ingest([
      ev(9006, 5, "a/bar", 2, "repository", "renamed", {
        changes: { repository: { name: { from: "foo" } } },
      }),
      state(9006, 5, "a/bar", 2),
    ]);
    expect(await T.names("xan")).toEqual(["a/bar"]);
    expect(await T.names("zed")).toEqual(["a/foo"]);
    expect(await T.readers("a/bar", ["xan"])).toEqual(["xan"]);
  });
});

describe("tenant index: public repositories in cross-repository views", () => {
  const T = tenant(9003);
  const ev = (
    seq: number,
    type: string,
    action: string | null,
    payload: JsonObject,
  ): RepoEvent => ({
    seq,
    id: `8:${seq}`,
    repo: {
      id: 8,
      full_name: "acme/vis",
      visibility: "private",
      tenant: 9003,
    },
    type,
    action,
    actor: { id: 0, login: "ann", type: "User" },
    at: at(),
    payload,
  });
  const push = (seq: number) =>
    ev(seq, "push", null, {
      ref: "refs/heads/main",
      before: A,
      after: B,
      default_branch: "main",
    });
  const state: StateMessage = {
    type: "githost.state",
    id: "8:state:1",
    v: 1,
    repo: { id: 8, full_name: "acme/vis", visibility: "private", tenant: 9003 },
    summary: {
      head: "main",
      refs: 1,
      updatedAt: 1,
      lastPush: null,
      openReviews: 1,
    },
    reviews: [
      {
        kind: "pull",
        id: 1,
        state: "open",
        updated_at: Date.now(),
        data: { title: "vis pr" },
      },
    ],
  };
  const seen = async (p: Reader) => ({
    events: (await T.events(p, "acme/vis")).events.length,
    reviews: (await T.reviews(p, "acme/vis")).reviews.length,
    listed: (await T.names(p.name)).includes("acme/vis"),
  });

  it("outsiders see a public repository's events and reviews (history too), never a private one's, and never in the repository list", async () => {
    await T.ingest([
      ev(1, "repository", "created", {
        collaborators: [{ login: "ann", role: "admin", refs: null }],
      }),
      push(2),
      state,
    ]);
    expect(await seen(who("zed"))).toEqual({
      events: 0,
      reviews: 0,
      listed: false,
    });
    expect(await seen(who("ann"))).toEqual({
      events: 1,
      reviews: 1,
      listed: true,
    });
    // Private → public: the history already indexed and later events show to everyone.
    await T.ingest([ev(3, "repository", "publicized", {}), push(4)]);
    expect(await seen(who("zed"))).toEqual({
      events: 2,
      reviews: 1,
      listed: false,
    });
    // Public → private: all of it is hidden again, history included.
    await T.ingest([ev(5, "repository", "privatized", {}), push(6)]);
    expect(await seen(who("zed"))).toEqual({
      events: 0,
      reviews: 0,
      listed: false,
    });
    expect(await seen(who("ann"))).toEqual({
      events: 3,
      reviews: 1,
      listed: true,
    });
  });
});

describe("tenant index: org facts (who reads a repository, as can() says)", () => {
  const ORG = 70;
  const T = tenant(ORG);
  let seq = 0;
  const orgEv = (
    type: string,
    action: string,
    payload: JsonObject,
    s = ++seq,
  ): OrgEvent => ({
    seq: s,
    id: `org:${ORG}:${s}`,
    repo: null,
    organization: { id: ORG, login: "Acme2", tenant: ORG },
    type,
    action,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload,
  });
  let rseq = 0;
  const repoEv = (
    type: string,
    action: string | null,
    payload: JsonObject,
  ): RepoEvent => ({
    seq: ++rseq,
    id: `71:${rseq}`,
    repo: {
      id: 71,
      full_name: "acme2/proj",
      visibility: "private",
      tenant: ORG,
    },
    type,
    action,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload,
  });
  const member = (login: string, role: "admin" | "member") => ({
    membership: { user: { login }, role, state: "active" },
  });
  const team = (id: number, slug: string) => ({ id, slug, name: slug });
  const readers = (...logins: string[]) => T.readers("acme2/proj", logins);
  const role = (login: string) => T.role(login, "acme2/proj");

  it("owner, base role, teams by id with cascades, and site admins; late events resurrect nothing", async () => {
    await T.ingest([
      orgEv("account", "created", {
        account: { id: ORG, login: "Acme2", type: "Organization" },
        site_admin: false,
      }),
      repoEv("repository", "created", { collaborators: [] }),
      orgEv("organization", "member_added", member("Olive", "admin")),
      orgEv("organization", "member_added", member("mia", "member")),
      orgEv("organization", "member_added", member("tom", "member")),
    ]);
    // Owner: admin. Members: the base role (read, the default). Outsiders: nothing.
    expect(await readers("olive", "mia", "tom", "zed")).toEqual([
      "mia",
      "olive",
      "tom",
    ]);
    expect([await role("olive"), await role("mia"), await role("zed")]).toEqual(
      ["admin", "reader", null],
    );
    // Base role none: members only through teams.
    await T.ingest([
      orgEv("organization", "edited", {
        default_repository_permission: "none",
        changes: {},
      }),
    ]);
    expect(await readers("olive", "mia", "tom")).toEqual(["olive"]);
    await T.ingest([
      orgEv("team", "created", { team: team(5, "ops") }),
      orgEv("membership", "added", {
        scope: "team",
        member: { login: "tom" },
        team: team(5, "ops"),
      }),
      repoEv("team", "added_to_repository", {
        team: { id: 5, slug: "ops" },
        permission: "push",
      }),
    ]);
    expect(await readers("mia", "tom")).toEqual(["tom"]);
    expect(await role("tom")).toBe("writer");
    // The team is deleted; a new team of the same slug has a new id and no grant.
    const del = ++seq;
    await T.ingest([
      orgEv("team", "deleted", { team: team(5, "ops") }, del),
      orgEv("team", "created", { team: team(6, "ops") }),
      orgEv("membership", "added", {
        scope: "team",
        member: { login: "tom" },
        team: team(6, "ops"),
      }),
    ]);
    expect(await readers("tom")).toEqual([]);
    // A late membership in the deleted team (from before the deletion) brings nothing back.
    await T.ingest([
      orgEv(
        "membership",
        "added",
        { scope: "team", member: { login: "mia" }, team: team(5, "ops") },
        del - 1,
      ),
    ]);
    expect(await readers("mia")).toEqual([]);
    // Leaving the org leaves its teams.
    await T.ingest([
      repoEv("team", "added_to_repository", {
        team: { id: 6, slug: "ops" },
        permission: "pull",
      }),
    ]);
    expect(await role("tom")).toBe("reader");
    await T.ingest([
      orgEv("organization", "member_removed", member("tom", "member")),
    ]);
    expect(await readers("tom")).toEqual([]);
    // Site admins read everything: the notify consumer names them (from the directory).
    expect(await T.readers("acme2/proj", ["sam", "zed"], ["sam"])).toEqual([
      "sam",
    ]);
  });

  it("readersOf adds up a repository's readers over a batch's events, never keeps the last event's alone", async () => {
    // Two events of one repository in a notify batch: olive asked by the first, mia by the second.
    await T.ingest([
      orgEv("organization", "member_added", member("mia", "member")),
      orgEv("organization", "edited", {
        default_repository_permission: "read",
        changes: {},
      }),
    ]);
    const r = await T.stub().readersOf([
      { repo: "acme2/proj", logins: ["olive"] },
      { repo: "acme2/proj", logins: ["mia", "zed"] },
    ]);
    expect(r["acme2/proj"]?.sort()).toEqual(["mia", "olive"]);
  });

  it("readersOf expands @org/team mentions to members who read, only for an actor in the org", async () => {
    await T.ingest([
      orgEv("team", "created", { team: team(9, "Docs") }),
      orgEv("organization", "member_added", member("dee", "member")),
      orgEv("organization", "member_added", member("eve", "member")),
      orgEv("membership", "added", {
        scope: "team",
        member: { login: "dee" },
        team: team(9, "Docs"),
      }),
      orgEv("membership", "added", {
        scope: "team",
        member: { login: "eve" },
        team: team(9, "Docs"),
      }),
      repoEv("team", "added_to_repository", {
        team: { id: 9, slug: "Docs" },
        permission: "pull",
      }),
    ]);
    const teamsOf = async (actor: string, ...teams: string[]) =>
      (
        await T.stub().readersOf([
          { repo: "acme2/proj", logins: [], teams, actor },
        ])
      ).teams?.["acme2/proj"] ?? null;
    // An org member mentions the team (slug in any case): its members who read the repository.
    expect(
      (await teamsOf("Olive", "acme2/docs"))?.["acme2/docs"]?.sort(),
    ).toEqual(["dee", "eve"]);
    // A team that doesn't exist reaches no one.
    expect(await teamsOf("olive", "acme2/nope")).toEqual({ "acme2/nope": [] });
    // An outsider's mention reaches no one: the team isn't theirs to see.
    expect(await teamsOf("zed", "acme2/docs")).toEqual(null);
    // Off the team, eve no longer hears its mentions.
    await T.ingest([
      orgEv("membership", "removed", {
        scope: "team",
        member: { login: "eve" },
        team: team(9, "Docs"),
      }),
    ]);
    expect((await teamsOf("olive", "acme2/docs"))?.["acme2/docs"]).toEqual([
      "dee",
    ]);
  });
});

describe("tenant index: a Bot's owner", () => {
  const acct = (
    t: number,
    id: number,
    login: string,
    type: string,
    extra: Record<string, unknown> = {},
  ): OrgEvent => ({
    seq: 1,
    id: `org:${id}:1`,
    repo: null,
    organization: { id, login, tenant: t },
    type: "account",
    action: "created",
    actor: { id: 0, login: "system", type: "Bot" },
    at: at(),
    payload: { account: { id, login, type, ...extra }, site_admin: false },
  });
  const made = (t: number, id: number, full_name: string): RepoEvent => ({
    seq: 1,
    id: `${id}:1`,
    repo: { id, full_name, visibility: "private", tenant: t },
    type: "repository",
    action: "created",
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload: { collaborators: [] },
  });
  const memberOf = (oid: number, org: string, login: string): OrgEvent => ({
    seq: 2,
    id: `org:${oid}:2`,
    repo: null,
    organization: { id: oid, login: org, tenant: oid },
    type: "organization",
    action: "member_added",
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload: {
      membership: { user: { login }, role: "admin", state: "active" },
    },
  });

  it("administers its repositories only when the owner is a User", async () => {
    // A User's tenant holds its Bot and the Bot's repositories; an org's, likewise.
    const uma = tenant(80);
    const org = tenant(82);
    await uma.ingest([
      acct(80, 80, "Uma", "User"),
      acct(80, 81, "Uma-Bot", "Bot", { owner: "UMA" }),
      made(80, 84, "uma-bot/tools"),
    ]);
    await org.ingest([
      acct(82, 82, "BotOrg", "Organization"),
      memberOf(82, "BotOrg", "olga"),
      acct(82, 83, "Org-Bot", "Bot", { owner: "BotOrg" }),
      made(82, 85, "org-bot/tools"),
    ]);
    // Logins in any case: "Uma" and "UMA" are one User, and repositories owned by "Uma-Bot" are its Bot's.
    expect(await uma.readers("uma-bot/tools", ["uma", "zed"])).toEqual(["uma"]);
    expect(await uma.role("uma", "uma-bot/tools")).toBe("admin");
    expect(
      (
        await uma.stub().ownerRepoPage(who("Uma"), "uma-bot", false, "", 10)
      ).map((r) => r.role),
    ).toEqual(["admin"]);
    // An organization's Bot (as the acceptance agents are): the org's owners get nothing from it.
    expect(
      await org.readers("org-bot/tools", ["olga", "botorg", "zed"]),
    ).toEqual([]);
    expect(await org.role("olga", "org-bot/tools")).toBe(null);
  });
});

describe("tenant index: late deliveries (queues deliver in any order)", () => {
  const T = tenant(9050);
  const ev = (
    seq: number,
    name: string,
    type: string,
    action: string | null,
    payload: JsonObject,
    rid: number,
  ): RepoEvent => ({
    seq,
    id: `${rid}:${seq}`,
    repo: { id: rid, full_name: name, visibility: "private", tenant: 9050 },
    type,
    action,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload,
  });
  const created = (name: string, rid: number) =>
    ev(
      1,
      name,
      "repository",
      "created",
      { collaborators: [{ login: "ann", role: "admin", refs: null }] },
      rid,
    );
  const push = (seq: number, name: string, rid: number) =>
    ev(seq, name, "push", null, { ref: "refs/heads/main" }, rid);

  it("a late `publicized` doesn't undo a newer `privatized`", async () => {
    await T.ingest([created("acme/flip", 51)]);
    // Made public (seq 2), then private again (seq 3): 3 is delivered first.
    await T.ingest([ev(3, "acme/flip", "repository", "privatized", {}, 51)]);
    await T.ingest([ev(2, "acme/flip", "repository", "publicized", {}, 51)]);
    expect(await T.readers("acme/flip", ["ann", "zed"])).toEqual(["ann"]);
    expect(await T.names("zed")).not.toContain("acme/flip");
    // And in order, a newer change still applies.
    await T.ingest([ev(4, "acme/flip", "repository", "publicized", {}, 51)]);
    expect(await T.readers("acme/flip", ["ann", "zed"])).toEqual([
      "ann",
      "zed",
    ]);
  });

  it("a late event doesn't put back the repository's old name", async () => {
    await T.ingest([created("acme/old", 52)]);
    // Renamed by seq 3; seq 2, from before the rename, is delivered after it.
    await T.ingest([push(3, "acme/new", 52)]);
    await T.ingest([push(2, "acme/old", 52)]);
    const names = await T.names("ann");
    expect(names).toContain("acme/new");
    expect(names).not.toContain("acme/old");
  });
});

describe("tenant index: a collaborator's login, however it's spelled", () => {
  const T = tenant(9070);
  const ev = (
    seq: number,
    type: string,
    action: string,
    payload: JsonObject,
  ): RepoEvent => ({
    seq,
    id: `71:${seq}`,
    repo: {
      id: 71,
      full_name: "acme/cased",
      visibility: "private",
      tenant: 9070,
    },
    type,
    action,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload,
  });

  it("a removal spelled differently from the grant removes it", async () => {
    await T.ingest([
      ev(1, "repository", "created", { collaborators: [] }),
      ev(2, "member", "added", { member: { login: "Alice" }, role: "read" }),
    ]);
    expect(await T.readers("acme/cased", ["alice"])).toEqual(["alice"]);
    // DELETE …/collaborators/alice: the event carries the caller's spelling.
    await T.ingest([
      ev(3, "member", "removed", { member: { login: "alice" }, role: null }),
    ]);
    expect(await T.readers("acme/cased", ["alice", "Alice"])).toEqual([]);
    expect(await T.names("alice")).not.toContain("acme/cased");
    expect(await T.names("Alice")).not.toContain("acme/cased");
  });

  it("tenant migration 12 merges rows written before, keeping each login's newest", async () => {
    await runInDurableObject(T.stub(), (_: Tenant, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM access WHERE rid = 72");
      // As the bug left them: the grant as "Bob", the later removal as "bob"; "Cy" granted alone.
      sql.exec(
        `INSERT INTO access (rid, login, role, exact, refs, seq) VALUES
           (72, 'Bob', 'reader', 'read', NULL, 1), (72, 'bob', NULL, NULL, NULL, 2), (72, 'Cy', 'writer', 'write', NULL, 3)`,
      );
      for (const stmt of migration12.split(";").filter((x) => x.trim() !== ""))
        sql.exec(stmt);
      expect(
        sql
          .exec(
            "SELECT login, role, seq FROM access WHERE rid = 72 ORDER BY login",
          )
          .toArray(),
      ).toEqual([
        { login: "bob", role: null, seq: 2 },
        { login: "cy", role: "writer", seq: 3 },
      ]);
      expect(
        sql
          .exec("SELECT arg FROM jobs WHERE kind = 'repo' AND arg = '72'")
          .toArray(),
      ).toEqual([{ arg: "72" }]);
    });
  });
});

describe("tenant index: leaving the org ends team memberships, whatever order they arrive in", () => {
  // Org events: u joins team ops (5), leaves the org (10), rejoins it (12). Rejoining restores no
  // team: u reads the repository through ops only if the team membership came after rejoining.
  const at0 = at;
  const run = async (ORG: number, order: number[]) => {
    const T = tenant(ORG);
    const orgEv = (
      s: number,
      type: string,
      action: string,
      payload: JsonObject,
    ): OrgEvent => ({
      seq: s,
      id: `org:${ORG}:${s}`,
      repo: null,
      organization: { id: ORG, login: `org${ORG}`, tenant: ORG },
      type,
      action,
      actor: { id: 0, login: "o", type: "User" },
      at: at0(),
      payload,
    });
    const repoEv = (
      s: number,
      type: string,
      action: string | null,
      payload: JsonObject,
    ): RepoEvent => ({
      seq: s,
      id: `${ORG}:${s}`,
      repo: {
        id: ORG,
        full_name: `org${ORG}/proj`,
        visibility: "private",
        tenant: ORG,
      },
      type,
      action,
      actor: { id: 0, login: "o", type: "User" },
      at: at0(),
      payload,
    });
    const team = { id: 5, slug: "ops", name: "ops" };
    const member = {
      membership: { user: { login: "U" }, role: "member", state: "active" },
    };
    // Base role none (members read only through teams), the team, and its grant on the repository.
    await T.ingest([
      orgEv(1, "organization", "edited", {
        default_repository_permission: "none",
        changes: {},
      }),
      orgEv(2, "organization", "member_added", member),
      orgEv(3, "team", "created", { team }),
      repoEv(1, "repository", "created", { collaborators: [] }),
      repoEv(2, "team", "added_to_repository", {
        team: { id: 5, slug: "ops" },
        permission: "pull",
      }),
    ]);
    const late: Record<number, OrgEvent> = {
      5: orgEv(5, "membership", "added", {
        scope: "team",
        member: { login: "u" },
        team,
      }),
      10: orgEv(10, "organization", "member_removed", member),
      12: orgEv(12, "organization", "member_added", member),
      13: orgEv(13, "membership", "added", {
        scope: "team",
        member: { login: "u" },
        team,
      }),
    };
    for (const s of order) await T.ingest([late[s]!]);
    return T.readers(`org${ORG}/proj`, ["u"]);
  };

  it("in order", async () => {
    expect(await run(9081, [5, 10, 12])).toEqual([]);
  });
  it("removal and re-add first, the team membership from before them last", async () => {
    expect(await run(9082, [10, 12, 5])).toEqual([]);
  });
  it("the re-add first, then the removal, then the team membership", async () => {
    expect(await run(9083, [12, 10, 5])).toEqual([]);
  });
  it("a team membership after rejoining still counts, even when the removal comes late", async () => {
    expect(await run(9084, [12, 13, 10, 5])).toEqual(["u"]);
  });
});
describe("tenant index: notify waits for a gap-free prefix, not the highest seq seen", () => {
  const T = tenant(9060);
  const name = "acme/gaps";
  const ev = (seq: number, rid = 61): RepoEvent => ({
    seq,
    id: `${rid}:${seq}`,
    repo: { id: rid, full_name: name, visibility: "private", tenant: 9060 },
    type: seq === 1 ? "repository" : "push",
    action: seq === 1 ? "created" : null,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload:
      seq === 1
        ? { collaborators: [{ login: "ann", role: "admin", refs: null }] }
        : { ref: "refs/heads/main" },
  });
  const behind = async (seq: number) =>
    (
      (await T.stub().readersOf([{ repo: name, logins: ["ann"], seq }])) as {
        behind?: string[];
      }
    ).behind?.includes(name) ?? false;

  it("an event's notifications wait while one before it is still on its way, then go", async () => {
    await T.ingest([ev(1)]);
    await T.ingest([ev(3)]); // 2 is late
    expect(await behind(4)).toBe(true); // seen 3, but 2 isn't applied
    expect(await behind(2)).toBe(false);
    await T.ingest([ev(2)]);
    expect(await behind(4)).toBe(false);
    await T.ingest([ev(2), ev(3)]); // redelivered: nothing moves back
    expect(await behind(4)).toBe(false);
  });

  it("a gap older than GAP_MS (an event lost) holds nothing back", async () => {
    await T.ingest([ev(6)]); // 4 and 5 never come
    expect(await behind(7)).toBe(true);
    await runInDurableObject(T.stub(), (_: Tenant, state) => {
      state.storage.sql.exec("UPDATE seq_early SET at = at - ?", GAP_MS + 1000);
    });
    expect(await behind(7)).toBe(false);
    // The next event moves the prefix past the gap, and on from there.
    await T.ingest([ev(7)]);
    expect(await behind(8)).toBe(false);
    await runInDurableObject(T.stub(), (_: Tenant, state) => {
      expect(
        state.storage.sql
          .exec<{ p: number }>(
            "SELECT applied_seq AS p FROM repos WHERE id = 61",
          )
          .one().p,
      ).toBe(7);
      // Only notify's note of 8 (asked about above, never applied here) waits.
      expect(
        state.storage.sql
          .exec("SELECT seq FROM seq_early WHERE rid = 61")
          .toArray(),
      ).toEqual([{ seq: 8 }]);
    });
  });
});

describe("tenant index: a team mention waits for the org's own events, not only the repository's", () => {
  const ORG = 990_611;
  const LOGIN = "wait-org";
  const T = tenant(ORG);
  const orgEv = (
    seq: number,
    type: string,
    action: string,
    payload: JsonObject,
  ): OrgEvent => ({
    seq,
    id: `org:${ORG}:${seq}`,
    repo: null,
    organization: { id: ORG, login: LOGIN, tenant: ORG, type: "Organization" },
    type,
    action,
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload,
  });
  const repoEv: RepoEvent = {
    seq: 1,
    id: "990612:1",
    repo: {
      id: 990_612,
      full_name: `${LOGIN}/proj`,
      visibility: "private",
      tenant: ORG,
    },
    type: "repository",
    action: "created",
    actor: { id: 0, login: "o", type: "User" },
    at: at(),
    payload: { collaborators: [] },
  };
  const member = (login: string) => ({
    membership: { user: { login }, role: "member", state: "active" },
  });
  const team = { id: 3, slug: "docs", name: "docs" };
  const mention = async () =>
    (await T.stub().readersOf([
      {
        repo: `${LOGIN}/proj`,
        logins: [],
        seq: 2,
        teams: [`${LOGIN}/docs`],
        actor: "mem",
      },
    ])) as {
      behind?: string[];
      teams?: Record<string, Record<string, string[]>>;
    };

  it("holds the mention while the org has an event the index hasn't applied, then expands it", async () => {
    // The org's Account: created (its seq 1), then a member (2), whose event reaches the index late.
    const acct = await constructed(accountStubByLogin(e, LOGIN));
    expect(
      await acct.create({
        id: ORG,
        login: LOGIN,
        type: "Organization",
        tenant: ORG,
      }),
    ).toBe(true);
    await acct.setMember("dee", "member", SYSTEM);
    await T.ingest([
      orgEv(1, "account", "created", {
        account: { id: ORG, login: LOGIN, type: "Organization" },
        site_admin: false,
      }),
      repoEv,
    ]);
    // The repository's events are all here; the org's member_added isn't: the mention waits.
    expect((await mention()).behind).toEqual([`${LOGIN}/proj`]);
    // The org's events as its Account made them (member dee; then mem, the team, dee on it), here.
    const last = (await acct.memberPage("", 1)).seq;
    await T.ingest([
      orgEv(2, "organization", "member_added", member("dee")),
      orgEv(3, "organization", "member_added", member("mem")),
      orgEv(4, "team", "created", { team }),
      orgEv(5, "membership", "added", {
        scope: "team",
        member: { login: "dee" },
        team,
      }),
      ...Array.from({ length: Math.max(0, last - 5) }, (_, i) =>
        orgEv(6 + i, "organization", "edited", {}),
      ),
    ]);
    const r = await mention();
    expect(r.behind).toBeUndefined();
    expect(r.teams?.[`${LOGIN}/proj`]?.[`${LOGIN}/docs`]).toEqual(["dee"]);
  });

  it("a gap in the org's events older than GAP_MS holds nothing back", async () => {
    // The Account moves past what the index has applied, and nothing of it arrives.
    const applied = await runInDurableObject(T.stub(), (_: Tenant, state) =>
      Number(
        state.storage.sql
          .exec<{ v: string }>(
            "SELECT v FROM tenant_meta WHERE k = 'org_applied'",
          )
          .one().v,
      ),
    );
    const acct = accountStubByLogin(e, LOGIN);
    for (let i = 0; (await acct.memberPage("", 1)).seq <= applied; i++)
      await acct.setMember(`zoe${i}`, "member", SYSTEM);
    expect((await mention()).behind).toEqual([`${LOGIN}/proj`]);
    await runInDurableObject(T.stub(), (_: Tenant, state) => {
      state.storage.sql.exec(
        "UPDATE seq_early SET at = at - ? WHERE rid = 0",
        GAP_MS + 1000,
      );
    });
    expect((await mention()).behind).toBeUndefined();
  });
});

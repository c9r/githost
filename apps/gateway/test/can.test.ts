// can(): MODEL.md §2, pure. Every inheritance source, agent limits, tokens and protection.
import { describe, expect, it } from "vitest";
import { can, type RepoPolicy, roleOf, type Subject } from "../src/auth/can";

const user = (login: string, extra: Partial<Subject> = {}): Subject => ({
  id: 1, login, type: "User", siteAdmin: false, owner: null, orgs: {}, token: null, ...extra,
});
const bot = (login: string, owner: string, extra: Partial<Subject> = {}): Subject => user(login, { type: "Bot", owner, ...extra });
const anon: Subject = { id: 0, login: "", type: "Anonymous", siteAdmin: false, owner: null, orgs: {}, token: null };

const orgRepo = (extra: Partial<RepoPolicy> = {}): RepoPolicy => ({
  id: 7, owner: "Acme", ownerType: "Organization", name: "widgets", visibility: "private", baseRole: "read",
  collaborators: {}, teams: {}, protected: ["refs/heads/main"], ...extra,
});
const userRepo = (extra: Partial<RepoPolicy> = {}): RepoPolicy => ({
  id: 8, owner: "Ada", ownerType: "User", name: "notes", visibility: "private", baseRole: null,
  collaborators: {}, teams: {}, protected: [], ...extra,
});

describe("roleOf", () => {
  it("is null for outsiders of a private repo, read on a public one", () => {
    expect(roleOf(user("eve"), orgRepo())).toBeNull();
    expect(roleOf(anon, orgRepo())).toBeNull();
    expect(roleOf(user("eve"), orgRepo({ visibility: "public" }))).toBe("read");
    expect(roleOf(anon, orgRepo({ visibility: "public" }))).toBe("read");
  });
  it("takes the highest of collaborator, teams, base role and ownership", () => {
    const member = user("mo", { orgs: { acme: { role: "member", teams: ["core", "docs"] } } });
    expect(roleOf(member, orgRepo())).toBe("read"); // base role
    expect(roleOf(member, orgRepo({ teams: { docs: "triage" } }))).toBe("triage");
    expect(roleOf(member, orgRepo({ teams: { docs: "triage", core: "maintain" } }))).toBe("maintain");
    expect(roleOf(member, orgRepo({ baseRole: "write", teams: { docs: "triage" } }))).toBe("write");
    expect(roleOf(member, orgRepo({ collaborators: { mo: { role: "admin", refs: null } } }))).toBe("admin");
    expect(roleOf(member, orgRepo({ baseRole: null }))).toBeNull();
    expect(roleOf(user("oz", { orgs: { Acme: { role: "owner", teams: [] } } }), orgRepo({ baseRole: null }))).toBe("admin");
    // Membership of another org gives nothing here.
    expect(roleOf(user("mo", { orgs: { other: { role: "owner", teams: ["core"] } } }), orgRepo({ teams: { core: "write" } }))).toBeNull();
  });
  it("gives owners admin, case-insensitively, and the owner of a Bot its repos", () => {
    expect(roleOf(user("ada"), userRepo())).toBe("admin");
    expect(roleOf(user("bob"), userRepo())).toBeNull();
    expect(roleOf(user("Bob"), userRepo({ collaborators: { bob: { role: "write", refs: null } } }))).toBe("write");
    expect(roleOf(user("ada"), userRepo({ owner: "ci-bot", botOwner: "Ada" }))).toBe("admin");
  });
  it("gives site admins admin everywhere", () => {
    expect(roleOf(user("root", { siteAdmin: true }), orgRepo({ baseRole: null }))).toBe("admin");
  });
});

describe("can", () => {
  const scoped = orgRepo({ baseRole: null, collaborators: { alice: { role: "write", refs: ["refs/heads/agents/alice/**"] }, rita: { role: "read", refs: null } } });
  const alice = bot("alice", "acme");
  it("hides private repos: 404 to outsiders, 401 to anonymous", () => {
    expect(can(user("eve"), scoped, "contents:read")).toMatchObject({ ok: false, status: 404 });
    expect(can(anon, scoped, "contents:read")).toMatchObject({ ok: false, status: 401 });
  });
  it("orders roles against the action table", () => {
    const rita = bot("rita", "acme");
    expect(can(rita, scoped, "contents:read")).toEqual({ ok: true, role: "read" });
    expect(can(rita, scoped, "issues:write").ok).toBe(true); // readers open issues
    expect(can(rita, scoped, "contents:write")).toMatchObject({ ok: false, status: 403, reason: "forbidden: read-only access" });
    expect(can(rita, scoped, "issues:triage")).toMatchObject({ ok: false, status: 403 });
    const m = orgRepo({ collaborators: { mia: { role: "maintain", refs: null } } });
    expect(can(user("mia"), m, "settings:write").ok).toBe(true);
    expect(can(user("mia"), m, "members:admin")).toMatchObject({ ok: false, status: 403 });
    expect(can(user("mia"), m, "hooks:admin").ok).toBe(false);
  });
  it("limits agents to their ref patterns; refs/for is open to writers, refs/reviews to nobody", () => {
    expect(can(alice, scoped, "contents:write").ok).toBe(true); // coarse
    expect(can(alice, scoped, "contents:write", "refs/heads/agents/alice/x/y").ok).toBe(true);
    const d = can(alice, scoped, "contents:write", "refs/heads/feature");
    expect(d).toMatchObject({ ok: false, status: 403, reason: "not permitted: outside this agent's ref scope" });
    expect(d.ok === false && d.hint).toMatch(/refs\/heads\/agents\/alice/);
    expect(can(alice, scoped, "contents:write", "refs/for/main").ok).toBe(true);
    expect(can(alice, scoped, "contents:write", "refs/reviews/3").ok).toBe(false);
    expect(can(alice, scoped, "pulls:review", "refs/heads/main").ok).toBe(false);
    expect(can(alice, scoped, "pulls:merge", "refs/heads/agents/alice/x").ok).toBe(true);
  });
  it("drops grant ref patterns when another source already gives write", () => {
    const r = orgRepo({ baseRole: "write", collaborators: { alice: { role: "write", refs: ["refs/heads/agents/alice/**"] } } });
    const member = bot("alice", "acme", { orgs: { acme: { role: "member", teams: [] } } });
    expect(can(member, r, "contents:write", "refs/heads/feature").ok).toBe(true);
  });
  it("refuses direct writes to protected refs, admins included, but lets merges through", () => {
    const root = user("root", { siteAdmin: true });
    const d = can(root, orgRepo(), "contents:write", "refs/heads/main");
    expect(d).toMatchObject({ ok: false, status: 403 });
    expect(d.ok === false && d.reason).toMatch(/^protected: merge a review instead/);
    expect(can(root, orgRepo(), "contents:write", "refs/heads/dev").ok).toBe(true);
    expect(can(root, orgRepo(), "pulls:merge", "refs/heads/main").ok).toBe(true);
  });
  it("intersects fine-grained tokens with the role", () => {
    const owner = (token: Subject["token"]) => user("oz", { orgs: { acme: { role: "owner", teams: [] } }, token });
    const t = { id: "t1", permissions: { contents: "read" as const }, repositories: ["acme/WIDGETS"], expiresAt: null };
    expect(can(owner(t), orgRepo(), "contents:read")).toEqual({ ok: true, role: "admin" });
    expect(can(owner(t), orgRepo(), "metadata:read").ok).toBe(true);
    expect(can(owner(t), orgRepo(), "contents:write", "refs/heads/dev")).toMatchObject({ ok: false, status: 403, reason: "token lacks contents:write" });
    expect(can(owner(t), orgRepo(), "issues:read")).toMatchObject({ ok: false, status: 403 });
    expect(can(owner({ ...t, repositories: ["acme/other"] }), orgRepo(), "contents:read")).toMatchObject({ ok: false, status: 404 });
    expect(can(owner({ ...t, repositories: "all", expiresAt: Date.now() - 1 }), orgRepo(), "contents:read")).toMatchObject({ ok: false, status: 401 });
    // A token never widens: a reader's write token still can't write.
    const reader = bot("rita", "acme", { token: { id: "t2", permissions: { contents: "write" }, repositories: "all", expiresAt: null } });
    expect(can(reader, scoped, "contents:write").ok).toBe(false);
    // Token ref patterns narrow further.
    const narrow = owner({ id: "t3", permissions: { contents: "write" }, repositories: "all", expiresAt: null, refs: ["refs/heads/bot/**"] });
    expect(can(narrow, orgRepo(), "contents:write", "refs/heads/bot/a").ok).toBe(true);
    expect(can(narrow, orgRepo(), "contents:write", "refs/heads/dev").ok).toBe(false);
  });
});

describe("anonymous", () => {
  it("reads public repositories and does nothing else", () => {
    const pub = orgRepo({ visibility: "public" });
    expect(can(anon, pub, "contents:read").ok).toBe(true);
    expect(can(anon, pub, "pulls:write")).toMatchObject({ ok: false, status: 401 });
    expect(can(anon, pub, "issues:write")).toMatchObject({ ok: false, status: 401 });
  });
});

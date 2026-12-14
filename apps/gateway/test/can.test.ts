// can(): MODEL.md §2, pure. Every inheritance source, agent limits, tokens and protection.
import type { Role } from "../src/auth/actions";
import { describe, expect, it } from "vitest";
import {
  association,
  can,
  type ProtectionSummary,
  type RepoPolicy,
  roleOf,
  type Subject,
} from "../src/auth/can";
import { type Action, ACTIONS } from "../src/auth/actions";
import { exceeds, storedGrant } from "../src/accounts/grant";

/** Collaborator grants by lowercased login, as the policy keeps them. */
const grants = (
  o: Record<string, { role: Role; refs: string[] | undefined }>,
): RepoPolicy["collaborators"] => new Map(Object.entries(o));

const user = (login: string, extra: Partial<Subject> = {}): Subject => ({
  id: 1,
  login,
  type: "User",
  siteAdmin: false,
  owner: null,
  orgs: {},
  chain: [],
  token: null,
  ...extra,
});
const bot = (
  login: string,
  owner: string,
  extra: Partial<Subject> = {},
): Subject => user(login, { type: "Bot", owner, ...extra });
const anon: Subject = {
  id: 0,
  login: "",
  type: "Anonymous",
  siteAdmin: false,
  owner: null,
  orgs: {},
  chain: [],
  token: null,
};

const orgRepo = (extra: Partial<RepoPolicy> = {}): RepoPolicy => ({
  id: 7,
  owner: "Acme",
  ownerType: "Organization",
  name: "widgets",
  visibility: "private",
  baseRole: "read",
  collaborators: new Map(),
  teams: {},
  protected: ["refs/heads/main"],
  ...extra,
});
const userRepo = (extra: Partial<RepoPolicy> = {}): RepoPolicy => ({
  id: 8,
  owner: "Ada",
  ownerType: "User",
  name: "notes",
  visibility: "private",
  baseRole: null,
  collaborators: new Map(),
  teams: {},
  protected: [],
  ...extra,
});

describe("association (author_association, as of open; display only)", () => {
  it("OWNER for the owner, COLLABORATOR for a direct write grant, MEMBER for write from elsewhere, else NONE", () => {
    const member = user("mo", {
      orgs: { acme: { role: "member", teams: ["core"] } },
    });
    expect(association(user("ADA"), userRepo())).toBe("OWNER");
    expect(
      association(
        user("cy"),
        userRepo({
          collaborators: grants({ cy: { role: "write", refs: undefined } }),
        }),
      ),
    ).toBe("COLLABORATOR");
    expect(
      association(
        user("cy"),
        userRepo({
          collaborators: grants({ cy: { role: "triage", refs: undefined } }),
        }),
      ),
    ).toBe("NONE");
    expect(association(member, orgRepo({ teams: { core: "write" } }))).toBe(
      "MEMBER",
    );
    expect(association(member, orgRepo({ baseRole: "write" }))).toBe("MEMBER");
    expect(
      association(
        user("oz", { orgs: { Acme: { role: "owner", teams: [] } } }),
        orgRepo(),
      ),
    ).toBe("MEMBER");
    // An org member who can only read is NONE here (unlike GitHub's MEMBER).
    expect(association(member, orgRepo())).toBe("NONE");
    expect(association(user("eve"), orgRepo({ visibility: "public" }))).toBe(
      "NONE",
    );
    expect(association(anon, orgRepo({ visibility: "public" }))).toBe("NONE");
    expect(association(user("eve"), null)).toBe("NONE");
  });
});

describe("roleOf", () => {
  it("is null for outsiders of a private repo, read on a public one", () => {
    expect(roleOf(user("eve"), orgRepo())).toBeNull();
    expect(roleOf(anon, orgRepo())).toBeNull();
    expect(roleOf(user("eve"), orgRepo({ visibility: "public" }))).toBe("read");
    expect(roleOf(anon, orgRepo({ visibility: "public" }))).toBe("read");
  });
  it("takes the highest of collaborator, teams, base role and ownership", () => {
    const member = user("mo", {
      orgs: { acme: { role: "member", teams: ["core", "docs"] } },
    });
    expect(roleOf(member, orgRepo())).toBe("read"); // base role
    expect(roleOf(member, orgRepo({ teams: { docs: "triage" } }))).toBe(
      "triage",
    );
    expect(
      roleOf(member, orgRepo({ teams: { docs: "triage", core: "maintain" } })),
    ).toBe("maintain");
    expect(
      roleOf(member, orgRepo({ baseRole: "write", teams: { docs: "triage" } })),
    ).toBe("write");
    expect(
      roleOf(
        member,
        orgRepo({
          collaborators: grants({ mo: { role: "admin", refs: undefined } }),
        }),
      ),
    ).toBe("admin");
    expect(roleOf(member, orgRepo({ baseRole: null }))).toBeNull();
    expect(
      roleOf(
        user("oz", { orgs: { Acme: { role: "owner", teams: [] } } }),
        orgRepo({ baseRole: null }),
      ),
    ).toBe("admin");
    // Membership of another org gives nothing here.
    expect(
      roleOf(
        user("mo", { orgs: { other: { role: "owner", teams: ["core"] } } }),
        orgRepo({ teams: { core: "write" } }),
      ),
    ).toBeNull();
  });
  it("gives owners admin, case-insensitively, and the owner of a Bot its repos", () => {
    expect(roleOf(user("ada"), userRepo())).toBe("admin");
    expect(roleOf(user("bob"), userRepo())).toBeNull();
    expect(
      roleOf(
        user("Bob"),
        userRepo({
          collaborators: grants({ bob: { role: "write", refs: undefined } }),
        }),
      ),
    ).toBe("write");
    expect(
      roleOf(user("ada"), userRepo({ owner: "ci-bot", botOwner: "Ada" })),
    ).toBe("admin");
  });
  it("gives site admins admin everywhere", () => {
    expect(
      roleOf(user("root", { siteAdmin: true }), orgRepo({ baseRole: null })),
    ).toBe("admin");
  });
});

describe("can", () => {
  const scoped = orgRepo({
    baseRole: null,
    collaborators: grants({
      alice: { role: "write", refs: ["refs/heads/agents/alice/**"] },
      rita: { role: "read", refs: undefined },
    }),
  });
  const alice = bot("alice", "acme");
  it("hides private repos: 404 to outsiders, 401 to anonymous", () => {
    expect(can(user("eve"), scoped, "contents:read")).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(can(anon, scoped, "contents:read")).toMatchObject({
      ok: false,
      status: 401,
    });
  });
  it("orders roles against the action table", () => {
    const rita = bot("rita", "acme");
    expect(can(rita, scoped, "contents:read")).toEqual({
      ok: true,
      role: "read",
    });
    expect(can(rita, scoped, "issues:write").ok).toBe(true); // readers open issues
    expect(can(rita, scoped, "contents:write")).toMatchObject({
      ok: false,
      status: 403,
      reason: "pushing to this repository needs the write role (you have read)",
      hint: "open a pull request or ask an admin for write access",
      readOnly: true,
    });
    expect(can(rita, scoped, "issues:triage")).toMatchObject({
      ok: false,
      status: 403,
    });
    const m = orgRepo({
      collaborators: grants({ mia: { role: "maintain", refs: undefined } }),
    });
    expect(can(user("mia"), m, "settings:write").ok).toBe(true);
    expect(can(user("mia"), m, "members:admin")).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(can(user("mia"), m, "hooks:admin").ok).toBe(false);
  });
  it("says in plain words what was tried and the role it needs, never an action's internal name", () => {
    const w = orgRepo({
      collaborators: grants({ wes: { role: "write", refs: undefined } }),
    });
    // gh repo edit --default-branch as a writer (PATCH /repos/:o/:r: members:admin).
    const d = can(user("wes"), w, "members:admin");
    expect(d).toEqual({
      ok: false,
      status: 403,
      reason:
        "administering this repository (its settings, access or deletion) needs the admin role (you have write)",
    });
    expect(can(user("wes"), w, "settings:write")).toMatchObject({
      reason:
        "changing this repository's settings or branch protection needs the maintain role (you have write)",
    });
    // Every row has a phrase, and no refusal for a missing role names an action.
    for (const [action, rule] of Object.entries(ACTIONS)) {
      expect(rule.does.length, action).toBeGreaterThan(0);
      for (const role of ["read", "triage", "write", "maintain"] as const) {
        const r = can(
          user("pat"),
          orgRepo({
            collaborators: grants({ pat: { role, refs: undefined } }),
          }),
          action as Action,
        );
        if (!r.ok && r.status === 403) {
          expect(r.reason, `${action} as ${role}`).toBe(
            `${rule.does} needs the ${rule.min} role (you have ${role})`,
          );
          expect(r.reason).not.toMatch(/[a-z]+:[a-z]+/);
        }
      }
    }
  });
  it("limits agents to their ref patterns; refs/for is open to writers, refs/reviews to nobody", () => {
    expect(can(alice, scoped, "contents:write").ok).toBe(true); // coarse
    expect(
      can(alice, scoped, "contents:write", "refs/heads/agents/alice/x/y").ok,
    ).toBe(true);
    const d = can(alice, scoped, "contents:write", "refs/heads/feature");
    expect(d).toMatchObject({
      ok: false,
      status: 403,
      reason: "not permitted: outside this agent's ref scope",
    });
    expect(d.ok === false && d.hint).toMatch(/refs\/heads\/agents\/alice/);
    expect(can(alice, scoped, "contents:write", "refs/for/main").ok).toBe(true);
    expect(can(alice, scoped, "contents:write", "refs/reviews/3").ok).toBe(
      false,
    );
    expect(can(alice, scoped, "pulls:review", "refs/heads/main").ok).toBe(
      false,
    );
    expect(
      can(alice, scoped, "pulls:merge", "refs/heads/agents/alice/x").ok,
    ).toBe(true);
  });
  it("drops grant ref patterns when another source already gives write", () => {
    const r = orgRepo({
      baseRole: "write",
      collaborators: grants({
        alice: { role: "write", refs: ["refs/heads/agents/alice/**"] },
      }),
    });
    const member = bot("alice", "acme", {
      orgs: { acme: { role: "member", teams: [] } },
    });
    expect(can(member, r, "contents:write", "refs/heads/feature").ok).toBe(
      true,
    );
  });
  it("refuses direct writes to protected refs, admins included, but lets merges through", () => {
    const root = user("root", { siteAdmin: true });
    const d = can(root, orgRepo(), "contents:write", "refs/heads/main");
    expect(d).toMatchObject({ ok: false, status: 403 });
    expect(d.ok === false && d.reason).toMatch(
      /^protected: merge a pull request instead/,
    );
    expect(can(root, orgRepo(), "contents:write", "refs/heads/dev").ok).toBe(
      true,
    );
    expect(can(root, orgRepo(), "pulls:merge", "refs/heads/main").ok).toBe(
      true,
    );
  });
  it("intersects fine-grained tokens with the role", () => {
    const owner = (token: Subject["token"]) =>
      user("oz", { orgs: { acme: { role: "owner", teams: [] } }, token });
    const t = {
      id: "t1",
      permissions: { contents: "read" as const },
      repositories: ["acme/WIDGETS"],
      expiresAt: null,
    };
    expect(can(owner(t), orgRepo(), "contents:read")).toEqual({
      ok: true,
      role: "admin",
    });
    expect(can(owner(t), orgRepo(), "metadata:read").ok).toBe(true);
    expect(
      can(owner(t), orgRepo(), "contents:write", "refs/heads/dev"),
    ).toMatchObject({
      ok: false,
      status: 403,
      reason: "token lacks contents:write",
    });
    expect(can(owner(t), orgRepo(), "issues:read")).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      can(
        owner({ ...t, repositories: ["acme/other"] }),
        orgRepo(),
        "contents:read",
      ),
    ).toMatchObject({ ok: false, status: 404 });
    expect(
      can(
        owner({ ...t, repositories: "all", expiresAt: Date.now() - 1 }),
        orgRepo(),
        "contents:read",
      ),
    ).toMatchObject({ ok: false, status: 401 });
    // A token never widens: a reader's write token still can't write.
    const reader = bot("rita", "acme", {
      token: {
        id: "t2",
        permissions: { contents: "write" },
        repositories: "all",
        expiresAt: null,
      },
    });
    expect(can(reader, scoped, "contents:write").ok).toBe(false);
    // Token ref patterns narrow further.
    const narrow = owner({
      id: "t3",
      permissions: { contents: "write" },
      repositories: "all",
      expiresAt: null,
      refs: ["refs/heads/bot/**"],
    });
    expect(
      can(narrow, orgRepo(), "contents:write", "refs/heads/bot/a").ok,
    ).toBe(true);
    expect(can(narrow, orgRepo(), "contents:write", "refs/heads/dev").ok).toBe(
      false,
    );
  });
});

describe("anonymous", () => {
  it("reads public repositories and does nothing else", () => {
    const pub = orgRepo({ visibility: "public" });
    expect(can(anon, pub, "contents:read").ok).toBe(true);
    expect(can(anon, pub, "pulls:write")).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(can(anon, pub, "issues:write")).toMatchObject({
      ok: false,
      status: 401,
    });
  });
});

describe("can(): branch protection rules (RepoPolicy.protection)", () => {
  const rule = (extra: Partial<ProtectionSummary> = {}): ProtectionSummary => ({
    pattern: "refs/heads/main",
    pr: true,
    bypass: [],
    enforceAdmins: true,
    lock: false,
    deletions: false,
    forcePushes: false,
    linearHistory: false,
    ...extra,
  });
  const writer = user("walt");
  const repo = (
    p: ProtectionSummary[],
    protectedList = p.map((x) => x.pattern),
  ) =>
    orgRepo({
      protected: protectedList,
      protection: p,
      collaborators: grants({
        walt: { role: "write", refs: undefined },
        ann: { role: "admin", refs: undefined },
      }),
    });
  const ann = user("ann");
  const w = (s: Subject, r: RepoPolicy, ref = "refs/heads/main", opts = {}) =>
    can(s, r, "contents:write", ref, opts);

  it("a protected pattern without a summary keeps the migrated rule", () => {
    const r = orgRepo({
      protected: ["refs/heads/main"],
      collaborators: grants({ walt: { role: "write", refs: undefined } }),
    });
    expect(w(writer, r)).toMatchObject({
      ok: false,
      reason: stringMatching(/^protected: merge a pull request instead/),
    });
    expect(w(writer, r, "refs/heads/main", { delete: true })).toMatchObject({
      ok: false,
      reason: "protected: deleting it is not allowed",
    });
  });
  it("pr: false lets writers push directly; pr: true refuses them", () => {
    expect(w(writer, repo([rule({ pr: false })]))).toEqual({
      ok: true,
      role: "write",
    });
    expect(w(writer, repo([rule()])).ok).toBe(false);
  });
  it("bypass lets a listed login push, reported as a bypass", () => {
    expect(w(writer, repo([rule({ bypass: ["WALT"] })]))).toEqual({
      ok: true,
      role: "write",
      bypass: "refs/heads/main",
    });
    expect(w(user("rita"), repo([rule({ bypass: ["walt"] })])).ok).toBe(false);
  });
  it("enforceAdmins: off lets repository admins through (role, not token permission)", () => {
    expect(w(ann, repo([rule({ enforceAdmins: false })]))).toEqual({
      ok: true,
      role: "admin",
      bypass: "refs/heads/main",
    });
    expect(w(ann, repo([rule()])).ok).toBe(false);
    expect(w(writer, repo([rule({ enforceAdmins: false })])).ok).toBe(false);
  });
  it("lock refuses everyone, bypass and admins included, deletions too", () => {
    const r = repo([
      rule({
        lock: true,
        bypass: ["walt"],
        enforceAdmins: false,
        deletions: true,
      }),
    ]);
    expect(w(writer, r)).toMatchObject({
      ok: false,
      reason: "protected: the branch is locked",
    });
    expect(w(ann, r, "refs/heads/main", { delete: true })).toMatchObject({
      ok: false,
      reason: "protected: the branch is locked",
    });
  });
  it("deletions: its own check, allowed only by allow_deletions", () => {
    expect(
      w(writer, repo([rule({ deletions: true })]), "refs/heads/main", {
        delete: true,
      }),
    ).toEqual({ ok: true, role: "write" });
    expect(
      w(writer, repo([rule({ bypass: ["walt"] })]), "refs/heads/main", {
        delete: true,
      }),
    ).toMatchObject({ ok: false });
  });
  it("the most specific pattern decides; list order doesn't matter", () => {
    const loose = rule({ pattern: "refs/heads/**", pr: true });
    const exact = rule({ pattern: "main", pr: false });
    expect(w(writer, repo([loose, exact]))).toEqual({
      ok: true,
      role: "write",
    });
    expect(w(writer, repo([exact, loose]))).toEqual({
      ok: true,
      role: "write",
    });
    expect(w(writer, repo([loose, exact]), "refs/heads/dev").ok).toBe(false);
  });
  it("bypass never widens a token or an agent's ref scope", () => {
    const token = {
      id: "t",
      permissions: { contents: "read" as const },
      repositories: "all" as const,
      expiresAt: null,
    };
    expect(
      w(user("walt", { token }), repo([rule({ bypass: ["walt"] })])),
    ).toMatchObject({ ok: false, reason: "token lacks contents:write" });
    const narrow = {
      id: "t",
      permissions: { contents: "write" as const },
      repositories: "all" as const,
      expiresAt: null,
      refs: ["refs/heads/walt/**"],
    };
    expect(
      w(user("walt", { token: narrow }), repo([rule({ bypass: ["walt"] })])),
    ).toMatchObject({ ok: false, reason: stringMatching(/ref scope/) });
    const scoped = orgRepo({
      protected: ["refs/heads/main"],
      protection: [rule({ bypass: ["walt"] })],
      baseRole: null,
      collaborators: grants({
        walt: { role: "write", refs: ["refs/heads/walt/**"] },
      }),
    });
    expect(w(writer, scoped)).toMatchObject({
      ok: false,
      reason: stringMatching(/ref scope/),
    });
  });
});

// ---- canDecide (delegation: program projects/platform/notebooks/delegation.md) ----
import { canDecide, type DecisionFacts, type Decider } from "../src/auth/can";

describe("canDecide", () => {
  const P = (id: number, login: string) => ({ id, login });
  const lee = P(1, "lee"),
    bot = P(2, "bot"),
    kim = P(3, "kim"),
    ana = P(4, "ana");
  const dec = (over: Partial<DecisionFacts> = {}): DecisionFacts => ({
    kind: "merge",
    ref: "refs/heads/main",
    state: "open",
    asked_of: lee,
    holder: lee,
    chain: [],
    author: { login: "bot", id: 2 },
    ...over,
  });
  const as = (
    p: { id: number; login: string },
    over: Partial<Decider> = {},
  ): Decider => ({ ...p, type: "User", owner: null, role: "write", ...over });

  it("only the holder decides; approval by a writer counts", () => {
    expect(canDecide(dec(), as(kim), "approve")).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(canDecide(dec(), as(lee), "approve")).toEqual({
      ok: true,
      counts: true,
    });
  });
  it("the author never approves, delegated or not, through any chain", () => {
    const chain = [
      { from: lee, to: kim },
      { from: kim, to: bot },
    ];
    expect(
      canDecide(dec({ holder: bot }), as(bot, { type: "Bot" }), "approve").ok,
    ).toBe(false);
    expect(
      canDecide(
        dec({ holder: bot, chain }),
        as(bot, { type: "Bot" }),
        "approve",
      ).ok,
    ).toBe(false);
  });
  it("the author's own Bots are the author's side; an agent's owner and its sibling agents are not", () => {
    // A person doesn't approve their own work through their own agent.
    const bySelfsBot = dec({
      author: { login: "ana", id: 4 },
      holder: bot,
      chain: [{ from: lee, to: bot }],
    });
    expect(
      canDecide(bySelfsBot, as(bot, { type: "Bot", owner: "ana" }), "approve")
        .ok,
    ).toBe(false);
    // ana owns bot, the author: her review of her agent's work counts.
    const byBot = dec({
      author: { login: "bot", id: 2 },
      holder: ana,
      chain: [{ from: lee, to: ana }],
    });
    expect(canDecide(byBot, as(ana), "approve")).toEqual({
      ok: true,
      counts: true,
    });
    // bot2, also ana's, reviews bot's work: another principal, and it counts.
    const sib = P(5, "bot2");
    expect(
      canDecide(
        dec({ holder: sib, chain: [{ from: lee, to: sib }] }),
        as(sib, { type: "Bot", owner: "ana" }),
        "approve",
      ),
    ).toEqual({ ok: true, counts: true });
  });
  it("a re-registered author login (another id) isn't the author", () => {
    expect(
      canDecide(dec({ holder: P(9, "bot") }), as(P(9, "bot")), "approve").ok,
    ).toBe(true);
  });
  it("the author's own Bot is matched by the owner's id where both ids are known, by login only on old rows", () => {
    const byAna = (id: number | null) =>
      dec({
        author: { login: "ana", id },
        holder: bot,
        chain: [{ from: lee, to: bot }],
      });
    // Owner id 4 is ana's: refused, whatever login the Bot kept.
    expect(
      canDecide(
        byAna(4),
        as(bot, { type: "Bot", owner: "ana", ownerId: 4 }),
        "approve",
      ).ok,
    ).toBe(false);
    expect(
      canDecide(
        byAna(4),
        as(bot, { type: "Bot", owner: "old-name", ownerId: 4 }),
        "approve",
      ).ok,
    ).toBe(false);
    // "ana" re-registered (id 40): the Bot's owner id 4 is someone else, so its approval counts.
    expect(
      canDecide(
        byAna(40),
        as(bot, { type: "Bot", owner: "ana", ownerId: 4 }),
        "approve",
      ),
    ).toEqual({ ok: true, counts: true });
    // Old rows without ids (either side) fall back to the login.
    expect(
      canDecide(
        byAna(null),
        as(bot, { type: "Bot", owner: "Ana", ownerId: 4 }),
        "approve",
      ).ok,
    ).toBe(false);
    expect(
      canDecide(byAna(4), as(bot, { type: "Bot", owner: "Ana" }), "approve").ok,
    ).toBe(false);
    expect(
      canDecide(byAna(4), as(bot, { type: "Bot", owner: "kim" }), "approve"),
    ).toEqual({ ok: true, counts: true });
  });
  it("a decision delegated back to the author is refused on any ref (no self-approval exception)", () => {
    const onAgents = dec({
      ref: "refs/heads/agents/x",
      holder: bot,
      chain: [{ from: lee, to: bot }],
    });
    expect(
      canDecide(onAgents, as(bot, { type: "Bot" }), "approve"),
    ).toMatchObject({ ok: false, status: 403 });
  });
  it("no role is raised: a reader can't approve a merge; a reader's review approval doesn't count", () => {
    const d = dec({ holder: kim, chain: [{ from: lee, to: kim }] });
    expect(canDecide(d, as(kim, { role: "read" }), "approve")).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      canDecide({ ...d, kind: "review" }, as(kim, { role: "read" }), "approve"),
    ).toMatchObject({ ok: true, counts: false });
  });
  it("delegation: ≤3 hops, no cycles, not to oneself; take back by a delegator only", () => {
    const d = dec({ holder: kim, chain: [{ from: lee, to: kim }] });
    expect(canDecide(d, as(kim), "delegate", { to: lee }).ok).toBe(false);
    expect(canDecide(d, as(kim), "delegate", { to: kim }).ok).toBe(false);
    expect(canDecide(d, as(kim), "delegate", { to: ana }).ok).toBe(true);
    const full = dec({
      holder: P(7, "z"),
      chain: [
        { from: lee, to: kim },
        { from: kim, to: ana },
        { from: ana, to: P(7, "z") },
      ],
    });
    expect(
      canDecide(full, as(P(7, "z")), "delegate", { to: P(8, "y") }).ok,
    ).toBe(false);
    expect(canDecide(d, as(lee), "take_back").ok).toBe(true);
    expect(canDecide(d, as(ana), "take_back").ok).toBe(false);
    expect(
      canDecide({ ...d, state: "approved" }, as(kim), "approve"),
    ).toMatchObject({ status: 409 });
  });
});

import { legacyVerdictCounts } from "../src/repo/decisions";
import { stringMatching } from "./matchers";

describe("legacy verdicts (no reviewer id kept)", () => {
  it("don't count from the author or the author's own Bot; others (a Bot author's owner included) still count", () => {
    const u = (login: string) => ({ login, kind: "user", owner: null });
    expect(
      legacyVerdictCounts(
        { login: "Bot1", kind: "agent", owner: "ana" },
        { login: "bot1" },
      ),
    ).toBe(false);
    expect(
      legacyVerdictCounts(
        { login: "anaBot", kind: "agent", owner: "Ana" },
        { login: "ana" },
      ),
    ).toBe(false);
    expect(
      legacyVerdictCounts(
        { login: "kimBot", kind: "agent", owner: "kim" },
        { login: "ana" },
      ),
    ).toBe(true);
    expect(
      legacyVerdictCounts(
        { login: "anaBot", kind: "agent", owner: null },
        { login: "ana" },
      ),
    ).toBe(true);
    expect(legacyVerdictCounts(u("ana"), { login: "bot1" })).toBe(true);
    expect(legacyVerdictCounts(u("kim"), { login: "lee" })).toBe(true);
  });
});

describe("a stored grant fails closed", () => {
  const stored = (refs: string[] | null | undefined) =>
    storedGrant({
      permissions: { contents: "write" },
      repositories: "all",
      expiresAt: null,
      ...(refs === undefined ? {} : { refs }),
    });
  const writer = userRepo({
    collaborators: grants({ ag: { role: "write", refs: undefined } }),
  });
  const agent = (refs: string[] | null | undefined) =>
    bot("ag", "Ada", { grant: stored(refs) });

  it("keeps a stored empty refs list: it allows no ref, never every ref", () => {
    expect(stored([]).refs).toEqual([]);
    expect(
      can(agent([]), writer, "contents:write", "refs/heads/feature"),
    ).toMatchObject({ ok: false, status: 403 });
  });
  it("reads null or absent refs as no ref restriction", () => {
    expect("refs" in stored(null)).toBe(false);
    expect("refs" in stored(undefined)).toBe(false);
    expect(
      can(agent(null), writer, "contents:write", "refs/heads/feature").ok,
    ).toBe(true);
  });
  it("lets no child of a grant that allows no ref ask for any", () => {
    expect(exceeds(stored(undefined), stored([]))).toBe(
      "refs: the creator's grant allows no refs",
    );
    expect(exceeds(stored([]), stored([]))).toBeNull();
  });
});

describe("a login named like an Object property (`constructor`)", () => {
  it("is a collaborator only by its own grant", () => {
    const granted = userRepo({
      collaborators: new Map([
        ["constructor", { role: "write" as const, refs: undefined }],
      ]),
    });
    expect(roleOf(user("constructor"), granted)).toBe("write");
    expect(can(user("Constructor"), granted, "contents:write").ok).toBe(true);
    expect(association(user("constructor"), granted)).toBe("COLLABORATOR");
  });
  it("has no role without one", () => {
    const repo = userRepo({
      collaborators: grants({ cy: { role: "write", refs: undefined } }),
    });
    expect(roleOf(user("constructor"), repo)).toBeNull();
    expect(can(user("constructor"), repo, "contents:read").ok).toBe(false);
    expect(association(user("constructor"), repo)).toBe("NONE");
    expect(roleOf(user("tostring"), repo)).toBeNull();
  });
});

describe("an action that isn't one", () => {
  it("is refused, even as a name every object has", () => {
    // The owner of the repository, who would pass any real action.
    const ada = user("Ada");
    for (const a of ["constructor", "toString", "__proto__", "nope"])
      expect(can(ada, userRepo(), a as Action)).toMatchObject({
        ok: false,
        status: 403,
      });
    expect(can(ada, userRepo(), "contents:write").ok).toBe(true);
  });
});

describe("an agent's ended work, refs/heads/ended/<login>/<time>", () => {
  const scoped = orgRepo({
    baseRole: null,
    collaborators: grants({
      alice: { role: "write", refs: ["refs/heads/agents/alice/**"] },
      rita: { role: "read", refs: undefined },
      "acme/reviewer": { role: "write", refs: ["refs/heads/x/**"] },
    }),
  });
  const alice = bot("alice", "acme");
  const create = { create: true };
  const at = (s: Subject, ref: string, opts = {}) =>
    can(s, scoped, "contents:write", ref, opts);

  it("its own new ref, outside its ref scope, with minutes or seconds", () => {
    expect(at(alice, "refs/heads/ended/alice/20261214T1200Z", create).ok).toBe(
      true,
    );
    expect(
      at(alice, "refs/heads/ended/Alice/20261214T120059Z", create).ok,
    ).toBe(true);
    expect(
      at(
        bot("acme/reviewer", "acme"),
        "refs/heads/ended/acme/reviewer/20261214T1200Z",
        create,
      ).ok,
    ).toBe(true);
    // The rest of its scope is as it was.
    expect(at(alice, "refs/heads/feature", create)).toMatchObject({
      ok: false,
      status: 403,
    });
  });
  it("never updates, forces or deletes one", () => {
    expect(at(alice, "refs/heads/ended/alice/20261214T1200Z")).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      at(alice, "refs/heads/ended/alice/20261214T1200Z", { delete: true }),
    ).toMatchObject({ ok: false, status: 403 });
  });
  it("never another's, and only with a time", () => {
    for (const ref of [
      "refs/heads/ended/bob/20261214T1200Z",
      "refs/heads/ended/alice/today",
      "refs/heads/ended/alice",
      "refs/heads/ended/20261214T1200Z",
      "refs/heads/ended/alice/x/20261214T1200Z",
    ])
      expect(at(alice, ref, create), ref).toMatchObject({
        ok: false,
        status: 403,
      });
  });
  it("only where it may write at all, and protection still applies", () => {
    expect(
      at(bot("rita", "acme"), "refs/heads/ended/rita/20261214T1200Z", create),
    ).toMatchObject({ ok: false, status: 403 });
    const lock: ProtectionSummary = {
      pattern: "refs/heads/ended/**",
      pr: false,
      bypass: [],
      enforceAdmins: true,
      lock: true,
      deletions: false,
      forcePushes: false,
      linearHistory: false,
    };
    const locked = orgRepo({
      ...scoped,
      protected: ["refs/heads/ended/**"],
      protection: [lock],
    });
    expect(
      can(
        alice,
        locked,
        "contents:write",
        "refs/heads/ended/alice/20261214T1200Z",
        create,
      ),
    ).toMatchObject({
      ok: false,
      status: 403,
      reason: "protected: the branch is locked",
    });
  });
  it("a fine-grained token's own refs still narrow it", () => {
    const narrowed = bot("alice", "acme", {
      token: {
        id: "t1",
        permissions: { contents: "write" },
        repositories: "all",
        expiresAt: null,
        refs: ["refs/heads/x"],
      },
    });
    expect(
      at(narrowed, "refs/heads/ended/alice/20261214T1200Z", create),
    ).toMatchObject({ ok: false, status: 403 });
  });
  it("is the agents' rule: a person's writes there are as anywhere", () => {
    const admin = user("root", { siteAdmin: true });
    expect(
      can(
        admin,
        scoped,
        "contents:write",
        "refs/heads/ended/alice/20261214T1200Z",
      ).ok,
    ).toBe(true);
  });
});

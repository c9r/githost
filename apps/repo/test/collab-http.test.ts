// The issues and pulls handlers through the Domain's fetch: the route table matched, can() asked
// once, Acting built from its answer, one op. Tenant and the directory are fakes on the ports.
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { AGENT_IDS } from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import * as StreamOps from "../src/inbox/stream/stream-ops.ts";
import type * as Issues from "../src/issues/issues.ts";
import type * as Merge from "../src/merge/merge.ts";
import type * as Decisions from "../src/decisions/decisions.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import * as SaidClient from "../src/said/said-client.ts";
import type * as Status from "../src/tenant/status/status.ts";
import { applyDirectory } from "./directory.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as Rules from "./fixtures/rules.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as MergeQueueSql from "../src/merge-queue/merge-queue-sql.ts";
import { MAX_REQUESTED } from "../src/pulls/pulls.ts";
import { CI_FIXTURES } from "./fixtures/ci.ts";
import { CI_RUN_FIXTURES, CI_RUNS_WORLD } from "./fixtures/ci-runs.ts";
import { PROTECTION_FIXTURES } from "./fixtures/protection.ts";
import { COLLAB_FIXTURES } from "./fixtures/collab.ts";
import { COMMITS_FIXTURES } from "./fixtures/commits.ts";
import { WATCHES_FIXTURES } from "./fixtures/watches.ts";
import { FORKS_FIXTURES } from "./fixtures/forks.ts";
import { OVERLAPS_FIXTURES } from "./fixtures/overlaps.ts";
import { ACCOUNTS, REPOS, type Caller } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";

const OWNER = 11;
const OTHER = 22;
const MEMBER = 33;
/** An agent of OWNER's that owns a repository. */
const AGENT_OWNED = 44;

interface Fakes {
  readonly calls: string[];
  /** What the fake Inbox was delivered: `<accountId> <reason or look>`, in order. */
  readonly told: string[];
  readonly ports: Repo.Ports;
  /** Set to make the Tenant's team expansion throw. */
  readonly failing: { teams: boolean };
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
  /** The owner org's teams by slug, read at each call as a live Tenant would answer. */
  teams: ReadonlyMap<string, readonly number[]> = new Map(),
  /** An account's collaborator grant's ref patterns, when it has one. */
  scoped: ReadonlyMap<number, readonly string[]> = new Map(),
  /** Those the Tenant says can't be assigned or asked here (everyone else can). */
  unassignable: ReadonlySet<number> = new Set(),
  /** Those the directory says are revoked or retired. */
  ended: ReadonlySet<number> = new Set(),
): Fakes {
  const calls: string[] = [];
  const told: string[] = [];
  const failing = { teams: false };
  return {
    calls,
    told,
    failing,
    ports: {
      beacon: NO_BEACON,
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: NO_WEBHOOKS,
      forks: unusedForks,
      jobs: NO_JOBS,
      planner: NO_PLANNER,
      tenant: {
        // Only repo's check of whom a write names asks it (assignable, or people for a decision).
        roles: async (_t, body) => {
          if (body.assignable !== true && body.people !== true)
            throw new Error("no roles batch here");
          const only =
            body.assignable === true
              ? "assignable"
              : body.granted === true
                ? "granted people"
                : "people";
          calls.push(`${only} ${body.accounts.join(",")}`);
          return {
            roles: body.repos.flatMap((repoId) =>
              body.accounts
                .filter((accountId) => !unassignable.has(accountId))
                .map((accountId) => ({
                  repoId,
                  accountId,
                  role: "write" as const,
                })),
            ),
          };
        },
        role: async (_t, q) => {
          calls.push(`role ${String(q.accountId)}`);
          return {
            role: roles.get(q.accountId) ?? null,
            inside: (roles.get(q.accountId) ?? null) !== null,
            epoch: 1,
            refs: [...scoped]
              .filter(([id]) => id === q.accountId)
              .map(([accountId, patterns]) => ({
                accountId,
                login: "u" + String(accountId),
                patterns,
              })),
            paths: [],
            // Production's answer for an unrestricted agent (and ignored for a person).
            countsAs: null,
            cappedBy: null,
            grantVersion: 0,
            grant: null,
            stopped: null,
            teams: [],
          };
        },
        grant: () => Promise.reject(new Error("no grant reads here")),
        reserve: async () => ({ ok: true, reservationId: "res-1" }),
        chargeCi: () => Promise.resolve(),
        places: () => Promise.reject(new Error("no places here")),
        admitCi: () => Promise.resolve({ ok: true as const }),
        settle: async (_t, s) => {
          calls.push(`settle ${s.id}`);
        },
        usage: () =>
          Promise.resolve({
            limits: { unlimited: true as const, plan: "none" },
            usage: {
              storageBytes: 0,
              reservedBytes: 0,
              repoCount: 0,
              ciSeconds: 0,
              period: "",
              engineSeconds: 0,
            },
            warnings: [],
          }),
        teamIds: async () => [],
        owns: async () => false,
        issueTypes: async () => [],
        approvers: async () => [],
        expandTeams: async (_t, slugs, _actor, after) => {
          calls.push(
            `expandTeams ${slugs.join(",")}${after === 0 ? "" : " after " + String(after)}`,
          );
          if (failing.teams) throw new Error("the Tenant is down");
          const all = [...new Set(slugs.flatMap((l) => teams.get(l) ?? []))]
            .filter((id) => id > after)
            .sort((x, y) => x - y);
          const members = all.slice(0, 100);
          return {
            members,
            next: all.length > 100 ? (members.at(-1) ?? null) : null,
          };
        },
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
        removeStatus: async (homeId, statusId, from) => {
          calls.push(
            `removeStatus ${String(homeId)}/${String(statusId)} r${String(from.repoId)} by ${String(from.by)}`,
          );
        },
        audit: () => Promise.resolve(),
        unlist: async (_t, repoId) => {
          calls.push(`unlist ${String(repoId)}`);
        },
      },
      engine: noEngine,
      inbox: {
        deliver: async (a, b) => {
          for (const { applied } of StreamOps.parse(b).events)
            if (applied?.kind === "delivery")
              told.push(
                `${String(a)} ${applied.delivery.look ? "look" : (applied.delivery.reason ?? "look")}`,
              );
          return { acked: b.events.at(-1)?.seq ?? 0, refused: [] };
        },
      },
      directory: {
        claimWiki: () => Promise.reject(new Error("unused")),
        settle: () => Promise.reject(new Error("unused")),
        restore: async (repoId) => {
          calls.push(`restore ${String(repoId)}`);
        },
        liveRepos: async (ids: readonly number[]) => new Set(ids),
        wikiOf: async () => null,
        markDeleted: async (repoId) => {
          calls.push(`markDeleted ${String(repoId)}`);
        },
        release: async (repoId) => {
          calls.push(`release ${String(repoId)}`);
        },
        placeholders: () => Promise.resolve(new Map()),
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        logins: async () => new Map(),
        move: async () => "moved" as const,
        ended: async (ids) => {
          calls.push(`ended ${ids.join(",")}`);
          return new Set(ids.filter((id) => ended.has(id)));
        },
        siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
        askHearers: () =>
          Promise.resolve({ owner: null, saver: null, people: [] }),
        takenNames: async () => new Set<string>(),
        ids: async () => new Map<string, number>(),
        rename: () => Promise.resolve("renamed" as const),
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
  credential: { kind: "signed-in" },
  session: null,
});

let next = 1000;

async function repo(
  visibility: Repo.Visibility,
  f: Fakes,
  /** The owner, when not OWNER: an agent's repository, whose payer stays OWNER. */
  ownerId = OWNER,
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
      ownerId,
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

/** Run the object's alarms: what's due, and what that queues. One for later stays set, so not until none is. */
async function drained(stub: DurableObjectStub<RepoDomain>): Promise<void> {
  for (let i = 0; i < 10 && (await runDurableObjectAlarm(stub)); i++);
}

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
    // Nobody signed in has no subscription; the page read carries the caller's own, and why.
    expect(read.viewer.subscription).toBeNull();
    const owners = (await call(stub, OWNER, "GET", "/issues/1/page"))
      .body as Issues.PageRead;
    expect(owners.viewer.subscription).toMatchObject({
      subscribed: true,
      reason: "author",
    });
    expect(
      (
        await call(stub, OWNER, "PUT", "/issues/1/subscription", {
          subscribed: false,
        })
      ).status,
    ).toBe(200);
    const after = (await call(stub, OWNER, "GET", "/issues/1/page"))
      .body as Issues.PageRead;
    expect(after.viewer.subscription).toMatchObject({
      subscribed: false,
      reason: "manual",
    });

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

    const like = await call(
      stub,
      null,
      "GET",
      "/issues/similar?title=Header+overlaps",
    );
    expect(like.body).toEqual({
      items: [{ number: 1, title: "The header overlaps", isPull: false }],
    } satisfies Issues.Similar);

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

describe("the program a person acted through (githost#112)", () => {
  /** Headers for OWNER's personal token named "agent-programs". */
  async function throughProgram(): Promise<Record<string, string>> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user(OWNER),
        credential: {
          kind: "token",
          id: "t-1",
          expiresAt: null,
          via: "agent-programs",
          viaApp: 4242,
        },
      },
    });
    return {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    };
  }

  it("is kept on what they write and do through it, and on nothing they do themselves", async () => {
    const f = fakes(new Map());
    const { stub } = await repo("public", f);
    const opened = await stub.fetch("https://repo/issues", {
      method: "POST",
      headers: await throughProgram(),
      body: JSON.stringify({ title: "Keep the sandbox", body: "" }),
    });
    expect(opened.status).toBe(201);
    // The token's app id, as auth puts it in the seal: the same for every act through it.
    const viaApp = 4242;
    expect((await opened.json<Issues.Val>()).author).toEqual({
      accountId: OWNER,
      ownerId: null,
      via: "agent-programs",
      viaApp,
    });
    const programs = await stub.fetch("https://repo/issues/1/comments", {
      method: "POST",
      headers: await throughProgram(),
      body: JSON.stringify({ body: "From the program." }),
    });
    expect(programs.status).toBe(201);
    await programs.body?.cancel();
    expect(
      (await call(stub, OWNER, "POST", "/issues/1/comments", { body: "Mine." }))
        .status,
    ).toBe(201);
    const closed = await stub.fetch("https://repo/issues/1", {
      method: "PATCH",
      headers: await throughProgram(),
      body: JSON.stringify({ state: "closed" }),
    });
    expect(closed.status).toBe(200);
    await closed.body?.cancel();
    const read = (await call(stub, OWNER, "GET", "/issues/1/page"))
      .body as Issues.PageRead;
    expect(read.issue.author.via).toBe("agent-programs");
    expect(read.issue.author.viaApp).toBe(viaApp);
    expect(
      read.timeline.head.map((item) =>
        item.kind === "comment"
          ? ["comment", item.comment.body, item.comment.author.via ?? null]
          : ["event", item.event.data.event, item.event.actor?.via ?? null],
      ),
    ).toEqual([
      ["comment", "From the program.", "agent-programs"],
      ["comment", "Mine.", null],
      ["event", "closed", "agent-programs"],
    ]);
  });
});

describe("cross-references over HTTP", () => {
  it("takes another Repo's cross-reference on repo's own claim only, and 404s an issue that isn't here", async () => {
    const f = fakes(new Map());
    const { stub } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/issues", { title: "T" });
    expect(opened.status).toBe(201);
    const source = {
      repoId: 900,
      number: 7,
      isPull: false,
      said: {
        title: "Wire it up",
        sentence: "Wire it up as acme/self#1 says.",
      },
    };
    const from = async (purpose: string): Promise<Record<string, string>> => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose, anonymous: true },
        })),
      "Content-Type": "application/json",
    });
    const post = async (
      headers: Record<string, string>,
      n: number,
    ): Promise<number> => {
      const res = await stub.fetch(
        "https://repo/issues/" + String(n) + "/cross-references",
        { method: "POST", headers, body: JSON.stringify(source) },
      );
      await res.arrayBuffer();
      return res.status;
    };
    expect([
      await post(await from("cross-reference"), 1),
      await post(await from("cross-reference"), 99),
      await post(await from("fork"), 1),
      await post(
        { ...(await as(OWNER)), "Content-Type": "application/json" },
        1,
      ),
    ]).toEqual([204, 404, 401, 401]);
  });

  it("records a public source's writer as the reference's actor, and a private one's as no one; being the actor confers nothing here", async () => {
    // A private target, and a writer (OTHER) with no access to it.
    const f = fakes(new Map());
    const { stub } = await repo("private", f);
    expect(
      (await call(stub, OWNER, "POST", "/issues", { title: "T" })).status,
    ).toBe(201);
    const headers = {
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "cross-reference", anonymous: true },
        })),
      "Content-Type": "application/json",
    };
    const post = async (source: unknown): Promise<number> => {
      const res = await stub.fetch("https://repo/issues/1/cross-references", {
        method: "POST",
        headers,
        body: JSON.stringify(source),
      });
      await res.arrayBuffer();
      return res.status;
    };
    const by = { accountId: OTHER, ownerId: null };
    expect(
      await post({
        repoId: 900,
        number: 7,
        isPull: false,
        said: { title: "Wire it up", sentence: "As acme/self#1 says." },
        by,
      }),
    ).toBe(204);
    // A private source sends no words, and a writer sent beside none is not taken.
    expect(await post({ repoId: 901, number: 8, isPull: false, by })).toBe(204);
    const actors = await runInDurableObject(
      stub,
      (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ actor_id: number | null }>(
            "SELECT actor_id FROM issue_events WHERE event = 'cross-referenced' ORDER BY event_id",
          )
          .toArray()
          .map((r) => r.actor_id),
    );
    expect(actors).toEqual([OTHER, null]);
    // The writer is only left out: no subscription here, and nothing told them.
    await drained(stub);
    const subscribed = await runInDurableObject(
      stub,
      (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec("SELECT 1 FROM issue_subscriptions WHERE account_id = ?", OTHER)
          .toArray().length,
    );
    expect(subscribed).toBe(0);
    expect(f.told.filter((t) => t.startsWith(String(OTHER) + " "))).toEqual([]);
  });
});

describe("team mentions over HTTP", () => {
  it("tells who's on a mentioned team at the write, a member who just joined included, in one call", async () => {
    const team = [OTHER];
    const f = fakes(new Map(), new Map([["core", team]]));
    const { stub } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "Ask @acme/core",
      mentionedTeams: ["core", "nobody"],
    });
    expect(opened.status).toBe(201);
    // MEMBER joins the team; the next mention reaches them, with no copy to go stale.
    team.push(MEMBER);
    const commented = await call(stub, OWNER, "POST", "/issues/1/comments", {
      body: "@acme/core, again",
      mentions: [OTHER],
      mentionedTeams: ["core"],
    });
    expect(commented.status).toBe(201);
    // A text that names no team costs no call.
    await call(stub, OTHER, "POST", "/issues/1/comments", { body: "Here." });
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([
      "expandTeams core,nobody",
      "expandTeams core",
    ]);
    await drained(stub);
    // Each Inbox's stream drains on its own, so the order across them is the alarm's.
    expect([...f.told].sort()).toEqual(
      [
        // Opened: the team; the author opened it, so has a look.
        `${String(OTHER)} team_mention`,
        `${String(OWNER)} look`,
        // A person mentioned by name is told it as a mention, not again as the team's; the
        // member who just joined is told as the team's.
        `${String(OTHER)} mention`,
        `${String(MEMBER)} team_mention`,
        `${String(OWNER)} look`,
        // A reply with no mentions tells the author.
        `${String(OWNER)} comment`,
        `${String(OTHER)} look`,
      ].sort(),
    );
    // Past ten teams, the rest are left out (main's readersOf), and the write goes ahead.
    f.calls.length = 0;
    const many = await call(stub, OWNER, "POST", "/issues/1/comments", {
      body: "Everyone",
      mentionedTeams: Array.from({ length: 12 }, (_, i) => "t" + String(i)),
    });
    expect(many.status).toBe(201);
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([
      "expandTeams " +
        Array.from({ length: 10 }, (_, i) => "t" + String(i)).join(","),
    ]);
  });

  it("tells a team from an edit that adds it, a pull request, a review's parts and a line comment, never from a draft", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]), new Map([["core", [OTHER]]]));
    const { stub, repoId } = await repo("public", f);
    /** One write by `who`, the team's expansions it asked for, and how many it told. */
    const tells = async (
      who: number,
      method: string,
      path: string,
      body: unknown,
    ) => {
      f.calls.length = 0;
      f.told.length = 0;
      const { status } = await call(stub, who, method, path, body);
      // Bounded: a pull's mergeability, with no engine here, is asked again and again.
      for (let i = 0; i < 4; i++) await runDurableObjectAlarm(stub);
      return {
        status,
        asked: f.calls.filter((c) => c.startsWith("expandTeams")),
        told: f.told.filter((t) => t.endsWith("team_mention")),
      };
    };
    const once = {
      asked: ["expandTeams core"],
      told: [`${String(OTHER)} team_mention`],
    };
    const none = { asked: [], told: [] };
    const named = { body: "@acme/core, look", mentionedTeams: ["core"] };

    expect(
      await tells(OWNER, "POST", "/issues", { title: "Wrap", body: "Later" }),
    ).toEqual({ status: 201, ...none });
    expect(await tells(OWNER, "PATCH", "/issues/1", named)).toEqual({
      status: 200,
      ...once,
    });
    // Already mentioned there: touching the text again tells no one twice.
    expect(
      await tells(OWNER, "PATCH", "/issues/1", {
        ...named,
        body: "@acme/core, look again",
      }),
    ).toEqual({ status: 200, ...none });

    expect(
      await tells(OWNER, "POST", "/pulls", {
        title: "Wrap the header",
        head: { ref: "wrap", oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
        ...named,
      }),
    ).toEqual({ status: 201, ...once });
    expect(
      await tells(OWNER, "POST", "/pulls", {
        title: "Wrap the footer",
        head: { ref: "wrap2", oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      }),
    ).toEqual({ status: 201, ...none });
    expect(await tells(OWNER, "PATCH", "/pulls/3", named)).toEqual({
      status: 200,
      ...once,
    });

    const line = { path: "a.ts", line: 1, ...named };
    // A team named in the summary and a comment is asked for, and told, once.
    expect(
      await tells(MEMBER, "POST", "/pulls/2/reviews", {
        event: "COMMENT",
        ...named,
        comments: [line],
      }),
    ).toEqual({ status: 201, ...once });
    expect(await tells(MEMBER, "POST", "/pulls/2/comments", line)).toEqual({
      status: 201,
      ...once,
    });

    // A draft tells no one until it's submitted.
    expect(
      await tells(MEMBER, "POST", "/pulls/2/reviews", {
        comments: [{ path: "a.ts", line: 1, body: named.body }],
      }),
    ).toEqual({ status: 201, ...none });
    expect(
      await tells(MEMBER, "POST", "/pulls/2/reviews/pending/events", {
        event: "COMMENT",
        mentionedTeams: ["core"],
      }),
    ).toEqual({ status: 200, ...once });

    // A review asked for, answered through its decision: the note is the review's body.
    await call(stub, OWNER, "POST", "/pulls/2/requested_reviewers", {
      reviewers: [MEMBER],
    });
    const asked = await call(stub, MEMBER, "GET", "/decisions?state=open");
    const [d] = (asked.body as { items: { id: number }[] }).items;
    expect(
      await tells(MEMBER, "POST", "/decisions/" + String(d?.id), {
        action: "feedback",
        // Only a delegate's `to` is read, and checked.
        to: OTHER,
        note: named.body,
        mentionedTeams: ["core"],
      }),
    ).toEqual({ status: 200, ...once });
    expect(
      f.calls.filter((c) => c.startsWith("people") || c.startsWith("ended")),
    ).toEqual([]);
  });

  it("tells everyone on a big team, the write's own call the first page and the rest from the queue", async () => {
    const big = Array.from({ length: 250 }, (_, i) => 5000 + i);
    // Some are on both teams, and one is mentioned by name too: each is told once.
    const f = fakes(
      new Map(),
      new Map([
        ["big", big],
        ["core", [OTHER, ...big.slice(90, 110)]],
      ]),
    );
    const { stub } = await repo("public", f);
    const named = big[200] ?? 0;
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "Ask everyone",
      mentions: [named],
      mentionedTeams: ["big", "core"],
    });
    expect(opened.status).toBe(201);
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([
      "expandTeams big,core",
    ]);
    for (let i = 0; i < 60 && f.told.length < 252; i++)
      await runDurableObjectAlarm(stub);
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([
      "expandTeams big,core",
      "expandTeams big,core after 5098",
      "expandTeams big,core after 5198",
    ]);
    expect([...f.told].sort()).toEqual(
      [
        `${String(OWNER)} look`,
        `${String(named)} mention`,
        ...[OTHER, ...big.filter((id) => id !== named)].map(
          (id) => `${String(id)} team_mention`,
        ),
      ].sort(),
    );
  });

  it("goes ahead when a team can't be expanded, and tells it once it can; asks nothing in an agent's repository", async () => {
    const f = fakes(new Map([[OWNER, "admin"]]), new Map([["core", [OTHER]]]));
    const { stub } = await repo("public", f);
    f.failing.teams = true;
    const down = await call(stub, OWNER, "POST", "/issues", {
      title: "Ask @acme/core",
      mentionedTeams: ["core"],
    });
    expect(down.status).toBe(201);
    /** Run the queue now, whatever is scheduled later included. */
    const drain = () =>
      runInDurableObject(stub, async (instance: RepoDomain, state) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      });
    await drain();
    expect(f.told.filter((t) => t.endsWith("team_mention"))).toEqual([]);
    f.failing.teams = false;
    for (let i = 0; i < 3; i++) await drain();
    expect(f.told.filter((t) => t.endsWith("team_mention"))).toEqual([
      `${String(OTHER)} team_mention`,
    ]);

    f.calls.length = 0;
    const agents = await repo("public", f, AGENT_OWNED);
    const opened = await call(agents.stub, OWNER, "POST", "/issues", {
      title: "Ask @bot/core",
      mentionedTeams: ["core"],
    });
    expect(opened.status).toBe(201);
    await drained(agents.stub);
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([]);
  });
});

describe("pulls over HTTP", () => {
  it("assigns only whom the Tenant says may be assigned, and asks to review only those given a role here", async () => {
    const f = fakes(
      new Map([[MEMBER, "write"]]),
      new Map(),
      new Map(),
      new Set([OTHER]),
    );
    const { stub, repoId } = await repo("public", f);
    const refusal = "cannot be assigned in this repository";
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "Wrap",
      assignees: [OTHER],
    });
    expect(opened.status).toBe(422);
    expect(JSON.stringify(opened.body)).toContain(
      "assignees: account 22 " + refusal,
    );
    const issue = await call(stub, OWNER, "POST", "/issues", {
      title: "Wrap",
      assignees: [MEMBER],
    });
    expect(issue.status).toBe(201);
    const n = String((issue.body as { number: number }).number);
    expect(
      (await call(stub, OWNER, "PATCH", "/issues/" + n, { assignees: [OTHER] }))
        .status,
    ).toBe(422);
    expect(
      (
        await call(stub, OWNER, "POST", "/issues/" + n + "/assignees", {
          assignees: [MEMBER, OTHER],
        })
      ).status,
    ).toBe(422);
    // Taking someone off asks nothing.
    const asked = f.calls.filter((c) => c.startsWith("assignable")).length;
    expect(
      (
        await call(stub, OWNER, "DELETE", "/issues/" + n + "/assignees", {
          assignees: [OTHER],
        })
      ).status,
    ).toBe(200);
    expect(f.calls.filter((c) => c.startsWith("assignable")).length).toBe(
      asked,
    );
    const pull = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const reviewers =
      "/pulls/" +
      String((pull.body as Pulls.Stored).issue.number) +
      "/requested_reviewers";
    const refused = await call(stub, OWNER, "POST", reviewers, {
      reviewers: [OTHER],
    });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain(
      "reviewers: account 22 isn't a person or agent with access to this repository",
    );
    // Asked by role, read included, and never by a public repository's openness.
    expect(f.calls.at(-1)).toBe("granted people 22");
    expect(
      (await call(stub, OWNER, "POST", reviewers, { reviewers: [MEMBER] }))
        .status,
    ).toBe(200);
  });

  it("dismisses a review only inside the caller's ref scope on the pull's base, as main did", async () => {
    const f = fakes(
      new Map([
        [MEMBER, "write"],
        [OTHER, "write"],
      ]),
      new Map(),
      new Map([[MEMBER, ["refs/heads/agent/*"]]]),
    );
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const reviews =
      "/pulls/" +
      String((opened.body as Pulls.Stored).issue.number) +
      "/reviews";
    const given = await call(stub, OTHER, "POST", reviews, {
      event: "REQUEST_CHANGES",
      body: "Not yet.",
    });
    expect(given.status).toBe(201);
    const id = String((given.body as { reviewId: number }).reviewId);
    const dismiss = (who: number) =>
      call(stub, who, "PUT", reviews + "/" + id + "/dismissals", {
        message: "Addressed.",
      });
    const scoped = await dismiss(MEMBER);
    expect(scoped.status).toBe(403);
    expect(JSON.stringify(scoped.body)).toContain("ref scope");
    expect((await dismiss(OWNER)).status).toBe(200);
  });

  it("holds a verdict to the reviewer's refs on the pull's base, as main did; a comment needs none", async () => {
    const f = fakes(
      new Map([[MEMBER, "write"]]),
      new Map(),
      new Map([[MEMBER, ["refs/heads/agent/*"]]]),
    );
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const reviews =
      "/pulls/" +
      String((opened.body as Pulls.Stored).issue.number) +
      "/reviews";
    const approve = await call(stub, MEMBER, "POST", reviews, {
      event: "APPROVE",
    });
    expect(approve.status).toBe(403);
    expect(JSON.stringify(approve.body)).toContain("ref scope");
    const changes = await call(
      stub,
      MEMBER,
      "POST",
      reviews + "/pending/events",
      {
        event: "REQUEST_CHANGES",
        body: "No.",
      },
    );
    expect(changes.status).toBe(403);
    expect(
      (
        await call(stub, MEMBER, "POST", reviews, {
          event: "COMMENT",
          body: "Hm.",
        })
      ).status,
    ).toBe(201);
  });

  it("lets a reader comment in a review, pending or sent, and give no verdict", async () => {
    const f = fakes(new Map([[MEMBER, "read"]]));
    const { stub, repoId } = await repo("private", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const reviews =
      "/pulls/" +
      String((opened.body as Pulls.Stored).issue.number) +
      "/reviews";
    const statusOf = async (path: string, body: unknown) =>
      (await call(stub, MEMBER, "POST", path, body)).status;
    expect(await statusOf(reviews, { event: "COMMENT", body: "Hm." })).toBe(
      201,
    );
    expect(await statusOf(reviews, { event: "APPROVE" })).toBe(403);
    expect(
      await statusOf(reviews, { event: "REQUEST_CHANGES", body: "No." }),
    ).toBe(403);
  });

  it("pages reviews and threads newest first on ?order=desc, each once", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const pull = "/pulls/" + String((opened.body as Pulls.Stored).issue.number);
    for (const body of ["One", "Two", "Three"]) {
      const given = await call(stub, MEMBER, "POST", pull + "/reviews", {
        event: "COMMENT",
        body,
        comments: [{ path: "a.ts", line: 1, body: "On " + body }],
      });
      expect(given.status, JSON.stringify(given.body)).toBe(201);
    }
    const walk = async (
      list: string,
      order: string,
      said: (item: unknown) => unknown,
    ): Promise<unknown[]> => {
      const out: unknown[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 5; i++) {
        const page = await call(
          stub,
          OWNER,
          "GET",
          `${pull}/${list}?limit=2${order}${cursor === null ? "" : "&cursor=" + cursor}`,
        );
        expect(page.status).toBe(200);
        const p = page.body as { items: unknown[]; next: string | null };
        out.push(...p.items.map(said));
        cursor = p.next;
        if (cursor === null) break;
      }
      return out;
    };
    const words = (r: unknown) => (r as Pulls.ReviewVal).body;
    const lines = (t: unknown) =>
      (t as Pulls.ReviewThreadVal).comments[0]?.body;
    expect(await walk("reviews", "", words)).toEqual(["One", "Two", "Three"]);
    expect(await walk("reviews", "&order=desc", words)).toEqual([
      "Three",
      "Two",
      "One",
    ]);
    expect(await walk("threads", "", lines)).toEqual([
      "On One",
      "On Two",
      "On Three",
    ]);
    expect(await walk("threads", "&order=desc", lines)).toEqual([
      "On Three",
      "On Two",
      "On One",
    ]);
    expect(
      (await call(stub, OWNER, "GET", pull + "/reviews?order=newest")).status,
    ).toBe(400);
  });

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
    // A draft comment, edited then removed by its id over HTTP.
    const drafted = await call(
      stub,
      MEMBER,
      "POST",
      "/pulls/" + String(number) + "/reviews",
      { comments: [{ path: "a.ts", line: 1, body: "Hmm." }] },
    );
    expect(drafted.status).toBe(201);
    const pending = await call(
      stub,
      MEMBER,
      "GET",
      "/pulls/" + String(number) + "/reviews/pending",
    );
    const draftId = (pending.body as Pulls.PendingReviewVal).comments[0]
      ?.commentId;
    const draftPath =
      "/pulls/" +
      String(number) +
      "/reviews/pending/comments/" +
      String(draftId);
    const edited = await call(stub, MEMBER, "PATCH", draftPath, {
      body: "Hmm, why?",
    });
    expect(edited.status).toBe(200);
    expect((edited.body as Pulls.PendingReviewVal).comments).toMatchObject([
      { commentId: draftId, body: "Hmm, why?" },
    ]);
    const removed = await call(stub, MEMBER, "DELETE", draftPath);
    expect((removed.body as Pulls.PendingReviewVal).comments).toEqual([]);
    expect((await call(stub, OWNER, "DELETE", draftPath)).status).toBe(404);
    await call(
      stub,
      MEMBER,
      "DELETE",
      "/pulls/" + String(number) + "/reviews/pending",
    );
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

describe("an API client's reads over HTTP", () => {
  it("reads an issue's last comments, oldest first, and refuses a last out of range", async () => {
    const f = fakes(new Map());
    const { stub } = await repo("public", f);
    await call(stub, OWNER, "POST", "/issues", { title: "Comments" });
    for (const body of ["one", "two", "three"])
      await call(stub, OWNER, "POST", "/issues/1/comments", { body });
    const res = await stub.fetch("https://repo/issues/1/comments?last=2");
    expect(res.status).toBe(200);
    const last = await res.json<Repo.Page<Issues.CommentVal>>();
    expect(last.items.map((c) => c.body)).toEqual(["two", "three"]);
    expect(last.next).toBeNull();
    for (const bad of ["0", "101", "x"])
      expect(
        (await call(stub, null, "GET", "/issues/1/comments?last=" + bad))
          .status,
      ).toBe(400);
  });

  it("reads a pull's view in one call: reviews, first and last comments, head checks and required contexts", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: { strict: false, contexts: ["build"], runner: [] },
        },
        OWNER,
        Date.now(),
      );
    });
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    for (const body of ["first", "second", "third"])
      await call(stub, OWNER, "POST", "/issues/1/comments", { body });
    await call(stub, MEMBER, "POST", "/pulls/1/reviews", { event: "APPROVE" });
    await call(stub, OWNER, "POST", "/ci/checks", {
      name: "build",
      headOid: B,
      conclusion: "success",
    });
    await call(stub, OWNER, "POST", "/ci/statuses/" + B, {
      state: "pending",
      context: "deploy",
    });
    const res = await stub.fetch("https://repo/pulls/1/view", {
      headers: await as(OWNER),
    });
    expect(res.status).toBe(200);
    const view = await res.json<Pulls.View>();
    expect(view.pull.issue.title).toBe("Wrap the header");
    expect(view.pull.queueRequired).toBe(false);
    expect(view.reviews.items.map((r) => r.state)).toEqual(["APPROVED"]);
    expect(view.comments.items.map((c) => c.body)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(view.commentsLast.map((c) => c.body)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(view.required).toEqual(["build"]);
    expect(view.rollup).toMatchObject({
      oid: B,
      checkRunsTotal: 1,
      statusesTotal: 1,
      next: null,
    });
    // A page of contexts from a cursor: past the check run, the status.
    const paged = await (
      await stub.fetch("https://repo/pulls/1/view?checks_cursor=c:build")
    ).json<Pulls.View>();
    expect(paged.rollup?.checks).toEqual([]);
    expect(paged.rollup?.statuses.map((s) => s.context)).toEqual(["deploy"]);
    expect(
      (await call(stub, null, "GET", "/pulls/1/view?checks_cursor=x")).status,
    ).toBe(400);
    // A token that reads pull requests but not checks: the rollup while anyone may see it, not once
    // the repository is private.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user(OWNER),
        token: {
          id: "t1",
          scopes: { pull_requests: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const scoped = async (): Promise<Pulls.View> => {
      const res = await stub.fetch("https://repo/pulls/1/view", {
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status).toBe(200);
      return await res.json<Pulls.View>();
    };
    expect((await scoped()).rollup).not.toBeNull();
    expect((await call(stub, null, "GET", "/pulls/9/view")).status).toBe(404);
    expect(
      (await call(stub, OWNER, "PATCH", "/", { visibility: "private" })).status,
    ).toBe(200);
    expect((await scoped()).rollup).toBeNull();
  });
});

describe("references over HTTP", () => {
  it("keeps what a mention's source says from a token that doesn't read its kind, on every read of the timeline", async () => {
    const { stub, repoId } = await repo("private", fakes(new Map()));
    const made = async (path: string, body: unknown) => {
      expect((await call(stub, OWNER, "POST", path, body)).status).toBe(201);
    };
    await made("/issues", { title: "It breaks" });
    await made("/pulls", {
      title: "The secret fix",
      body: "Fixes #1",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    await made("/issues", { title: "The secret plan", body: "After #2" });
    const read = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      path: string,
    ): Promise<string> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(OWNER),
          token: {
            id: "t1",
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const res = await stub.fetch("https://repo" + path, {
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status, path).toBe(200);
      return await res.text();
    };
    const issues = { issues: "read" } as const;
    const pulls = { pull_requests: "read" } as const;
    const cases = [
      ["/issues/1/timeline", issues, "The secret fix", 2],
      ["/issues/1/events", issues, "The secret fix", 2],
      ["/issues/1/page", issues, "The secret fix", 2],
      ["/issues/2/timeline", pulls, "The secret plan", 3],
      ["/issues/2/events", pulls, "The secret plan", 3],
      ["/pulls/2/page", pulls, "The secret plan", 3],
    ] as const;
    for (const [path, narrow, title, number] of cases) {
      const said = await read(narrow, path);
      expect(said, path).not.toContain(title);
      // That something mentioned it, and which number, stays.
      expect(said, path).toContain(`"number":${String(number)},"title":null`);
      expect(await read({ ...issues, ...pulls }, path), path).toContain(title);
    }
    // Public, it's what a visitor with no token reads.
    expect(
      (await call(stub, OWNER, "PATCH", "/", { visibility: "public" })).status,
    ).toBe(200);
    for (const [path, narrow, title] of cases)
      expect(await read(narrow, path), path).toContain(title);
  });
});

describe("reach over HTTP", () => {
  it("marks whom a text asked to look now, whatever its writer's token may push", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = String((opened.body as Pulls.Stored).issue.number);
    const withToken = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      path: string,
      body: unknown,
    ): Promise<unknown> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(OWNER),
          token: {
            id: "t1",
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const res = await stub.fetch("https://repo" + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      const out: unknown = await res.json();
      return typeof out === "object" && out !== null && "reach" in out
        ? out.reach
        : undefined;
    };
    const told = {
      body: "@m look",
      mentions: [MEMBER],
      reach: { [MEMBER]: "now" },
    };
    const now = [{ accountId: MEMBER, act: "now" }];
    expect({
      comment: await withToken(
        { pull_requests: "write" },
        `/issues/${n}/comments`,
        told,
      ),
      pushing: await withToken(
        { pull_requests: "write", contents: "write" },
        `/issues/${n}/comments`,
        told,
      ),
      review: await withToken(
        { pull_requests: "write" },
        `/pulls/${n}/reviews`,
        { event: "COMMENT", ...told },
      ),
      person: (
        (await call(stub, OWNER, "POST", `/issues/${n}/comments`, told))
          .body as { reach?: unknown }
      ).reach,
    }).toEqual({
      comment: now,
      pushing: now,
      review: now,
      person: now,
    });
  });
});

describe("merge over HTTP", () => {
  it("turns auto-merge off for its enabler, the pull's author, or someone who may merge: no one else", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "read"]])),
    );
    await call(stub, OWNER, "PATCH", "/", {
      settings: { allowAutoMerge: true },
    });
    const pullBy = async (who: number, ref: string): Promise<string> => {
      const opened = await call(stub, who, "POST", "/pulls", {
        title: "Wrap " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      expect(opened.status).toBe(201);
      const n = String((opened.body as Pulls.Stored).issue.number);
      const on = await call(stub, OWNER, "PUT", "/pulls/" + n + "/auto-merge", {
        method: "squash",
      });
      expect(on.status).toBe(200);
      return n;
    };
    const owners = await pullBy(OWNER, "wrap");
    const others = await pullBy(OTHER, "theirs");
    const off = (who: number, n: string) =>
      call(stub, who, "DELETE", "/pulls/" + n + "/auto-merge");
    // A reader who neither enabled it nor opened the pull may not merge, so may not stop it.
    expect((await off(MEMBER, owners)).status).toBe(403);
    // The pull's author may, reading only (main's rule).
    expect((await off(OTHER, others)).status).toBe(204);
    expect(
      (await call(stub, null, "GET", "/pulls/" + others)).body,
    ).toMatchObject({
      autoMerge: null,
    });
  });

  it("takes a pull out of the merge queue for whoever queued it, its author, or someone who may merge: no one else", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "read"]])),
    );
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: null,
          mergeQueue: {
            timeout: 60,
            grouping: "ALLGREEN",
            maxBuild: 5,
            maxMerge: 5,
            minMerge: 5,
            minWait: 60,
            method: "SQUASH",
          },
        },
        OWNER,
        Date.now(),
      );
    });
    const queued = async (who: number, ref: string): Promise<string> => {
      const opened = await call(stub, who, "POST", "/pulls", {
        title: "Wrap " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      expect(opened.status).toBe(201);
      const path =
        "/pulls/" +
        String((opened.body as Pulls.Stored).issue.number) +
        "/queue";
      expect((await call(stub, OWNER, "PUT", path, {})).status).toBe(200);
      return path;
    };
    const owners = await queued(OWNER, "wrap");
    const others = await queued(OTHER, "theirs");
    const leave = async (who: number, path: string): Promise<number> =>
      (await call(stub, who, "DELETE", path)).status;
    expect(await leave(MEMBER, owners)).toBe(403);
    expect(await leave(OTHER, others)).toBe(204);
    expect(await leave(OWNER, owners)).toBe(204);
  });

  it("shows a listed bypasser the reviews as bypassed in the merge box, and anyone else as blockers", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(
        new Map([
          [MEMBER, "write"],
          [OTHER, "write"],
        ]),
      ),
    );
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        { ...Protection.MIGRATED, bypass: [MEMBER] },
        OWNER,
        Date.now(),
      );
    });
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const box = async (who: number) =>
      (
        await call(
          stub,
          who,
          "GET",
          "/pulls/" +
            String((opened.body as Pulls.Stored).issue.number) +
            "/merge",
        )
      ).body as Merge.MergeBox;
    const rules = (bs: readonly Merge.Blocker[]) => bs.map((b) => b.rule);
    const listed = await box(MEMBER);
    expect(rules(listed.gate.blockers)).not.toContain(
      "required_pull_request_reviews",
    );
    expect(rules(listed.gate.bypassed)).toContain(
      "required_pull_request_reviews",
    );
    expect(rules((await box(OTHER)).gate.blockers)).toContain(
      "required_pull_request_reviews",
    );
  });

  it("records the enqueuer's token as they enqueue, for the closing its landing arms (githost#58)", async () => {
    const { stub, repoId } = await repo("public", fakes(new Map()));
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: null,
          mergeQueue: {
            timeout: 60,
            grouping: "ALLGREEN",
            maxBuild: 5,
            maxMerge: 5,
            minMerge: 5,
            minWait: 60,
            method: "SQUASH",
          },
        },
        OWNER,
        Date.now(),
      );
    });
    const queued = async (
      ref: string,
      headers: Record<string, string>,
    ): Promise<number> => {
      const opened = await call(stub, OWNER, "POST", "/pulls", {
        title: "Wrap " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      const n = (opened.body as Pulls.Stored).issue.number;
      const res = await stub.fetch(
        "https://repo/pulls/" + String(n) + "/queue",
        {
          method: "PUT",
          headers: { ...headers, "Content-Type": "application/json" },
          body: "{}",
        },
      );
      expect(res.status).toBe(200);
      return n;
    };
    // Signed in, so nothing narrowed them.
    const signedIn = await queued("wrap", await as(OWNER));
    const credential = await runInDurableObject(
      stub,
      (instance: RepoDomain) => {
        const sql = instance.context?.sql;
        if (sql === undefined) return undefined;
        return MergeQueueSql.selectEntry(sql, signedIn)?.by.credential;
      },
    );
    expect(credential).toEqual({
      kind: "signed-in",
      id: null,
      limited: false,
      scopes: null,
      refs: [],
      paths: [],
    });
  });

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
    // A picker's q is cut to 100 characters, as the gateway's was: a longer one still finds the
    // label its first 100 name.
    const long = "b".repeat(100);
    await call(stub, OWNER, "POST", "/issues", {
      title: "Long",
      labels: [long],
    });
    const cut = await call(
      stub,
      null,
      "GET",
      "/issues/" + n + "/lists?q=" + long + "zzz",
    );
    expect(cut.body).toMatchObject({
      labels: { items: [{ name: long }], total: 1 },
    });
    const picked = await call(stub, null, "GET", "/milestones?q=spr");
    expect(picked.body).toMatchObject({
      items: [{ title: "Spring release" }],
      total: 1,
    });
    // A state widens or narrows the search, open first.
    await call(stub, OWNER, "POST", "/milestones", {
      title: "Spring cleaning",
    });
    const shut = await call(stub, OWNER, "PATCH", "/milestones/3", {
      state: "closed",
    });
    expect(shut.status).toBe(200);
    const titles = async (state: string) =>
      (
        (await call(stub, null, "GET", "/milestones?q=spr&state=" + state))
          .body as { items: { title: string }[] }
      ).items.map((m) => m.title);
    expect(await titles("all")).toEqual(["Spring release", "Spring cleaning"]);
    expect(await titles("closed")).toEqual(["Spring cleaning"]);
    expect(await titles("open")).toEqual(["Spring release"]);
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

describe("requested reviewers' bound", () => {
  it("refuses a request past a pull's MAX_REQUESTED reviewers and teams, whole, and reads at most that many", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "write"]])),
    );
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wide review",
      head: { ref: "wide", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = (opened.body as Pulls.Stored).issue.number;
    // The pull already asks MAX_REQUESTED teams (rows written as a request would).
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        for (let t = 1; t <= MAX_REQUESTED; t++)
          PullsSql.insertReviewer(
            state.storage.sql,
            n,
            "team",
            5000 + t,
            actOf(OWNER),
            1,
          );
      },
    );
    const over = await call(
      stub,
      OWNER,
      "POST",
      "/pulls/" + String(n) + "/requested_reviewers",
      { reviewers: [MEMBER] },
    );
    expect(over.status).toBe(422);
    const counted = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => ({
        n: PullsSql.countReviewers(state.storage.sql, n),
        read: PullsSql.selectReviewers(state.storage.sql, n),
      }),
    );
    // Refused whole: MEMBER wasn't added, and the read holds exactly the cap.
    expect(counted.n).toBe(MAX_REQUESTED);
    expect(counted.read.accounts).toEqual([]);
    expect(counted.read.teams).toHaveLength(MAX_REQUESTED);
  });
});

describe("decisions over HTTP", () => {
  it("asks and hands on only to a person or agent who reads here, as main did", async () => {
    const f = fakes(
      new Map([[MEMBER, "write"]]),
      new Map(),
      new Map(),
      new Set([OTHER]),
    );
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const subject = (opened.body as Pulls.Stored).issue.number;
    const ask = (askedOf: number) =>
      call(stub, OWNER, "POST", "/decisions", {
        kind: "merge",
        subject,
        askedOf,
        question: "Ship it?",
      });
    const refused = await ask(OTHER);
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain(
      "askedOf: account 22 isn't a person or agent who reads this repository",
    );
    const asked = await ask(MEMBER);
    expect(asked.status).toBe(201);
    const id = String((asked.body as { id: number }).id);
    const handed = await call(stub, MEMBER, "POST", "/decisions/" + id, {
      action: "delegate",
      to: OTHER,
    });
    expect(handed.status).toBe(422);
    expect(f.calls.filter((c) => c.startsWith("people"))).toEqual([
      "people 22",
      "people 33",
      "people 22",
    ]);
  });

  it("caps every collab string and name list as main did, before anything is stored", async () => {
    const { stub, repoId } = await repo("public", fakes());
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = String((opened.body as Pulls.Stored).issue.number);
    const long = (k: number) => "x".repeat(k);
    const tries: [string, string, string, unknown][] = [
      [
        "POST",
        "/pulls",
        "head.ref",
        {
          title: "Long",
          head: { ref: long(1001), oid: B, repoId },
          base: { ref: "main", oid: A, repoId },
        },
      ],
      ["PUT", "/labels/" + long(101), "name", { color: "ededed" }],
      ["PUT", "/labels/bug", "description", { description: long(101) }],
      ["POST", "/milestones", "title", { title: long(256) }],
      [
        "POST",
        "/milestones",
        "description",
        { title: "v1", description: long(65_537) },
      ],
      [
        "PUT",
        `/pulls/${n}/merge`,
        "commitTitle",
        { method: "merge", commitTitle: long(1025) },
      ],
      [
        "PUT",
        `/pulls/${n}/auto-merge`,
        "commitMessage",
        { method: "merge", commitMessage: long(65_537) },
      ],
      [
        "PUT",
        `/pulls/${n}/reviews/1/dismissals`,
        "message",
        { message: long(65_537) },
      ],
      [
        "POST",
        `/pulls/${n}/comments`,
        "path",
        { path: long(4097), line: 1, body: "Here." },
      ],
      [
        "POST",
        `/pulls/${n}/reviews/pending/comments`,
        "body",
        { path: "a.ts", line: 1, body: long(65_537) },
      ],
      ["POST", "/record/issues", "title", { title: long(257) }],
      [
        "POST",
        "/record/issues",
        "assignees",
        { title: "Wrap", assignees: Array.from({ length: 101 }, () => "a") },
      ],
      [
        "POST",
        "/record/issues",
        "labels[0]",
        { title: "Wrap", labels: [long(101)] },
      ],
      [
        "POST",
        "/record/comments",
        "body",
        { issue: "issues/wrap.md", body: long(65_537) },
      ],
    ];
    const out: string[] = [];
    for (const [method, path, field, body] of tries) {
      const r = await call(stub, OWNER, method, path, body);
      const message = JSON.stringify(r.body);
      out.push(
        `${method} ${path.slice(0, 40)} ${String(r.status)} ${String(message.includes(field))}`,
      );
    }
    expect(out).toEqual(
      tries.map(([method, path]) => `${method} ${path.slice(0, 40)} 422 true`),
    );
  });

  it("never asks or hands on to a revoked or retired account, as main did", async () => {
    const f = fakes(
      new Map([[MEMBER, "write"]]),
      new Map(),
      new Map(),
      new Set(),
      new Set([OTHER]),
    );
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const subject = (opened.body as Pulls.Stored).issue.number;
    const ask = (askedOf: number) =>
      call(stub, OWNER, "POST", "/decisions", {
        kind: "merge",
        subject,
        askedOf,
        question: "Ship it?",
      });
    const refused = await ask(OTHER);
    const asked = await ask(MEMBER);
    const id = String((asked.body as { id: number }).id);
    const handed = await call(stub, MEMBER, "POST", "/decisions/" + id, {
      action: "delegate",
      to: OTHER,
    });
    expect([refused.status, asked.status, handed.status]).toEqual([
      422, 201, 422,
    ]);
    expect(JSON.stringify(refused.body)).toContain(
      "askedOf: account 22 is revoked or retired",
    );
    expect(JSON.stringify(handed.body)).toContain(
      "to: account 22 is revoked or retired",
    );
    expect(f.calls.filter((c) => c.startsWith("ended"))).toEqual([
      "ended 22",
      "ended 33",
      "ended 22",
    ]);
  });

  it("takes a review decision only from a credential that may write pull requests, as a review is", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "write"]])),
    );
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const requested = await call(
      stub,
      OWNER,
      "POST",
      "/pulls/1/requested_reviewers",
      { reviewers: [MEMBER] },
    );
    expect(requested.status).toBe(200);
    const mine = await call(stub, MEMBER, "GET", "/decisions?for=me");
    const id = String(
      (mine.body as { items: readonly { id: number }[] }).items[0]?.id,
    );
    const act = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      body: unknown,
    ): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(MEMBER),
          token: {
            id: "t",
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const res = await stub.fetch("https://repo/decisions/" + id, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      await res.text();
      return res.status;
    };
    const issues = { issues: "write" } as const;
    expect(await act(issues, { action: "approve" })).toBe(403);
    expect(await act(issues, { action: "feedback", note: "Split it." })).toBe(
      403,
    );
    const pulls = { pull_requests: "write" } as const;
    expect(await act(pulls, { action: "approve" })).toBe(200);
  });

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
      kind: "merge",
      subject: n,
      askedOf: MEMBER,
      question: "Ship before the freeze?",
    });
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ kind: "merge", holder: MEMBER });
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
      credential: { kind: "signed-in" },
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

  /** CI_RUNS_WORLD, made as the trigger will make it, once, after CI_FIXTURES (no route makes a run). */
  let runsSeeded: Promise<void> | undefined;
  const seedRuns = (stub: DurableObjectStub<RepoDomain>): Promise<void> =>
    (runsSeeded ??= runInDurableObject(stub, (_i: RepoDomain, state) => {
      const { workflow, run, jobs } = CI_RUNS_WORLD;
      state.storage.transactionSync(() => {
        const sql = state.storage.sql;
        const wf = CiRunsSql.registerWorkflow(
          sql,
          run.repoId,
          workflow,
          run.createdAt,
        );
        const made = CiRunsSql.insertRun(
          sql,
          run.repoId,
          { ...run, workflowId: wf.workflowId, act: Acts.NOBODY },
          run.createdAt,
        );
        for (const j of jobs)
          CiSql.insertCheck(
            sql,
            run.repoId,
            {
              ...j,
              output: null,
              job: {
                runId: made.runId,
                suiteId: made.suiteId,
                attempt: made.attempt,
                key: j.name,
                needs: j.needs,
              },
            },
            j.createdAt,
          );
      });
    }));

  for (const f of [
    ...Object.values(COLLAB_FIXTURES),
    ...Object.values(CI_FIXTURES),
    ...Object.values(CI_RUN_FIXTURES),
    ...Object.values(PROTECTION_FIXTURES),
    ...Object.values(COMMITS_FIXTURES),
    ...Object.values(WATCHES_FIXTURES),
    ...Object.values(OVERLAPS_FIXTURES),
    ...Object.values(FORKS_FIXTURES),
  ]) {
    it(f.name, async () => {
      const stub = await world();
      if (Object.values(CI_RUN_FIXTURES).some((r) => r.name === f.name))
        await seedRuns(stub);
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
    expect(files.body).toEqual({
      items: [],
      next: null,
      counts: { open: 0, closed: 0 },
    });
    expect(
      (await call(pub.stub, null, "GET", "/record/files?is=done")).status,
    ).toBe(400);
    expect(
      (await call(pub.stub, null, "GET", "/record/file?path=issues%2Fx.md"))
        .status,
    ).toBe(404);
    expect(
      (await call(pub.stub, null, "GET", "/record/files?kind=pulls")).status,
    ).toBe(400);
    // An anonymous reader gets the list layout: being unable to move cards doesn't refuse it.
    const list = await call(pub.stub, null, "GET", "/record/board?layout=list");
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ layout: "list", cards: [], next: null });
    // And the Projects grid of it: the built-in board by Status, read-only to an anonymous reader.
    const grid = await call(pub.stub, null, "GET", "/record/board/grid");
    expect(grid.status).toBe(200);
    expect(grid.body).toMatchObject({
      page: {
        kind: "grid",
        grid: { view: { name: "Board", layout: "board" }, role: "read" },
      },
      truncated: false,
    });
    expect(
      (await call(pub.stub, null, "GET", "/record/board/grid?project=nowhere"))
        .status,
    ).toBe(404);
    // A view's new settings past a limit are refused, never cut short; the view as read isn't held to them.
    const long = "x".repeat(1025);
    const tooLong = await call(pub.stub, OWNER, "POST", "/record/views", {
      op: "save",
      name: "Mine",
      was: { layout: "board", query: "" },
      view: { layout: "board", query: long },
    });
    expect(tooLong.status).toBe(422);
    expect(JSON.stringify(tooLong.body)).toContain(
      "view.query is at most 1024 characters",
    );
    const wasLong = await call(pub.stub, OWNER, "POST", "/record/views", {
      op: "save",
      name: "Mine",
      was: { layout: "board", query: long },
      view: { layout: "board", query: "" },
    });
    expect(JSON.stringify(wasLong.body)).not.toContain("at most");
    const priv = await repo("private", fakes());
    expect((await call(priv.stub, null, "GET", "/record")).status).toBe(404);
  });
});

describe("an empty repository's record", () => {
  it("reads as empty, never an error, for every page before the first push (sh-cfdeploy's Projects 500)", async () => {
    const empty = await repo("public", fakes());
    for (const path of [
      "/record",
      "/record/files",
      "/record/projects",
      "/record/board",
      "/record/board?layout=list",
      "/record/schema",
      "/record/counts",
      "/record/views",
    ]) {
      const read = await call(empty.stub, OWNER, "GET", path);
      expect({ path, status: read.status }).toEqual({ path, status: 200 });
    }
    expect(
      (await call(empty.stub, null, "GET", "/record/views")).body,
    ).toMatchObject({ project: "", source: null, views: [], warnings: [] });
    // A write still says why it can't be made.
    const save = await call(empty.stub, OWNER, "POST", "/record/views", {
      op: "save",
      name: "Mine",
      was: { layout: "board", query: "" },
      view: { layout: "board", query: "" },
    });
    expect(save.status).toBe(422);
  });
});

describe("merge routes for someone who can't read", () => {
  it("answer can()'s refusal for a pull that doesn't exist, as for one that does: nothing says which", async () => {
    const { stub, repoId } = await repo("private", fakes());
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const there = await call(stub, OTHER, "GET", "/pulls/1/merge");
    const missing = await call(stub, OTHER, "GET", "/pulls/999/merge");
    expect(there.status).toBe(404);
    expect(missing).toEqual(there);
    // A reader still learns it isn't there.
    expect(
      (await call(stub, OWNER, "GET", "/pulls/999/merge")).body,
    ).toMatchObject({
      message: "pull request 999 not found",
    });
  });
});

describe("what agents said, over HTTP", () => {
  const AGENT = 2 ** 40 + 7;
  const STRANGE = 2 ** 40 + 8;
  const HOME = 55;
  const agent = async (
    id: number,
    issues: "read" | "write" = "write",
  ): Promise<Record<string, string>> => ({
    Authorization:
      "Bearer " +
      (await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(id),
          kind: "agent",
          login: "mona/a" + String(id),
          owner: HOME,
          chain: [HOME],
          grantVersion: 0,
          token: {
            id: "t1",
            scopes: { issues },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      })),
    "Content-Type": "application/json",
  });
  const said = (statusId: number, number: number, homeId = HOME) => ({
    homeId,
    statusId,
    at: statusId * 10,
    text: "On " + String(number),
    issue: { number },
  });
  const send = async (
    stub: DurableObjectStub<RepoDomain>,
    headers: Record<string, string>,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const res = await stub.fetch("https://repo" + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const parsed: unknown = text === "" ? null : JSON.parse(text);
    return { status: res.status, body: parsed };
  };
  const texts = async (
    stub: DurableObjectStub<RepoDomain>,
    who: number | null,
    q: string,
  ): Promise<unknown> => {
    const r = await call(stub, who, "GET", "/statuses" + q);
    if (r.status !== 200) return r.status;
    const list: unknown = Reflect.get(Object(r.body), "statuses");
    if (!Array.isArray(list)) throw new Error("not a statuses answer");
    return list.map((x): unknown => Reflect.get(Object(x), "text"));
  };

  /** What an administrator chose: whether whoever reads the repository reads its agents' statuses. */
  const show = async (
    stub: DurableObjectStub<RepoDomain>,
    publicStatuses: boolean,
  ): Promise<number> =>
    (await call(stub, OWNER, "PATCH", "/", { settings: { publicStatuses } }))
      .status;

  /**
   * SaidClient.newest as `who` (null: a stranger), its home answering as it does anyone who doesn't
   * read the agent's statuses: the repositories to ask, each with the status that last named it.
   */
  const newestFor = async (
    named: readonly Status.NamedIn[],
    who: number | null,
  ): Promise<SaidClient.Newest | null> => {
    const answer: Status.Newest = { reads: false, named };
    const seal = (await as(who)).Authorization?.slice("Bearer ".length);
    return await SaidClient.newest(
      {
        TenantDomain: {
          getByName: () => ({ fetch: async () => Response.json(answer) }),
        },
        token: undefined,
      },
      { tenantId: HOME },
      { RepoDomain: env.RepoDomain, token: seal },
      AGENT,
    );
  };

  it("is for those with a role here until an administrator shows it to everyone, and never shows them what was said while they couldn't read the repository", async () => {
    const { stub } = await repo(
      "public",
      fakes(
        new Map([
          [AGENT, "write"],
          [MEMBER, "read"],
        ]),
      ),
    );
    const mine = await agent(AGENT);
    const one = async (who: number | null, id: number) =>
      (await call(stub, who, "GET", "/statuses/55/" + String(id))).status;
    const move = async (visibility: string) =>
      (await call(stub, OWNER, "PATCH", "/", { visibility })).status;
    expect(await send(stub, mine, "POST", "/statuses", said(1, 7))).toEqual({
      status: 201,
      body: { visibility: "public", open: false, shown: true },
    });
    // Being public gives no role: neither a stranger nor someone signed in reads it, or is told why.
    for (const who of [null, OTHER]) {
      for (const q of ["", "?number=7", "?newest=true"])
        expect(await texts(stub, who, q)).toEqual([]);
      expect(await one(who, 1)).toBe(404);
    }
    for (const who of [OWNER, MEMBER]) {
      expect(await texts(stub, who, "")).toEqual(["On 7"]);
      expect(await one(who, 1)).toBe(200);
    }
    expect(await show(stub, true)).toBe(200);
    for (const who of [null, OTHER]) {
      expect(await texts(stub, who, "?number=7")).toEqual(["On 7"]);
      expect(await one(who, 1)).toBe(200);
    }
    // Made private, and public again: off until someone chooses it again.
    expect(await move("private")).toBe(200);
    expect(await show(stub, true)).toBe(422);
    await send(stub, mine, "POST", "/statuses", said(2, 8));
    expect(await move("public")).toBe(200);
    expect(await texts(stub, null, "")).toEqual([]);
    expect(await show(stub, true)).toBe(200);
    expect(await texts(stub, null, "")).toEqual(["On 7"]);
    expect(await one(null, 2)).toBe(404);
    expect(await texts(stub, MEMBER, "")).toEqual(["On 8", "On 7"]);
    // One kept before githost kept who could read the repository then.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE said SET visibility = NULL");
      },
    );
    expect(await texts(stub, null, "")).toEqual([]);
    expect(await texts(stub, MEMBER, "")).toEqual(["On 8", "On 7"]);
    await send(stub, mine, "POST", "/statuses", said(3, 9));
    expect(await texts(stub, null, "")).toEqual(["On 9"]);
    expect(await show(stub, false)).toBe(200);
    expect(await texts(stub, null, "")).toEqual([]);
  });

  it("gives the Agents page each agent's newest of the last day that can be shown, and the same to a member as to a stranger", async () => {
    const QUIET = 2 ** 40 + 9;
    const { stub, repoId } = await repo(
      "public",
      fakes(
        new Map([
          [AGENT, "write"],
          [STRANGE, "write"],
          [QUIET, "write"],
          [MEMBER, "read"],
        ]),
      ),
    );
    // The owner's Tenant, where the agents' roles are asked.
    const service = async (purpose: string, iss: "auth" | "repo") => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss,
          key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose, anonymous: true },
        })),
      "Content-Type": "application/json",
    });
    const tenant = env.TenantDomain.getByName("t" + String(OWNER));
    const made = await tenant.fetch("https://tenant/", {
      method: "POST",
      headers: await service("construct", "auth"),
      body: JSON.stringify({
        tenantId: OWNER,
        kind: "User",
        firstOwner: null,
      }),
    });
    expect(made.status, await made.text()).toBe(201);
    const role = (id: number, given: boolean) =>
      runInDurableObject(tenant, (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec(
          "INSERT OR IGNORE INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, 'web', ?, 'public', 0, 0)",
          repoId,
          OWNER,
        );
        // Who has access changes only inside an audited act.
        AuditSql.act(state.storage, { actor: Audit.NOBODY, now: 1 }, () => {
          if (given)
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
              repoId,
              id,
            );
          else sql.exec("DELETE FROM access WHERE account_id = ?", id);
        });
      });
    for (const id of [AGENT, STRANGE]) await role(id, true);
    const at = Date.now();
    const say = async (
      who: number,
      statusId: number,
      text: string,
      ago = 0,
    ): Promise<void> => {
      const r = await send(stub, await agent(who), "POST", "/statuses", {
        ...said(statusId, 7),
        at: at - ago + statusId,
        text,
      });
      expect(r.status, text).toBe(201);
    };
    const now = async (who: number | null): Promise<unknown> => {
      const r = await call(stub, who, "GET", "/agents/now");
      if (r.status !== 200) return r.status;
      const list: unknown = Reflect.get(Object(r.body), "statuses");
      return Array.isArray(list)
        ? list.map((x): unknown => Reflect.get(Object(x), "text"))
        : list;
    };
    expect(await now(MEMBER)).toEqual([]);
    await say(AGENT, 1, "Reading");
    await say(AGENT, 2, "Writing");
    await say(STRANGE, 3, "Yesterday's", 2 * 86_400_000);
    // Readable by its rule, with no role in the repository as the owner's Tenant has it.
    await say(QUIET, 4, "Passing by");
    expect(await now(MEMBER)).toEqual(["Writing"]);
    for (const who of [null, OTHER]) expect(await now(who)).toBe(404);
    expect(await show(stub, true)).toBe(200);
    for (const who of [null, OTHER, MEMBER, OWNER])
      expect(await now(who)).toEqual(["Writing"]);
    // One that can't be shown isn't, nor one removed: the one before stands.
    await say(AGENT, 5, "Left out");
    await say(STRANGE, 6, "Testing");
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE said SET names = '' WHERE status_id = 5",
        );
      },
    );
    for (const who of [null, MEMBER])
      expect(await now(who)).toEqual(["Testing", "Writing"]);
    expect(
      (await send(stub, await agent(AGENT), "DELETE", "/statuses/55/2")).status,
    ).toBe(204);
    expect(await now(null)).toEqual(["Testing", "Reading"]);
    await role(AGENT, false);
    expect(await now(null)).toEqual(["Testing"]);
    // Said while nobody else could read the repository: for its members there, for nobody here.
    expect(
      (await call(stub, OWNER, "PATCH", "/", { visibility: "private" })).status,
    ).toBe(200);
    await say(STRANGE, 7, "In private");
    expect(await now(MEMBER)).toEqual(["In private"]);
    expect(
      (await call(stub, OWNER, "PATCH", "/", { visibility: "public" })).status,
    ).toBe(200);
    expect(await now(MEMBER)).toEqual(["In private"]);
    expect(await now(null)).toBe(404);
    // Open again: it was never theirs to read, so it's off the page for members too.
    expect(await show(stub, true)).toBe(200);
    for (const who of [null, MEMBER])
      expect(await now(who)).toEqual(["Testing"]);
  });

  it("shown on an internal repository, is for anyone signed in", async () => {
    const { stub } = await repo("internal", fakes(new Map([[AGENT, "write"]])));
    await send(stub, await agent(AGENT), "POST", "/statuses", said(1, 7));
    expect(await texts(stub, OTHER, "")).toEqual([]);
    expect(await show(stub, true)).toBe(200);
    expect(await texts(stub, OTHER, "")).toEqual(["On 7"]);
    expect(await texts(stub, null, "")).toBe(404);
  });

  it("keeps one from an agent with a role here and issues:write", async () => {
    const f = fakes(new Map([[AGENT, "write"]]));
    const { stub } = await repo("public", f);
    expect(await show(stub, true)).toBe(200);
    const mine = await agent(AGENT);
    const kept = await send(stub, mine, "POST", "/statuses", said(1, 7));
    expect(kept).toEqual({
      status: 201,
      body: { visibility: "public", open: true, shown: true },
    });
    // Again, as a retry would: kept once.
    await send(stub, mine, "POST", "/statuses", said(1, 7));
    await send(stub, mine, "POST", "/statuses", said(2, 8));
    expect(await texts(stub, null, "")).toEqual(["On 8", "On 7"]);
    expect(await texts(stub, null, "?number=7")).toEqual(["On 7"]);
    expect(await texts(stub, null, "?newest=true")).toEqual(["On 8"]);
    // An issue file with a number is named either way, and read as one.
    await send(stub, mine, "POST", "/statuses", {
      ...said(3, 0),
      text: "On the file",
      issue: { path: "issues/x.md" },
    });
    expect(await texts(stub, null, "?number=7&path=issues/x.md")).toEqual([
      "On the file",
      "On 7",
    ]);
    expect(
      await texts(stub, null, "?number=7&path=issues/x.md&limit=1"),
    ).toEqual(["On the file"]);
    expect(await texts(stub, null, "?agentId=" + String(AGENT))).toEqual([
      "On the file",
      "On 8",
      "On 7",
    ]);
    const refusal = async (
      headers: Record<string, string>,
      body: unknown,
    ): Promise<unknown> => {
      const r = await send(stub, headers, "POST", "/statuses", body);
      return [r.status, Reflect.get(Object(r.body), "type")];
    };
    // A public repository's readers may comment; a stranger's agent still isn't one of those here.
    expect(await refusal(await agent(STRANGE), said(1, 7))).toEqual([
      403,
      "no-role",
    ]);
    expect(await refusal(await agent(AGENT, "read"), said(5, 7))).toEqual([
      403,
      "forbidden",
    ]);
    expect(await refusal(mine, said(5, 7, 56))).toEqual([403, "not-an-agent"]);
    expect(
      await refusal(
        { ...(await as(OWNER)), "Content-Type": "application/json" },
        said(5, 7),
      ),
    ).toEqual([403, "not-an-agent"]);
    expect(await texts(stub, null, "")).toEqual([
      "On the file",
      "On 8",
      "On 7",
    ]);
  });

  it("gives whoever doesn't read an agent's statuses its newest that a repository they read shows them, never an older one in its place", async () => {
    // Four private repositories, each given the status that last named it, newest first: MEMBER has a
    // role only in the fourth.
    const asked: Status.NamedIn[] = [];
    const stubs: DurableObjectStub<RepoDomain>[] = [];
    for (const statusId of [4, 3, 2, 1]) {
      const { stub, repoId } = await repo(
        "private",
        fakes(
          new Map([
            [AGENT, "write"],
            ...(statusId === 1 ? [[MEMBER, "read"] as const] : []),
          ]),
        ),
      );
      const kept = await send(
        stub,
        await agent(AGENT),
        "POST",
        "/statuses",
        said(statusId, 7),
      );
      expect(kept.status).toBe(201);
      asked.push({ repoId, statusId });
      stubs.push(stub);
    }
    const fourth = asked[3];
    if (fourth === undefined) throw new Error("four repositories");
    expect(await newestFor(asked, MEMBER)).toMatchObject({
      from: "repo",
      repoId: fourth.repoId,
      said: { statusId: 1, text: "On 7", removed: null },
    });
    // Asked in each for the status that last named it: a newer one there that isn't it is never shown
    // in its place, nor an older one.
    expect(
      await newestFor([{ repoId: fourth.repoId, statusId: 9 }], MEMBER),
    ).toBeNull();
    for (const who of [OTHER, null])
      expect(await newestFor(asked, who), String(who)).toBeNull();
    // Removed there, it's null, as at its home: not the next one down.
    const last = stubs[3];
    if (last === undefined) throw new Error("four repositories");
    expect((await call(last, OWNER, "DELETE", "/statuses/55/1")).status).toBe(
      204,
    );
    expect(await newestFor(asked, MEMBER)).toBeNull();
  });

  it("shows one only while every other repository its words name is public, and to whoever has no role only while each shows them to everyone too", async () => {
    const f = fakes(
      new Map([
        [AGENT, "write"],
        [MEMBER, "triage"],
      ]),
    );
    const { stub, repoId } = await repo("public", f);
    expect(await show(stub, true)).toBe(200);
    await applyDirectory(env.directory);
    // acme (901) has a public repository that shows everyone its statuses and one that doesn't, a private
    // and an internal one, an agent, and this one, web.
    const ACME = 901;
    const [OPEN, SHUT, INSIDE, QUIET] = [90_001, 90_002, 90_003, 90_005];
    const row = (id: number, name: string) => [
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, ?, ?, 0, 'ready', 0)",
        )
        .bind(id, ACME, name, name),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)",
        )
        .bind(id, ACME),
    ];
    await env.directory.batch([
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'acme', 'acme', 'Organization', 0)",
        )
        .bind(ACME),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
        )
        .bind(AGENT_IDS + 901, ACME),
      ...row(repoId, "web"),
      ...row(OPEN, "open"),
      ...row(SHUT, "shut"),
      ...row(INSIDE, "inside"),
      ...row(QUIET, "quiet"),
    ]);
    const tenant = env.TenantDomain.getByName("t" + String(ACME));
    const service = async (purpose: string, iss: "auth" | "repo") => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss,
          key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose, anonymous: true },
        })),
      "Content-Type": "application/json",
    });
    const made = await tenant.fetch("https://tenant/", {
      method: "POST",
      headers: await service("construct", "auth"),
      body: JSON.stringify({
        tenantId: ACME,
        kind: "Organization",
        firstOwner: OWNER,
      }),
    });
    expect(made.status).toBe(201);
    await made.text();
    for (const [id, name, visibility, publicStatuses] of [
      [OPEN, "open", "public", true],
      [SHUT, "shut", "private", false],
      // As one would be whose facts arrived late: never shown while it isn't public.
      [INSIDE, "inside", "internal", true],
      [QUIET, "quiet", "public", false],
    ] as const) {
      const told = await tenant.fetch("https://tenant/replication/deliver", {
        method: "POST",
        headers: await service("replication", "repo"),
        body: JSON.stringify({
          stream: { kind: "repo", id },
          events: [
            {
              type: "repo/created",
              seq: 1,
              at: 1,
              repoId: id,
              name,
              ownerId: ACME,
              visibility,
            },
            {
              type: "repo/facts",
              seq: 2,
              at: 1,
              repoId: id,
              description: null,
              defaultBranch: null,
              parentId: null,
              updatedAt: 1,
              pushedAt: null,
              lastPush: null,
              refs: 0,
              openPulls: 0,
              publicStatuses,
            },
          ],
        }),
      });
      expect(told.status, await told.text()).toBeLessThan(300);
    }

    const mine = await agent(AGENT);
    let id = 0;
    /** Say it, and whether the agent is told it's shown. */
    const say = async (text: string): Promise<unknown> => {
      id += 1;
      const kept = await send(stub, mine, "POST", "/statuses", {
        ...said(id, 7),
        text,
      });
      expect(kept.status, text).toBe(201);
      return Reflect.get(Object(kept.body), "shown");
    };
    const shown = [
      "acme/web#7 alone",
      "acme/web#7, after acme/open#2",
      "acme/web#7, for acme/scout, in apps/web, as facebook/react#12 does",
      "acme/web#7, after __acme/open__ and https://github.com/acme/shut",
      "acme/web#7 and " + env.PUBLIC_ORIGIN + "/acme/open/commit/abc",
    ];
    const hidden = [
      "acme/web#7, after acme/shut#2",
      "acme/web#7, after ACME/Shut:issues/x.md",
      "acme/web#7, as acme/shut has it.",
      "acme/web#7, after [the fix](/acme/shut/issues/3)",
      "acme/web#7, after /acme/shut/pull/2",
      "acme/web#7, after _acme/shut#2_",
      "acme/web#7, after __acme/shut__",
      "acme/web#7 and " + env.PUBLIC_ORIGIN + "/acme/shut/commit/abc",
      "acme/web#7, after acme/inside#2",
      // One that isn't there says nothing of which names are taken.
      "acme/web#7, after acme/nothing#2",
      "acme/web#7 " +
        Array.from({ length: 21 }, (_, i) => "other/r" + String(i)).join(" "),
    ];
    for (const text of hidden) expect(await say(text), text).toBe(false);
    for (const text of shown) expect(await say(text), text).toBe(true);
    const newestFirst = shown.toReversed();
    for (const who of [null, OWNER, MEMBER]) {
      expect(await texts(stub, who, "")).toEqual(newestFirst);
      expect(await texts(stub, who, "?number=7")).toEqual(newestFirst);
      const one = (n: number) =>
        call(stub, who, "GET", "/statuses/55/" + String(n));
      expect((await one(1)).status).toBe(404);
      expect((await one(hidden.length + 1)).status).toBe(200);
    }
    // A page is filled past those left out, and the next goes on from it.
    await say("acme/web#7, after acme/shut#3");
    const first = await call(stub, null, "GET", "/statuses?limit=3");
    expect(first.body).toMatchObject({
      statuses: newestFirst.slice(0, 3).map((text) => ({ text })),
    });
    const next: unknown = Reflect.get(Object(first.body), "next");
    const rest = await call(
      stub,
      null,
      "GET",
      "/statuses?limit=3&before=" + String(next),
    );
    expect(rest.body).toMatchObject({
      statuses: [{ text: shown[1] }, { text: shown[0] }],
      next: null,
    });
    // Its repository going private takes the words with it at the next read, with nothing told here.
    await runInDurableObject(
      tenant,
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET visibility = 'private' WHERE repo_id = ?",
          OPEN,
        );
      },
    );
    expect(await texts(stub, OWNER, "")).toEqual([shown[2], shown[0]]);
    // Renamed, with the old name given to a public one: still the repository it named.
    await env.directory.batch([
      env.directory.prepare(
        "UPDATE repos SET name = 'was-open', name_lc = 'was-open' WHERE id = 90001",
      ),
      ...row(90_004, "open"),
    ]);
    expect(await texts(stub, null, "")).toEqual([shown[2], shown[0]]);
    // Kept before names were: shown only when it names this one alone.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE said SET names = NULL");
      },
    );
    expect(await texts(stub, null, "")).toEqual([shown[0]]);
    // One that's hidden can still be removed.
    expect(
      (await send(stub, await as(MEMBER), "DELETE", "/statuses/55/1")).status,
    ).toBe(204);
    // A public one that keeps its statuses to those with a role there: for those with a role here alone.
    const both = "acme/web#7, after acme/quiet#2";
    id += 1;
    expect(
      await send(stub, mine, "POST", "/statuses", {
        ...said(id, 7),
        text: both,
      }),
    ).toMatchObject({ status: 201, body: { open: false, shown: true } });
    const oneOf = async (who: number | null) =>
      (await call(stub, who, "GET", "/statuses/55/" + String(id))).status;
    for (const who of [null, OTHER]) {
      // The one just removed keeps its place, with no words.
      expect(await texts(stub, who, "")).toEqual([shown[0], ""]);
      expect(await oneOf(who)).toBe(404);
    }
    for (const who of [OWNER, MEMBER]) {
      expect(await texts(stub, who, "")).toEqual([both, shown[0], ""]);
      expect(await oneOf(who)).toBe(200);
    }
    await runInDurableObject(
      tenant,
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET public_statuses = 1 WHERE repo_id = ?",
          QUIET,
        );
      },
    );
    for (const who of [null, OTHER, MEMBER])
      expect(await texts(stub, who, "")).toEqual([both, shown[0], ""]);
    expect(await oneOf(null)).toBe(200);

    // A copy of one whose first issue is elsewhere, though its words name that only as #2.
    const copy = async (repo: string, of: number) => {
      id += 1;
      return (
        await send(stub, mine, "POST", "/statuses", {
          ...said(id, 7),
          text: "#2 first, then acme/web",
          issue: null,
          first: { repoId: of, repo, number: 2 },
        })
      ).body;
    };
    expect(await copy("acme/shut", SHUT)).toMatchObject({ shown: false });
    expect(await oneOf(MEMBER)).toBe(404);
    const ofShut = id;
    expect(await copy("acme/quiet", QUIET)).toMatchObject({
      open: true,
      shown: true,
    });
    expect(
      await call(stub, null, "GET", "/statuses/55/" + String(id)),
    ).toMatchObject({
      status: 200,
      body: {
        issue: null,
        first: { repoId: QUIET, repo: "acme/quiet", number: 2 },
      },
    });
    // The other repository stops showing its own to everyone, then goes private, with the copy here.
    const quiet = (set: string) =>
      runInDurableObject(tenant, (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET " + set + " WHERE repo_id = ?",
          QUIET,
        );
      });
    await quiet("public_statuses = 0");
    expect([await oneOf(null), await oneOf(MEMBER)]).toEqual([404, 200]);
    await quiet("visibility = 'private'");
    expect([await oneOf(null), await oneOf(MEMBER)]).toEqual([404, 404]);
    expect(await texts(stub, MEMBER, "")).toEqual([shown[0], ""]);
    // This repository made private, then public and shown to everyone again: the copy whose issue is in
    // private acme/shut is still for nobody here, since its words are about acme/shut.
    for (const visibility of ["private", "public"])
      expect(
        (await call(stub, OWNER, "PATCH", "/", { visibility })).status,
      ).toBe(200);
    expect(await show(stub, true)).toBe(200);
    for (const who of [null, OTHER, MEMBER, OWNER])
      expect(
        (await call(stub, who, "GET", "/statuses/55/" + String(ofShut))).status,
        String(who),
      ).toBe(404);
    // Nor is it anyone's newest here: a status naming a private repository is for nobody in this one,
    // while the one about this alone is.
    for (const who of [null, OTHER, MEMBER, OWNER])
      expect(
        await newestFor([{ repoId, statusId: ofShut }], who),
        String(who),
      ).toBeNull();
    expect(
      await newestFor([{ repoId, statusId: hidden.length + 1 }], MEMBER),
    ).toMatchObject({ from: "repo", said: { text: shown[0] } });
  });

  it("gives the titles of the issues named as they stand now, by number or path, and whether each is open", async () => {
    const { stub } = await repo("private", fakes(new Map([[MEMBER, "read"]])));
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "Warm the cache",
    });
    expect(opened.status).toBe(201);
    const number: unknown = Reflect.get(Object(opened.body), "number");
    const held = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        for (const path of ["issues/a.md", "issues/b.md"])
          sql.exec(
            "INSERT INTO record_files (path, project, kind, title, front, body, body_truncated, built_from) VALUES (?, '', 'issue', ?, '{}', '', 0, '')",
            path,
            "File " + path,
          );
        return IssuesSql.allocateNumber(sql, "file", "issues/b.md", 1);
      },
    );
    const q = `/statuses/issues?number=${String(number)}&number=${String(held)}&number=999&path=issues/a.md&path=issues/none.md`;
    expect(await call(stub, MEMBER, "GET", q)).toMatchObject({
      status: 200,
      body: {
        issues: [
          {
            issue: { number },
            title: "Warm the cache",
            isPull: false,
            state: "open",
          },
          {
            issue: { number: held },
            title: "File issues/b.md",
            isPull: false,
            state: "open",
          },
          { issue: { path: "issues/a.md" }, title: "File issues/a.md" },
        ],
      },
    });
    await call(stub, OWNER, "PATCH", `/issues/${String(number)}`, {
      title: "Warm it at night",
      state: "closed",
    });
    const one = `/statuses/issues?number=${String(number)}`;
    expect((await call(stub, MEMBER, "GET", one)).body).toEqual({
      issues: [
        {
          issue: { number },
          title: "Warm it at night",
          isPull: false,
          state: "closed",
        },
      ],
    });
    expect((await call(stub, OTHER, "GET", one)).status).toBe(404);
    expect((await call(stub, MEMBER, "GET", "/statuses/issues")).status).toBe(
      400,
    );
  });

  it("is read only by those who read the repository, as they stand", async () => {
    const roles = new Map<number, Reach.RoleAnswer["role"]>([
      [AGENT, "write"],
      [MEMBER, "read"],
    ]);
    const { stub } = await repo("private", fakes(roles));
    await send(stub, await agent(AGENT), "POST", "/statuses", said(1, 7));
    expect(await texts(stub, MEMBER, "")).toEqual(["On 7"]);
    const one = (who: number, id: number) =>
      call(stub, who, "GET", "/statuses/55/" + String(id));
    expect(await one(MEMBER, 1)).toMatchObject({
      status: 200,
      body: { agentId: AGENT, text: "On 7" },
    });
    expect((await one(MEMBER, 2)).status).toBe(404);
    expect((await one(OTHER, 1)).status).toBe(404);
    expect(await texts(stub, OTHER, "")).toBe(404);
    expect(await texts(stub, null, "")).toBe(404);
  });

  it("is removed by its agent or triage, at the home first, its place kept; from the home, before or after it arrives", async () => {
    const f = fakes(
      new Map([
        [AGENT, "write"],
        [STRANGE, "read"],
        [MEMBER, "triage"],
      ]),
    );
    const { stub, repoId } = await repo("public", f);
    const mine = await agent(AGENT);
    for (const id of [1, 2, 3])
      await send(stub, mine, "POST", "/statuses", said(id, 7));
    const remove = async (
      headers: Record<string, string>,
      id: number,
      q = "",
    ): Promise<number> =>
      (await send(stub, headers, "DELETE", `/statuses/55/${String(id)}${q}`))
        .status;
    expect(await remove(await agent(STRANGE), 1)).toBe(403);
    expect(await remove(mine, 9)).toBe(404);
    expect(await remove(mine, 1)).toBe(204);
    expect(await remove(await as(MEMBER), 2)).toBe(204);
    const told = () => f.calls.filter((c) => c.startsWith("removeStatus"));
    expect(told()).toEqual([
      `removeStatus 55/1 r${String(repoId)} by ${String(AGENT)}`,
      `removeStatus 55/2 r${String(repoId)} by ${String(MEMBER)}`,
    ]);
    // Again: nothing to do.
    expect(await remove(mine, 2)).toBe(204);
    const home = {
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "status", anonymous: true },
        })),
    };
    const by = `?by=55&agentId=${String(AGENT)}`;
    expect(await remove(home, 3, by)).toBe(204);
    expect(await remove(home, 4, by)).toBe(204);
    expect(told()).toHaveLength(2);
    expect(await call(stub, MEMBER, "GET", "/statuses/55/1")).toMatchObject({
      status: 200,
      body: { text: "", removed: { by: AGENT } },
    });
    // The copy that arrives after its removal isn't kept.
    await send(stub, mine, "POST", "/statuses", said(4, 7));
    // One restored from another instance has no original at the home its agent has here.
    const restored = 2 ** 40 + 1;
    await send(stub, mine, "POST", "/statuses", said(restored, 7));
    expect(await remove(mine, restored)).toBe(204);
    expect(told()).toHaveLength(2);
    const all = await call(stub, MEMBER, "GET", "/statuses");
    expect(all.body).toMatchObject({
      statuses: [
        { statusId: restored, text: "", removed: { by: AGENT } },
        // 4 was never here: nothing keeps its place.
        { statusId: 3, text: "", removed: { by: 55 } },
        { statusId: 2, text: "", removed: { by: MEMBER } },
        { statusId: 1, text: "", removed: { by: AGENT } },
      ],
    });
  });
});

describe("a pull's new base", () => {
  const S = "5".repeat(40);
  const M = "6".repeat(40);
  const ZERO = "0".repeat(40);

  interface Stack {
    readonly stub: DurableObjectStub<RepoDomain>;
    readonly repoId: number;
    /** Move (or create, or delete) a branch as a push does, the kept tips included. */
    readonly push: (
      branch: string,
      old: string,
      to: string,
      forced?: boolean,
    ) => Promise<void>;
    readonly sql: <T>(
      fn: (sql: DurableObjectState["storage"]["sql"]) => T,
    ) => Promise<T>;
    /** OWNER gives pull 2 the base `ref`; answers the status, and its one review's state after. */
    readonly rebase: (
      ref: string,
    ) => Promise<{ status: number; review: string }>;
  }

  /**
   * main at A; pull 1 from feature/one (at S) into main; pull 2 from feature/two (at B) stacked on
   * feature/one, approved by MEMBER. main's rule asks for a review and keeps approvals, unless `rule`.
   */
  async function stack(
    over: { readonly scope?: readonly string[] } = {},
  ): Promise<Stack> {
    const f = fakes(
      new Map([[MEMBER, "write"]]),
      new Map(),
      over.scope === undefined ? new Map() : new Map([[MEMBER, over.scope]]),
    );
    const { stub, repoId } = await repo("public", f);
    const sql: Stack["sql"] = (fn) =>
      runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
        fn(state.storage.sql),
      );
    const push: Stack["push"] = async (branch, old, to, forced = false) => {
      await sql((db) => {
        const [r] = RefsSql.apply(
          db,
          [{ name: "refs/heads/" + branch, old, new: to, forced }],
          {
            act: actOf(OWNER, null, { login: "u11" }),
            reason: "push",
            session: null,
          },
          Date.now(),
          true,
        );
        expect(r?.ok).toBe(true);
      });
    };
    await push("main", ZERO, A);
    await push("feature/one", ZERO, S);
    await push("feature/two", ZERO, B);
    await sql((db) => {
      Rules.put(
        db,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: {
            count: 1,
            dismissStale: false,
            lastPush: false,
            codeOwners: false,
          },
        },
        OWNER,
        Date.now(),
      );
    });
    for (const [head, oid, base, at] of [
      ["feature/one", S, "main", A],
      ["feature/two", B, "feature/one", S],
    ] as const)
      expect(
        (
          await call(stub, OWNER, "POST", "/pulls", {
            title: head,
            head: { ref: head, oid, repoId },
            base: { ref: base, oid: at, repoId },
          })
        ).status,
      ).toBe(201);
    expect(
      (
        await call(stub, MEMBER, "POST", "/pulls/2/reviews", {
          event: "APPROVE",
        })
      ).status,
    ).toBe(201);
    return {
      stub,
      repoId,
      push,
      sql,
      rebase: async (ref) => {
        const { status } = await call(stub, OWNER, "PATCH", "/pulls/2", {
          base: { ref, oid: A, repoId },
        });
        const review = await sql(
          (db) => PullsSql.selectVerdicts(db, 2)[0]?.state ?? "none",
        );
        return { status, review };
      },
    };
  }

  /** Pull 1 merged into main at its head, and main at the merge. */
  async function landOne(s: Stack): Promise<void> {
    await s.sql((db) => {
      db.exec(
        "UPDATE pulls SET merged_at = ?, merged_oid = ? WHERE number = 1",
        Date.now(),
        M,
      );
    });
    await s.push("main", A, M);
  }

  it("dismisses an approval on a new base, even one the pull below merged into: it was given to another change", async () => {
    const s = await stack();
    await landOne(s);
    expect(await s.rebase("main")).toEqual({
      status: 200,
      review: "DISMISSED",
    });
    const apart = await stack();
    expect((await apart.rebase("main")).review).toBe("DISMISSED");
  });

  it("takes no approval there by someone held to other branches", async () => {
    const held = await stack({ scope: ["feature/*"] });
    await landOne(held);
    expect((await held.rebase("main")).review).toBe("DISMISSED");
    const again = await call(held.stub, MEMBER, "POST", "/pulls/2/reviews", {
      event: "APPROVE",
    });
    expect(again.status).toBe(403);
  });

  it("changes nothing for the base it has, and keeps a change request whatever the base", async () => {
    const s = await stack();
    expect((await s.rebase("feature/one")).review).toBe("APPROVED");
    expect(
      (
        await call(s.stub, MEMBER, "POST", "/pulls/2/reviews", {
          event: "REQUEST_CHANGES",
          body: "Not yet.",
        })
      ).status,
    ).toBe(201);
    expect((await s.rebase("main")).review).toBe("CHANGES_REQUESTED");
  });

  it("restores neither an approval a new base ended, nor one dismissed before it, nor the base itself", async () => {
    const s = await stack();
    const restore = (thingId: string, version: number) =>
      call(s.stub, OWNER, "POST", "/pulls/versions/restore", {
        thingId,
        version,
      });
    await s.rebase("main");
    expect((await restore("review/1", 1)).status).toBe(422);
    expect((await restore("pull/2/base", 1)).status).toBe(422);
    const t = await stack();
    const dismissed = await call(
      t.stub,
      OWNER,
      "PUT",
      "/pulls/2/reviews/1/dismissals",
      { message: "Wait." },
    );
    expect(dismissed.status).toBe(200);
    await t.rebase("main");
    expect(
      (
        await call(t.stub, OWNER, "POST", "/pulls/versions/restore", {
          thingId: "review/1",
          version: 1,
        })
      ).status,
    ).toBe(422);
  });

  it("turns auto-merge off when someone other than its enabler changes the base", async () => {
    for (const [enabler, stays] of [
      [OWNER, true],
      [MEMBER, false],
    ] as const) {
      const s = await stack();
      await s.sql((db) => {
        MergeSql.putAutoMerge(
          db,
          2,
          {
            method: "merge",
            commitTitle: null,
            commitMessage: null,
            enabledBy: { accountId: enabler, ownerId: null },
          },
          actOf(enabler),
          Date.now(),
        );
      });
      // The base it has is no change: it stays either way.
      await s.rebase("feature/one");
      const same = await s.sql((db) => MergeSql.selectAutoMerge(db, 2));
      expect(same?.enabledBy.accountId).toBe(enabler);
      await s.rebase("main");
      const after = await s.sql((db) => MergeSql.selectAutoMerge(db, 2));
      expect(after !== null).toBe(stays);
    }
  });
});

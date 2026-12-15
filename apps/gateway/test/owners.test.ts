// Code owners in the Repo DO (src/pulls/owners.ts): which owner sets still lack an approval.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  codeOwnerReview,
  type Owners,
  ownersToRequest,
  teamsOf,
} from "../src/pulls/owners";
import { codeOwnersJson } from "../src/pulls/shape";

let k = 0;
const HEAD = "a".repeat(40);
const TIP = "b".repeat(40);

/** A Repo DO with pull request 1 by `alice` at HEAD onto main at TIP, owners noted for (HEAD, tip). */
async function setup(owners: Owners, tip = TIP) {
  const stub = await constructed(
    repoStub(env, `owners-unit-${++k}-${Date.now()}`),
  );
  await stub.state(); // schema
  await runInDurableObject(stub, (_: Repo, s) => {
    const sql = s.storage.sql;
    sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", TIP);
    sql.exec(
      "INSERT INTO reviews (id, title, target, author, author_kind, state, head, revision, created_at, updated_at, checked) VALUES (1, 't', 'refs/heads/main', 'alice', 'agent', 'open', ?, 1, 0, 0, ?)",
      HEAD,
      JSON.stringify({
        head: HEAD,
        tip,
        mergeable: "unknown",
        conflicts: null,
        size: null,
        owners,
      }),
    );
  });
  const approve = (by: string, teams: string[] = []) =>
    runInDurableObject(stub, (_: Repo, s) => {
      s.storage.sql.exec(
        "INSERT INTO verdicts (review, by, by_kind, verdict, revision, at, state, commit_id, teams) VALUES (1, ?, 'agent', 'approve', 1, 0, 'APPROVED', ?, ?)",
        by,
        HEAD,
        JSON.stringify(teams),
      );
    });
  const review = (approvers: string[]) =>
    runInDurableObject(stub, (_: Repo, s) =>
      codeOwnerReview(s.storage.sql, 1, approvers),
    );
  return { approve, review };
}

const owners = (sets: string[][], truncated = false): Owners => ({
  file: ".github/CODEOWNERS",
  sets: sets.map((o, i) => ({ pattern: `p${i}`, owners: o })),
  paths: 3,
  truncated,
});

describe("codeOwnerReview", () => {
  it("lists the sets no approver owns, and none once each has one", async () => {
    const t = await setup(owners([["walt"], ["bob", "carol"]]));
    expect(await t.review([])).toEqual({
      needed: [["walt"], ["bob", "carol"]],
      known: true,
      truncated: false,
    });
    expect((await t.review(["Carol"])).needed).toEqual([["walt"]]);
    expect((await t.review(["walt", "carol"])).needed).toEqual([]);
  });

  it("never counts the pull request's author, even as an owner", async () => {
    const t = await setup(owners([["alice"], ["alice", "walt"]]));
    expect((await t.review(["alice"])).needed).toEqual([
      ["alice"],
      ["alice", "walt"],
    ]);
    expect((await t.review(["alice", "walt"])).needed).toEqual([["alice"]]);
  });

  it("meets a team owner by an approver in the team when they approved", async () => {
    const t = await setup(owners([["acme/core"]]));
    await t.approve("walt", ["acme/core"]);
    await t.approve("bob", ["acme/web"]);
    expect((await t.review(["bob"])).needed).toEqual([["acme/core"]]);
    expect((await t.review(["walt"])).needed).toEqual([]);
  });

  it("reports truncation (the gate fails closed on it)", async () => {
    const t = await setup(owners([["walt"]], true));
    expect(await t.review(["walt"])).toEqual({
      needed: [],
      known: true,
      truncated: true,
    });
  });

  it("knows nothing when the owners were noted for another tip", async () => {
    const t = await setup(owners([["walt"]]), "c".repeat(40));
    expect(await t.review([])).toEqual({
      needed: [],
      known: false,
      truncated: false,
    });
  });
});

describe("ownersToRequest", () => {
  it("asks users, not teams, the author or those already asked", () => {
    expect(
      ownersToRequest(
        owners([["walt", "acme/core"], ["alice", "bob"], ["carol"]]),
        "Alice",
        ["CAROL"],
      ),
    ).toEqual(["bob", "walt"]);
  });
});

describe("teamsOf", () => {
  it("names the caller's teams in the owner's org as org/team", () => {
    // By slug: `teams` are ids (for can()).
    expect(
      teamsOf(
        {
          orgs: {
            Acme: { teams: ["7", "9"], slugs: ["Core", "web"] },
            other: { teams: ["1"], slugs: ["x"] },
          },
        },
        "acme",
      ),
    ).toEqual(["acme/core", "acme/web"]);
    expect(teamsOf({ orgs: { acme: { teams: ["7"] } } }, "acme")).toEqual([]);
    expect(teamsOf({ orgs: {} }, "acme")).toEqual([]);
  });
});

describe("codeOwnersJson", () => {
  it("passes the counts and samples through", () => {
    const o: Owners = {
      file: "CODEOWNERS",
      sets: [
        {
          pattern: "/src/",
          owners: ["planner", "rhea"],
          paths: 4,
          sample: ["src/a.ts", "src/b.ts", "src/c.ts"],
        },
      ],
      unowned: 1,
      unowned_sample: ["README.md"],
      paths: 5,
      truncated: false,
    };
    expect(codeOwnersJson(o)).toEqual({
      file: "CODEOWNERS",
      sets: o.sets,
      unowned: 1,
      unowned_sample: ["README.md"],
      truncated: false,
    });
  });
  it("reads a result stored before counts as having none (not zero)", () => {
    const old: Owners = {
      file: "CODEOWNERS",
      sets: [{ pattern: "*", owners: ["walt"] }],
      paths: 3,
      truncated: false,
    };
    const j = codeOwnersJson(old);
    expect(j).toEqual({
      file: "CODEOWNERS",
      sets: [{ pattern: "*", owners: ["walt"] }],
      truncated: false,
    });
    expect("unowned" in j).toBe(false);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  branchRules,
  getBranch,
  getRuleset,
  listBranchesOf,
  listRulesets,
  rulesetId,
} from "../src/branches.ts";
import { pairId } from "@githost/github-shapes/ids";
import { KIOSK, mona, within, world } from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("branches and rulesets", () => {
  void it("lists branches by page, each with whether a rule covers it", async () => {
    const { deps, counts } = world(mona);
    const first = await listBranchesOf(deps, "mona", "kiosk", {
      page: 1,
      perPage: 1,
      protected: null,
    });
    assert.deepEqual(
      first.items.map((b) => [b.name, b.protected]),
      [["main", false]],
    );
    assert.equal(first.more, true);
    assert.match(first.items[0]?.commit.url ?? "", /\/commits\/a{40}$/);
    within(counts, BOUNDS.listBranches, 2);
    const last = await listBranchesOf(deps, "mona", "kiosk", {
      page: 2,
      perPage: 1,
      protected: null,
    });
    assert.equal(last.more, false);
  });

  void it("shows one branch with its links; 404 for none", async () => {
    const { deps, counts } = world(mona);
    const b = await getBranch(deps, "mona", "kiosk", "release/1");
    assert.equal(b.protected, true);
    assert.match(b._links.self, /\/branches\/release%2F1$/);
    assert.match(b._links.html, /\/tree\/release\/1$/);
    within(counts, BOUNDS.getBranch, 2);
    await assert.rejects(getBranch(deps, "mona", "kiosk", "gone"), status(404));
  });

  void it("answers the rules on a branch from its most specific pattern, [] for none", async () => {
    const { deps, counts } = world(mona);
    const rules = await branchRules(deps, "mona", "kiosk", "release/1");
    assert.deepEqual(
      rules.map((r) => r["type"]),
      [
        "deletion",
        "non_fast_forward",
        "pull_request",
        "required_status_checks",
      ],
    );
    const checks = rules.find((r) => r["type"] === "required_status_checks");
    assert.deepEqual(checks?.["parameters"], {
      strict_required_status_checks_policy: true,
      required_status_checks: [
        { context: "ci", integration_id: 15368 },
        { context: "lint" },
      ],
    });
    assert.equal(rules.at(0)?.["ruleset_id"], pairId(KIOSK, 3));
    assert.equal(rules.at(0)?.["pattern"], "release/*");
    within(counts, BOUNDS.branchRules, 2);
    assert.deepEqual(await branchRules(deps, "mona", "kiosk", "main"), []);
  });

  void it("lists rulesets without actors, and shows one whole with them to who may change it", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const list = await listRulesets(deps, "mona", "kiosk");
    assert.equal(list.length, 1);
    assert.equal("bypass_actors" in (list[0] ?? {}), false);
    assert.equal("rules" in (list[0] ?? {}), false);
    within(counts, BOUNDS.listRulesets, 2);
    // Its repository's id and its number there: one ruleset on all of githost.
    const id = rulesetId(KIOSK, { number: 3 });
    assert.equal(id, pairId(KIOSK, 3));
    const one = await getRuleset(deps, "mona", "kiosk", id);
    assert.equal(collabCalls.at(-1)?.search, "?actors=1");
    assert.deepEqual(one.bypass_actors, [
      { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
      { actor_id: 7, actor_type: "Team", bypass_mode: "always" },
    ]);
    assert.deepEqual(one.conditions, {
      ref_name: { include: ["refs/heads/release/*"], exclude: [] },
    });
    // Another number, another repository's id for the same number, and an old hash-like id: none.
    for (const other of [id + 1, pairId(KIOSK + 1, 3), 1974450045])
      await assert.rejects(
        getRuleset(deps, "mona", "kiosk", other),
        status(404),
      );
  });
});

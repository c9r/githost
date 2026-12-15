import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  deleteProtection,
  getProtection,
  putProtection,
} from "../src/protection.ts";
import { AGENT, MONA, ORIGIN, mona, within, world } from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("branch protection", () => {
  void it("writes GitHub's rule as Repo's, required checks by source and bypass logins as ids", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const p = await putProtection(deps, "mona", "kiosk", "release/*", {
      required_status_checks: {
        strict: false,
        contexts: ["lint"],
        checks: [
          { context: "gate", app_id: 15368 },
          { context: "license-scan", app_id: null },
        ],
      },
      required_pull_request_reviews: {
        required_approving_review_count: 1,
        dismiss_stale_reviews: true,
        bypass_pull_request_allowances: { users: ["mona", "mona/helper"] },
      },
      enforce_admins: true,
      // None named, as Terraform sends for no restriction.
      restrictions: { users: [], teams: [], apps: [] },
      merge_queue: {
        check_response_timeout_minutes: 60,
        grouping_strategy: "ALLGREEN",
        max_entries_to_build: 5,
        max_entries_to_merge: 5,
        min_entries_to_merge: 1,
        min_entries_to_merge_wait_minutes: 5,
        merge_method: "SQUASH",
      },
    });
    assert.equal(collabCalls[0]?.path, "/protection/release%2F*");
    assert.deepEqual(collabCalls.at(0)?.body, {
      reviews: {
        count: 1,
        dismissStale: true,
        lastPush: false,
        codeOwners: false,
      },
      checks: {
        strict: false,
        contexts: ["lint", "gate", "license-scan"],
        runner: ["gate"],
      },
      enforceAdmins: true,
      linearHistory: false,
      forcePushes: false,
      deletions: false,
      lock: false,
      conversationResolution: false,
      bypass: [MONA, AGENT],
      bypassTeams: [],
      mergeQueue: {
        timeout: 60,
        grouping: "ALLGREEN",
        maxBuild: 5,
        maxMerge: 5,
        minMerge: 1,
        minWait: 5,
        method: "SQUASH",
      },
    });
    assert.equal(
      p.url,
      ORIGIN + "/api/v3/repos/mona/kiosk/branches/release%2F*/protection",
    );
    assert.deepEqual(p.required_status_checks?.checks, [
      { context: "lint", app_id: null },
      { context: "gate", app_id: 15368 },
      { context: "license-scan", app_id: null },
    ]);
    assert.deepEqual(
      p.required_pull_request_reviews?.bypass_pull_request_allowances.users.map(
        (u) => u.login,
      ),
      ["mona", "mona/helper"],
    );
    assert.equal(p.enforce_admins.enabled, true);
    assert.equal(p.merge_queue?.merge_method, "SQUASH");
    within(counts, BOUNDS.putProtection, 3);
  });

  void it("refuses restrictions, an unknown app and an unknown login, Repo asked only to read the repository for the login", async () => {
    const { deps, counts } = world(mona);
    const bad = [
      { restrictions: { users: ["mona"], teams: [] } },
      { restrictions: { users: [], teams: ["docs"], apps: [] } },
      {
        required_status_checks: {
          strict: true,
          checks: [{ context: "x", app_id: 42 }],
        },
      },
      {
        required_pull_request_reviews: {
          bypass_pull_request_allowances: { users: ["nobody"] },
        },
      },
      { required_pull_request_reviews: { required_approving_review_count: 7 } },
      // A ruleset's integration_id names an app as app_id does.
      {
        required_status_checks: {
          strict: true,
          checks: [{ context: "build", integration_id: 999 }],
        },
      },
      // A legacy context past 100 characters, as main refused it.
      { required_status_checks: { strict: true, contexts: ["c".repeat(101)] } },
      // A merge queue names all seven parameters, as a ruleset's does.
      { merge_queue: {} },
      {
        merge_queue: {
          check_response_timeout_minutes: 60,
          grouping_strategy: "ALLGREEN",
          max_entries_to_build: 5,
          max_entries_to_merge: 5,
          min_entries_to_merge: 1,
          min_entries_to_merge_wait_minutes: 5,
        },
      },
    ];
    for (const b of bad)
      await assert.rejects(
        putProtection(deps, "mona", "kiosk", "main", b),
        status(422),
      );
    // The unknown login's 422 reads the repository to the caller first (names.ts writeNames).
    assert.equal(counts.repo, 1);
  });

  void it("reads and deletes a rule; 404 for a branch that isn't protected", async () => {
    const { deps, counts } = world(mona);
    const p = await getProtection(deps, "mona", "kiosk", "main");
    assert.equal(p.pattern, "refs/heads/main");
    assert.equal(p.required_status_checks, undefined);
    // A rule naming nobody needs no names.
    within(counts, BOUNDS.getProtection, 2);
    await deleteProtection(deps, "mona", "kiosk", "main");
    await assert.rejects(
      getProtection(deps, "mona", "kiosk", "unprotected"),
      status(404),
    );
  });
});

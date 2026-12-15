import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, createCheckRun, createCommitStatus } from "../src/ci.ts";
import { KIOSK, ORIGIN, mona, within, world } from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

const SHA = "e".repeat(40);

void describe("ci", () => {
  void it("reports a check run in Repo's words, ISO times as milliseconds, and answers GitHub's", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const c = await createCheckRun(deps, "mona", "kiosk", {
      name: "gate",
      head_sha: SHA,
      status: "completed",
      conclusion: "failure",
      details_url: "https://ci.example/1",
      completed_at: "2026-12-14T10:00:00Z",
      output: { title: "Gate", summary: "One check failed." },
    });
    assert.deepEqual(
      [collabCalls[0]?.object, collabCalls[0]?.method, collabCalls[0]?.path],
      ["r" + String(KIOSK), "POST", "/ci/checks"],
    );
    assert.deepEqual(collabCalls[0]?.body, {
      name: "gate",
      headOid: SHA,
      status: "completed",
      conclusion: "failure",
      detailsUrl: "https://ci.example/1",
      completedAt: Date.parse("2026-12-14T10:00:00Z"),
      output: { title: "Gate", summary: "One check failed." },
    });
    assert.deepEqual(
      [c.name, c.head_sha, c.conclusion, c.creator.login],
      ["gate", SHA, "failure", "mona"],
    );
    assert.equal(c.url, ORIGIN + "/api/v3/repos/mona/kiosk/check-runs/3");
    within(counts, BOUNDS.createCheckRun, 3);
  });

  void it("refuses a check run without a name or a full sha, an unknown conclusion, and annotations, Repo unasked", async () => {
    const { deps, counts } = world(mona);
    const bad = [
      { head_sha: SHA },
      { name: "lint", head_sha: "abc" },
      { name: "lint", head_sha: SHA, conclusion: "maybe" },
      { name: "lint", head_sha: SHA, started_at: "yesterday" },
      {
        name: "lint",
        head_sha: SHA,
        output: {
          title: "t",
          summary: "s",
          annotations: [{ path: "a", start_line: 1 }],
        },
      },
    ];
    for (const b of bad)
      await assert.rejects(
        createCheckRun(deps, "mona", "kiosk", b),
        status(422),
      );
    assert.equal(counts.repo, 0);
  });

  void it("posts a commit status at a sha", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const x = await createCommitStatus(deps, "mona", "kiosk", SHA, {
      state: "success",
      context: "ci",
      target_url: "https://ci.example/2",
    });
    assert.equal(collabCalls[0]?.path, "/ci/statuses/" + SHA);
    assert.deepEqual(collabCalls.at(0)?.body, {
      state: "success",
      context: "ci",
      targetUrl: "https://ci.example/2",
    });
    assert.deepEqual(
      [x.state, x.context, x.creator.login],
      ["success", "ci", "mona"],
    );
    within(counts, BOUNDS.createStatus, 3);
    await assert.rejects(
      createCommitStatus(deps, "mona", "kiosk", SHA, { state: "green" }),
      status(422),
    );
  });
});

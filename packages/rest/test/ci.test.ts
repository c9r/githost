import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  createCheckRun,
  createCommitStatus,
  listCheckRunAnnotations,
} from "../src/ci.ts";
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

  void it("passes annotations on in Repo's words", async () => {
    const { deps, collabCalls } = world(mona);
    await createCheckRun(deps, "mona", "kiosk", {
      name: "lint",
      head_sha: SHA,
      output: {
        title: "Lint",
        summary: "s",
        annotations: [
          {
            path: "src/main.ts",
            start_line: 2,
            end_line: 5,
            annotation_level: "failure",
            message: "Type error",
          },
        ],
      },
    });
    assert.deepEqual(collabCalls[0]?.body, {
      name: "lint",
      headOid: SHA,
      output: {
        title: "Lint",
        summary: "s",
        annotations: [
          {
            path: "src/main.ts",
            startLine: 2,
            endLine: 5,
            level: "failure",
            message: "Type error",
          },
        ],
      },
    });
  });

  void it("lists a check run's annotations as GitHub's, the next page's cursor Repo's id", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const page = await listCheckRunAnnotations(deps, "mona", "kiosk", "3", {
      limit: 1,
    });
    assert.deepEqual(page.items, [
      {
        path: "src/main.ts",
        blob_href: ORIGIN + "/mona/kiosk/blob/" + SHA + "/src/main.ts",
        start_line: 2,
        start_column: null,
        end_line: 5,
        end_column: null,
        annotation_level: "failure",
        title: null,
        message: "Type error",
        raw_details: "TS2322",
      },
    ]);
    assert.notEqual(page.next, null);
    assert.equal(collabCalls[0]?.search, "?limit=1");
    within(counts, BOUNDS.listCheckRunAnnotations, 2);
    await listCheckRunAnnotations(deps, "mona", "kiosk", "3", {
      cursor: page.next ?? undefined,
    });
    assert.equal(collabCalls[1]?.search, "?cursor=12&limit=30");
    await assert.rejects(
      listCheckRunAnnotations(deps, "mona", "kiosk", "4", {}),
      status(404),
    );
    await assert.rejects(
      listCheckRunAnnotations(deps, "mona", "kiosk", "0x3", {}),
      status(404),
    );
  });

  void it("refuses a check run without a name or a full sha, an unknown conclusion, or annotations GitHub's API refuses, Repo unasked", async () => {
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
      {
        name: "lint",
        head_sha: SHA,
        output: {
          title: "t",
          summary: "s",
          annotations: Array.from({ length: 51 }, () => ({
            path: "a",
            start_line: 1,
            end_line: 1,
            annotation_level: "notice",
            message: "m",
          })),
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

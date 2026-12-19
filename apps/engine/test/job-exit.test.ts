// A job whose Container ended under it (job-exit.ts): why, from the exit, and the report that ends it
// failed in the form repo takes from a runner.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { exitWhy, lostHeard, lostReport } from "../src/job-exit.ts";

void describe("exitWhy", () => {
  void it("names out of memory for SIGKILL, a stop for SIGTERM, and the code otherwise", () => {
    assert.match(
      exitWhy(137, undefined, "standard-2"),
      /exit 137, SIGKILL\): most often out of memory/,
    );
    assert.match(
      exitWhy(137, undefined, "standard-2"),
      /standard-4\] gives a job 12 GiB/,
    );
    assert.doesNotMatch(exitWhy(137, undefined, "standard-4"), /runs-on/);
    assert.match(exitWhy(143, undefined, "standard-2"), /exit 143, SIGTERM/);
    assert.match(
      exitWhy(0, undefined, "standard-2"),
      /without reporting the job's end \(exit 0\)/,
    );
    assert.match(exitWhy(2, undefined, "standard-2"), /its runner exited 2\./);
    assert.match(
      exitWhy(undefined, "Container crashed", "standard-2"),
      /it ended \(Container crashed\)/,
    );
    for (const why of [
      exitWhy(137, undefined, "standard-2"),
      exitWhy(undefined, undefined, "standard-2"),
    ])
      assert.match(
        why,
        /^The job's machine stopped before the job ended: .*Re-run it to try again\.$/,
      );
  });
});

void describe("lostReport", () => {
  void it("ends the job failed, its cause the table's, with why as a failure annotation repo accepts, and says nothing of its steps", () => {
    const r = lostReport("why", 5);
    assert.deepEqual(r, {
      status: "completed",
      conclusion: "failure",
      cause: "machine-lost",
      completedAt: 5,
      annotations: [
        {
          path: ".github",
          startLine: 1,
          endLine: 1,
          level: "failure",
          title: "The job's machine stopped",
          message: "why",
        },
      ],
    });
    assert.equal("steps" in r, false);
  });
});

void describe("lostHeard", () => {
  void it("takes repo's refusal of a job that isn't running as one already over, and only that", () => {
    assert.equal(lostHeard(200, ""), "said");
    assert.equal(
      lostHeard(403, '{"message":"job 2980 isn\'t running"}'),
      "over",
    );
    // The claims refused, or anything else: the end really went unsaid.
    assert.equal(
      lostHeard(403, '{"message":"These claims are for another job"}'),
      "unsaid",
    );
    assert.equal(lostHeard(503, "job 2980 isn't running"), "unsaid");
  });
});

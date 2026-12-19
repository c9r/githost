// A job whose Container ended under it (job-exit.ts): why, from the exit, and the report that ends it
// failed in the form repo takes from a runner.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { exitWhy, lostReport } from "../src/job-exit.ts";

void describe("exitWhy", () => {
  void it("names out of memory for SIGKILL, a stop for SIGTERM, and the code otherwise", () => {
    assert.match(
      exitWhy(137, undefined),
      /exit 137, SIGKILL\): most often out of memory/,
    );
    assert.match(exitWhy(143, undefined), /exit 143, SIGTERM/);
    assert.match(
      exitWhy(0, undefined),
      /without reporting the job's end \(exit 0\)/,
    );
    assert.match(exitWhy(2, undefined), /its runner exited 2\./);
    assert.match(
      exitWhy(undefined, "Container crashed"),
      /it ended \(Container crashed\)/,
    );
    for (const why of [exitWhy(137, undefined), exitWhy(undefined, undefined)])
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

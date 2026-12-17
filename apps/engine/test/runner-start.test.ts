// What a CI job's Container starts with, and the secret at its door.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { RUNNER_IDLE_MS, jobStart, runnerSecret } from "../src/runner-start.ts";

const SECRET = "s".repeat(64);
const start = (door: string, image?: string) =>
  jobStart({
    image,
    secret: SECRET,
    door,
  });

void describe("a job's Container's start (runner-start.ts)", () => {
  void it("gives the runner its way to githost, and its job the network", async () => {
    const options = await start("501-12", "registry/runner:1");
    assert.equal(options.image, "registry/runner:1");
    assert.deepEqual(options.env, {
      GITHOST_RUNNER_SECRET: await runnerSecret(SECRET, "501-12"),
      GITHOST_GATEWAY: "http://gateway.internal",
      GITHOST_RUNNER_NETWORK: "1",
    });
    assert.equal("image" in (await start("501-12")), false);
  });

  void it("has a working runner heard from well before it's taken for idle", () => {
    const main = readFileSync(
      new URL("../../../crates/runner/src/main.rs", import.meta.url),
      "utf8",
    );
    const beat = /heartbeat: Duration::from_secs\((\d+)\)/.exec(main)?.[1];
    assert.ok(beat !== undefined, "crates/runner's heartbeat");
    // Several may be lost on the way without ending the job.
    assert.ok(Number(beat) * 1000 * 5 <= RUNNER_IDLE_MS, beat);
  });

  void it("gives each job a secret of its own, and no Container the one they come from", async () => {
    const one = await runnerSecret(SECRET, "501-12");
    assert.equal(await runnerSecret(SECRET, "501-12"), one);
    assert.notEqual(await runnerSecret(SECRET, "501-13"), one);
    assert.notEqual(await runnerSecret("t".repeat(64), "501-12"), one);
    // The runner refuses a shorter one (crates/runner main.rs).
    assert.ok(one.length >= 32);
    assert.equal(JSON.stringify(await start("501-12")).includes(SECRET), false);
  });
});

// What a CI job's Container starts with, and the secret at its door.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  DEFAULT_INSTANCE,
  RUNNER_IDLE_MS,
  instanceOf,
  jobStart,
  runnerSecret,
} from "../src/runner-start.ts";

const SECRET = "s".repeat(64);
const start = (door: string, image?: string) =>
  jobStart({
    image,
    secret: SECRET,
    door,
    instance: undefined,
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

  void it("starts at the size the job's runs-on names, and at the default for none or one githost lacks", async () => {
    const at = async (v: unknown) =>
      (
        await jobStart({
          image: undefined,
          secret: SECRET,
          door: "501-12",
          instance: instanceOf(v),
        })
      ).instance;
    assert.equal(await at("standard-4"), "standard-4");
    assert.equal(await at("standard-1"), "standard-1");
    assert.equal(await at(undefined), DEFAULT_INSTANCE);
    assert.equal(DEFAULT_INSTANCE, "standard-2");
    // The planner refuses a size it doesn't have (crates/workflow runs_on.rs); repo's word is never
    // taken for one beyond these.
    assert.equal(await at("standard-8"), DEFAULT_INSTANCE);
    assert.equal(await at({ vcpu: 64 }), DEFAULT_INSTANCE);
    // The same sizes as the planner's.
    const sizes = readFileSync(
      new URL("../../../crates/workflow/src/runs_on.rs", import.meta.url),
      "utf8",
    );
    const named = [...sizes.matchAll(/\("(standard-\d)", "/g)].map((m) => m[1]);
    assert.equal(named.length, 4, "runs_on.rs SIZES");
    for (const name of named) assert.equal(instanceOf(name), name);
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

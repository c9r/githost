// What a CI runner's Container starts with, and the secret at its door.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  RUNNER_IDLE_MS,
  runnerSecret,
  runnerStart,
} from "../src/runner-start.ts";

const SECRET = "s".repeat(64);
const start = (dispatch: string, image?: string) =>
  runnerStart({
    image,
    secret: SECRET,
    dispatch,
    gateway: "https://git.example",
  });

void describe("a runner Container's start (runner-start.ts)", () => {
  void it("gives the runner its way to githost, the public address, and its jobs the network", async () => {
    const options = await start("d-1", "registry/runner:1");
    assert.equal(options.image, "registry/runner:1");
    assert.deepEqual(options.env, {
      GITHOST_RUNNER_SECRET: await runnerSecret(SECRET, "d-1"),
      GITHOST_GATEWAY: "http://gateway.internal",
      GITHOST_PUBLIC_URL: "https://git.example",
      GITHOST_RUNNER_NETWORK: "1",
    });
    assert.equal("image" in (await start("d-1")), false);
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

  void it("gives each dispatch a secret of its own, and no Container the one they come from", async () => {
    const one = await runnerSecret(SECRET, "d-1");
    assert.equal(await runnerSecret(SECRET, "d-1"), one);
    assert.notEqual(await runnerSecret(SECRET, "d-2"), one);
    assert.notEqual(await runnerSecret("t".repeat(64), "d-1"), one);
    // The runner refuses a shorter one (crates/runner main.rs).
    assert.ok(one.length >= 32);
    assert.equal(JSON.stringify(await start("d-1")).includes(SECRET), false);
  });
});

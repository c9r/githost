// A Container keeps the secrets it was started with, derived from the key first in the engine's ring
// then; after a rotation's switch (scripts/selfhost/rotate-key.ts) that key is second, and EngineDomain
// still sends what the running Container knows (secretsFrom with the kid it kept), while a new start
// takes the new key.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  containerKey,
  engineInbound,
  type EngineSecrets,
  kidOf,
  secretsFrom,
} from "../src/egress-auth.ts";
import { Quiesce } from "../src/engine-size.ts";

const before: EngineSecrets = ["k1:old"];
const switched: EngineSecrets = ["k2:new", "k1:old"];

void describe("a Container's secrets across a rotation", () => {
  void it("sends a running Container the secret of the key it started on", async () => {
    const started = kidOf(before[0]);
    assert.equal(started, "k1");
    assert.equal(
      await engineInbound(secretsFrom(switched, started)),
      await engineInbound(before),
    );
    // A Container started after the switch: the new key's.
    assert.notEqual(
      await engineInbound(secretsFrom(switched, kidOf(switched[0]))),
      await engineInbound(before),
    );
  });

  void it("takes the ring as it is for no kid, or one retired", () => {
    assert.deepEqual(secretsFrom(switched, undefined), switched);
    assert.deepEqual(secretsFrom(["k2:new"], "k1"), ["k2:new"]);
    assert.deepEqual(secretsFrom(switched, "k2"), switched);
    assert.deepEqual(secretsFrom(switched, "k1"), ["k1:old", "k2:new"]);
  });

  void it("reads a kid only from kid:d", () => {
    assert.equal(kidOf("k3:abc"), "k3");
    assert.equal(kidOf(":abc"), undefined);
    assert.equal(kidOf("abc"), undefined);
    assert.equal(kidOf(undefined), undefined);
  });
});

void describe("restarting onto a new key", () => {
  void it("waits for a moment no call is open, so it cuts nothing", () => {
    const q = new Quiesce();
    assert.ok(q.idle());
    q.begin();
    q.begin();
    assert.ok(!q.idle());
    q.end();
    assert.ok(!q.idle());
    q.end();
    assert.ok(q.idle());
  });
});

void describe("containerKey", () => {
  void it("reads a Container from before the kid was kept as on the ring's first, and keeps it", () => {
    // The first call after the deploy: no switch can have happened yet.
    assert.deepEqual(containerKey(undefined, before), {
      kid: "k1",
      keep: true,
      old: false,
      retired: false,
    });
    // Kept then, it's read as k1 after the switch, and restarted onto k2 at its first idle moment.
    assert.deepEqual(containerKey("k1", switched), {
      kid: "k1",
      keep: false,
      old: true,
      retired: false,
    });
  });

  void it("says when a retire has removed its key", () => {
    assert.deepEqual(containerKey("k1", ["k2:new"]), {
      kid: "k1",
      keep: false,
      old: true,
      retired: true,
    });
    assert.deepEqual(containerKey("k2", switched), {
      kid: "k2",
      keep: false,
      old: false,
      retired: false,
    });
    // Anything but a string kept is none.
    assert.equal(containerKey(7, before).keep, true);
    assert.equal(containerKey(undefined, []).kid, undefined);
  });
});

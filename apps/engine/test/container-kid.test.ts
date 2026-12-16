// A Container keeps the secrets it was started with, derived from the key first in the engine's ring
// then; after a rotation's switch (scripts/selfhost/rotate-key.ts) that key is second, and EngineDomain
// still sends what the running Container knows (secretsFrom with the kid it kept), while a new start
// takes the new key.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  engineInbound,
  type EngineSecrets,
  kidOf,
  secretsFrom,
} from "../src/egress-auth.ts";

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

// The runner aspect's pure parts (src/runner/runner.ts): pick's choice among an owner's runners, a
// runner as pick answers it, a row as a runner; and the runner credential's shape (credential.ts,
// kind `n`), which verify never takes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Credential from "../src/credential/credential.ts";
import * as Runner from "../src/runner/runner.ts";

const NOW = 1_000_000_000;

/** A runner last seen `seenAgo` ms before NOW (null: never), with `live` sessions on it. */
function load(
  id: string,
  seenAgo: number | null,
  capacity: number,
  live: number,
): Runner.Load {
  return {
    runner: {
      accountId: 101,
      id,
      name: "runner " + id,
      kind: "local",
      capacity,
      hash: "00",
      agentId: null,
      createdBy: 101,
      createdAt: 0,
      lastUsedAt: seenAgo === null ? null : NOW - seenAgo,
      revokedAt: null,
      link: null,
    },
    live,
  };
}

const idOf = (pick: Runner.Pick): string | null =>
  pick.picked ? pick.id : null;

void describe("choose", () => {
  void it("answers none for an owner with no runner", () => {
    assert.deepEqual(Runner.choose([], NOW), { picked: false, why: "none" });
  });

  void it("takes the online runner with the most room", () => {
    const loads = [load("a", 1000, 4, 3), load("b", 5000, 8, 2)];
    assert.deepEqual(Runner.choose(loads, NOW), {
      picked: true,
      id: "b",
      name: "runner b",
      capacity: 8,
      live: 2,
      seenAt: NOW - 5000,
      online: true,
      container: null,
    });
  });

  void it("between online runners with as much room, takes the one seen last", () => {
    const loads = [load("a", 9000, 4, 0), load("b", 1000, 4, 0)];
    assert.equal(idOf(Runner.choose(loads, NOW)), "b");
  });

  void it("prefers an online runner with room to a roomier one offline", () => {
    const loads = [load("a", Runner.ONLINE_MS, 64, 0), load("b", 1000, 2, 1)];
    assert.equal(idOf(Runner.choose(loads, NOW)), "b");
  });

  void it("prefers an online runner with room to a full one seen later", () => {
    const loads = [load("a", 10, 2, 2), load("b", 1000, 2, 1)];
    assert.equal(idOf(Runner.choose(loads, NOW)), "b");
  });

  void it("with none online and with room, takes the one seen last, full or not", () => {
    const loads = [
      load("a", null, 4, 0),
      load("b", Runner.ONLINE_MS + 5, 4, 0),
      load("c", 10, 1, 1),
    ];
    assert.equal(idOf(Runner.choose(loads, NOW)), "c");
  });

  void it("takes a runner never seen when it is the only one", () => {
    assert.deepEqual(Runner.choose([load("a", null, 4, 0)], NOW), {
      picked: true,
      id: "a",
      name: "runner a",
      capacity: 4,
      live: 0,
      seenAt: null,
      online: false,
      container: null,
    });
  });

  void it("breaks a tie by the lower id, whatever the order given", () => {
    const loads = [load("b", null, 4, 0), load("a", null, 4, 0)];
    assert.equal(idOf(Runner.choose(loads, NOW)), "a");
    assert.equal(idOf(Runner.choose([...loads].reverse(), NOW)), "a");
  });
});

void describe("pickedOf", () => {
  void it("is online until ONLINE_MS after its last call, and not at it", () => {
    const just = Runner.pickedOf(load("a", Runner.ONLINE_MS - 1, 4, 0), NOW);
    const gone = Runner.pickedOf(load("a", Runner.ONLINE_MS, 4, 0), NOW);
    assert.equal(just.picked && just.online, true);
    assert.equal(gone.picked && gone.online, false);
  });
});

const row: Runner.Row = {
  accountId: 101,
  id: "0123456789abcdef",
  name: "laptop",
  kind: "local",
  capacity: 4,
  hash: "00",
  agentId: null,
  createdBy: 101,
  createdAt: 5,
  lastUsedAt: null,
  revokedAt: null,
  linked: null,
  linkedAt: null,
};

void describe("fromRow and viewOf", () => {
  void it("decodes a row, and shows it without its hash", () => {
    const runner = Runner.fromRow(row);
    const { linked: _linked, linkedAt: _linkedAt, ...rest } = row;
    assert.deepEqual(runner, { ...rest, kind: "local", link: null });
    assert.deepEqual(Runner.viewOf(runner, NOW), {
      id: "0123456789abcdef",
      name: "laptop",
      kind: "local",
      capacity: 4,
      createdAt: 5,
      createdBy: 101,
      lastUsedAt: null,
      online: false,
      revokedAt: null,
    });
  });

  void it("is online while its socket is open, and for a while after a call when it has none", () => {
    const at = (
      lastUsedAt: number | null,
      link: { open: boolean; at: number } | null,
    ): boolean => Runner.isOnline({ lastUsedAt, link }, NOW);
    const long = NOW - 24 * 60 * 60_000;
    // Connected, and quiet for a day.
    assert.equal(at(long, { open: true, at: long }), true);
    // Its last call was moments before its socket closed: it's gone.
    assert.equal(at(NOW - 2_000, { open: false, at: NOW - 1_000 }), false);
    // It polls again since, with no socket.
    assert.equal(at(NOW - 1_000, { open: false, at: NOW - 2_000 }), true);
    assert.equal(at(NOW - 1_000, null), true);
    assert.equal(at(long, null), false);
    assert.equal(at(null, null), false);
  });

  void it("throws on a kind it doesn't know rather than pass it for one", () => {
    assert.throws(() => Runner.fromRow({ ...row, kind: "cloud" }));
  });
});

void describe("the runner credential", () => {
  void it("is ghn_ with its owner's id for a tail, and parses as kind n", () => {
    const token = Credential.mint("n", 104);
    assert.match(token, /^ghn_[A-Za-z0-9_-]{43}\.1\.104$/);
    assert.deepEqual(Credential.parse(token), {
      kind: "n",
      version: Credential.VERSION,
      accountId: 104,
    });
  });

  void it("is never a credential POST /verify takes", () => {
    assert.equal(Credential.verifiable(Credential.mint("n", 101)), null);
  });

  void it("in the gateway's login-tailed shape, is the format before phase 2", () => {
    assert.equal(
      Credential.isLoginTailed("ghn_" + "A".repeat(43) + "mona"),
      true,
    );
    assert.equal(Credential.parse("ghn_" + "A".repeat(43) + "mona"), undefined);
  });
});

// Why an agent isn't working, in a person's words (program#393): each end githost or its runner
// writes today reads as a plain sentence with a fixed cause and the act beside it, and the
// runner's text stays as detail.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CAUSES,
  endedOf,
  type EndingFacts,
  endingOf,
  folds,
  momentEnding,
  toldOf,
} from "../src/session/ending.ts";

const ended = (endedWhy: string, by: string | null = null): EndingFacts => ({
  state: "ended",
  endedWhy,
  wakeRefused: null,
  waitsUntil: null,
  exhausted: false,
  by,
});

const asleep = (f: Partial<EndingFacts>): EndingFacts => ({
  state: "asleep",
  endedWhy: null,
  wakeRefused: null,
  waitsUntil: null,
  exhausted: false,
  by: null,
  ...f,
});

/** [endedWhy as githost or githostd writes it today, cause, sentence, next]. */
const ENDS: readonly (readonly [string, string, string, string])[] = [
  ["stopped", "stopped", "stopped by lead", "none"],
  [
    "stopped, not confirmed: its runner didn't answer within 25 minutes",
    "stop-unconfirmed",
    "stopped by lead; its machine didn't confirm it",
    "none",
  ],
  [
    "stopped; its runner didn't finish stopping within the hour",
    "stop-unconfirmed",
    "stopped by lead; its machine didn't confirm it",
    "none",
  ],
  [
    "stopped; the runner had nothing to stop (ended)",
    "stopped",
    "stopped by lead",
    "none",
  ],
  [
    "stopped, not confirmed: session 1 of 2 is still running: claude stop failed",
    "stop-unconfirmed",
    "stopped by lead; its machine didn't confirm it",
    "none",
  ],
  ["renewed", "renewed", "ended for a fresh session by lead", "none"],
  ["retired", "retired", "retired by lead", "none"],
  [
    "retired; its folder was kept: mona/scout's work wasn't all kept",
    "retired",
    "retired by lead",
    "none",
  ],
  [
    "lost: its folder isn't on this runner",
    "machine-lost",
    "lost contact with its machine",
    "restart",
  ],
  [
    "ended on the runner",
    "machine-lost",
    "lost contact with its machine",
    "restart",
  ],
  [
    "failed: git clone: no answer in 900s",
    "fetch-failed",
    "couldn't fetch its repository",
    "restart",
  ],
  [
    "failed: mona/program didn't answer for the role's guide: try again",
    "role-unread",
    "couldn't read its role: githost didn't answer",
    "restart",
  ],
  [
    "failed: githost couldn't run it: every container is in use",
    "no-machine",
    "no machine was free to run it",
    "restart",
  ],
  [
    "failed: githost couldn't run it: ann has used 2,100 minutes",
    "machine-minutes",
    "its owner's machine minutes are used up",
    "restart",
  ],
  [
    "failed: never started: no runner took it, and studio has never been in touch with githost",
    "never-taken",
    "no machine picked it up",
    "restart",
  ],
  [
    "failed: claude: not logged in on this machine",
    "credential",
    "its machine isn't signed in to Claude",
    "restart",
  ],
  [
    "failed: the disk is nearly full",
    "disk-full",
    "its machine's disk is full",
    "restart",
  ],
  ["failed: The queue is down", "start-failed", "couldn't start", "restart"],
  [
    "failed: role: couldn't fetch roles/ghost.md (in mona/program)",
    "role-unread",
    "couldn't read its role",
    "restart",
  ],
  [
    "failed: cloning https://githost.ai/githost/program: no answer in 900s",
    "fetch-failed",
    "couldn't fetch its repository",
    "restart",
  ],
  [
    "failed: the engine didn't answer: no answer in 30 s",
    "start-failed",
    "couldn't start",
    "restart",
  ],
  [
    "failed: see https://example.com/login for help",
    "start-failed",
    "couldn't start",
    "restart",
  ],
  ["ended on its machine", "closed", "closed on its machine", "none"],
  ["something new", "ended", "its session ended on its machine", "restart"],
];

void describe("ending: a session that ended", () => {
  for (const [why, cause, sentence, next] of ENDS)
    void it(`${why} reads as "${sentence}"`, () => {
      const e = endingOf(ended(why, "lead"));
      assert.ok(e !== null);
      assert.equal(e.cause, cause);
      assert.equal(e.why, sentence);
      assert.equal(e.next, next);
    });

  void it("keeps the runner's text as detail, never in the sentence", () => {
    const e = endingOf(ended("failed: git clone: no answer in 900s"));
    assert.ok(e !== null);
    assert.equal(e.detail, "git clone: no answer in 900s");
    assert.equal(endingOf(ended("stopped", "lead"))?.detail, null);
  });

  void it("takes the cause its runner reported over its text", () => {
    const e = endingOf({
      ...ended("failed: something githostd reworded"),
      cause: "fetch-failed",
    });
    assert.ok(e !== null);
    assert.equal(e.why, "couldn't fetch its repository");
    assert.equal(e.detail, "something githostd reworded");
  });

  void it("says no one when nobody asked", () => {
    assert.equal(endingOf(ended("stopped"))?.why, "stopped");
  });
});

void describe("ending: a session that isn't running", () => {
  void it("is nothing while it runs, or sleeps with nothing against it", () => {
    assert.equal(endingOf(asleep({ state: "running" })), null);
    assert.equal(endingOf(asleep({})), null);
  });

  void it("waits on its owner's Claude limit until it resets, and githost wakes it", () => {
    const e = endingOf(asleep({ waitsUntil: 1_000 }));
    assert.ok(e !== null);
    assert.deepEqual(e, {
      cause: "limit",
      why: "out of Claude usage",
      until: 1_000,
      detail: null,
      next: "wait",
    });
  });

  void it("a spent budget asks for funds", () => {
    const e = endingOf(asleep({ exhausted: true }));
    assert.ok(e !== null);
    assert.equal(e.why, "ran out of budget");
    assert.equal(e.next, "fund");
  });

  void it("a refused wake says why, plainly", () => {
    assert.equal(
      endingOf(
        asleep({
          wakeRefused:
            "failed: stopped 3 times in a row while it worked, the last time because its container stopped (exit code 137)",
        }),
      )?.cause,
      "machine-lost",
    );
    assert.equal(
      endingOf(
        asleep({ wakeRefused: "its last turn failed: API Error: 400 away" }),
      )?.why,
      "Claude refused its last turn",
    );
    assert.equal(
      endingOf(
        asleep({
          wakeRefused:
            "failed: still on its owner's Claude usage limit after 24 waits in a row, so it isn't woken again until someone does (You've hit your weekly limit)",
        }),
      )?.why,
      "out of Claude usage, and no longer woken by itself",
    );
  });
});

void describe("ending: from a session moment", () => {
  void it("says of a stop what the session says, for every stop githost writes", () => {
    for (const [why, cause, sentence] of ENDS.filter(([w]) =>
      /^(stopped|retired)/.test(w),
    )) {
      const e = momentEnding({
        moment: "ended",
        why: why.startsWith("stopped") ? "stopped" : "retired",
        until: null,
        detail: why === "stopped" || why === "retired" ? null : why,
        by: "lead",
      });
      assert.ok(e !== null);
      assert.deepEqual([e.cause, e.why], [cause, sentence], why);
    }
  });

  void it("reads the fixed word, and the runner's text for what it can't say", () => {
    const m = (moment: string, why: string | null, detail: string | null) =>
      momentEnding({ moment, why, until: null, detail, by: "lead" });
    assert.equal(m("ended", "stopped", null)?.why, "stopped by lead");
    assert.equal(m("ended", "budget", null)?.next, "fund");
    assert.equal(
      m(
        "ended",
        "runner-lost",
        "githostd stopped reporting, and its container was ended",
      )?.why,
      "lost contact with its machine",
    );
    assert.equal(
      m("failed", "start", "githost couldn't run it: every container is in use")
        ?.cause,
      "no-machine",
    );
    assert.equal(m("started", null, null), null);
  });
});

void describe("ending: one cause over many agents", () => {
  void it("folds only what nobody asked for", () => {
    assert.deepEqual(
      CAUSES.filter((c) => !folds(c)),
      [
        "stopped",
        "stop-unconfirmed",
        "retired",
        "revoked",
        "closed",
        "renewed",
      ],
    );
  });
});

void describe("ending: who ended it", () => {
  void it("a stop names who stopped it, never the next session's starter; a renewal names its starter", () => {
    assert.equal(endedOf("stopped", "ada", "ines")?.why, "stopped by ada");
    assert.equal(
      endedOf("renewed", "ada", "ines")?.why,
      "ended for a fresh session by ines",
    );
    assert.equal(
      endedOf("renewed", "ada", null)?.why,
      "ended for a fresh session by ada",
    );
  });
});

void describe("ending: a failure in a notice, in plain words", () => {
  const failed = (detail: string) =>
    toldOf({ moment: "failed", why: "start", until: null, detail, by: null });
  void it("says the person's causes with their act, and githost's own in its words", () => {
    assert.deepEqual(failed("claude: not logged in on this machine"), {
      words: "can't use your Claude login",
      act: "login",
    });
    assert.equal(
      failed("its last turn failed: You've hit your weekly limit").words,
      "is out of Claude usage",
    );
    assert.deepEqual(failed("never started: no runner took it"), {
      words: null,
      act: "start",
    });
    assert.equal(failed("The queue is down").words, null);
    assert.equal(
      toldOf({
        moment: "ended",
        why: "budget",
        until: null,
        detail: null,
        by: null,
      }).act,
      "fund",
    );
  });
  void it("never says lease, container or machine", () => {
    for (const text of [
      "every container is in use",
      "has used 3,000 minutes",
      "disk is full",
      "lost: stopped reporting",
    ])
      assert.doesNotMatch(failed(text).words ?? "", /lease|container|machine/i);
  });
});

void describe("ending: a turn the proxy refused for a spent budget", () => {
  void it("waits on funds, whatever the runner called it (githost#126)", () => {
    const why =
      "failed: its last turn failed: API Error: 400 This agent's budget is spent, so the call wasn't made: whoever is above it can raise it";
    for (const cause of [null, "turn-refused"]) {
      const e = endingOf(asleep({ wakeRefused: why, cause }));
      assert.ok(e !== null);
      assert.equal(e.cause, "budget");
      assert.equal(e.why, "ran out of budget");
      assert.equal(e.next, "fund");
    }
  });
});

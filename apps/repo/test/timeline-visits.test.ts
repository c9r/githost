// The timeline's visits (program#394): a person's `machine` acts on an agent, read as one line each.
import { describe, expect, it } from "vitest";
import type * as Timeline from "../src/tenant/timeline/timeline.ts";
import { foldVisits } from "../src/tenant/timeline/timeline-ops.ts";

const MIN = 60_000;
let seq = 100;
const act = (at: number, op: string, by = 7, agentId = 1): Timeline.Event => ({
  id: "a" + String(seq--),
  at,
  agentId,
  kind: "act",
  act: "x",
  what: "machine",
  by: { kind: "user", id: by, owner: null, chain: [] },
  admin: false,
  session: null,
  why: null,
  before: null,
  after: { op, session: "s1" },
});
const status = (at: number): Timeline.Event => ({
  id: "s" + String(at),
  at,
  agentId: 1,
  kind: "status",
  status: {} as Timeline.StatusEvent["status"],
});

describe("a timeline's visits", () => {
  it("folds a person's acts into one line, newest first, and leaves the rest", () => {
    const out = foldVisits([
      act(40 * MIN, "closed"),
      status(35 * MIN),
      act(20 * MIN, "put"),
      act(12 * MIN, "shell"),
      act(11 * MIN, "take"),
      act(10 * MIN, "open"),
    ]);
    expect(out.map((e) => e.kind)).toEqual(["visit", "status"]);
    expect(out[0]).toMatchObject({
      kind: "visit",
      at: 40 * MIN,
      from: 10 * MIN,
      to: 40 * MIN,
      shell: 1,
      took: 1,
      put: 1,
      session: "s1",
    });
  });

  it("starts another after ten quiet minutes with no shell open, and keeps people apart", () => {
    const out = foldVisits([
      act(60 * MIN, "open"),
      act(59 * MIN, "open", 8),
      act(30 * MIN, "take"),
      act(29 * MIN, "open"),
    ]);
    expect(
      out.map((e) => (e.kind === "visit" ? [e.by?.id, e.from, e.to] : null)),
    ).toEqual([
      [7, 60 * MIN, 60 * MIN],
      [8, 59 * MIN, 59 * MIN],
      [7, 29 * MIN, 30 * MIN],
    ]);
  });
});

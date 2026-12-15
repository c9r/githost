// A push of very many refs emits events for the first MAX_PUSH_EVENTS (GitHub's 5,000; hardening.md
// M2): every event fans out to the index, webhooks (each with retries) and CI, through the outbox's
// bounded turns. Past the caps the pusher is told, on its `remote:` lines (unsaidLines).
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import {
  MAX_PUSH_EVENTS,
  MAX_PUSH_TAG_EVENTS,
  MAX_PUSH_WORKFLOWS,
  quietRefs,
  type Repo,
  unsaidLines,
} from "../src/repo";

const Z = "0".repeat(40);
const A = "a".repeat(40);
const refs = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({ ref: `${prefix}${i}` }));

describe("events per push", () => {
  it("quietRefs: the default branch always, the first few others, no tags past three", () => {
    expect(
      quietRefs(refs("refs/heads/b", MAX_PUSH_EVENTS), "refs/heads/main").size,
    ).toBe(0);
    const many = [
      { ref: "refs/heads/main" },
      ...refs("refs/heads/b", MAX_PUSH_EVENTS + 30),
    ];
    const q = quietRefs(many, "refs/heads/main");
    expect(q.has("refs/heads/main")).toBe(false);
    expect(q.size).toBe(30);
    expect(
      q.has("refs/heads/b0") || q.has(`refs/heads/b${MAX_PUSH_EVENTS - 1}`),
    ).toBe(false);
    // The first push to an empty repository: main (or master) is the default branch to be.
    expect(
      quietRefs(
        [...refs("refs/heads/b", 30), { ref: "refs/heads/main" }],
        undefined,
      ).has("refs/heads/main"),
    ).toBe(false);
    expect(
      quietRefs(refs("refs/tags/v", MAX_PUSH_TAG_EVENTS), "refs/heads/main")
        .size,
    ).toBe(0);
    expect(
      quietRefs(refs("refs/tags/v", MAX_PUSH_TAG_EVENTS + 1), "refs/heads/main")
        .size,
    ).toBe(MAX_PUSH_TAG_EVENTS + 1);
  });

  it("a push past the cap updates every ref, emits events for the first ones, and says how many got none", async () => {
    const stub = await constructed(repoStub(env, "acceptance/manyrefs"));
    const ups = [
      { ref: "refs/heads/main", old: Z, new: A },
      ...Array.from({ length: MAX_PUSH_EVENTS + 7 }, (_, i) => ({
        ref: `refs/heads/b${i}`,
        old: Z,
        new: A,
      })),
      ...Array.from({ length: MAX_PUSH_TAG_EVENTS + 1 }, (_, i) => ({
        ref: `refs/tags/v${i}`,
        old: Z,
        new: A,
      })),
    ];
    const res = await stub.push(
      { repo: "manyrefs", name: "pusher", kind: "agent" },
      ups,
      false,
    );
    expect(res.results.every((r) => r.error === null)).toBe(true);
    expect(res.unsaid?.refs).toBe(7);
    // Every branch with events but the first MAX_PUSH_WORKFLOWS (and main) starts no runs.
    expect(res.unsaid?.runs).toBe(MAX_PUSH_EVENTS - MAX_PUSH_WORKFLOWS);
    expect(res.unsaid?.tags).toBe(MAX_PUSH_TAG_EVENTS + 1);
    const counts = await runInDurableObject(stub, (_: Repo, state) => ({
      refs: state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM refs")
        .one().n,
      logged: state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM ref_log")
        .one().n,
      pushes: state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM repo_events WHERE type = 'push'",
        )
        .one().n,
      runless: state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM repo_events WHERE type = 'push' AND json_extract(payload, '$.workflows_skipped') = 1",
        )
        .one().n,
    }));
    const all = 1 + MAX_PUSH_EVENTS + 7 + MAX_PUSH_TAG_EVENTS + 1;
    expect(counts).toEqual({
      refs: all,
      logged: all,
      pushes: 1 + MAX_PUSH_EVENTS,
      runless: MAX_PUSH_EVENTS - MAX_PUSH_WORKFLOWS,
    });
  });

  it("unsaidLines: a line for each thing a push didn't do, none when it did it all", () => {
    expect(unsaidLines({ tags: 0, refs: 0, runs: 0, unchecked: 0 })).toEqual(
      [],
    );
    const lines = unsaidLines({ tags: 4, refs: 7, runs: 30, unchecked: 1 });
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain("4 tags in this push got no events");
    expect(lines[1]).toContain("7 refs past the first 5,000");
    expect(lines[2]).toContain(
      "30 refs in this push got events but start no workflow runs",
    );
    expect(lines[3]).toContain("1 branch changed more paths");
  });
});

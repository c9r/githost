// A push of very many refs emits events for a bounded few (hardening.md M2): every event fans out
// to the index, webhooks (each with retries) and CI, so one push mustn't make thousands.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import {
  MAX_PUSH_EVENTS,
  MAX_PUSH_TAG_EVENTS,
  quietRefs,
  type Repo,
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
    const many = [{ ref: "refs/heads/main" }, ...refs("refs/heads/b", 50)];
    const q = quietRefs(many, "refs/heads/main");
    expect(q.has("refs/heads/main")).toBe(false);
    expect(q.size).toBe(50 - MAX_PUSH_EVENTS);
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

  it("a push of 60 branches updates them all and emits events for the default branch and 20 others", async () => {
    const stub = repoStub(env, "acceptance/manyrefs");
    const ups = [
      { ref: "refs/heads/main", old: Z, new: A },
      ...Array.from({ length: 60 }, (_, i) => ({
        ref: `refs/heads/b${i}`,
        old: Z,
        new: A,
      })),
    ];
    const res = await stub.update(
      { repo: "manyrefs", name: "pusher", kind: "agent" },
      ups,
      false,
    );
    expect(res.every((r: { error: string | null }) => r.error === null)).toBe(
      true,
    );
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
    }));
    expect(counts).toEqual({
      refs: 61,
      logged: 61,
      pushes: 1 + MAX_PUSH_EVENTS,
    });
  });
});

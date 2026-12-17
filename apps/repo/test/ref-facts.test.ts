// What a listing shows as a repository's latest push (ref_facts, migration 0018): the latest push to
// a branch or a tag. Coordination refs (land.ts's refs/landing/ queue, review refs, the merge
// queue's gh-readonly-queue/ branches) never stand for the work (walker's /repos, 8c7bf019).
import { actOf } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import type * as Repo from "../src/repo/repo.ts";
import { AGENT, PERSON, T0, withCollab } from "./fixtures/collab-world.ts";

const Z = "0".repeat(40);
const H1 = "1".repeat(40);

const write = (by: number): Refs.Write => ({
  act: actOf(by),
  reason: "push",
  session: null,
});

function push(access: Repo.ContextAccess, ref: string, w: Refs.Write): void {
  access.context.storage.transactionSync(() => {
    const [r] = RefsOps.apply(
      access,
      [{ name: ref, old: Z, new: H1, forced: false }],
      w,
      T0 + 1,
      true,
    );
    expect(r?.ok).toBe(true);
  });
}

describe("a repository's latest push, as listed", () => {
  it("is the latest push to a branch or tag; queue and review refs after it don't move it", async () => {
    const person = write(PERSON);
    const agent = write(AGENT);
    await withCollab((access) => {
      const { sql } = access.context;
      push(access, "refs/heads/topic", person);
      push(access, "refs/landing/queue/001-someone", agent);
      push(access, "refs/heads/gh-readonly-queue/main/pr-1-abc", agent);
      push(access, "refs/reviews/1/head", agent);
      expect(RefsSql.selectFacts(sql)).toMatchObject({
        lastPushRef: "refs/heads/topic",
        lastPushAgent: PERSON,
      });
      push(access, "refs/tags/v1", agent);
      expect(RefsSql.selectFacts(sql)).toMatchObject({
        lastPushRef: "refs/tags/v1",
        lastPushAgent: AGENT,
      });
      return Promise.resolve();
    });
  });
});

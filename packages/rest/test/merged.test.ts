import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { homeMerged } from "../src/merged.ts";
import type { Deps } from "../src/deps.ts";
import { HUBBER, KIOSK, MONA, ORIGIN, WEB, mona, world } from "./fakes.ts";

const AT = Date.UTC(2026, 11, 17, 9);

const outcome = (repoId: number, number: number, lastAt: number) => ({
  repoId,
  kind: "pull",
  number,
  pull: number,
  title: "Pull " + String(number),
  open: false,
  lastAt,
  quarters: [[lastAt, 1]],
});

/** Mona, an owner of `owned` organizations, whose Tenants each answer `landed(tenantId)`. */
function homeOf(owned: readonly number[], landed: (id: number) => Response) {
  const w = world(mona);
  const asked: string[] = [];
  const deps: Deps = {
    ...w.deps,
    tenant: {
      ...w.deps.tenant,
      TenantDomain: {
        getByName: (name) => ({
          fetch: (url: string) => {
            const { pathname } = new URL(url);
            asked.push(name + " " + pathname);
            return Promise.resolve(
              pathname === "/views/sources"
                ? Response.json({
                    sources: owned.map((sourceId) => ({
                      sourceId,
                      role: "owner",
                    })),
                    total: owned.length,
                  })
                : landed(Number(name.slice(1))),
            );
          },
        }),
      },
    },
  };
  return { deps, asked };
}

const answer = (outcomes: readonly object[], n: number): Response =>
  Response.json({
    asOf: AT,
    from: AT - 7 * 24 * 3600_000,
    outcomes,
    more: false,
    total: [[AT, n]],
    partial: false,
  });

describe("homeMerged", () => {
  it("puts every owner's outcomes in one order, adds up their totals, and names an owner it couldn't read", async () => {
    const { deps, asked } = homeOf([HUBBER, 77], (id) =>
      id === MONA
        ? answer([outcome(KIOSK, 4, AT - 1000)], 1)
        : id === HUBBER
          ? answer([outcome(WEB, 9, AT)], 2)
          : new Response("down", { status: 500 }),
    );
    const r = await homeMerged(deps);
    assert.deepEqual(
      r.outcomes.map((o) => [o.subject?.number, o.pull?.number]),
      [
        [9, 9],
        [4, 4],
      ],
    );
    assert.equal(
      r.outcomes[0]?.subject?.html_url,
      `${ORIGIN}/${r.outcomes[0]?.repository.full_name ?? ""}/pull/9`,
    );
    assert.deepEqual(
      r.total.quarters.map((q) => q.count),
      [3],
    );
    assert.deepEqual(r.left_out, [{ owner: "77", reason: "unread" }]);
    assert.equal(asked.length, 4);
  });

  it("asks four owners at most, and fails when none answers, or the credential reads only part", async () => {
    const many = homeOf([11, 12, 13, 14, 15], () => answer([], 0));
    const r = await homeMerged(many.deps);
    assert.equal(many.asked.filter((c) => c.endsWith("/landed")).length, 4);
    assert.deepEqual(
      r.left_out.map((l) => l.reason),
      ["past-the-last", "past-the-last"],
    );
    const failing = (status: number) =>
      homeMerged(
        homeOf([], () =>
          Response.json({ type: "forbidden", message: "no" }, { status }),
        ).deps,
      );
    const is = (status: number) => (e: unknown) =>
      e instanceof HttpError && e.status === status;
    await assert.rejects(failing(500), is(503));
    await assert.rejects(failing(403), is(403));
  });
});

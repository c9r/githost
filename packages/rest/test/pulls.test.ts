import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, createPull } from "../src/pulls.ts";
import { KIOSK, ORIGIN, mona, within, world } from "./fakes.ts";

const is422 = (e: unknown): boolean =>
  e instanceof HttpError && e.status === 422;

void describe("createPull", () => {
  void it("opens the pull on the Repo object and answers GitHub's pull request", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const p = await createPull(deps, "Mona", "kiosk", {
      title: "Trim the footer",
      head: "mona:trim-footer",
      base: "main",
      body: "Shorter.",
    });
    assert.deepEqual(collabCalls, [
      {
        object: "r" + String(KIOSK),
        method: "POST",
        path: "/pulls",
        body: {
          title: "Trim the footer",
          body: "Shorter.",
          head: { ref: "trim-footer", repoId: KIOSK },
          base: { ref: "main", repoId: KIOSK },
        },
      },
    ]);
    assert.equal(p.number, 5);
    assert.equal(p.state, "open");
    assert.equal(p.head.ref, "trim-footer");
    assert.equal(p.base.ref, "main");
    assert.equal(p.url, ORIGIN + "/api/v3/repos/mona/kiosk/pulls/5");
    within(counts, BOUNDS.createPull, 3);
  });

  void it("refuses a body without title, head or base, and a fork's head, before any call", async () => {
    const { deps, counts } = world(mona);
    for (const body of [
      { head: "a", base: "main" },
      { title: "t", base: "main" },
      { title: "t", head: "a" },
      { title: "t", head: "a", base: "main", draft: "yes" },
    ])
      await assert.rejects(createPull(deps, "mona", "kiosk", body), is422);
    assert.equal(counts.repo, 0);
    await assert.rejects(
      createPull(deps, "mona", "kiosk", {
        title: "t",
        head: "octo:feature",
        base: "main",
      }),
      is422,
    );
  });

  void it("answers 404 for a repository the directory doesn't name", async () => {
    const { deps } = world(mona);
    await assert.rejects(
      createPull(deps, "mona", "nope", { title: "t", head: "a", base: "b" }),
      (e) => e instanceof HttpError && e.status === 404,
    );
  });
});

// Restoring kept tips (lib/restore.ts): the window read from a kept tip's name, the name offered for
// a new branch, and each refusal said as a sentence with the next step.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  keptTip,
  restoreAction,
  restoredName,
  RESTORE_WINDOW_DAYS,
  type RestoreApi,
} from "../src/lib/restore.ts";

const NAME = "refs/archive/heads/feature/x/20261214T120000Z";
const SHA = "4f2a9c1e0b7d5a3f2e1d0c9b8a7f6e5d4c3b2a19";

void test("a kept tip's name gives its ref, when it was replaced and until when it is kept", () => {
  const k = keptTip(NAME);
  assert.ok(k !== null);
  assert.equal(k.ref, "refs/heads/feature/x");
  assert.equal(k.at, Date.UTC(2026, 11, 14, 12, 0, 0));
  assert.equal(k.until - k.at, RESTORE_WINDOW_DAYS * 86_400_000);
  assert.equal(keptTip(`${NAME}-2`)?.ref, "refs/heads/feature/x");
  assert.equal(keptTip("refs/heads/main"), null);
  assert.equal(keptTip("refs/archive/heads/main/yesterday"), null);
});

void test("a new branch for a restored tip is named for its branch and commit", () => {
  assert.equal(
    restoredName("refs/heads/feature/x", SHA),
    "feature/x-restored-4f2a9c1",
  );
});

/** A client whose restore answers `status` (or succeeds), recording what it was asked. */
function fake(status: number | null, body: Record<string, unknown> = {}) {
  const asked: unknown[] = [];
  const api = {
    restoreArchived: (_r: string, b: unknown) => {
      asked.push(b);
      if (status === null)
        return Promise.resolve({ ref: "refs/heads/feature/x", sha: SHA });
      return Promise.reject(
        Object.assign(new Error("refused"), { status, body }),
      );
    },
    // These cases never look for a free name; one that did would fail loudly here.
    branchExists: () =>
      Promise.reject(new Error("branchExists isn't expected here")),
  } satisfies RestoreApi;
  return { api, asked };
}
const form = (f: Record<string, string>) => {
  const d = new FormData();
  for (const [k, v] of Object.entries(f)) d.set(k, v);
  return d;
};
const done = (ref: string, note: string) => `/done?ref=${ref}&note=${note}`;

void test("a restore to its branch posts the kept tip alone, then goes on with a note", async () => {
  const { api, asked } = fake(null);
  const r = await restoreAction(
    api,
    "o/r",
    form({ archive: NAME, sha: SHA, to: "here" }),
    done,
    true,
  );
  assert.deepEqual(asked, [{ archive: NAME }]);
  assert.ok(
    "redirect" in r &&
      r.redirect.includes(
        "Restored. feature/x points at 4f2a9c1e again. The tip it replaced is kept for 90 days",
      ),
  );
});

void test("a restore to a new branch names it", async () => {
  const { api, asked } = fake(null);
  await restoreAction(
    api,
    "o/r",
    form({ archive: NAME, sha: SHA, to: "new", branch: "rescued" }),
    done,
    true,
  );
  assert.deepEqual(asked, [{ archive: NAME, ref: "refs/heads/rescued" }]);
});

void test("each refusal is a sentence with the next step", async () => {
  const at = async (
    status: number,
    body: Record<string, unknown> = {},
    canWrite = true,
  ) => {
    const r = await restoreAction(
      fake(status, body).api,
      "o/r",
      form({ archive: NAME, sha: SHA, to: "here" }),
      done,
      canWrite,
    );
    assert.ok("refusal" in r);
    return r.refusal;
  };
  const protectedTip = await at(422, {
    hint: "restore to a new branch (ref), then open a pull request",
  });
  assert.match(
    protectedTip.text,
    /protected.*Restore this tip to a new branch, then open a pull request/,
  );
  assert.deepEqual(protectedTip.offer, {
    archive: NAME,
    branch: "feature/x-restored-4f2a9c1",
  });
  const writer = await at(403);
  assert.match(
    writer.text,
    /can't push to feature\/x\. Restore it to a new branch instead/,
  );
  assert.ok(writer.offer !== undefined);
  const reader = await at(403, {}, false);
  assert.match(reader.text, /Someone with write access/);
  assert.equal(reader.offer, undefined);
  assert.match(
    (await at(404)).text,
    /isn't kept any more.*the list shows the ones kept now/,
  );
  assert.match(
    (await at(409)).text,
    /changed while this restore was being made.*restore it again/,
  );
});

void test("a new branch needs a name", async () => {
  const r = await restoreAction(
    fake(null).api,
    "o/r",
    form({ archive: NAME, sha: SHA, to: "new", branch: " " }),
    done,
    true,
  );
  assert.ok(
    "refusal" in r &&
      r.refusal.text === "Name the new branch to restore this tip to.",
  );
});

void test("a new branch's name that's taken is refused beside the field, keeping it and suggesting a free one", async () => {
  const checked: string[] = [];
  const api = {
    restoreArchived: () =>
      Promise.reject(
        Object.assign(new Error("refs/heads/rescued already exists"), {
          status: 422,
          body: { hint: "restore to a ref that doesn't exist yet" },
        }),
      ),
    branchExists: (_r: string, b: string) => {
      checked.push(b);
      return Promise.resolve(false);
    },
  } satisfies RestoreApi;
  const r = await restoreAction(
    api,
    "o/r",
    form({ archive: NAME, sha: SHA, to: "new", branch: "rescued" }),
    done,
    true,
  );
  assert.ok("refusal" in r);
  assert.equal(r.refusal.field, true);
  assert.deepEqual(r.refusal.offer, { archive: NAME, branch: "rescued" });
  assert.deepEqual(checked, ["feature/x-restored-4f2a9c1"]);
  assert.equal(
    r.refusal.text,
    "rescued already exists, and restoring to it would replace its tip. Pick a name no branch has, such as feature/x-restored-4f2a9c1.",
  );
});

void test("a deleted branch restored says it's back", async () => {
  const r = await restoreAction(
    fake(null).api,
    "o/r",
    form({ archive: NAME, sha: SHA, to: "here", deleted: "1" }),
    done,
    true,
  );
  assert.ok(
    "redirect" in r &&
      r.redirect.includes("Restored. feature/x is back, at 4f2a9c1e."),
  );
});

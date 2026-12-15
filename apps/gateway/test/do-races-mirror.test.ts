// The tree mirror (src/treemirror.ts) across a server-side commit's awaits (program
// projects/platform/notebooks/do-concurrency.md, issues/do-tree-mirror-advance.md).
import type { R2Bucket } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { type Repo, SYSTEM } from "../src/repo";
import * as tm from "../src/treemirror";
import { envOf, patchEnv } from "./interleave";

const ZERO = "0".repeat(40);
const text = (s: string) => new TextEncoder().encode(s);
const actor = { repo: "ai-org/mirror-race", name: "w", kind: "agent" as const };

describe("the tree mirror and a commit", () => {
  it("a commit to the old default branch doesn't write its rows into a rebuild for the new one", async () => {
    const full = "ai-org/mirror-race";
    const stub = repoStub(env, full);
    await stub.initRepo(
      {
        id: 99_401,
        owner: "ai-org",
        ownerType: "Organization",
        name: "mirror-race",
        visibility: "private",
        protected: [],
        createdAt: Date.now(),
      },
      full,
      [],
      SYSTEM,
    );
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('key', 'r99401')");
      const first = await inst.commitFiles(actor, {
        ref: "refs/heads/main",
        expect: null,
        edits: [{ path: "a.txt", content: text("one") }],
        message: "one",
      });
      if (!("ok" in first)) throw new Error(JSON.stringify(first));
      const c1 = first.ok.commit;
      // The mirror describes main at c1 (as the alarm's rebuild leaves it).
      sql.exec("DELETE FROM tree_rows");
      sql.exec("DELETE FROM tree_state");
      sql.exec("INSERT INTO tree_state VALUES ('ref', 'refs/heads/main')");
      sql.exec("INSERT INTO tree_state VALUES ('built_from', ?)", c1);
      sql.exec(
        "INSERT INTO tree_rows VALUES ('', 'a.txt', ?, ?)",
        0o100644,
        first.ok.blobs["a.txt"],
      );
      // A branch dev, whose root holds d.txt only.
      await inst.update(
        "w",
        [{ ref: "refs/heads/dev", old: ZERO, new: c1 }],
        false,
      );
      // While the next commit to main stores its pack, the default branch becomes dev and the
      // alarm's mirror pass applies the first page of dev's rebuild (mirrorPass's two
      // transactions, around its engine call).
      const packs = envOf(inst).packs;
      let moved = false;
      patchEnv(inst, {
        packs: {
          put: async (...args: Parameters<R2Bucket["put"]>) => {
            if (!moved) {
              moved = true;
              sql.exec(
                "INSERT OR REPLACE INTO meta (k, v) VALUES ('default_branch', 'refs/heads/dev')",
              );
              state.storage.transactionSync(() => {
                tm.due(sql, "refs/heads/dev", c1);
                tm.applyPage(
                  sql,
                  [["", [["d.txt", 0o100644, "d".repeat(40)]]]],
                  "cursor",
                );
              });
            }
            return packs.put(...args);
          },
        },
      });
      const second = await inst.commitFiles(actor, {
        ref: "refs/heads/main",
        expect: c1,
        edits: [{ path: "b.txt", content: text("two") }],
        message: "two",
      });
      expect("ok" in second, JSON.stringify(second)).toBe(true);
      expect(moved).toBe(true);
      // dev's rebuild finishes.
      tm.applyPage(sql, [], null);
      const root = sql
        .exec<{ name: string }>(
          "SELECT name FROM tree_rows WHERE dir = '' ORDER BY name",
        )
        .toArray()
        .map((r) => r.name);
      expect(tm.current(sql, "refs/heads/dev", c1)).toBe(true);
      expect(root, "dev's root as its rebuild wrote it").toEqual(["d.txt"]);
    });
  });
});

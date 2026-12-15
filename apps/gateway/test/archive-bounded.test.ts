// Kept tips (repo.ts ARCHIVE_PREFIX) can pile up: an agent force-pushing a branch all day keeps one
// row per push for 90 days. The ref advertisement and the refs reads must skip them by a range of
// the refs key, never by scanning and filtering: rows read stay at the live refs' count however
// many tips are kept.
import type {
  SqlStorage,
  SqlStorageCursor,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { constructed } from "./construct";
import type { Repo } from "../src/repo";

const KEPT = 10_000;
const LIVE = ["refs/heads/main", "refs/heads/topic", "refs/tags/v1"];

/** Every cursor `sql.exec` returns while `f` runs, so their rowsRead can be summed. */
async function counting(
  sql: SqlStorage,
  f: () => Promise<void>,
): Promise<number> {
  const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const exec = sql.exec.bind(sql);
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const c = exec(query, ...bindings);
    cursors.push(c);
    return c;
  }) as typeof sql.exec;
  try {
    await f();
  } finally {
    sql.exec = exec;
  }
  return cursors.reduce((n, c) => n + c.rowsRead, 0);
}

async function drain(s: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  for await (const c of s) chunks.push(decoder.decode(c, { stream: true }));
  return chunks.join("");
}

describe("kept tips stay out of every ref read", () => {
  it("advertises and lists the live refs only, reading a bounded number of rows", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "archive/bounded")),
      async (repo: Repo, state) => {
        const sql = state.storage.sql;
        const oid = (n: number) => n.toString(16).padStart(40, "0");
        state.storage.transactionSync(() => {
          for (const [i, name] of LIVE.entries())
            sql.exec("INSERT INTO refs VALUES (?, ?, NULL)", name, oid(i + 1));
          for (let i = 0; i < KEPT; i++)
            sql.exec(
              "INSERT INTO refs VALUES (?, ?, NULL)",
              `refs/archive/heads/main/20261214T${String(100000 + i).slice(-6)}Z-${String(i)}`,
              oid(1000 + i),
            );
        });
        let advertised = "";
        const advRows = await counting(sql, async () => {
          advertised = await drain(repo.advertisement({ lsRefs: [] }));
        });
        expect(advertised).not.toContain("refs/archive/");
        for (const name of LIVE) expect(advertised).toContain(name);
        expect(advRows).toBeLessThan(200);

        let names: string[] = [];
        const stateRows = await counting(sql, async () => {
          names = repo.state().refs.map((r) => r.name);
        });
        expect(names.filter((n) => n.startsWith("refs/archive/"))).toEqual([]);
        expect(stateRows).toBeLessThan(200);
      },
    );
  });
});

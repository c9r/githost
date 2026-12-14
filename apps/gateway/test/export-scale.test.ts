// How long an export snapshot takes on a large repository (docs/selfhost/backup.md, "The snapshot's
// limit"). Off by default: GITHOST_SCALE=<issues> npx vitest run test/export-scale.test.ts seeds
// that many issues, ten comments each, and times exportStart (one transaction inside one request).
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";

// GITHOST_SCALE is a test-only binding (vitest.config.ts), not on the gateway's Env.
const scale =
  "GITHOST_SCALE" in env && typeof env.GITHOST_SCALE === "string"
    ? env.GITHOST_SCALE
    : "";
const N = Number(scale);

it.skipIf(!(N > 0))(
  `snapshots ${N} issues and ${N * 10} comments`,
  { timeout: 3_600_000 },
  async () => {
    const body = (n: number) =>
      "Steps to reproduce: ".padEnd(n, "lorem ipsum dolor sit amet ");
    const out = await runInDurableObject(
      await constructed(repoStub(env, "scale/big")),
      async (r: Repo, s) => {
        const sql = s.storage.sql;
        sql.exec(
          "INSERT OR REPLACE INTO meta (k, v) VALUES ('key', 'r900'), ('full_name', 'scale/big')",
        );
        const t0 = Date.now();
        for (let i = 1; i <= N; i += 1000)
          s.storage.transactionSync(() => {
            for (let n = i; n < i + 1000 && n <= N; n++) {
              sql.exec(
                "INSERT INTO issues (number, title, body, author, author_kind, created_at, updated_at) VALUES (?, ?, ?, 'ada', 'user', ?, ?)",
                n,
                `Issue ${n}`,
                body(500),
                n,
                n,
              );
              for (let c = 0; c < 10; c++)
                sql.exec(
                  "INSERT INTO comments (review, author, author_kind, body, revision, at) VALUES (?, 'hal', 'user', ?, 0, ?)",
                  n,
                  body(300),
                  n,
                );
            }
          });
        const seeded = Date.now() - t0;
        const before = s.storage.sql.databaseSize;
        const t1 = Date.now();
        const m = await r.exportStart();
        const snapshot = Date.now() - t1;
        const after = s.storage.sql.databaseSize;
        return {
          seeded,
          snapshot,
          before,
          after,
          rows: m.tables.reduce((a, t) => a + t.rows, 0),
        };
      },
    );
    console.log(
      `[scale] ${N} issues, ${N * 10} comments: seeded in ${out.seeded} ms; snapshot of ${out.rows} rows in ${out.snapshot} ms; database ${(out.before / 2 ** 20).toFixed(1)} MiB -> ${(out.after / 2 ** 20).toFixed(1)} MiB`,
    );
    expect(out.rows).toBeGreaterThanOrEqual(N * 11);
  },
);

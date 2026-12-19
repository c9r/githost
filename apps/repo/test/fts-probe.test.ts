// A probe, not for main: every row a step of commit search's index changes (total_changes(), which
// counts FTS5's shadow tables and triggers, which no cursor does), by how the full-text table is
// configured and how much of each message it's given.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState, DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { RepoDomain } from "../src/repo/repo-domain.ts";

const STEP = 250;
/** The statement under way, for a failure's line. */
let stage = "";

/** `n`'s message of distinct words, `cap` characters long: the worst case. */
const distinct = (n: number, cap: number): string => {
  let text = "";
  for (let w = 0; text.length < cap; w++) text += `c${String(n)}w${String(w)} `;
  return text.slice(0, cap);
};

const VOCAB =
  "fix add remove the a of to in for when and with on is it from by tests test page pack merge branch commit push clone fetch review issue pull request wiki search index scan job engine route api web view list read write row rows bound step queue alarm".split(
    " ",
  );
/** A message like most: a subject and a short body from a small vocabulary. */
const typical = (n: number): string => {
  const words: string[] = [];
  for (let i = 0; i < 60; i++) words.push(VOCAB[(n * 7 + i * 13) % VOCAB.length] ?? "x");
  return words.slice(0, 8).join(" ") + "\n\n" + words.slice(8).join(" ") + ` #${String(n)}`;
};

interface Config {
  readonly name: string;
  readonly options?: string;
  readonly pgsz?: number;
  readonly automerge?: number;
  readonly merge?: boolean;
  readonly message: (n: number) => string;
}

const CONFIGS: Config[] = [
  { name: "as is: 16 KiB distinct, default pages, merge 1", merge: true, message: (n) => distinct(n, 16_384) },
  { name: "16 KiB distinct, no merge (flush at commit)", message: (n) => distinct(n, 16_384) },
  { name: "16 KiB distinct, pgsz 16000", pgsz: 16_000, merge: true, message: (n) => distinct(n, 16_384) },
  { name: "16 KiB distinct, pgsz 64000", pgsz: 64_000, merge: true, message: (n) => distinct(n, 16_384) },
  { name: "16 KiB distinct, pgsz 64000, automerge 16", pgsz: 64_000, automerge: 16, merge: true, message: (n) => distinct(n, 16_384) },
  { name: "16 KiB distinct, columnsize=0, pgsz 64000", options: ", columnsize = 0", pgsz: 64_000, merge: true, message: (n) => distinct(n, 16_384) },
  { name: "4 KiB distinct, default pages", merge: true, message: (n) => distinct(n, 4096) },
  { name: "4 KiB distinct, pgsz 64000", pgsz: 64_000, merge: true, message: (n) => distinct(n, 4096) },
  { name: "2 KiB distinct, pgsz 64000", pgsz: 64_000, merge: true, message: (n) => distinct(n, 2048) },
  { name: "2 KiB distinct, default pages", merge: true, message: (n) => distinct(n, 2048) },
  { name: "2 KiB distinct, pgsz 64000, automerge 16", pgsz: 64_000, automerge: 16, merge: true, message: (n) => distinct(n, 2048) },
  { name: "1 KiB distinct, pgsz 64000", pgsz: 64_000, merge: true, message: (n) => distinct(n, 1024) },
  { name: "typical, default pages", merge: true, message: typical },
  { name: "typical, pgsz 64000", pgsz: 64_000, merge: true, message: typical },
];

function probe(raw: SqlStorage, i: number, cfg: Config, run: <T>(fn: () => T) => T): string {
  const sql = {
    exec: (q: string, ...b: unknown[]) => {
      stage = q.slice(0, 120);
      return raw.exec(q, ...(b as never[]));
    },
  } as unknown as SqlStorage;
  const c = `probe${String(i)}_c`;
  const f = `probe${String(i)}_f`;
  sql.exec(`CREATE TABLE ${c} (id INTEGER PRIMARY KEY, message TEXT NOT NULL)`);
  sql.exec(
    `CREATE VIRTUAL TABLE ${f} USING fts5(message, content = '${c}', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2'${cfg.options ?? ""})`,
  );
  sql.exec(`CREATE TRIGGER ${c}_ai AFTER INSERT ON ${c} BEGIN INSERT INTO ${f} (rowid, message) VALUES (new.id, new.message); END`);
  if (cfg.pgsz !== undefined) sql.exec(`INSERT INTO ${f} (${f}, rank) VALUES ('pgsz', ${String(cfg.pgsz)})`);
  if (cfg.automerge !== undefined) sql.exec(`INSERT INTO ${f} (${f}, rank) VALUES ('automerge', ${String(cfg.automerge)})`);
  const changes = (): number => sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
  const clock = (): number => sql.exec<{ t: number }>("SELECT unixepoch('subsec') * 1000 AS t").one().t;
  const rows = (t: string): number => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t}`).one().n;
  const step = (from: number): { changed: number; ms: number; cursor: number } => {
    const [was, began] = [changes(), clock()];
    let cursor = 0;
    run(() => {
      for (let n = from; n < from + STEP; n++) {
        const r = sql.exec(`INSERT INTO ${c} (message) VALUES (?)`, cfg.message(n));
        r.toArray();
        cursor += r.rowsWritten;
      }
      if (cfg.merge === true) {
        const m = sql.exec(`INSERT INTO ${f} (${f}, rank) VALUES ('merge', 1)`);
        m.toArray();
        cursor += m.rowsWritten;
      }
    });
    return { changed: changes() - was, ms: clock() - began, cursor };
  };
  step(0);
  const second = step(STEP);
  const per = (x: number): string => (x / STEP).toFixed(1);
  return `${cfg.name}: ${String(second.changed)} changed (${per(second.changed)} a commit), cursors ${String(second.cursor)}, ${second.ms.toFixed(0)} ms; ${f}_data ${String(rows(`${f}_data`))} rows, ${f}_idx ${String(rows(`${f}_idx`))}`;
}

describe("fts probe", () => {
  it("measures a step's rows by configuration", async () => {
    const out: string[] = [];
    await runInDurableObject(
      env.RepoDomain.getByName("fts-probe") as unknown as DurableObjectStub<RepoDomain>,
      (_instance: RepoDomain, state: DurableObjectState) => {
        CONFIGS.forEach((cfg, i) => {
          try {
            out.push(probe(state.storage.sql as unknown as SqlStorage, i, cfg, (fn) => state.storage.transactionSync(fn)));
          } catch (e) {
            out.push(`${cfg.name}: failed at ${stage}: ${e instanceof Error ? e.message : String(e)}`);
          }
        });
      },
    );
    for (const l of out) console.log("PROBE " + l);
    expect(out).toHaveLength(CONFIGS.length);
  });
});

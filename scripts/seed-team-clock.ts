// `node scripts/seed-team-clock.ts <state dir> <seed.json>`: move what the host recorded during seed-team onto the
// story's day. The system has no dev clock (decided: test switches don't ship), so everything a seed makes reads
// "just now", and a page judged on it reads false. seed-team runs its acts oldest first and notes, before each, when it
// really ran and how many minutes before the story's end it happened (`clock` in seed.json). This maps each time the
// host stored in that window, piecewise between those points, onto the story: the seed's last act is now, its first
// about a day ago. The data is still what githost's routes made; only the times move.
//
// Run it with serve stopped (scripts/demo-team.ts does, then serves the state again). It rewrites Durable Objects'
// and D1's SQLite under <state dir>/workers: every integer column holding a millisecond time inside the seed's
// window, except machinery (migrations, queues, packs, Miniflare's own tables) and times that schedule something
// (leases, due times, alarms, expiries), which stay where they are.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const [stateDir, seedFile] = process.argv.slice(2);
if (stateDir === undefined || seedFile === undefined)
  throw new Error(
    "usage: node scripts/seed-team-clock.ts <state dir> <seed.json>",
  );
const seed = JSON.parse(readFileSync(seedFile, "utf8")) as {
  clock?: { started: number; points: [number, number][] };
};
const clock = seed.clock;
if (clock === undefined || clock.points.length < 2)
  throw new Error(`${seedFile} has no clock`);
const points = clock.points;
const MIN = 60_000;
const end = points[points.length - 1]![0];
const story = (m: number) => end - m * MIN;

/** Where a real time `t` falls in the story. */
function toStory(t: number): number {
  const first = points[0]!;
  if (t <= first[0]) return t + (story(first[1]) - first[0]);
  for (let i = 1; i < points.length; i++) {
    const [r1, m1] = points[i]!;
    if (t <= r1) {
      const [r0, m0] = points[i - 1]!;
      const f = r1 === r0 ? 1 : (t - r0) / (r1 - r0);
      return Math.round(story(m0 + (m1 - m0) * f));
    }
  }
  return t;
}

const lo = clock.started - 5 * MIN;
const hi = Date.now();
const SKIP_TABLE =
  /^(_migrations|actor_queue|_cf_|_mf_|sqlite_|pack_|packs$|d1_)/;
const SKIP_COLUMN = /lease|due|scheduled|until|expire|retry|next|alarm/i;
const SKIP_CLASS = /^(githost-engine-|miniflare-(KV|Cache|R2))/;

const files: string[] = [];
const walk = (d: string) => {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (statSync(p).isDirectory()) {
      if (!SKIP_CLASS.test(e)) walk(p);
    } else if (p.endsWith(".sqlite")) files.push(p);
  }
};
for (const kind of ["do", "d1"]) {
  const d = join(stateDir, "workers", kind);
  if (existsSync(d)) walk(d);
}

let moved = 0;
for (const f of files) {
  const db = new DatabaseSync(f);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  // Full-text indexes and their shadow tables are written through their own table, never directly.
  const virtual = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%'",
      )
      .all() as { name: string }[]
  ).map((t) => t.name);
  db.exec("BEGIN");
  for (const { name } of tables) {
    if (
      SKIP_TABLE.test(name) ||
      virtual.some((v) => name === v || name.startsWith(`${v}_`))
    )
      continue;
    const cols = (
      db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]
    )
      .map((c) => c.name)
      .filter((c) => !SKIP_COLUMN.test(c));
    const rowid = (
      db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as {
        sql: string;
      }
    ).sql.includes("WITHOUT ROWID")
      ? null
      : "rowid";
    for (const c of cols) {
      const q = `"${c}"`;
      if (rowid !== null) {
        const rows = db
          .prepare(
            `SELECT rowid AS id, ${q} AS v FROM "${name}" WHERE typeof(${q}) = 'integer' AND ${q} BETWEEN ? AND ?`,
          )
          .all(lo, hi) as { id: number; v: number }[];
        const set = db.prepare(`UPDATE "${name}" SET ${q} = ? WHERE rowid = ?`);
        for (const r of rows) set.run(toStory(r.v), r.id);
        moved += rows.length;
        continue;
      }
      // No rowid: by value, through a negative mark so a moved time never meets one not yet moved.
      const values = db
        .prepare(
          `SELECT DISTINCT ${q} AS v FROM "${name}" WHERE typeof(${q}) = 'integer' AND ${q} BETWEEN ? AND ?`,
        )
        .all(lo, hi) as { v: number }[];
      const set = db.prepare(`UPDATE "${name}" SET ${q} = ? WHERE ${q} = ?`);
      for (const { v } of values)
        moved += Number(set.run(-toStory(v), v).changes);
      if (values.length > 0)
        db.prepare(
          `UPDATE "${name}" SET ${q} = -${q} WHERE typeof(${q}) = 'integer' AND ${q} < 0`,
        ).run();
    }
  }
  db.exec("COMMIT");
  db.close();
}
console.log(
  `seed-team-clock: moved ${String(moved)} times in ${String(files.length)} databases onto the story's day`,
);

// Schema drift (tests/upgrade/run.ts): in a state this code has served, every Durable Object of a
// class that has applied the same migrations must have the same tables, columns and indexes,
// whether the object was made by this code or upgraded from the baseline's. A difference means a
// migration that has shipped was edited (a fresh object runs the new text, an old one never will),
// which docs/selfhost/upgrading.md forbids. Reads Miniflare's SQLite files directly (node:sqlite), with the
// host stopped.
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

interface Obj {
  file: string;
  schema: string[];
}
type Row = Record<string, SQLOutputValue>;

/** A column of a catalog row (sqlite_master, pragma_*), as the type SQLite documents for it. */
function text(r: Row, k: string): string {
  const v = r[k];
  if (typeof v === "string") return v;
  throw new Error(`schema: ${k} is ${typeof v}, not text`);
}
const textOrNull = (r: Row, k: string): string | null =>
  r[k] === null ? null : text(r, k);
function int(r: Row, k: string): number {
  const v = r[k];
  if (typeof v === "number") return v;
  throw new Error(`schema: ${k} is ${typeof v}, not an integer`);
}
/** One object's schema: "table(col type notnull default pk, …)" and "index on table(cols)" lines, sorted. */
function schemaOf(db: DatabaseSync): string[] {
  const out: string[] = [];
  const objects = db
    .prepare(
      "SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\'",
    )
    .all()
    .map((r) => ({
      type: text(r, "type"),
      name: text(r, "name"),
      tbl_name: text(r, "tbl_name"),
    }));
  for (const o of objects) {
    if (o.type === "table") {
      // Column order isn't compared: an ADD COLUMN appends, a CREATE lists in place.
      const cols = db
        .prepare(
          `SELECT name, type, "notnull" AS nn, dflt_value AS d, pk FROM pragma_table_info(?)`,
        )
        .all(o.name)
        .map((r) => ({
          name: text(r, "name"),
          type: text(r, "type"),
          nn: int(r, "nn"),
          d: textOrNull(r, "d"),
          pk: int(r, "pk"),
        }));
      out.push(
        `table ${o.name}(${cols
          .map(
            (c) =>
              `${c.name} ${c.type}${c.nn !== 0 ? " not null" : ""}${c.d !== null ? ` default ${c.d}` : ""}${c.pk !== 0 ? ` pk${c.pk}` : ""}`,
          )
          .sort()
          .join(", ")})`,
      );
    } else if (o.type === "index") {
      const cols = db
        .prepare("SELECT name FROM pragma_index_info(?)")
        .all(o.name)
        .map((c) => textOrNull(c, "name") ?? "<expr>");
      out.push(`index ${o.name} on ${o.tbl_name}(${cols.join(", ")})`);
    } else out.push(`${o.type} ${o.name}`);
  }
  return out.sort();
}

/** The migrations an object has applied, as a sorted key ("" when it has no record). */
function appliedOf(db: DatabaseSync): string {
  try {
    return db
      .prepare(
        "SELECT aspect || '/' || version AS k FROM _migrations ORDER BY k",
      )
      .all()
      .map((r) => (r as { k: string }).k)
      .join(" ");
  } catch {
    return "";
  }
}

/** Differences, as readable lines; [] when every class is consistent. `wrangler` is serve's persist dir. */
export function schemaDrift(wrangler: string): string[] {
  const doDir = join(wrangler, "v3", "do");
  if (!existsSync(doDir)) return [`no Durable Object state under ${doDir}`];
  const diffs: string[] = [];
  for (const cls of readdirSync(doDir)) {
    const groups = new Map<string, Obj[]>(); // applied → [{file, schema}]
    for (const f of readdirSync(join(doDir, cls)).filter((f) =>
      f.endsWith(".sqlite"),
    )) {
      const db = new DatabaseSync(join(doDir, cls, f), { readOnly: true });
      try {
        const applied = appliedOf(db);
        if (applied === "") continue; // never woken by code with migrations: it upgrades when it is
        if (!groups.has(applied)) groups.set(applied, []);
        groups.get(applied)!.push({ file: f, schema: schemaOf(db) });
      } finally {
        db.close();
      }
    }
    for (const objs of groups.values()) {
      const [first, ...rest] = objs;
      if (first === undefined) continue;
      for (const o of rest) {
        const a = new Set(first.schema),
          b = new Set(o.schema);
        const only = (x: Set<string>, y: Set<string>) =>
          [...x].filter((l) => !y.has(l));
        const missing = only(a, b),
          extra = only(b, a);
        if (missing.length > 0 || extra.length > 0)
          diffs.push(
            `${cls}: ${o.file} differs from ${first.file}: ${[...missing.map((l) => `only in the first: ${l}`), ...extra.map((l) => `only in the second: ${l}`)].join("; ")}`,
          );
      }
    }
  }
  return diffs;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const wrangler = process.argv[2] ?? "";
  if (wrangler === "") {
    console.error("usage: node tests/upgrade/schema.ts <wrangler state dir>");
    process.exit(2);
  }
  const d = schemaDrift(wrangler);
  console.log(d.length > 0 ? d.join("\n") : "no drift");
}

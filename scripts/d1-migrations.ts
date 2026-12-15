// A D1 database's migrations applied as `wrangler d1 migrations apply` applies them: each .sql file
// of the folder, in name order, once, recorded by name in d1_migrations (the directory's schema guard
// counts those rows). serve:system runs it on each D1 a system Worker owns before "ready", since a
// local D1 starts empty.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The part of a D1 binding this uses: Miniflare's getD1Database gives one. */
interface D1Like {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown>;
}
interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  all(): Promise<{ results: unknown[] }>;
}

/**
 * A file's statements, split where wrangler splits them: at a `;` outside quotes and comments,
 * and inside a trigger only after its body's END (a CASE ... END within it nests).
 */
export function statements(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  let depth = 0;
  let i = 0;
  const flush = (): void => {
    const s = current.trim();
    if (s !== "") out.push(s);
    current = "";
    depth = 0;
  };
  while (i < sql.length) {
    const c = sql.charAt(i);
    if (c === "-" && sql.charAt(i + 1) === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (c === "/" && sql.charAt(i + 1) === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql.charAt(j) === c) {
          if (sql.charAt(j + 1) === c) j += 2;
          else break;
        } else j += 1;
      }
      current += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))?.[0] ?? c;
      const upper = word.toUpperCase();
      if (/^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(current)) {
        if (upper === "BEGIN" || upper === "CASE") depth += 1;
        else if (upper === "END") depth -= 1;
      }
      current += word;
      i += word.length;
      continue;
    }
    if (c === ";" && depth <= 0) {
      flush();
      i += 1;
      continue;
    }
    current += c;
    i += 1;
  }
  flush();
  return out;
}

/** Apply the folder's migrations that `db` doesn't have yet. The names applied. */
export async function applyD1Migrations(
  db: D1Like,
  dir: string,
): Promise<string[]> {
  await db.batch([
    db.prepare(
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    ),
  ]);
  const done = new Set(
    (await db.prepare("SELECT name FROM d1_migrations").all()).results.map(
      (r) =>
        typeof r === "object" && r !== null
          ? String(Reflect.get(r, "name"))
          : "",
    ),
  );
  const applied: string[] = [];
  for (const name of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    if (done.has(name)) continue;
    await db.batch([
      ...statements(readFileSync(join(dir, name), "utf8")).map((s) =>
        db.prepare(s),
      ),
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
    ]);
    applied.push(name);
  }
  return applied;
}

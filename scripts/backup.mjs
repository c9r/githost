#!/usr/bin/env node
// `pnpm backup`: export, restore and back up githost repositories (docs/BACKUP.md).
//
//   GITHOST_URL=https://git.example.com GITHOST_TOKEN=<admin token> pnpm backup <command> …
//
//   export  <owner/name> <dir>      one repository into <dir> (made, or emptied first)
//   restore <dir> <owner/name>      an export into a new, empty repository (made if missing)
//   backup  <dir>                   every repository the token can administer, one after another,
//                                   each into <dir>/<owner>/<name> (replaced only once complete)
//   verify  <dir>                   check an export's files against its contents.json
//
// Every step is one bounded request (the charter's rule: no request's work grows with the data),
// so a large repository is many small requests, never one large one. Node built-ins only.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const log = (s) => process.stderr.write(`${s}\n`);
const die = (s) => {
  log(`backup: ${s}`);
  process.exit(1);
};

export function client(base, token) {
  base = base.replace(/\/+$/, "");
  async function req(method, path, { body, raw, headers = {}, ok = [200, 201, 204] } = {}) {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
        duplex: raw ? "half" : undefined,
      });
      // Busy (503, 429): wait as told and try again, a few times.
      if ((r.status === 503 || r.status === 429) && attempt < 5 && !raw) {
        await r.arrayBuffer();
        await new Promise((d) => setTimeout(d, 1000 * Number(r.headers.get("retry-after") ?? 2 ** attempt)));
        continue;
      }
      if (!ok.includes(r.status)) {
        const t = await r.text();
        throw new Error(`${method} ${path} → ${r.status} ${t.slice(0, 500)}`);
      }
      return r;
    }
  }
  const json = async (method, path, opts) => {
    const r = await req(method, path, opts);
    return r.status === 204 ? null : r.json();
  };
  return { base, req, json };
}

const repoPath = (full) => `/api/repos/${encodeURIComponent(full)}`;
/** Where an object of the export lies in the directory: its path without the storage key. */
const localPath = (p) => join("objects", ...p.replace("{key}/", "").split("/"));

async function sha256File(file) {
  const h = createHash("sha256");
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}

/** Export one repository into `dir`. Returns its contents (also written to contents.json). */
export async function exportRepo(c, full, dir) {
  const t0 = Date.now();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "tables"), { recursive: true });
  const api = repoPath(full);
  const m = await c.json("POST", `${api}/export`);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
  const contents = { tables: {}, objects: [] };
  try {
    // Packs first: a repack after the snapshot deletes the old packs 15 minutes later.
    for (const p of m.packs) contents.objects.push(await download(c, api, m.id, `packs/${p.key}`, dir));
    for (const t of m.tables) {
      const file = join(dir, "tables", `${t.name}.jsonl`);
      const out = createWriteStream(file);
      out.write(JSON.stringify({ columns: t.columns }) + "\n");
      let after = 0, rows = 0;
      for (;;) {
        const page = await c.json("GET", `${api}/export/${m.id}/tables/${encodeURIComponent(t.name)}?after=${after}`);
        for (const r of page.rows) out.write(JSON.stringify(r) + "\n");
        rows += page.rows.length;
        if (page.next === null) break;
        after = page.next;
      }
      await new Promise((d, f) => out.end((e) => (e ? f(e) : d())));
      if (rows !== t.rows) throw new Error(`table ${t.name}: ${rows} rows read, the snapshot has ${t.rows}`);
      contents.tables[t.name] = { rows, sha256: await sha256File(file) };
    }
    for (let i = 0; i < m.prefixes.length; i++) {
      let cursor = "";
      do {
        const page = await c.json("GET", `${api}/export/${m.id}/objects?prefix=${i}&cursor=${encodeURIComponent(cursor)}`);
        // An object deleted after it was listed (a CI log past its window, an asset someone
        // removed) is recorded as gone, not a failure: the rows of the moment still name it, and
        // a restore's first retention pass removes what is past its window anyway.
        for (const o of page.objects) {
          const got = await download(c, api, m.id, o.path, dir, true);
          if (got) contents.objects.push(got);
          else (contents.gone ??= []).push(o.path);
        }
        cursor = page.cursor ?? "";
      } while (cursor);
    }
  } finally {
    await c.req("DELETE", `${api}/export/${m.id}`, { ok: [204, 404] }).catch(() => {});
  }
  contents.complete = true;
  contents.seconds = (Date.now() - t0) / 1000;
  writeFileSync(join(dir, "contents.json"), JSON.stringify(contents, null, 2) + "\n");
  return contents;
}

async function download(c, api, id, path, dir, mayBeGone = false) {
  const file = join(dir, localPath(path));
  mkdirSync(dirname(file), { recursive: true });
  const r = await c.req("GET", `${api}/export/${id}/object?path=${encodeURIComponent(path)}`, { ok: mayBeGone ? [200, 404] : [200] });
  if (r.status === 404) {
    await r.arrayBuffer();
    return null;
  }
  const h = createHash("sha256");
  let size = 0;
  await pipeline(
    Readable.fromWeb(r.body),
    async function* (src) {
      for await (const chunk of src) {
        h.update(chunk);
        size += chunk.length;
        yield chunk;
      }
    },
    createWriteStream(file),
  );
  return { path, size, sha256: h.digest("hex") };
}

/** Check an export's files against contents.json. Returns problems ([] when whole). */
export async function verifyExport(dir) {
  const problems = [];
  const contents = JSON.parse(readFileSync(join(dir, "contents.json"), "utf8"));
  if (!contents.complete) problems.push("the export did not finish");
  for (const [t, v] of Object.entries(contents.tables)) {
    const f = join(dir, "tables", `${t}.jsonl`);
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if ((await sha256File(f)) !== v.sha256) problems.push(`${f} has changed`);
  }
  for (const o of contents.objects) {
    const f = join(dir, localPath(o.path));
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if (statSync(f).size !== o.size || (await sha256File(f)) !== o.sha256) problems.push(`${f} has changed`);
  }
  return problems;
}

/** Restore the export in `dir` into `full` (made if it doesn't exist; it must be empty). */
export async function restoreRepo(c, dir, full) {
  const problems = await verifyExport(dir);
  if (problems.length) throw new Error(`the export in ${dir} isn't whole:\n  ${problems.join("\n  ")}`);
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const contents = JSON.parse(readFileSync(join(dir, "contents.json"), "utf8"));
  const api = repoPath(full);
  const exists = await c.req("GET", api, { ok: [200, 404] });
  if (exists.status === 404) {
    const [owner, name] = full.includes("/") ? full.split("/") : [null, full];
    await c.json("POST", "/api/repos", { body: { name, ...(owner ? { owner } : {}) } });
  } else await exists.arrayBuffer();
  const { id } = await c.json("POST", `${api}/restore`, { body: { manifest: m } });
  for (const o of contents.objects) await upload(c, api, id, o, join(dir, localPath(o.path)));
  const PAGE = 2 << 20;
  for (const t of m.tables) {
    const lines = readFileSync(join(dir, "tables", `${t.name}.jsonl`), "utf8").split("\n").filter(Boolean);
    const { columns } = JSON.parse(lines.shift());
    for (let i = 0; i < lines.length; ) {
      const rows = [];
      let bytes = 0;
      while (i < lines.length && (rows.length === 0 || bytes + lines[i].length < PAGE)) (bytes += lines[i].length), rows.push(JSON.parse(lines[i++]));
      await c.json("POST", `${api}/restore/${id}/tables/${encodeURIComponent(t.name)}`, { body: { columns, rows } });
    }
  }
  return c.json("POST", `${api}/restore/${id}/commit`);
}

async function upload(c, api, id, o, file) {
  const q = `path=${encodeURIComponent(o.path)}`;
  const size = statSync(file).size;
  const PART = 64 << 20;
  if (size <= PART) {
    await c.req("PUT", `${api}/restore/${id}/object?${q}`, { raw: readFileSync(file), headers: { "content-type": "application/octet-stream" } });
    return;
  }
  const { upload: u, partSize } = await c.json("POST", `${api}/restore/${id}/uploads?${q}`);
  const fh = await open(file);
  const parts = [];
  try {
    for (let n = 1, off = 0; off < size; n++, off += partSize) {
      const buf = Buffer.alloc(Math.min(partSize, size - off));
      await fh.read(buf, 0, buf.length, off);
      parts.push(await c.json("PUT", `${api}/restore/${id}/uploads/${u}/parts/${n}?${q}`, { raw: buf }));
    }
  } finally {
    await fh.close();
  }
  await c.json("POST", `${api}/restore/${id}/uploads/${u}/complete?${q}`, { body: { parts } });
}

/** Back up every repository the token can see, one at a time. Returns {done, failed}. */
export async function backupAll(c, dir) {
  const done = [], failed = [];
  // GET /api/repos: every repository, for an administrator; a full page links the next (Link: rel="next").
  for (let path = "/api/repos?limit=500"; path; ) {
    const r = await c.req("GET", path);
    const repos = await r.json();
    for (const repo of repos) {
      const name = repo.full_name ?? repo.name;
      const target = join(dir, ...name.split("/"));
      const tmp = `${target}.partial`;
      try {
        const t = await exportRepo(c, name, tmp);
        rmSync(target, { recursive: true, force: true });
        renameSync(tmp, target);
        done.push(name);
        log(`${name}: ${Object.values(t.tables).reduce((a, x) => a + x.rows, 0)} rows, ${t.objects.length} objects, ${t.seconds.toFixed(1)}s`);
      } catch (e) {
        failed.push({ repo: name, error: e.message });
        log(`${name}: FAILED ${e.message}`);
      }
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
    path = next ? new URL(next, c.base).pathname + new URL(next, c.base).search : null;
  }
  writeFileSync(join(dir, "backup.json"), JSON.stringify({ at: new Date().toISOString(), base: c.base, done, failed }, null, 2) + "\n");
  return { done, failed };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, a, b] = process.argv.slice(2);
  const need = () => {
    const base = process.env.GITHOST_URL, token = process.env.GITHOST_TOKEN;
    if (!base || !token) die("set GITHOST_URL and GITHOST_TOKEN (a repository admin's or the instance admin's token)");
    return client(base, token);
  };
  try {
    if (cmd === "export" && a && b) log(`exported ${a}: ${JSON.stringify(await exportRepo(need(), a, resolve(b)), (k, v) => (k === "objects" ? v.length : v))}`);
    else if (cmd === "restore" && a && b) log(`restored ${b}: ${JSON.stringify(await restoreRepo(need(), resolve(a), b))}`);
    else if (cmd === "backup" && a) {
      mkdirSync(resolve(a), { recursive: true });
      const r = await backupAll(need(), resolve(a));
      log(`backed up ${r.done.length} repositories${r.failed.length ? `; ${r.failed.length} FAILED (backup.json)` : ""}`);
      if (r.failed.length) process.exit(1);
    } else if (cmd === "verify" && a) {
      const p = await verifyExport(resolve(a));
      log(p.length ? p.join("\n") : "whole");
      if (p.length) process.exit(1);
    } else die("usage: backup export <owner/name> <dir> | restore <dir> <owner/name> | backup <dir> | verify <dir>");
  } catch (e) {
    die(e.message);
  }
}

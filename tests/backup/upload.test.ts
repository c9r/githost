// `node --test tests/backup/upload.test.ts`: backup-upload.ts against a bucket that speaks just
// enough of the S3 API (HEAD, GET and PUT of an object, a PUT's sha256 checked and kept as R2 does),
// in memory, locked as githost-backups is. The layout and index.json are
// what a deploy's backup check reads (projects/selfhost/notebooks/restore-plan.md in the program
// repository), so they're pinned here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { Readable } from "node:stream";
import {
  download,
  PART_BYTES,
  readBack,
  s3Target,
  targetFromEnv,
  upload,
  weekOf,
  type IndexEntry,
} from "../../scripts/backup-upload.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

const sha256 = (b: string | Buffer): string =>
  createHash("sha256").update(b).digest("hex");

/** A pack's key in a week: its name and its content's sha256 (backupFolder's packs hold `bytes of <name>`). */
const packKey = (
  host: string,
  week: string,
  repo: string,
  pack: string,
  bytes: string | Buffer = `bytes of ${pack}`,
): string => `${host}/packs/${week}/${repo}/${pack}.${sha256(bytes)}`;

/** A bucket in memory, and every request it was sent (method and key, in order). */
async function bucket(): Promise<{
  endpoint: string;
  objects: Map<string, Buffer>;
  checksums: Map<string, string>;
  seen: string[];
  close: () => Promise<void>;
}> {
  const objects = new Map<string, Buffer>();
  const checksums = new Map<string, string>();
  const seen: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      // /<bucket>/<key>: the key as it was sent, decoded.
      const key = decodeURIComponent(
        new URL(req.url ?? "", "http://x").pathname
          .split("/")
          .slice(2)
          .join("/"),
      );
      seen.push(`${req.method} ${key}`);
      if (
        !/^AWS4-HMAC-SHA256 Credential=id\//.test(
          req.headers.authorization ?? "",
        )
      ) {
        res.writeHead(403).end("unsigned");
        return;
      }
      const held = objects.get(key);
      // As githost-backups' bucket locks: what's under backups/ and packs/ can't be overwritten.
      if (
        req.method === "PUT" &&
        held !== undefined &&
        /\/(backups|packs)\//.test(key)
      ) {
        res.writeHead(409).end("<Code>ObjectLockedByBucketPolicy</Code>");
        return;
      }
      if (req.method === "PUT") {
        const body = Buffer.concat(parts);
        const stated = req.headers["x-amz-checksum-sha256"];
        const sum = createHash("sha256").update(body).digest("base64");
        if (typeof stated === "string" && stated !== sum) {
          res.writeHead(400).end("<Code>BadDigest</Code>");
          return;
        }
        objects.set(key, body);
        if (typeof stated === "string") checksums.set(key, stated);
        res.writeHead(200).end();
      } else if (held === undefined) res.writeHead(404).end("<NoSuchKey/>");
      else if (req.method === "HEAD") {
        const sum = checksums.get(key);
        res
          .writeHead(200, {
            "content-length": String(held.length),
            ...(sum !== undefined &&
            req.headers["x-amz-checksum-mode"] === "ENABLED"
              ? { "x-amz-checksum-sha256": sum }
              : {}),
          })
          .end();
      } else res.writeHead(200).end(held);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    objects,
    checksums,
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** A backup folder as backupAll leaves one: two repositories, one pack each, and backup.json. */
function backupFolder(
  root: string,
  at: string,
  packs: Record<string, string>,
): string {
  const dir = join(root, at.replace(/:/g, ""));
  for (const [repo, pack] of Object.entries(packs)) {
    mkdirSync(join(dir, repo, "objects", "packs"), { recursive: true });
    mkdirSync(join(dir, repo, "tables"), { recursive: true });
    writeFileSync(
      join(dir, repo, "objects", "packs", pack),
      `bytes of ${pack}`,
    );
    writeFileSync(
      join(dir, repo, "tables", "issues.jsonl"),
      `{"at":"${at}"}\n`,
    );
    writeFileSync(join(dir, repo, "contents.json"), "{}\n");
  }
  writeFileSync(
    join(dir, "backup.json"),
    JSON.stringify({ at, done: Object.keys(packs), failed: [] }),
  );
  writeFileSync(join(dir, "accounts.jsonl"), "{}\n");
  return dir;
}

const whole = async (): Promise<string[]> => [];

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

void test("a backup goes up with packs once and its index entry last, and comes back whole", async () => {
  const root = mkdtempSync(join(tmpdir(), "backup-upload-"));
  const b = await bucket();
  try {
    const target = s3Target({
      endpoint: b.endpoint,
      bucket: "backups",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    const first = backupFolder(root, "2026-12-16T10:00:00.000Z", {
      "acme/web": "1-a.pack",
      "acme/api": "1-b.pack",
    });
    const u1 = await upload(first, "git.example.com", SHA, target, whole);
    assert.equal(u1.packsSent, 2);
    assert.equal(u1.entry.dir, "backups/20261216T100000Z-0123456789ab");
    // The index is the last thing written: an entry means the rest is there.
    assert.equal(b.seen.at(-1), "PUT git.example.com/index.json");
    assert.ok(
      b.objects.has(
        packKey("git.example.com", "2026-12-14", "acme/web", "1-a.pack"),
      ),
    );
    assert.ok(
      b.objects.has(
        "git.example.com/backups/20261216T100000Z-0123456789ab/acme/web/tables/issues.jsonl",
      ),
    );

    // A day later: one new pack, the old ones not sent again.
    const second = backupFolder(root, "2026-12-17T10:00:00.000Z", {
      "acme/web": "1-a.pack",
      "acme/api": "2-c.pack",
    });
    const u2 = await upload(second, "git.example.com", SHA, target, whole);
    assert.deepEqual([u2.packsSent, u2.packsHeld], [1, 1]);
    // Its log's measure: a HEAD for every file, and a write for each one sent.
    assert.equal(u2.took.calls, u2.packsHeld + 2 * (u2.packsSent + u2.others));
    assert.equal(u2.took.width, 16);
    assert.ok(u2.took.peakRssMiB > 0);
    // Uploading the same backup again replaces its entry rather than adding one.
    await upload(second, "git.example.com", SHA, target, whole);
    const index = JSON.parse(
      b.objects.get("git.example.com/index.json")!.toString(),
    ) as { backups: IndexEntry[] };
    assert.deepEqual(
      index.backups.map((e) => [
        e.at,
        e.sha,
        e.verified,
        e.repositories,
        e.failed,
      ]),
      [
        ["2026-12-17T10:00:00.000Z", SHA, true, 2, 0],
        ["2026-12-16T10:00:00.000Z", SHA, true, 2, 0],
      ],
    );

    // The newest comes back as it went up, ready for restore-all.
    const back = join(root, "back");
    const d = await download("git.example.com", back, target, whole);
    assert.equal(d.entry.at, "2026-12-17T10:00:00.000Z");
    assert.deepEqual(d.repositories.sort(), ["acme/api", "acme/web"]);
    assert.deepEqual(tree(back), tree(second));
    // Again into the same folder: nothing is fetched twice.
    const again = await download("git.example.com", back, target, whole);
    assert.equal(again.fetched, 0);
    // An older one by name.
    const older = await download(
      "git.example.com",
      join(root, "older"),
      target,
      whole,
      "backups/20261216T100000Z-0123456789ab",
    );
    assert.deepEqual(tree(join(root, "older")), tree(first));
    assert.equal(older.entry.at, "2026-12-16T10:00:00.000Z");
  } finally {
    await b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a backup that doesn't verify sends nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "backup-upload-"));
  const b = await bucket();
  try {
    const target = s3Target({
      endpoint: b.endpoint,
      bucket: "backups",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    const dir = backupFolder(root, "2026-12-16T10:00:00.000Z", {
      "acme/web": "1-a.pack",
    });
    await assert.rejects(
      upload(dir, "git.example.com", SHA, target, async () => [
        "tables/issues.jsonl has changed",
      ]),
      /1 repositories or Projects don't verify, so nothing was uploaded/,
    );
    assert.equal(b.seen.length, 0);
    await assert.rejects(
      upload(dir, "git.example.com", "0123abc", target, whole),
      /12 to 40 hex/,
    );
  } finally {
    await b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a download says so when there's nothing to restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "backup-upload-"));
  const b = await bucket();
  try {
    const target = s3Target({
      endpoint: b.endpoint,
      bucket: "backups",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    await assert.rejects(
      download("git.example.com", join(root, "x"), target, whole),
      /git\.example\.com has no backups in this bucket/,
    );
    b.objects.set(
      "git.example.com/index.json",
      Buffer.from(
        JSON.stringify({
          backups: [
            {
              at: "x",
              sha: SHA,
              dir: "backups/a",
              verified: false,
              repositories: 1,
              failed: 0,
            },
          ],
        }),
      ),
    );
    // One with failures is still chosen (download's doc): only an unverified one is passed over.
    await assert.rejects(
      download("git.example.com", join(root, "x"), target, whole),
      /git\.example\.com has no verified backup$/,
    );
  } finally {
    await b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

void test("packs go in the week of the backup, so a new week sends them all again", async () => {
  assert.equal(weekOf("2026-12-14T00:00:00.000Z"), "2026-12-14"); // a Monday
  assert.equal(weekOf("2026-12-20T23:59:59.000Z"), "2026-12-14"); // its Sunday
  assert.equal(weekOf("2026-12-21T00:00:00.000Z"), "2026-12-21");
  assert.equal(weekOf("2027-01-01T12:00:00.000Z"), "2026-12-28"); // across a year
  const root = mkdtempSync(join(tmpdir(), "backup-upload-"));
  const b = await bucket();
  try {
    const target = s3Target({
      endpoint: b.endpoint,
      bucket: "backups",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    const sunday = backupFolder(root, "2026-12-20T10:00:00.000Z", {
      "acme/web": "1-a.pack",
    });
    const monday = backupFolder(root, "2026-12-21T10:00:00.000Z", {
      "acme/web": "1-a.pack",
    });
    assert.equal((await upload(sunday, "h", SHA, target, whole)).packsSent, 1);
    const u = await upload(monday, "h", SHA, target, whole);
    assert.deepEqual([u.packsSent, u.packsHeld], [1, 0]);
    assert.ok(
      b.objects.has(packKey("h", "2026-12-14", "acme/web", "1-a.pack")),
    );
    assert.ok(
      b.objects.has(packKey("h", "2026-12-21", "acme/web", "1-a.pack")),
    );
    // Each backup reads back its own week's copy.
    await download("h", join(root, "back"), target, whole);
    assert.deepEqual(tree(join(root, "back")), tree(monday));
  } finally {
    await b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a backup's version is its 12-hex tag, given or as backup.json recorded it", async () => {
  const root = mkdtempSync(join(tmpdir(), "backup-upload-"));
  const b = await bucket();
  try {
    const target = s3Target({
      endpoint: b.endpoint,
      bucket: "backups",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    const dir = backupFolder(root, "2026-12-16T10:00:00.000Z", {
      "acme/web": "1-a.pack",
    });
    // No version recorded and none given: nothing goes up.
    await assert.rejects(
      upload(dir, "h", null, target, whole),
      /backup\.json has no version/,
    );
    assert.equal(b.seen.length, 0);
    // The tag a deploy's Workers carry (codeVersionOf), recorded by the backup.
    const json = join(dir, "backup.json");
    writeFileSync(
      json,
      JSON.stringify({
        ...JSON.parse(readFileSync(json, "utf8")),
        version: "0123456789ab",
      }),
    );
    const u = await upload(dir, "h", null, target, whole);
    assert.equal(u.entry.sha, "0123456789ab");
    assert.equal(u.entry.dir, "backups/20261216T100000Z-0123456789ab");
  } finally {
    await b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

void test("through BackupEgress's binding: the Container's upload and download, a large pack in parts, no credential", async () => {
  const { backupEgress, PART_BYTES: EGRESS_PART } =
    await import("../../apps/engine/src/backup-egress.ts");
  const { memoryBucket } =
    await import("../../apps/engine/test/backup-bucket.ts");
  // The script cuts parts at exactly what the egress takes.
  assert.equal(PART_BYTES, EGRESS_PART);
  const store = memoryBucket();
  let heard = 0;
  // githost.internal as the Container sees it: each request handed to the egress as the Worker gets it.
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === "string") headers.set(k, v);
    const init: RequestInit & { duplex?: "half" } = {
      method: req.method ?? "GET",
      headers,
    };
    if (hasBody) {
      init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
      init.duplex = "half";
    }
    void backupEgress(
      new Request(`http://githost.internal${req.url ?? ""}`, init),
      {
        run: true,
        api: {
          ApiService: {
            fetch: () =>
              Promise.reject(new Error("the bucket never calls githost")),
          },
          origin: "https://githost.example",
          seal: () => Promise.reject(new Error("the bucket needs no seal")),
        },
        host: "githost.example",
        bucket: store,
        heard: () => {
          heard++;
          return Promise.resolve();
        },
        report: () => Promise.reject(new Error("an upload sends no report")),
      },
    ).then(async (answer) => {
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const root = mkdtempSync(join(tmpdir(), "backup-binding-"));
  try {
    const at = "2026-12-16T23:00:00.000Z";
    const dir = backupFolder(root, at, {
      "o/a": "pack-a.pack",
      "o/b": "pack-b.pack",
    });
    // One pack past a part: two whole parts and a short last one.
    const big = join(dir, "o", "b", "objects", "packs", "pack-b.pack");
    const bytes = Buffer.alloc(2 * PART_BYTES + 7, 1);
    bytes[PART_BYTES] = 2;
    writeFileSync(big, bytes);
    const target = targetFromEnv((n) =>
      n === "BACKUP_BUCKET_URL" ? `http://127.0.0.1:${port}/bucket` : undefined,
    );
    assert.ok(!Array.isArray(target));
    // The first three bodies to arrive are changed on the way, as a hop changed them on 2026-12-17:
    // none is stored, each is sent again, and the copy comes back whole.
    store.changeNext(3);
    const up = await upload(dir, "githost.example", SHA, target, whole);
    assert.equal(up.packsSent, 2);
    const key = packKey(
      "githost.example",
      weekOf(at),
      "o/b",
      "pack-b.pack",
      bytes,
    );
    assert.deepEqual(
      store.seen.filter((s) => s.includes(key)),
      [
        `head ${key}`,
        `begin ${key}`,
        `part ${key} 1`,
        `part ${key} 2`,
        `part ${key} 3`,
        `complete ${key}`,
        // Read back whole, R2 keeping no sha256 of a write in parts, then marked as proved.
        `head ${key}`,
        `get ${key}.sha256`,
        `digest ${key}`,
        `put ${key}.sha256`,
      ],
    );
    // The next run finds it by its marker, and reads none of it.
    const before = store.seen.length;
    const next = backupFolder(root, "2026-12-17T23:00:00.000Z", {
      "o/a": "pack-a.pack",
      "o/b": "pack-b.pack",
    });
    writeFileSync(
      join(next, "o", "b", "objects", "packs", "pack-b.pack"),
      bytes,
    );
    const up2 = await upload(next, "githost.example", SHA, target, whole);
    assert.equal(up2.packsHeld, 2);
    assert.ok(!store.seen.slice(before).some((x) => x.startsWith("digest ")));
    assert.equal(store.objects.get(key)?.equals(bytes), true);
    // index.json last, and every write kept the Container's run alive.
    assert.equal(store.seen.at(-1), "put githost.example/index.json");
    assert.ok(heard >= 6);
    const back = join(root, "back");
    const down = await download("githost.example", back, target, whole);
    assert.equal(down.entry.sha, SHA);
    assert.ok(
      readFileSync(
        join(back, "o", "b", "objects", "packs", "pack-b.pack"),
      ).equals(bytes),
    );
    // And read back as it went: PART_BYTES ranges, never the whole pack in one answer.
    assert.deepEqual(
      store.seen.filter((s) => s.startsWith(`get ${key} `)),
      [
        `get ${key} 0+${String(PART_BYTES)}`,
        `get ${key} ${String(PART_BYTES)}+${String(PART_BYTES)}`,
        `get ${key} ${String(2 * PART_BYTES)}+7`,
      ],
    );
    // An S3 bucket's settings beside it change nothing: the binding is the scheduled backup's way.
    assert.ok(
      !Array.isArray(
        targetFromEnv((n) =>
          n === "BACKUP_BUCKET_URL" ? "http://x/bucket" : "set",
        ),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

void test("a stored copy that isn't its pack is never taken as there: the pack goes under its next key, and a download gets it whole", async () => {
  const root = mkdtempSync(join(tmpdir(), "backup-upload-"));
  const b = await bucket();
  try {
    const target = s3Target({
      endpoint: b.endpoint,
      bucket: "backups",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    const at = "2026-12-16T10:00:00.000Z";
    const dir = backupFolder(root, at, { "acme/web": "1-a.pack" });
    // A copy stored damaged under the pack's own key, at its size, with no checksum kept (as the
    // 07:27 run's S3 write of 2026-12-17 was): locked, so it can't be replaced.
    const key = packKey("h", "2026-12-14", "acme/web", "1-a.pack");
    const right = Buffer.from("bytes of 1-a.pack");
    b.objects.set(
      key,
      Buffer.concat([right.subarray(4), right.subarray(0, 4)]),
    );
    const u = await upload(dir, "h", SHA, target, whole);
    assert.deepEqual(u.damaged, [key]);
    assert.deepEqual([u.packsSent, u.packsHeld], [1, 0]);
    assert.equal(b.objects.get(`${key}.2`)?.equals(right), true);
    // The next backup finds it there, under the key files.json named.
    const next = backupFolder(root, "2026-12-17T10:00:00.000Z", {
      "acme/web": "1-a.pack",
    });
    const u2 = await upload(next, "h", SHA, target, whole);
    assert.deepEqual(
      [u2.packsSent, u2.packsHeld, u2.damaged.length],
      [0, 1, 1],
    );
    const back = join(root, "back");
    await download("h", back, target, whole);
    assert.deepEqual(tree(back), tree(next));
    // Every file is listed with its sha256.
    const list = JSON.parse(
      b.objects
        .get("h/backups/20261217T100000Z-0123456789ab/files.json")!
        .toString(),
    ) as { files: { path: string; key: string; sha256: string }[] };
    assert.ok(list.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
    assert.equal(
      list.files.find((f) => f.path.endsWith("1-a.pack"))?.key,
      `${key}.2`,
    );
    // A file already in the folder at its size but not its bytes is fetched again, not kept.
    const pack = join(back, "acme", "web", "objects", "packs", "1-a.pack");
    writeFileSync(pack, Buffer.from("BYTES OF 1-A.PACK"));
    const again = await download("h", back, target, whole);
    assert.equal(again.fetched, 1);
    assert.ok(readFileSync(pack).equals(right));
  } finally {
    await b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a stored copy that differs from what was sent is a failed upload, and a download that keeps arriving changed fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "backup-upload-"));
  const b = await bucket();
  try {
    const target = s3Target({
      endpoint: b.endpoint,
      bucket: "backups",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    const dir = backupFolder(root, "2026-12-16T10:00:00.000Z", {
      "acme/web": "1-a.pack",
    });
    // A file of this backup's own folder stored before, and not this file: locked there, so the
    // upload fails rather than name it.
    const key =
      "h/backups/20261216T100000Z-0123456789ab/acme/web/contents.json";
    b.objects.set(key, Buffer.from("{]\n"));
    await assert.rejects(
      upload(dir, "h", SHA, target, whole),
      /contents\.json: a stored copy that isn't this file/,
    );
    b.objects.delete(key);
    await upload(dir, "h", SHA, target, whole);
    // A pack whose stored bytes change after: every fetch of it is checked, and it fails whole.
    const pk = packKey("h", "2026-12-14", "acme/web", "1-a.pack");
    b.objects.set(pk, Buffer.from("BYTES OF 1-A.PACK"));
    await assert.rejects(
      download("h", join(root, "back"), target, whole),
      /arrived as sha256 [0-9a-f]{64} three times/,
    );
  } finally {
    await b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a backup reads back from its bucket, a few repositories at a time each in a folder of its own, and a damaged object is named", async () => {
  const root = mkdtempSync(join(tmpdir(), "backup-readback-"));
  const b = await bucket();
  try {
    const target = s3Target({
      endpoint: b.endpoint,
      bucket: "backups",
      accessKeyId: "id",
      secretAccessKey: "secret",
    });
    const folder = backupFolder(root, "2026-12-17T02:17:00.000Z", {
      "acme/web": "1-a.pack",
      "acme/api": "1-b.pack",
    });
    const u = await upload(folder, "git.example.com", SHA, target, whole);
    // verify as backup.ts's does it, against what went up: the repository's files, byte for byte.
    const scratch = join(root, "scratch");
    const seen: string[] = [];
    const same = async (dir: string): Promise<string[]> => {
      const [own = "", owner = "", name = ""] = relative(scratch, dir)
        .split("\\")
        .join("/")
        .split("/");
      const repo = owner + "/" + name;
      seen.push(repo);
      // Each repository in a folder of its own: nothing of another is in it.
      assert.deepEqual(readdirSync(join(scratch, own)), [owner]);
      assert.deepEqual(readdirSync(join(scratch, own, owner)), [name]);
      return JSON.stringify(tree(dir)) ===
        JSON.stringify(tree(join(folder, repo)))
        ? []
        : ["differs from what went up"];
    };
    const r = await readBack(
      "git.example.com",
      u.entry.dir,
      target,
      same,
      scratch,
    );
    assert.deepEqual(
      [r.repositories, r.verified, Object.keys(r.problems)],
      [2, 2, []],
    );
    assert.equal(r.files, 8);
    // Every byte of every file, though they're fetched several at once.
    const listed = JSON.parse(
      b.objects
        .get(`git.example.com/${u.entry.dir}/files.json`)!
        .toString("utf8"),
    ) as { files: { size: number }[] };
    assert.equal(
      r.bytes,
      listed.files.reduce((n, f) => n + f.size, 0),
    );
    assert.deepEqual(seen.sort(), ["acme/api", "acme/web"]);
    assert.deepEqual(readdirSync(root).includes("scratch"), false);

    // A pack damaged in the bucket, at its size: verify catches it, and names that repository only.
    const key = packKey(
      "git.example.com",
      "2026-12-14",
      "acme/web",
      "1-a.pack",
    );
    b.objects.set(key, Buffer.from("X".repeat(b.objects.get(key)!.length)));
    const bad = await readBack(
      "git.example.com",
      u.entry.dir,
      target,
      same,
      scratch,
    );
    assert.deepEqual(
      [bad.verified, Object.keys(bad.problems)],
      [1, ["acme/web"]],
    );
    // Caught by its listed sha256 before verify is asked: the copy, not the export, is wrong.
    assert.match(
      bad.problems["acme/web"]![0]!,
      /arrived as sha256 [0-9a-f]{64} three times/,
    );
    // One cut short: its download says so.
    b.objects.set(key, Buffer.from("short"));
    const cut = await readBack(
      "git.example.com",
      u.entry.dir,
      target,
      same,
      scratch,
    );
    assert.match(cut.problems["acme/web"]![0]!, /5 bytes, expected/);
  } finally {
    await b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

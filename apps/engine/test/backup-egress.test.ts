// BackupEgress (backup-egress.ts) and the backup's start (backup-domain.ts backupStart): what the backup
// Container's calls to githost.internal become (githost's API under a seal, or the bucket's binding), and
// what it's started with, or why it isn't.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import type { BackupReportBody } from "@githost/lib/backup-run";
import {
  CONTENT_DIGEST,
  contentDigest,
  sha256OfDigest,
} from "@githost/lib/content-digest";
import { PART_BYTES, backupEgress, bucketCall } from "../src/backup-egress.ts";
import { memoryBucket } from "./backup-bucket.ts";
import { backupStart, notDue } from "../src/backup-start.ts";

const sha256 = (b: string | Uint8Array): string =>
  createHash("sha256").update(b).digest("hex");

const GATEWAY = "https://githost.example";

function harness(run = true) {
  const sent: Request[] = [];
  const reports: BackupReportBody[] = [];
  let heard = 0;
  let status = 200;
  const bucket = memoryBucket();
  return {
    sent,
    reports,
    bucket,
    heard: () => heard,
    answer: (s: number) => {
      status = s;
    },
    to: {
      run,
      // api through the engine's binding: what it was sent, and the answer it gives.
      api: {
        ApiService: {
          fetch: (r: Request) => {
            sent.push(r);
            return Promise.resolve(new Response("answer", { status }));
          },
        },
        origin: GATEWAY,
        seal: () => Promise.resolve("sealed"),
      },
      host: new URL(GATEWAY).host,
      bucket,
      heard: () => {
        heard++;
        return Promise.resolve();
      },
      report: (body: BackupReportBody) => {
        reports.push(body);
        return Promise.resolve();
      },
    },
  };
}

void describe("backupEgress", () => {
  void it("sends a call to /api/ on to api through its binding under the seal, in place of the Container's credential", async () => {
    const h = harness();
    const res = await backupEgress(
      new Request("http://githost.internal/api/admin/repos?limit=500", {
        headers: {
          authorization: "Bearer stolen",
          cookie: "c",
          accept: "application/json",
        },
      }),
      h.to,
    );
    assert.equal(res.status, 200);
    assert.equal(h.sent.length, 1);
    const r = h.sent[0];
    assert.ok(r !== undefined);
    assert.equal(r.url, `${GATEWAY}/api/admin/repos?limit=500`);
    assert.equal(r.headers.get("authorization"), "Bearer sealed");
    assert.equal(r.headers.get("cookie"), null);
    assert.equal(r.headers.get("accept"), "application/json");
    // Unencoded: no hop transcodes it, and it keeps its length (backup-egress.ts).
    assert.equal(r.redirect, "manual");
    assert.equal(h.heard(), 1);
  });

  void it("states the digest of a digested answer as it reached the egress, and leaves others streaming", async () => {
    const digest = async (text: string) =>
      "sha-256=:" +
      Buffer.from(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
      ).toString("base64") +
      ":";
    const page = '{"manifest":{"tables":[]}}';
    const h = harness();
    const answers = [
      new Response(page, {
        status: 201,
        headers: {
          "content-type": "application/json",
          // As if api had digested other bytes: the egress says what it got, not what api claimed.
          "content-digest": await digest("{}"),
        },
      }),
      new Response("pack bytes", {
        headers: { "content-type": "application/octet-stream" },
      }),
    ];
    h.to.api.ApiService.fetch = (r: Request) => {
      h.sent.push(r);
      const next = answers.shift();
      assert.ok(next !== undefined);
      return Promise.resolve(next);
    };
    const start = await backupEgress(
      new Request("http://githost.internal/api/repos/o%2Fr/export", {
        method: "POST",
        body: "{}",
      }),
      h.to,
    );
    assert.equal(start.status, 201);
    assert.equal(start.headers.get("content-digest"), await digest("{}"));
    assert.equal(start.headers.get("x-egress-digest"), await digest(page));
    assert.equal(await start.text(), page);
    const object = await backupEgress(
      new Request(
        "http://githost.internal/api/repos/o%2Fr/export/1/object?path=p",
      ),
      h.to,
    );
    assert.equal(object.headers.get("x-egress-digest"), null);
    assert.equal(await object.text(), "pack bytes");
  });

  void it("passes an export's start and deletion, with its body", async () => {
    const h = harness();
    await backupEgress(
      new Request("http://githost.internal/api/repos/o%2Fr/export", {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      }),
      h.to,
    );
    await backupEgress(
      new Request("http://githost.internal/api/repos/o%2Fr/export/1", {
        method: "DELETE",
      }),
      h.to,
    );
    assert.deepEqual(
      h.sent.map((r) => r.method),
      ["POST", "DELETE"],
    );
    assert.equal(await h.sent[0]?.text(), "{}");
  });

  void it("doesn't say it was heard when githost refused the call", async () => {
    const h = harness();
    h.answer(403);
    const res = await backupEgress(
      new Request("http://githost.internal/api/admin/signin"),
      h.to,
    );
    assert.equal(res.status, 403);
    assert.equal(h.heard(), 0);
  });

  void it("refuses what isn't a backup's: off /api/, another method, another host, or no backup's Container", async () => {
    const refused = async (req: Request, run = true) => {
      const h = harness(run);
      const res = await backupEgress(req, h.to);
      assert.equal(res.status, 403, req.url);
      assert.equal(h.sent.length, 0);
    };
    await refused(new Request("http://githost.internal/o/r.git/info/refs"));
    await refused(
      new Request("http://githost.internal/api/../o/r/git-upload-pack"),
    );
    await refused(
      new Request("http://githost.internal/api/repos/o%2Fr", {
        method: "PATCH",
        body: "{}",
      }),
    );
    await refused(
      new Request("http://githost.internal/api/repos/o%2Fr", {
        method: "PUT",
        body: "{}",
      }),
    );
    await refused(new Request("http://elsewhere.example/api/admin/repos"));
    await refused(
      new Request("http://githost.internal/api/admin/repos"),
      false,
    );
  });
});

void describe("backupEgress's bucket", () => {
  const B = "http://githost.internal/bucket/";
  const call = (
    h: ReturnType<typeof harness>,
    method: string,
    path: string,
    body?: string | Uint8Array,
  ): Promise<Response> =>
    backupEgress(
      new Request(B + path, {
        method,
        ...(body !== undefined
          ? {
              body,
              headers: {
                "content-length": String(
                  typeof body === "string"
                    ? Buffer.byteLength(body)
                    : body.length,
                ),
                [CONTENT_DIGEST]: contentDigest(sha256(body)),
              },
            }
          : {}),
      }),
      h.to,
    );

  void it("puts, heads and gets an object under the instance's host, never calling githost, and a write or a read is heard", async () => {
    const h = harness();
    const put = await call(h, "PUT", "githost.example/index.json", "{}");
    assert.equal(put.status, 200);
    assert.equal(h.heard(), 1);
    const head = await call(h, "HEAD", "githost.example/index.json");
    // The size in its own header, not content-length, which workerd decides from a null body.
    assert.equal(head.headers.get("x-object-size"), "2");
    // And the sha256 R2 kept of it, with no read of its bytes.
    assert.equal(
      sha256OfDigest(head.headers.get(CONTENT_DIGEST)),
      sha256("{}"),
    );
    assert.ok(!h.bucket.seen.some((s) => s.startsWith("digest ")));
    // A HEAD keeps nothing alive (its three subrequests are its all).
    assert.equal(h.heard(), 1);
    const got = await call(h, "GET", "githost.example/index.json");
    assert.equal(await got.text(), "{}");
    // A read does: the read-back is nothing but reads, for longer than IDLE_MS.
    assert.equal(h.heard(), 2);
    assert.equal(
      (await call(h, "HEAD", "githost.example/none.json")).status,
      404,
    );
    assert.equal(
      (await call(h, "GET", "githost.example/none.json")).status,
      404,
    );
    // A read that found nothing says nothing.
    assert.equal(h.heard(), 2);
    assert.equal(h.sent.length, 0);
    // An encoded key is the key it names.
    await call(h, "PUT", "githost.example/packs/a%20b.pack", "x");
    assert.ok(h.bucket.objects.has("githost.example/packs/a b.pack"));
  });

  void it("stores nothing that doesn't match the sha256 sent with it: a write without one is 400, one that arrived changed 502", async () => {
    const h = harness();
    const key = "githost.example/packs/w/o/r/p.pack";
    const bare = await backupEgress(
      new Request(B + key, {
        method: "PUT",
        body: "abc",
        headers: { "content-length": "3" },
      }),
      h.to,
    );
    assert.equal(bare.status, 400);
    // A hop that changes it on the way: R2 refuses it, and it's sent again.
    h.bucket.changeNext(1);
    const changed = await call(h, "PUT", key, "abc");
    assert.equal(changed.status, 502);
    assert.ok(!h.bucket.objects.has(key));
    assert.equal((await call(h, "PUT", key, "abc")).status, 200);
    // A part that arrived changed is 502, and sent again under its number, which replaces it.
    const begun = await call(h, "POST", key + "2?uploads");
    const { uploadId } = (await begun.json()) as { uploadId: string };
    const part = `${key}2?uploadId=${uploadId}&partNumber=1`;
    h.bucket.changeNext(1);
    assert.equal((await call(h, "PUT", part, "xyz")).status, 502);
    assert.equal((await call(h, "PUT", part, "xyz")).status, 200);
  });

  void it("answers a marker's sha256 as it is, whatever was asked, and reads back an object whose marker isn't 64 hex", async () => {
    const h = harness();
    const key = "githost.example/packs/w/o/r/m.pack";
    const bytes = Buffer.from("the pack");
    // Stored in parts: no checksum kept.
    h.bucket.objects.set(key, bytes);
    // A marker that names something else is answered as it is: the Container sees a mismatch.
    h.bucket.objects.set(key + ".sha256", Buffer.from("ab".repeat(32)));
    const other = await call(h, "HEAD", key);
    assert.equal(
      sha256OfDigest(other.headers.get(CONTENT_DIGEST)),
      "ab".repeat(32),
    );
    assert.equal(other.headers.get("x-object-proved"), "marker");
    // One that doesn't parse vouches for nothing: the object is read back.
    h.bucket.objects.set(key + ".sha256", Buffer.from("not a sum"));
    const read = await call(h, "HEAD", key);
    assert.equal(
      sha256OfDigest(read.headers.get(CONTENT_DIGEST)),
      sha256(bytes),
    );
    assert.equal(read.headers.get("x-object-proved"), "read");
  });

  void it("reads a range of an object: 206 with where it lies, one bucket call, the range at most PART_BYTES", async () => {
    const h = harness();
    await call(h, "PUT", "githost.example/packs/p.pack", "0123456789");
    const ranged = (range: string) =>
      backupEgress(
        new Request(B + "githost.example/packs/p.pack", {
          headers: { range },
        }),
        h.to,
      );
    const mid = await ranged("bytes=2-5");
    assert.equal(mid.status, 206);
    assert.equal(mid.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(mid.headers.get("content-length"), "4");
    assert.equal(mid.headers.get("x-object-size"), "10");
    assert.equal(await mid.text(), "2345");
    assert.ok(h.bucket.seen.includes("get githost.example/packs/p.pack 2+4"));
    // Past the end: what there is, as R2 gives it; wholly past it, none, and 416.
    const tail = await ranged("bytes=8-20");
    assert.equal(tail.headers.get("content-range"), "bytes 8-9/10");
    assert.equal(await tail.text(), "89");
    const past = await ranged("bytes=10-12");
    assert.equal(past.status, 416);
    assert.equal(past.headers.get("content-range"), "bytes */10");
    // Anything but one closed range of at most PART_BYTES is refused before the bucket is asked.
    const before = h.bucket.seen.length;
    for (const range of [
      "bytes=2-",
      "bytes=-3",
      "bytes=5-2",
      "bytes=0-1,3-4",
      "items=0-1",
      "bytes= 0-1",
      "bytes=0x0-1",
      `bytes=0-${String(PART_BYTES)}`,
      "bytes=0-9999999999999999",
    ])
      assert.equal((await ranged(range)).status, 416, range);
    assert.equal(h.bucket.seen.length, before);
    // A whole read says its size too.
    const whole = await call(h, "GET", "githost.example/packs/p.pack");
    assert.equal(whole.headers.get("x-object-size"), "10");
    assert.equal(await whole.text(), "0123456789");
  });

  void it("streams a body to the bucket as it came, at its stated length", async () => {
    const h = harness();
    const req = new Request(B + "githost.example/backups/1/a", {
      method: "PUT",
      body: "abc",
      headers: {
        "content-length": "3",
        [CONTENT_DIGEST]: contentDigest(sha256("abc")),
      },
    });
    const stream = req.body;
    await backupEgress(req, h.to);
    // The request's own stream, not a copy read whole first.
    assert.equal(h.bucket.bodies[0], stream);
  });

  void it("writes a large object in parts, each at most PART_BYTES, and completes it", async () => {
    const h = harness();
    const key = "githost.example/packs/w/o/r/p.pack";
    const begun = await call(h, "POST", key + "?uploads");
    const { uploadId } = (await begun.json()) as { uploadId: string };
    const parts = [];
    for (const [n, bytes] of [
      [1, 5],
      [2, 5],
      [3, 2],
    ] as const) {
      const r = await call(
        h,
        "PUT",
        `${key}?uploadId=${uploadId}&partNumber=${String(n)}`,
        new Uint8Array(bytes).fill(n),
      );
      assert.equal(r.status, 200);
      parts.push(await r.json());
    }
    const done = await backupEgress(
      new Request(`${B}${key}?uploadId=${uploadId}`, {
        method: "POST",
        body: JSON.stringify({ parts }),
      }),
      h.to,
    );
    assert.equal(done.status, 200);
    assert.deepEqual(
      [...(h.bucket.objects.get(key) ?? [])],
      [1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3],
    );
    // R2 keeps no sha256 of a write in parts: with no marker, a HEAD reads it back and hashes it.
    const whole = sha256(Buffer.from([1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3]));
    const head = await call(h, "HEAD", key);
    assert.equal(sha256OfDigest(head.headers.get(CONTENT_DIGEST)), whole);
    assert.equal(head.headers.get("x-object-proved"), "read");
    assert.ok(h.bucket.seen.includes(`digest ${key}`));
    // Once its marker is written, a HEAD answers it, and reads the object no more.
    assert.equal((await call(h, "PUT", key + ".sha256", whole)).status, 200);
    const reads = h.bucket.seen.filter((x) => x === `digest ${key}`).length;
    const marked = await call(h, "HEAD", key);
    assert.equal(sha256OfDigest(marked.headers.get(CONTENT_DIGEST)), whole);
    assert.equal(marked.headers.get("x-object-proved"), "marker");
    assert.equal(
      h.bucket.seen.filter((x) => x === `digest ${key}`).length,
      reads,
    );
    const big = await backupEgress(
      new Request(`${B}${key}2`, {
        method: "PUT",
        headers: { "content-length": String(PART_BYTES + 1) },
        body: "x",
      }),
      h.to,
    );
    assert.equal(big.status, 413);
    // A write in parts can be dropped.
    const again = (await (await call(h, "POST", key + "3?uploads")).json()) as {
      uploadId: string;
    };
    assert.equal(
      (await call(h, "DELETE", `${key}3?uploadId=${again.uploadId}`)).status,
      204,
    );
  });

  void it("refuses what an upload doesn't need: another host's keys, odd segments, no length, deleting an object, no backup's Container", async () => {
    const refused = async (
      method: string,
      path: string,
      status: number,
      init: RequestInit = {},
      run = true,
    ) => {
      const h = harness(run);
      const res = await backupEgress(
        new Request(B + path, { method, ...init }),
        h.to,
      );
      assert.equal(res.status, status, `${method} ${path}`);
      assert.equal(h.bucket.seen.length, 0, `${method} ${path}`);
    };
    await refused("GET", "elsewhere.example/index.json", 403);
    await refused("PUT", "elsewhere.example/index.json", 403, { body: "x" });
    await refused("GET", "githost.example", 403);
    await refused("GET", "githost.example/a//b", 403);
    // The parser resolves dots in the path; an encoded slash would hide them from it.
    await refused("GET", "githost.example/a%2F..%2Fb", 403);
    await refused("GET", "githost.example/%E0%A4%A", 403);
    await refused("DELETE", "githost.example/index.json", 403);
    await refused("PATCH", "githost.example/index.json", 403, { body: "x" });
    await refused("PUT", "githost.example/index.json", 413, {
      body: new Blob(["x"]).stream(),
      duplex: "half",
    });
    await refused("PUT", "githost.example/p?uploadId=u1&partNumber=0", 400, {
      body: "x",
    });
    await refused("POST", "githost.example/p?uploadId=u1", 400, {
      body: JSON.stringify({ parts: [] }),
    });
    await refused("GET", "githost.example/index.json", 403, {}, false);
  });
});

const VERSION = { id: "v-1", tag: "0123456789ab", timestamp: "" };

void describe("backupEgress's report", () => {
  const REPORT = {
    sha: "0123456789ab",
    accounts: 3,
    done: ["acme/pin"],
    failed: [{ what: "acme/big", error: "x".repeat(5000) }],
    uploaded: "backups/20261217T031700Z-0123456789ab",
    stopped: null,
    readback: { verified: 1, repositories: 1, problems: [] },
  };
  const post = (body: string, headers: Record<string, string> = {}) =>
    new Request("http://githost.internal/report", {
      method: "POST",
      headers: {
        "content-length": String(new TextEncoder().encode(body).length),
        ...headers,
      },
      body,
    });

  void it("keeps the run's report with BackupDomain, an error cut, calling nothing else", async () => {
    const h = harness();
    const res = await backupEgress(post(JSON.stringify(REPORT)), h.to);
    assert.equal(res.status, 204);
    assert.equal(h.reports.length, 1);
    const kept = h.reports[0];
    assert.ok(kept !== undefined);
    assert.deepEqual(kept.done, ["acme/pin"]);
    const [failure] = kept.failed;
    assert.ok(failure !== undefined);
    assert.equal(failure.what, "acme/big");
    assert.equal(failure.error.length, 2000);
    assert.equal(h.sent.length, 0);
    assert.equal(h.heard(), 0);
  });

  void it("refuses a report that isn't one, is too large, or isn't a POST, and keeps nothing", async () => {
    const h = harness();
    const bad = [
      post("not json"),
      post(JSON.stringify({ ...REPORT, sha: "main" })),
      post(JSON.stringify({ ...REPORT, done: [""] })),
      post(JSON.stringify({ ...REPORT, failed: [{ what: "a" }] })),
      post(JSON.stringify({ ...REPORT, accounts: -1 })),
      post(JSON.stringify({ ...REPORT, readback: { verified: 1 } })),
    ];
    for (const r of bad)
      assert.equal((await backupEgress(r, h.to)).status, 400);
    const big = post("{}", { "content-length": String(2 * 1024 * 1024) });
    assert.equal((await backupEgress(big, h.to)).status, 413);
    const got = new Request("http://githost.internal/report");
    assert.equal((await backupEgress(got, h.to)).status, 405);
    // Only the backup's Container reports.
    const none = harness(false);
    assert.equal(
      (await backupEgress(post(JSON.stringify(REPORT)), none.to)).status,
      403,
    );
    assert.equal(h.reports.length + none.reports.length, 0);
  });
});

void describe("backupStart", () => {
  void it("starts with the deployed commit and the instance's host, reaching githost and the bucket only through the egress", () => {
    const s = backupStart(
      { VERSION, RUNNER_GATEWAY: "https://githost.ai" },
      "registry/backup@sha256:1",
    );
    assert.ok("options" in s);
    assert.equal(s.sha, "0123456789ab");
    assert.equal(s.options.image, "registry/backup@sha256:1");
    assert.deepEqual(s.options.env, {
      GITHOST_URL: "http://githost.internal",
      BACKUP_HOST: "githost.ai",
      BACKUP_SHA: "0123456789ab",
      BACKUP_DIR: "/backup",
      BACKUP_BUCKET_URL: "http://githost.internal/bucket",
    });
    // No credential at all: nothing that reads githost, and nothing that reaches the bucket but the egress.
    assert.deepEqual(
      Object.keys(s.options.env ?? {}).filter((k) =>
        /KEY|SECRET|TOKEN/.test(k),
      ),
      [],
    );
    for (const v of Object.values(s.options.env ?? {}))
      assert.doesNotMatch(String(v), /^(?:ghp_|gho_|ghs_|eyJ)/);
  });

  void it("takes the deploy's GITHOST_COMMIT when a secret's change left the version untagged, the tag first", () => {
    const untagged = { id: "v-2", tag: "", timestamp: "" };
    const s = backupStart(
      {
        VERSION: untagged,
        GITHOST_COMMIT: "fedcba987654",
        RUNNER_GATEWAY: "https://githost.ai",
      },
      undefined,
    );
    assert.ok("sha" in s);
    assert.equal(s.sha, "fedcba987654");
    assert.equal(s.options.env?.["BACKUP_SHA"], "fedcba987654");
    const both = backupStart(
      {
        VERSION,
        GITHOST_COMMIT: "fedcba987654",
        RUNNER_GATEWAY: "https://githost.ai",
      },
      undefined,
    );
    assert.ok("sha" in both);
    assert.equal(both.sha, "0123456789ab");
    // A dirty tree's commit names no githost to restore on.
    const dirty = backupStart(
      {
        VERSION: untagged,
        GITHOST_COMMIT: "fedcba987654-dirty",
        RUNNER_GATEWAY: "https://githost.ai",
      },
      undefined,
    );
    assert.ok("why" in dirty);
  });

  void it("refuses without a commit to name the backup by", () => {
    for (const VERSION_ of [
      undefined,
      { id: "v", tag: "", timestamp: "" },
      { id: "v", tag: "main", timestamp: "" },
    ]) {
      const s = backupStart(
        { VERSION: VERSION_, RUNNER_GATEWAY: "https://githost.ai" },
        undefined,
      );
      assert.ok("why" in s);
      assert.match(s.why, /version tag/);
    }
  });
});

void describe("notDue", () => {
  const H = 3_600_000;
  const now = 1_000 * H;
  const S = "0123456789ab";
  void it("is due at once after a failure on another commit, a deploy being how it's fixed; a success holds 6 h whatever the commit", () => {
    assert.equal(
      notDue(
        { startedAt: now - 1 * H, sha: "aaaaaaaaaaaa", ended: { ok: false } },
        now,
        "bbbbbbbbbbbb",
      ),
      null,
    );
    assert.equal(
      notDue(
        { startedAt: now - 1 * H, sha: "aaaaaaaaaaaa" },
        now,
        "bbbbbbbbbbbb",
      ),
      null,
    );
    assert.match(
      notDue(
        { startedAt: now - 1 * H, sha: "aaaaaaaaaaaa", ended: { ok: true } },
        now,
        "bbbbbbbbbbbb",
      ) ?? "",
      /succeeded/,
    );
  });

  void it("is due at once with none, at the sixth hourly tick after a success, and 2 h after a failure or an unseen end", () => {
    assert.equal(notDue(null, now, S), null);
    // A run starts a few seconds past its tick: the sixth tick after is still due, the fifth isn't.
    const started = now - 6 * H + 3_000;
    assert.equal(
      notDue({ startedAt: started, sha: S, ended: { ok: true } }, now, S),
      null,
    );
    assert.match(
      notDue({ startedAt: started, sha: S, ended: { ok: true } }, now - H, S) ??
        "",
      /succeeded less than 6 hours ago/,
    );
    assert.equal(
      notDue({ startedAt: now - 2 * H, sha: S, ended: { ok: false } }, now, S),
      null,
    );
    assert.match(
      notDue(
        { startedAt: now - 1 * H, sha: S, ended: { ok: false } },
        now,
        S,
      ) ?? "",
      /failed/,
    );
    assert.match(
      notDue({ startedAt: now - 1 * H, sha: S }, now, S) ?? "",
      /unseen/,
    );
    assert.equal(notDue({ startedAt: now - 2 * H, sha: S }, now, S), null);
  });

  void it("is due at once after a start whose Container never came up", () => {
    assert.equal(
      notDue(
        { startedAt: now, sha: S, ended: { ok: false, unstarted: {} } },
        now,
        S,
      ),
      null,
    );
  });
});

void describe("a bucket egress that reads only (a restore's)", () => {
  void it("reads under its host, and refuses every write without calling the bucket", async () => {
    const bucket = memoryBucket();
    const host = "githost.example";
    const key = `${host}/backups/x/files.json`;
    await bucket.put(key, new Blob(["{}"]).stream(), 2, sha256("{}"));
    const call = (method: string, init: RequestInit = {}) => {
      const req = new Request(`http://githost.internal/bucket/${key}`, {
        method,
        ...init,
      });
      return bucketCall(req, new URL(req.url), bucket, host, false);
    };
    const got = await call("GET");
    assert.equal(got.status, 200);
    assert.equal(await got.text(), "{}");
    assert.equal((await call("HEAD")).status, 200);
    for (const method of ["PUT", "POST", "DELETE"]) {
      const res = await call(method, {
        body: method === "DELETE" ? null : "{}",
        headers: {
          "content-length": "2",
          [CONTENT_DIGEST]: contentDigest(sha256("{}")),
        },
      });
      assert.equal(res.status, 403, method);
    }
    assert.equal(await (await call("GET")).text(), "{}");
  });
});

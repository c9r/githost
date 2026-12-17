// BackupEgress (backup-egress.ts) and the backup's start (backup-domain.ts backupStart): what the backup
// Container's calls to githost.internal become, and what it's started with, or why it isn't.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { backupEgress } from "../src/backup-egress.ts";
import { backupStart, notDue } from "../src/backup-start.ts";

const GATEWAY = "https://githost.example";

function harness(run = true) {
  const sent: Request[] = [];
  let heard = 0;
  let status = 200;
  return {
    sent,
    heard: () => heard,
    answer: (s: number) => {
      status = s;
    },
    to: {
      run,
      gateway: GATEWAY,
      mint: () => Promise.resolve("sealed"),
      heard: () => {
        heard++;
        return Promise.resolve();
      },
      send: (r: Request) => {
        sent.push(r);
        return Promise.resolve(new Response("answer", { status }));
      },
    },
  };
}

void describe("backupEgress", () => {
  void it("sends a call to /api/ on to the origin under the seal, in place of the Container's credential", async () => {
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
    assert.equal(r.headers.get("accept-encoding"), "identity");
    assert.equal(r.redirect, "manual");
    assert.equal(h.heard(), 1);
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

const BUCKET = {
  BACKUP_R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  BACKUP_R2_BUCKET: "githost-backups",
  BACKUP_R2_ACCESS_KEY_ID: "id",
  BACKUP_R2_SECRET_ACCESS_KEY: "secret",
};
const VERSION = { id: "v-1", tag: "0123456789ab", timestamp: "" };

void describe("backupStart", () => {
  void it("starts with the deployed commit, the instance's host, the bucket, and githost only through the egress", () => {
    const s = backupStart(
      { VERSION, RUNNER_GATEWAY: "https://githost.ai", ...BUCKET },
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
      ...BUCKET,
    });
    // Nothing that reads githost is in its environment.
    for (const v of Object.values(s.options.env ?? {}))
      assert.doesNotMatch(String(v), /^(?:ghp_|gho_|ghs_|eyJ)/);
  });

  void it("takes the deploy's GITHOST_COMMIT when a secret's change left the version untagged, the tag first", () => {
    const untagged = { id: "v-2", tag: "", timestamp: "" };
    const at = { RUNNER_GATEWAY: "https://githost.ai", ...BUCKET };
    const s = backupStart(
      { VERSION: untagged, GITHOST_COMMIT: "fedcba987654", ...at },
      undefined,
    );
    assert.ok("sha" in s);
    assert.equal(s.sha, "fedcba987654");
    assert.equal(s.options.env?.["BACKUP_SHA"], "fedcba987654");
    const both = backupStart(
      { VERSION, GITHOST_COMMIT: "fedcba987654", ...at },
      undefined,
    );
    assert.ok("sha" in both);
    assert.equal(both.sha, "0123456789ab");
    // A dirty tree's commit names no githost to restore on.
    const dirty = backupStart(
      { VERSION: untagged, GITHOST_COMMIT: "fedcba987654-dirty", ...at },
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
        { VERSION: VERSION_, RUNNER_GATEWAY: "https://githost.ai", ...BUCKET },
        undefined,
      );
      assert.ok("why" in s);
      assert.match(s.why, /version tag/);
    }
  });

  void it("refuses without the whole bucket, naming what's missing", () => {
    const s = backupStart(
      {
        VERSION,
        RUNNER_GATEWAY: "https://githost.ai",
        ...BUCKET,
        BACKUP_R2_SECRET_ACCESS_KEY: " ",
      },
      undefined,
    );
    assert.ok("why" in s);
    assert.match(s.why, /BACKUP_R2_SECRET_ACCESS_KEY/);
  });
});

void describe("notDue", () => {
  const H = 3_600_000;
  const now = 1_000 * H;
  const S = "0123456789ab";
  void it("is due at once after a failure on another commit, a deploy being how it's fixed; a success holds a day whatever the commit", () => {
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

  void it("is due at once with none, a day after a success, and 3 h after a failure or an unseen end", () => {
    assert.equal(notDue(null, now, S), null);
    assert.equal(
      notDue({ startedAt: now - 23 * H, sha: S, ended: { ok: true } }, now, S),
      null,
    );
    assert.match(
      notDue(
        { startedAt: now - 22 * H, sha: S, ended: { ok: true } },
        now,
        S,
      ) ?? "",
      /succeeded/,
    );
    assert.equal(
      notDue({ startedAt: now - 3 * H, sha: S, ended: { ok: false } }, now, S),
      null,
    );
    assert.match(
      notDue(
        { startedAt: now - 2 * H, sha: S, ended: { ok: false } },
        now,
        S,
      ) ?? "",
      /failed/,
    );
    assert.match(
      notDue({ startedAt: now - 2 * H, sha: S }, now, S) ?? "",
      /unseen/,
    );
    assert.equal(notDue({ startedAt: now - 3 * H, sha: S }, now, S), null);
  });
});

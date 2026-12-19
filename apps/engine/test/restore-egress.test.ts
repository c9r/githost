// RestoreEgress (restore-egress.ts) and the restore's start (restore-start.ts): what the restore
// Container's calls to githost.internal become (githost's API under the run's claim, the bucket read-only,
// RestoreDomain's resume and progress), and what it's started with.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NO_COUNTS,
  type RestoreProgressBody,
  type RestoreResume,
} from "@githost/lib/restore-run";
import { contentDigest } from "@githost/lib/content-digest";
import { restoreEgress } from "../src/restore-egress.ts";
import { restoreStart } from "../src/restore-start.ts";
import { memoryBucket } from "./backup-bucket.ts";

const GATEWAY = "https://restore.example";
const RUN = "0f0e0d0c-0b0a-4908-8706-050403020100";

function harness(opts: { restore?: boolean; going?: boolean } = {}) {
  const sent: Request[] = [];
  const seals: [string, number][] = [];
  const progress: RestoreProgressBody[] = [];
  let heard = 0;
  const going = opts.going ?? true;
  const bucket = memoryBucket();
  const resume: RestoreResume = {
    run: {
      id: RUN,
      by: { id: 7, login: "ada" },
      source: {
        host: "githost.ai",
        dir: "backups/20261219T041200Z-85d5f77732ab",
      },
      startedAt: 1,
      step: "accounts",
      counts: NO_COUNTS,
      starts: 1,
    },
    repos: {},
    made: [],
    later: null,
  };
  return {
    sent,
    seals,
    progress,
    bucket,
    heard: () => heard,
    to: {
      restore: opts.restore ?? true,
      api: {
        ApiService: {
          fetch: (r: Request) => {
            sent.push(r);
            return Promise.resolve(new Response("answer"));
          },
        },
        origin: GATEWAY,
      },
      seal: (id: string, by: number) => {
        seals.push([id, by]);
        return Promise.resolve("sealed");
      },
      bucket,
      domain: {
        sealFor: () =>
          Promise.resolve(
            going ? { id: RUN, by: 7, host: "githost.ai" } : null,
          ),
        resume: () => Promise.resolve(going ? resume : null),
        progress: (b: RestoreProgressBody) => {
          progress.push(b);
          return Promise.resolve(going);
        },
        heard: () => {
          heard++;
          return Promise.resolve();
        },
      },
    },
  };
}

void describe("restoreEgress", () => {
  void it("sends a call to /api/ on to api under the run's claim, for the administrator who started it", async () => {
    const h = harness();
    const res = await restoreEgress(
      new Request("http://githost.internal/api/principals", {
        method: "POST",
        headers: {
          authorization: "Bearer stolen",
          "content-type": "application/json",
        },
        body: "{}",
      }),
      h.to,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(h.seals, [[RUN, 7]]);
    const [first] = h.sent;
    assert.ok(first !== undefined);
    assert.equal(first.headers.get("authorization"), "Bearer sealed");
    assert.equal(first.url, `${GATEWAY}/api/principals`);
    assert.equal(h.heard(), 1);
  });

  void it("takes PATCH, as a restored account's rate limit is set", async () => {
    const h = harness();
    const res = await restoreEgress(
      new Request("http://githost.internal/api/v3/admin/users/ada/rate_limit", {
        method: "PATCH",
        body: "{}",
      }),
      h.to,
    );
    assert.equal(res.status, 200);
  });

  void it("answers nothing once the run has ended", async () => {
    const h = harness({ going: false });
    const api = await restoreEgress(
      new Request("http://githost.internal/api/principals"),
      h.to,
    );
    assert.equal(api.status, 409);
    const resume = await restoreEgress(
      new Request("http://githost.internal/resume"),
      h.to,
    );
    assert.equal(resume.status, 409);
    assert.equal(h.sent.length, 0);
  });

  void it("answers only the restore's Container", async () => {
    const h = harness({ restore: false });
    const res = await restoreEgress(
      new Request("http://githost.internal/resume"),
      h.to,
    );
    assert.equal(res.status, 403);
  });

  void it("reads the bucket under the run's host and writes nothing", async () => {
    const h = harness();
    const body = new TextEncoder().encode("x");
    const write = await restoreEgress(
      new Request("http://githost.internal/bucket/githost.ai/backups/a", {
        method: "PUT",
        headers: {
          "content-length": "1",
          "content-digest": contentDigest(
            "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
          ),
        },
        body,
      }),
      h.to,
    );
    assert.equal(write.status, 403);
    const other = await restoreEgress(
      new Request("http://githost.internal/bucket/other.example/backups/a"),
      h.to,
    );
    assert.equal(other.status, 403);
    const missing = await restoreEgress(
      new Request("http://githost.internal/bucket/githost.ai/backups/a"),
      h.to,
    );
    assert.equal(missing.status, 404);
  });

  void it("keeps progress it can read, and refuses what it can't", async () => {
    const h = harness();
    const good = JSON.stringify({
      step: "repositories",
      repos: { "acme/web": { state: "begun", id: "r1" } },
    });
    const ok = await restoreEgress(
      new Request("http://githost.internal/progress", {
        method: "POST",
        headers: { "content-length": String(good.length) },
        body: good,
      }),
      h.to,
    );
    assert.equal(ok.status, 204);
    assert.equal(h.progress[0]?.step, "repositories");
    const bad = JSON.stringify({ step: "nowhere" });
    const refused = await restoreEgress(
      new Request("http://githost.internal/progress", {
        method: "POST",
        headers: { "content-length": String(bad.length) },
        body: bad,
      }),
      h.to,
    );
    assert.equal(refused.status, 400);
  });
});

void describe("restoreStart", () => {
  void it("starts the backup image on restore-run.ts with the backup to read and no credential", () => {
    const start = restoreStart({ RUNNER_GATEWAY: GATEWAY }, "img", {
      host: "githost.ai",
      dir: "backups/20261219T041200Z-85d5f77732ab",
    });
    assert.ok("options" in start);
    assert.deepEqual(start.options.entrypoint, [
      "/usr/bin/tini",
      "--",
      "node",
      "scripts/restore-run.ts",
    ]);
    const env = start.options.env ?? {};
    assert.equal(env["RESTORE_HOST"], "githost.ai");
    assert.equal(env["GITHOST_URL"], "http://githost.internal");
    assert.ok(!Object.keys(env).some((k) => /TOKEN|KEY|SECRET/.test(k)));
  });
});

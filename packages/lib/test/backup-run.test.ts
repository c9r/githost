// A scheduled backup's report (src/backup-run.ts parseReport): names stay, since they're the report's
// point, and what an error string could carry that reads something doesn't. The first lines are the
// githost.ai 02:17 run's own (2026-12-17), as backup.ts's client wrote them.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseReport, scrubError, verifiedAfter } from "../src/backup-run.ts";

const ID = "c29aff8d-6218-474c-8e27-eb85a9954f5e";
const TOKEN = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v";

void describe("a backup report's errors", () => {
  void it("keep the 02:17 run's names and statuses, without the export's id", () => {
    const keys = scrubError(
      `GET /api/repos/acceptance%2Flive-proof-mxpb2c8x/export/${ID}/keys/keys → 403 {"type":"forbidden","message":"outside a scheduled backup's reads"}`,
    );
    assert.equal(
      keys,
      `GET /api/repos/acceptance%2Flive-proof-mxpb2c8x/export/<id>/keys/keys → 403 {"type":"forbidden","message":"outside a scheduled backup's reads"}`,
    );
    const gone = scrubError(
      `GET /api/repos/githost%2Fgithost/export/${ID}/object?path=packs%2F%7Bkey%7D%2F1797454837602-177d9588.pack → 404 {"type":"not-found","message":"no such export: it may have expired"}`,
    );
    assert.match(gone, /githost%2Fgithost\/export\/<id>\/object\?path=packs/);
    assert.match(gone, /404 .*no such export: it may have expired/);
    assert.ok(!gone.includes(ID));
    assert.equal(
      scrubError("table people: 2 rows read, the snapshot has 3"),
      "table people: 2 rows read, the snapshot has 3",
    );
  });

  void it("lose what reads something: tokens, seals, credentials in URLs and headers, signed queries", () => {
    const seal = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";
    const cases: readonly (readonly [string, string])[] = [
      [`push refused for ${TOKEN}`, "push refused for <token>"],
      [
        "github_pat_11ABCDEFG0123456789_abcdefghij in a remote",
        "<token> in a remote",
      ],
      [
        "clone https://x-access-token:" + TOKEN + "@githost.ai/acme/pin.git",
        "clone https://…@githost.ai/acme/pin.git",
      ],
      [
        "GET https://bucket.r2.example/p?X-Amz-Signature=abc&X-Amz-Credential=k → 403",
        "GET https://bucket.r2.example/p?… → 403",
      ],
      ["/api/x?token=s3cr3tvalue&page=2 → 500", "/api/x?token=…&page=2 → 500"],
      [`Authorization: Bearer ${seal}`, "Authorization: …"],
      [`sent bearer ${seal}`, "sent bearer …"],
      [`a seal ${seal} expired`, "a seal <seal> expired"],
    ];
    for (const [given, kept] of cases)
      assert.equal(scrubError(given), kept, given);
  });

  void it("take time bounded by what's kept, however long and odd the error", () => {
    const t0 = performance.now();
    const kept = scrubError("a.".repeat(500_000) + "x://" + TOKEN);
    // URLs with no query, and with no userinfo, back to back: each `://` once sent the patterns
    // back over all that followed it.
    for (const odd of ["a://".repeat(250_000), "a://b".repeat(200_000)])
      scrubError(odd);
    assert.ok(performance.now() - t0 < 200, "scrubbed in under 200 ms");
    assert.equal(kept.length, 2000);
  });

  void it("are scrubbed as a report is parsed, its failures' names kept", () => {
    const report = parseReport({
      sha: "0123456789ab",
      accounts: 138,
      done: ["githost/program"],
      failed: [
        {
          what: "githost/githost",
          error: `GET /api/repos/githost%2Fgithost/export/${ID}/object → 404`,
        },
      ],
      uploaded: null,
      stopped: `not uploaded: GET https://r2.example/x?sig=${TOKEN}`,
    });
    assert.ok(report !== undefined);
    assert.deepEqual(report.failed, [
      {
        what: "githost/githost",
        error: "GET /api/repos/githost%2Fgithost/export/<id>/object → 404",
      },
    ]);
    assert.equal(report.stopped, "not uploaded: GET https://r2.example/x?…");
  });

  void it("carry the read-back's problems by name, scrubbed as failures are, and refuse a malformed one", () => {
    const base = {
      sha: "0123456789ab",
      accounts: 138,
      done: ["githost/program", "githost/githost"],
      failed: [],
      uploaded: "backups/20261217T031700Z-0123456789ab",
      stopped: null,
    };
    const report = parseReport({
      ...base,
      readback: {
        verified: 1,
        repositories: 2,
        problems: [
          {
            what: "githost/githost",
            error: `GET https://r2.example/p?X-Amz-Signature=${TOKEN} → 5 bytes, expected 9`,
          },
        ],
      },
    });
    assert.ok(report !== undefined);
    assert.deepEqual(report.readback, {
      verified: 1,
      repositories: 2,
      problems: [
        {
          what: "githost/githost",
          error: "GET https://r2.example/p?… → 5 bytes, expected 9",
        },
      ],
    });
    assert.equal(parseReport({ ...base, readback: null })?.readback, null);
    // An older image's Container sends none: its report is kept, with no read-back.
    assert.equal(parseReport(base)?.readback, null);
    for (const readback of [
      { verified: 1, repositories: 2 },
      { verified: -1, repositories: 2, problems: [] },
      { verified: 1, repositories: 2, problems: [{ what: "", error: "x" }] },
      { verified: 1, repositories: 2, problems: [{ what: "a/b" }] },
    ])
      assert.equal(parseReport({ ...base, readback }), undefined);
  });

  void it("read a repository deleted during the run as gone, and an older Container's report as none gone", () => {
    const base = {
      sha: "0123456789ab",
      accounts: 1,
      done: ["acme/pin"],
      failed: [],
      uploaded: "backups/a",
      stopped: null,
    };
    assert.deepEqual(parseReport({ ...base, gone: ["acme/gone"] })?.gone, [
      "acme/gone",
    ]);
    assert.deepEqual(parseReport(base)?.gone, []);
    assert.equal(parseReport({ ...base, gone: [""] }), undefined);
  });

  void it("read the stored copies an upload found damaged by key, and an older Container's report as none", () => {
    const base = {
      sha: "0123456789ab",
      accounts: null,
      done: [],
      failed: [],
      uploaded: "backups/a",
      stopped: null,
    };
    const key = "githost.ai/packs/2026-12-14/githost/selfhost-check/p.ab";
    assert.deepEqual(parseReport({ ...base, damaged: [key] })?.damaged, [key]);
    assert.deepEqual(parseReport(base)?.damaged, []);
    assert.equal(parseReport({ ...base, damaged: "all" }), undefined);
  });

  void it("read the packs githost itself holds damaged apart from the bucket's copies, and an older Container's report as none", () => {
    const base = {
      sha: "0123456789ab",
      accounts: null,
      done: ["acme/pin"],
      failed: [],
      uploaded: "backups/a",
      stopped: null,
    };
    const pack = {
      what: "acme/pin",
      error: "fails git's own checksum: packs/{key}/1-a.pack",
    };
    const r = parseReport({ ...base, storeDamaged: [pack] });
    assert.deepEqual(r?.storeDamaged, [pack]);
    assert.deepEqual(r.damaged, []);
    assert.deepEqual(parseReport(base)?.storeDamaged, []);
    assert.equal(
      parseReport({ ...base, storeDamaged: ["acme/pin"] }),
      undefined,
    );
  });
});

void describe("the newest verified run, as the instance's line reads it", () => {
  const report = (
    uploaded: string | null,
    done: number,
    failed: number,
  ): Parameters<typeof verifiedAfter>[1] => ({
    sha: "0123456789ab",
    accounts: 3,
    done: Array.from({ length: done }, (_, i) => "acme/r" + String(i)),
    failed: Array.from({ length: failed }, (_, i) => ({
      what: "acme/f" + String(i),
      error: "a 404",
    })),
    gone: [],
    damaged: [],
    storeDamaged: [],
    uploaded,
    stopped: uploaded === null ? "not uploaded: the disk" : null,
    readback:
      uploaded === null
        ? null
        : { verified: done, repositories: done, problems: [] },
  });

  void it("is a verified run's, with what it saved of what it tried", () => {
    assert.deepEqual(verifiedAfter(null, report("backups/a", 79, 1), 5), {
      at: 5,
      repositories: 79,
      of: 80,
      failed: 1,
    });
  });

  void it("stays the last good one when a run uploads nothing, and is none until one verifies", () => {
    const good = verifiedAfter(null, report("backups/a", 80, 0), 5);
    assert.equal(verifiedAfter(good, report(null, 10, 70), 9), good);
    assert.equal(verifiedAfter(null, report(null, 80, 0), 9), null);
  });

  void it("counts a run only when its copy read back whole: not on an upload alone, a read-back's problem, or a stop after it", () => {
    const good = verifiedAfter(null, report("backups/a", 80, 0), 5);
    const sent = report("backups/b", 80, 0);
    // An older image's Container: uploaded, never read back.
    assert.equal(verifiedAfter(good, { ...sent, readback: null }, 9), good);
    assert.equal(
      verifiedAfter(
        good,
        {
          ...sent,
          readback: {
            verified: 79,
            repositories: 80,
            problems: [{ what: "acme/r1", error: "arrived as sha256 …" }],
          },
        },
        9,
      ),
      good,
    );
    assert.equal(
      verifiedAfter(good, { ...sent, stopped: "index.json not written" }, 9),
      good,
    );
  });

  void it("is replaced by a newer verified run, failures and all", () => {
    const good = verifiedAfter(null, report("backups/a", 80, 0), 5);
    assert.deepEqual(verifiedAfter(good, report("backups/b", 78, 2), 9), {
      at: 9,
      repositories: 78,
      of: 80,
      failed: 2,
    });
  });
});

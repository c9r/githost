// The split system in one Miniflare (scripts/system.ts): every Worker built locally starts beside
// the others, each reachable by name, the router reaching each Worker it dispatches to, and each
// holding exactly the secrets its resources.ts declares.
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Miniflare } from "miniflare";
import { RESOURCES } from "../../config/all-resources.ts";
import { makeKeys } from "../../config/keys.ts";
import { PENDING, WORKERS } from "../../config/workers.ts";
import {
  buildSystem,
  systemProjects,
  systemRoles,
  textFor,
} from "../../scripts/system.ts";
import { startWorkers } from "../../scripts/workers.ts";

const keys = makeKeys();

void describe("each Worker's secrets and vars", () => {
  void it("are exactly what its resources.ts declares, and its own SERVICE_KEYS", () => {
    for (const role of systemRoles()) {
      const r = RESOURCES[role]("local");
      const text = textFor(role, keys, { acceptanceToken: "t" });
      for (const s of r.secrets) ok(s in text, `${role}: ${s}`);
      for (const k of Object.keys(text))
        ok(
          r.secrets.includes(k) || k in r.vars,
          `${role} holds ${k}, undeclared`,
        );
      if (r.secrets.includes("SERVICE_KEYS"))
        strictEqual(text.SERVICE_KEYS, keys.service[role]);
    }
    strictEqual(
      textFor("api", keys, { acceptanceToken: "t" }).ACCEPTANCE_TOKEN,
      "t",
    );
    ok(!("PRINCIPAL_KEYS" in textFor("repo", keys, { acceptanceToken: "" })));
  });

  void it("take serve's values only for what a Worker declares", () => {
    strictEqual(
      textFor("engine", keys, {
        acceptanceToken: "",
        vars: { engine: { ENGINE_URL: "http://127.0.0.1:9" } },
      }).ENGINE_URL,
      "http://127.0.0.1:9",
    );
    throws(
      () =>
        textFor("router", keys, {
          acceptanceToken: "",
          vars: { router: { ENGINE_URL: "x" } },
        }),
      /doesn't declare/,
    );
  });
});

void describe("the system in one Miniflare", () => {
  const persist = mkdtempSync(join(tmpdir(), "githost-system-"));
  let mf: Miniflare;
  before(async () => {
    buildSystem();
    mf = await startWorkers({
      workers: systemProjects({ acceptanceToken: "t", keys }),
      port: 0,
      persist,
      onLog: () => {},
    });
  });
  after(async () => {
    await mf.dispose();
    rmSync(persist, { recursive: true, force: true });
  });

  void it("starts every Worker but the pending ones, each reachable by name", async () => {
    deepStrictEqual(
      systemRoles().sort(),
      WORKERS.map((w) => w.role)
        .filter((r) => !PENDING.has(r))
        .sort(),
    );
    for (const role of systemRoles()) {
      const w = await mf.getWorker(`githost-${role}`);
      const res = await w.fetch("http://local/healthz");
      await res.arrayBuffer();
      ok(res.status < 500 || res.status === 503, `${role}: ${res.status}`);
    }
  });

  void it("receives requests at the router, which reaches git, api and mcp", async () => {
    const health = await mf.dispatchFetch("http://local/healthz");
    strictEqual(await health.text(), "ok\n");
    for (const [path, method] of [
      ["/alice/tools.git/info/refs?service=git-upload-pack", "GET"],
      ["/api/v3/user", "GET"],
      ["/mcp", "POST"],
    ] as const) {
      const res = await mf.dispatchFetch(`http://local${path}`, { method });
      const body = await res.text();
      ok(
        !body.includes("not found. Make sure it is running"),
        `${path}: ${body}`,
      );
    }
  });
});

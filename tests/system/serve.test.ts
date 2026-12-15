// `pnpm serve:system` (scripts/serve-system.ts), as acceptance:serve will be at the switch: it
// builds and starts the whole system with the native engine standing in for the Container, says
// "ready" only once the router answers, and on SIGTERM stops everything it started and removes
// its state.
import { ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");

void describe("serve:system", () => {
  void it("is ready with the router answering, and stops whole", async () => {
    const port = await servePort("");
    const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), ACCEPTANCE_TOKEN: "t" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let state: string | undefined;
    let tail = "";
    createInterface({ input: serve.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
      state ??= /state in (\S+)\)/.exec(l)?.[1];
    });
    const exited = new Promise<number | null>((r) =>
      serve.on("exit", (code) => {
        r(code);
      }),
    );
    const ready = await new Promise<boolean>((resolve) => {
      createInterface({ input: serve.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      void exited.then(() => {
        resolve(false);
      });
    });
    ok(ready, `serve exited before ready:\n${tail}`);
    const health = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
    strictEqual(health.status, 200);
    await health.text();
    // The acceptance interface answers through the whole system: api, auth, and the directory's
    // D1 as migrated at start.
    const agent = await fetch(
      `http://127.0.0.1:${String(port)}/acceptance/agents`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer t",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "probe" }),
      },
    );
    strictEqual(agent.status, 201, await agent.clone().text());
    await agent.text();
    const repo = await fetch(
      `http://127.0.0.1:${String(port)}/acceptance/repos`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer t",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "probe-repo",
          writers: ["probe"],
          readers: [],
        }),
      },
    );
    strictEqual(repo.status, 201, await repo.clone().text());
    const created: unknown = await repo.json();
    const url =
      typeof created === "object" && created !== null
        ? String(Reflect.get(created, "url"))
        : "";
    // The clone url reaches this serve, not config's default local origin.
    strictEqual(new URL(url).origin, `http://127.0.0.1:${String(port)}`, url);
    serve.kill("SIGTERM");
    strictEqual(await exited, 143);
    ok(state !== undefined && !existsSync(state), "its state is removed");
    const gone = await fetch(`http://127.0.0.1:${String(port)}/healthz`).then(
      () => false,
      () => true,
    );
    ok(gone, "nothing answers on its port once it's stopped");
  });
});

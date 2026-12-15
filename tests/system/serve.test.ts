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

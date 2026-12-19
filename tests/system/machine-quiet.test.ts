// A session on a person's own computer whose computer goes away (githost/githost#167): nothing
// listens for the agent any more, so after five minutes githost puts the session to sleep, and a
// message to it waits until a listener is back, which wakes it and takes the message. On
// serve:system, with githost's plugin's own listener (machine-quiet-walker.ts) killed, not closed:
// a computer that goes away drops its connection without a word.
//
// Real time throughout, as production's waits are: about twelve minutes. No gate suite runs it; run
// it by name: `node --test tests/system/machine-quiet.test.ts`.
import { ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { session } from "../../plugins/githost/test/live.ts";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");
const ACCEPTANCE = "t";
const MINUTE = 60_000;
/** The Inbox's wait before it says nothing listens (apps/repo wake-ops.ts GONE_AFTER_MS). */
const GONE_AFTER_MS = 5 * MINUTE;

type Agent = { name: string; token: string };
type Line = { begun?: unknown; took?: number; told?: string };

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

void describe("a session on a computer that goes away", () => {
  let base = "";
  let serve: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let log = "";
  let walked: Agent;
  let sender: Agent;
  const walkers: ChildProcess[] = [];

  async function admin<T>(path: string, body: unknown): Promise<T> {
    const r = await fetch(base + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ACCEPTANCE}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    ok(r.ok, `${path}: ${String(r.status)} ${text}`);
    return JSON.parse(text) as T;
  }

  /** The agent's live session as whoami reads it: a read, never a listen. */
  async function state(agent: Agent): Promise<unknown> {
    const { client } = await session(base, agent.token);
    try {
      const r = await client.callTool({ name: "whoami", arguments: {} });
      return field(r.structuredContent, "session", "state");
    } finally {
      await client.close();
    }
  }

  /** The plugin's listener for `walked`, and its lines as they come. */
  function walker(nativeId: string): { child: ChildProcess; lines: Line[] } {
    const child = spawn(
      process.execPath,
      [
        "tests/system/machine-quiet-walker.ts",
        base,
        walked.token,
        nativeId,
        "walker-machine",
      ],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    walkers.push(child);
    const lines: Line[] = [];
    createInterface({ input: child.stdout }).on("line", (l) => {
      try {
        lines.push(JSON.parse(l) as Line);
      } catch {
        log += "walker: " + l + "\n";
      }
    });
    createInterface({ input: child.stderr }).on("line", (l) => {
      log += "walker: " + l + "\n";
    });
    return { child, lines };
  }

  async function until(
    what: string,
    ms: number,
    done: () => boolean | Promise<boolean>,
  ): Promise<number> {
    const from = Date.now();
    while (!(await done())) {
      if (Date.now() - from > ms)
        throw new Error(
          `${what}: not within ${String(ms)} ms\n${log.slice(-4000)}`,
        );
      await sleep(2000);
    }
    return Date.now() - from;
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), ACCEPTANCE_TOKEN: ACCEPTANCE },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    exited = new Promise((r) => child.on("exit", (code) => r(code)));
    createInterface({ input: child.stderr }).on("line", (l) => {
      log += l + "\n";
    });
    const ready = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      void exited.then(() => resolve(false));
    });
    ok(ready, "serve exited before ready:\n" + log.slice(-4000));
    const run = randomBytes(4).toString("hex");
    walked = await admin<Agent>("/acceptance/agents", {
      name: `walked-${run}`,
    });
    sender = await admin<Agent>("/acceptance/agents", {
      name: `sender-${run}`,
    });
  });

  after(async () => {
    for (const w of walkers) w.kill("SIGKILL");
    serve?.kill("SIGTERM");
    await exited;
  });

  void it("is running until five minutes after its computer goes, asleep after, and a message waits for a listener, which wakes it", async () => {
    const nativeId = crypto.randomUUID();
    // The computer: the plugin begins its session and listens.
    const first = walker(nativeId);
    await until("the plugin's first take", 2 * MINUTE, () =>
      first.lines.some((l) => l.took !== undefined),
    );
    strictEqual(await state(walked), "running");

    // The computer goes away: its connection dropped, no goodbye.
    first.child.kill("SIGKILL");
    const gone = Date.now();
    console.log(`killed the listener at ${new Date(gone).toISOString()}`);

    // Still running well inside the five minutes.
    await sleep(GONE_AFTER_MS - MINUTE);
    strictEqual(await state(walked), "running", "asleep too soon");
    console.log(
      `running ${String(Math.round((Date.now() - gone) / 1000))} s after`,
    );

    // Asleep after it (the Inbox's judge runs at most a minute behind, then auth's own message).
    await until(
      "asleep",
      5 * MINUTE,
      async () => (await state(walked)) === "asleep",
    );
    console.log(
      `asleep ${String(Math.round((Date.now() - gone) / 1000))} s after`,
    );

    // A message to it while nothing listens: taken by nobody, still asleep.
    const word = "quiet-walk-" + randomBytes(6).toString("hex");
    const { client } = await session(base, sender.token);
    const sent = await client.callTool({
      name: "send",
      arguments: {
        to: `acceptance-agents/${walked.name}`,
        text: `Are you back? ${word}`,
      },
    });
    await client.close();
    strictEqual(
      field(sent.structuredContent, "refused", "length"),
      0,
      JSON.stringify(sent),
    );
    await sleep(30_000);
    strictEqual(await state(walked), "asleep", "woke with nothing listening");

    // The computer is back, the same conversation: it wakes, and the message reaches it.
    const back = walker(nativeId);
    const woke = await until(
      "running again",
      2 * MINUTE,
      async () => (await state(walked)) === "running",
    );
    console.log(
      `running again ${String(Math.round(woke / 1000))} s after the listener came back`,
    );
    await until("the message, in the session", 4 * MINUTE, () =>
      back.lines.some((l) => l.told?.includes(word) === true),
    );
    back.child.kill("SIGKILL");
  });
});

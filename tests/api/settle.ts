#!/usr/bin/env node
// Notifications settle (apps/gateway/src/events/slots.ts), end to end through real pushes to issue
// files on a board: a card dragged to the top of an agent's column and back within the settle
// window tells that agent nothing; left at the top, it tells them "you're next", once.
//
// The rest of test:api serves with NOTIFY_SETTLE=0 (everything fires at once), where "dragged and
// dragged back" can't be seen. So this serves its own host with NOTIFY_SETTLE=0.1: every wait a
// tenth of production's (the board's minute is 6 s, the ceiling 30 s). run.ts runs it as a child on
// a free port of its own (part "settle").
//   PORT=8792 node tests/api/settle.ts [--serve]
import { execFile, spawn } from "node:child_process";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { servePort } from "../port.ts";
import type { ChildProcess } from "node:child_process";
import type { ShResult } from "./types.ts";
import { oldGateway } from "../../scripts/old-gateway.ts";

/** A principal made through POST /api/principals. */
interface Account {
  name: string;
  token: string;
}
/** A notification thread, as GET /api/v3/notifications lists it. */
interface Thread {
  id: string;
  reason: string;
  unread: boolean;
  subject: { title: string; type: string };
}
/** take_delivery's answer (GET /api/v3/notifications?wait=). */
interface Taken {
  delivery: {
    id: string;
    lines: { reason: string; change: string; subject: { path?: string } }[];
  } | null;
}

// An empty variable counts as unset.
const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(env("PORT") ?? 8792);
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-settle-"),
);
/** NOTIFY_SETTLE for this host, and the board's wait under it (SETTLE.ms.board × FACTOR). */
const FACTOR = 0.1;
const BOARD_MS = 60_000 * FACTOR;
let failures = 0;

const expect: (c: boolean, msg: string) => asserts c = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq = (a: unknown, b: unknown, what: string): void =>
  expect(
    JSON.stringify(a) === JSON.stringify(b),
    `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );
async function check(name: string, fn: () => Promise<void>) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS settle: ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL settle: ${name}: ${(e as Error).message}`);
  }
}
const sh = (cmd: string, args: string[], cwd?: string) =>
  new Promise<ShResult>((resolve) =>
    execFile(
      cmd,
      args,
      { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout, stderr) =>
        resolve({
          code: err !== null ? ((err.code as number | undefined) ?? 1) : 0,
          stdout,
          stderr,
        }),
    ),
  );
async function git(cwd: string, ...args: string[]) {
  const r = await sh("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
async function ok<T>(
  method: string,
  path: string,
  opts: { auth?: string; body?: unknown } = {},
): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      authorization: opts.auth ?? `Bearer ${TOKEN}`,
      ...(opts.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : null,
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return (text !== "" ? JSON.parse(text) : null) as T;
}
const bearer = (a: Account) => `Bearer ${a.token}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Polls `fn` until it answers (false or null: not yet). */
async function until<T>(
  what: string,
  fn: () => Promise<T | false | null>,
  ms = 60_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== false && v !== null) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn(process.execPath, oldGateway(), {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_NOTIFY_SETTLE: String(FACTOR),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) =>
      reject(new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}`)),
    );
  });
  return child;
}

async function main() {
  const server = process.argv.includes("--serve") ? await serve() : null;
  const R = `st${Date.now().toString(36)}`;
  const mk = (name: string) =>
    ok<Account>("POST", "/api/principals", {
      body: { name: `${name}-${R}`, kind: "agent" },
    });
  const [pat, kit, lou] = [await mk("pat"), await mk("kit"), await mk("lou")];
  const repo = `settle-${R}`;
  await ok("POST", "/api/repos", {
    body: { name: repo, writers: [pat.name], readers: [kit.name, lou.name] },
  });
  const remote = `http://${pat.name}:${encodeURIComponent(pat.token)}@127.0.0.1:${PORT}/acceptance/${repo}.git`;
  const work = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", work);
  await git(work, "config", "user.email", "pat@agents.invalid");
  await git(work, "config", "user.name", pat.name);
  const put = (p: string, s: string) => {
    mkdirSync(join(work, p, ".."), { recursive: true });
    writeFileSync(join(work, p), s);
  };
  // kit's card and lou's card in the todo column: lou's on top (rank 1), kit's under it (rank 2).
  const card = (who: Account, title: string, rank: number) =>
    `---\nstate: todo\nrank: ${rank}\nassignees: [${who.name}]\n---\n# ${title}\n`;
  const push = async (msg: string) => {
    await git(work, "add", ".");
    await git(work, "commit", "-qm", msg);
    await git(work, "push", "-q", remote, "main");
  };
  const threads = (a: Account) =>
    ok<Thread[]>("GET", "/api/v3/notifications?all=true", { auth: bearer(a) });
  const unread = async (a: Account) =>
    (await threads(a)).filter((t) => t.unread);
  const take = (a: Account) =>
    ok<Taken>("GET", "/api/v3/notifications?wait=0", { auth: bearer(a) });
  /** Everything settled for `a` read and acknowledged: a clean start for the next step. */
  const clear = async (a: Account) => {
    const d = (await take(a)).delivery;
    if (d !== null)
      await ok("POST", `/api/v3/notifications/deliveries/${d.id}/ack`, {
        auth: bearer(a),
      });
    await ok("PUT", "/api/v3/notifications", { auth: bearer(a), body: {} });
  };

  try {
    put(
      ".githost/config",
      "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
    );
    put("STATUS.md", "# Settle\n");
    // The first push builds the issue index, which tells no one (a rebuild isn't a change): the
    // cards come in the next.
    await push("Config");
    await until("the record's first build", async () => {
      const r = await fetch(
        `${BASE}/api/repos/${encodeURIComponent(`acceptance/${repo}`)}/record`,
        {
          headers: { authorization: `Bearer ${TOKEN}` },
        },
      );
      const j = (await r.json()) as {
        pending?: boolean;
        built_from?: string | null;
      };
      return r.status === 200 &&
        j.pending !== true &&
        j.built_from !== undefined
        ? true
        : null;
    });
    put("issues/lous-card.md", card(lou, "Lou's card", 1));
    put("issues/kits-card.md", card(kit, "Kit's card", 2));
    await push("Two cards");
    // Each assignee hears of their assignment once it settles; then both start clean.
    for (const a of [kit, lou])
      await until(`${a.name}'s assignment`, async () =>
        (await unread(a)).some((t) => t.reason === "assign") ? true : null,
      );
    await clear(kit);
    await clear(lou);

    await check(
      "a card dragged to the top of its column and back before it settles tells no one",
      async () => {
        put("issues/kits-card.md", card(kit, "Kit's card", 0));
        await push("Kit's card to the top");
        put("issues/kits-card.md", card(kit, "Kit's card", 2));
        await push("Kit's card back");
        // Past the board's wait, with room for the record pass to read both pushes.
        await sleep(BOARD_MS * 2 + 4_000);
        for (const a of [kit, lou]) {
          eq(await unread(a), [], `${a.name}'s unread threads`);
          eq((await take(a)).delivery, null, `${a.name}'s take`);
        }
      },
    );

    await check(
      'a card left at the top tells its assignee "you\'re next" once, and the card it passed "no longer next"',
      async () => {
        put("issues/kits-card.md", card(kit, "Kit's card", 0));
        await push("Kit's card to the top, to stay");
        const d = await until("kit's delivery", async () => {
          const t = (await take(kit)).delivery;
          return t !== null ? t : null;
        });
        eq(
          d.lines.map((l) => [l.reason, l.subject.path, l.change]),
          [["next", "issues/kits-card.md", `you're next by ${pat.name}`]],
          "kit's one line",
        );
        await ok("POST", `/api/v3/notifications/deliveries/${d.id}/ack`, {
          auth: bearer(kit),
        });
        const louTold = await until("lou's thread", async () => {
          const u = await unread(lou);
          return u.length > 0 ? u : null;
        });
        eq(
          louTold.map((t) => [t.reason, t.subject.title]),
          [["next", "Lou's card"]],
          "lou's one thread",
        );
        // Nothing more for kit: the one delivery was the whole of it.
        await sleep(BOARD_MS + 2_000);
        eq((await take(kit)).delivery, null, "kit's next take");
      },
    );
  } finally {
    if (server !== null && server.pid !== undefined) {
      try {
        process.kill(-server.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(failures === 0 ? "all passed" : `${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

await main();

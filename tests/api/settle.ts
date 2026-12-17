#!/usr/bin/env node
// Notifications settle (apps/repo/src/inbox/slots/slots-ops.ts), end to end through real pushes to
// issue files on a board: a card dragged to the top of an agent's column and back within the settle
// window tells that agent nothing; left at the top, it tells them "you're next", once.
//
// It serves its own serve:system, whose waits are production's (the board's is a minute), so a run
// takes a few minutes; nothing else in test:api waits on a board. run.ts runs it as part "settle".
//   node tests/api/settle.ts --serve
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Account, type System } from "./system.ts";
import type { ShResult } from "./types.ts";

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

if (!process.argv.includes("--serve")) {
  console.error("usage: node tests/api/settle.ts --serve");
  process.exit(2);
}
const TOKEN = randomBytes(16).toString("hex");
const tmp = mkdtempSync(join(tmpdir(), "githost-settle-"));
/** The board's settle wait (slots-ops.ts SETTLE_MS.board). */
const BOARD_MS = 60_000;
let system: System;
let BASE = "";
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

async function main() {
  const R = `st${Date.now().toString(36)}`;
  const mk = (name: string) => system.acceptanceAgent(`${name}-${R}`);
  const [pat, kit, lou] = [await mk("pat"), await mk("kit"), await mk("lou")];
  const bare = (a: Account) => a.login.slice(a.login.indexOf("/") + 1);
  const repo = `settle-${R}`;
  await ok("POST", "/acceptance/repos", {
    body: { name: repo, writers: [bare(pat)], readers: [bare(kit), bare(lou)] },
  });
  const remote = system.remote(`acceptance/${repo}`, pat);
  const work = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", work);
  await git(work, "config", "user.email", `${pat.login}@agents.invalid`);
  await git(work, "config", "user.name", bare(pat));
  const put = (p: string, s: string) => {
    mkdirSync(join(work, p, ".."), { recursive: true });
    writeFileSync(join(work, p), s);
  };
  // kit's card and lou's card in the todo column: lou's on top (rank 1), kit's under it (rank 2).
  const card = (who: Account, title: string, rank: number) =>
    `---\nstate: todo\nrank: ${rank}\nassignees: [${who.login}]\n---\n# ${title}\n`;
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

  {
    put(
      ".githost/config",
      "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
    );
    put("STATUS.md", "# Settle\n");
    // The first push builds the issue index, which tells no one (a rebuild isn't a change): the
    // cards come in the next.
    await push("Config");
    await until("the record's first build", async () => {
      const r = await fetch(`${BASE}/api/repos/acceptance/${repo}/record`, {
        headers: { authorization: bearer(pat) },
      });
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
      await until(
        `${a.login}'s assignment`,
        async () =>
          (await unread(a)).some((t) => t.reason === "assign") ? true : null,
        BOARD_MS * 6,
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
          eq(await unread(a), [], `${a.login}'s unread threads`);
          eq((await take(a)).delivery, null, `${a.login}'s take`);
        }
      },
    );

    await check(
      'a card left at the top tells its assignee "you\'re next" once, and the card it passed "no longer next"',
      async () => {
        put("issues/kits-card.md", card(kit, "Kit's card", 0));
        await push("Kit's card to the top, to stay");
        const d = await until(
          "kit's delivery",
          async () => {
            const t = (await take(kit)).delivery;
            return t !== null ? t : null;
          },
          BOARD_MS * 3,
        );
        eq(
          d.lines.map((l) => [l.reason, l.subject.path, l.change]),
          // The line says "you're next" (docs/program/issues.md:131); it names no mover.
          [["next", "issues/kits-card.md", "you're next"]],
          "kit's one line",
        );
        await ok("POST", `/api/v3/notifications/deliveries/${d.id}/ack`, {
          auth: bearer(kit),
        });
        const louTold = await until(
          "lou's thread",
          async () => {
            const u = await unread(lou);
            return u.length > 0 ? u : null;
          },
          BOARD_MS * 3,
        );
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
  }
}

try {
  system = await startSystem({ tmp, port: await servePort(), token: TOKEN });
  BASE = system.base;
  try {
    await main();
  } finally {
    await system.stop();
  }
} catch (e) {
  failures++;
  console.log(`FAIL settle: setup: ${(e as Error).stack ?? String(e)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "all passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);

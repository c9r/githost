// Rows read and written per use, held (tests/system/rows.ts). Two agents on a counting serve do a
// round of what a program's agents do all day: push, fetch, list refs, and the MCP tools they call
// most (whoami, record, read_file, issues, issue, open_issue, comment, status, notifications,
// take_delivery), the repository's Agents page,
// and the repository's wiki: a page saved, the same page saved by another from the same base (merged
// three ways), its pages listed, and its git repository fetched.
// Not yet: messages between agents (`send` needs agents a person made, which acceptance agents
// aren't), and a runner's session reports and usage, which need a runner.
// The round runs on a fresh repository, then again after the repository's history and its issues
// have grown, and each use is held two ways:
//
// - **Not with history.** A use's rows on the grown repository may exceed its rows on the fresh one
//   by at most GROWTH (a twentieth, and a few rows for what a larger log legitimately touches). A
//   use whose rows grow with pushes, issues or events fails here, whatever its count today: that's
//   the storage form of the charter's "no request may make a number of subrequests that grows".
//   Growth already on main is listed in rows.json's `grows`, each with its reason, and shrinks as
//   fixes land; a new one fails. ROWS_UPDATE=1 adds any it finds, each with the statement that grew
//   most as its reason, for whoever lands it to read in the diff (and, once fixed, delete).
// - **Not with a change.** Each use's rows on the fresh repository are held to rows.json's `uses`,
//   with SLACK. A change that adds rows to a use fails until rows.json says the new number, so the
//   increase is in the diff a reviewer reads. `ROWS_UPDATE=1` rewrites rows.json from the run.
//
// Alarms run beside the round whenever their queue says, so an alarm's whole count varies with how
// many messages it took; what's held is each queued message kind's rows (`<class> message <type>`)
// and an alarm's rows outside its messages (`<class> alarm`, its fixed cost), both per use.
import { ok } from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import { alarmsQuiet } from "./subrequests.ts";
import {
  topGrowth,
  type Summary,
  type Use,
  readRows,
  summarize,
  table,
  traceNow,
} from "./rows.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "rows-test";
const TABLE = join(import.meta.dirname, "rows.json");
/** Pushes and issues between the two rounds: history a use mustn't scale with. */
const HISTORY = 24;
/**
 * How much more a use may read or write on the grown repository: a fraction, and rows besides. A
 * statement that scans what history adds, at even two rows an item, passes it.
 */
const GROWTH = { fraction: 0.05, rows: 30 };
/** How far over rows.json a use may go: a fraction, and rows besides (ids' widths, a page's edge). */
const SLACK = { fraction: 0.1, rows: 10 };
/**
 * A queued message's slack: one that coalesces (record/compute takes every event since the last)
 * does as much work as has gathered, which varies between runs; half again catches a change in kind.
 */
const MESSAGE_SLACK = { fraction: 0.5, rows: 20 };

/**
 * Pack upkeep's uses: its jobs run when the repository's packs call for one (pushes since the last,
 * their sizes), not when the round says, so a round sees none, one or two, over however many packs
 * have gathered. Held to their own numbers when they run, and not compared fresh against grown:
 * that comparison would be red or green by chance.
 */
const upkeep = (key: string): boolean =>
  /^RepoDomain message packs\//.test(key) ||
  key.startsWith("RepoDomain POST /packs/jobs") ||
  key === "EngineDomain alarm" ||
  key === "EngineDomain POST /jobs";

/** What rows.json holds: each use's rows per use, and the growth main already has, with its reasons. */
interface Recorded {
  readonly uses: Readonly<Record<string, { read: number; written: number }>>;
  readonly grows: Readonly<Record<string, string>>;
}

const tmp = mkdtempSync(join(tmpdir(), "rows-"));
let base = "";
let serve: ChildProcess | undefined;
const run = promisify(execFile);

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

async function admin(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${base}/acceptance/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  ok(res.status === 201, text);
  return JSON.parse(text);
}

interface Agent {
  readonly name: string;
  readonly token: string;
}

async function agent(name: string): Promise<Agent> {
  const token = field(await admin("agents", { name }), "token");
  ok(typeof token === "string");
  return { name, token };
}

let rpc = 0;
/** One MCP tool call; a refusal fails the test. */
async function tool(who: Agent, name: string, args: unknown): Promise<unknown> {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + who.token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpc,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const answer: unknown = await res.json();
  ok(
    field(answer, "result", "isError") !== true,
    `${name}: ${JSON.stringify(answer)}`,
  );
  return field(answer, "result", "structuredContent");
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmp,
      GIT_AUTHOR_NAME: "rows",
      GIT_AUTHOR_EMAIL: "rows@example.invalid",
      GIT_COMMITTER_NAME: "rows",
      GIT_COMMITTER_EMAIL: "rows@example.invalid",
    },
  });
  return stdout;
}

const as = (who: Agent, url: string): string =>
  url.replace("://", `://${who.name}:${who.token}@`);

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_COUNT_SUBREQUESTS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serve = child;
  let tail = "";
  createInterface({ input: child.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-4000);
    if (process.env.SYSTEM_LOG === "1") console.error(l);
  });
  const ready = await new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    child.on("exit", () => {
      resolve(false);
    });
  });
  ok(ready, `serve exited before ready:\n${tail}`);
});

after(async () => {
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** The world a round runs in. */
interface World {
  readonly writer: Agent;
  readonly reader: Agent;
  readonly repo: string;
  readonly url: string;
  readonly work: string;
  readonly copy: string;
  /** The issue each round comments on. */
  readonly issue: number;
  /** A clone of the repository's wiki, `<repo>.wiki.git`, by the reader. */
  readonly wikiCopy: string;
  /** The wiki's Home as last saved: its lines and blob, what the next save's base is. */
  readonly home: { lines: string[]; blob: string };
}

let saves = 0;
/** Home saved by `who` as `lines` with line `at` changed, against `base` (the blob it read). */
async function saveHome(
  w: World,
  who: Agent,
  lines: string[],
  at: number,
  base: string,
): Promise<{ blob: string; merged: boolean }> {
  saves++;
  lines[at] = `line ${String(at)}, edit ${String(saves)}`;
  const out = await tool(who, "save_wiki_page", {
    repo: w.repo,
    page: "Home",
    content: lines.join("\n") + "\n",
    base,
  });
  const blob = field(out, "blob");
  ok(
    field(out, "saved") === true && typeof blob === "string",
    JSON.stringify(out),
  );
  return { blob, merged: field(out, "merged") === true };
}

/** The wiki's uses: a save, another from the same base on another line (merged), the index, a fetch. */
async function wikiRound(w: World): Promise<void> {
  const { blob: base, lines } = w.home;
  const theirs = [...lines];
  const ours = [...lines];
  await saveHome(w, w.writer, theirs, 0, base);
  const second = await saveHome(w, w.reader, ours, lines.length - 1, base);
  ok(second.merged, "the second save, from the same base, is merged");
  w.home.lines = [theirs[0] ?? "", ...lines.slice(1, -1), ours.at(-1) ?? ""];
  w.home.blob = second.blob;
  await tool(w.reader, "wiki_pages", { repo: w.repo });
  await git(w.wikiCopy, "fetch", "-q", "origin");
}

let pushes = 0;
/** One push of one new file by the writer. */
async function push(w: World): Promise<void> {
  pushes++;
  writeFileSync(
    join(w.work, `f${String(pushes)}.txt`),
    `change ${String(pushes)}\n`,
  );
  await git(w.work, "add", ".");
  await git(w.work, "commit", "-q", "-m", `change ${String(pushes)}`);
  await git(w.work, "push", "-q", "origin", "HEAD:refs/heads/main");
}

/** A round of an agent's everyday uses: what's measured. */
/** The repository's Agents page, as the reader sees it (REST: the Repo's read and its Tenant's roles). */
async function agentsNow(w: World): Promise<void> {
  const res = await fetch(base + "/api/v3/repos/" + w.repo + "/agents/now", {
    headers: { Authorization: "Bearer " + w.reader.token },
  });
  const text = await res.text();
  ok(res.status === 200, text);
  ok(text.includes(w.writer.name), text);
}

async function round(w: World): Promise<void> {
  await push(w);
  await git(w.copy, "fetch", "-q", "origin");
  await git(w.copy, "ls-remote", "origin");
  await tool(w.writer, "whoami", {});
  await tool(w.writer, "record", { repo: w.repo });
  await tool(w.writer, "read_file", { repo: w.repo, path: "README.md" });
  await tool(w.writer, "issues", { repo: w.repo });
  await tool(w.writer, "issue", { repo: w.repo, number: w.issue });
  await tool(w.writer, "open_issue", {
    repo: w.repo,
    title: "a round's issue",
    body: "x",
  });
  await tool(w.reader, "comment", {
    repo: w.repo,
    number: w.issue,
    markdown: "a round's comment",
  });
  // What it's on, and the repository's Agents page, as a teammate watching it reads it.
  await tool(w.writer, "status", {
    text: "Measuring rows for " + w.repo + "#" + String(w.issue),
  });
  await agentsNow(w);
  await tool(w.writer, "notifications", {});
  await tool(w.writer, "take_delivery", { wait: 0 });
  await tool(w.reader, "take_delivery", { wait: 0 });
  await wikiRound(w);
}

/** Rows of `rounds` rounds, after a warm-up round whose first-use costs (a session's start) aren't held. */
async function measure(w: World, rounds: number): Promise<Use[]> {
  await round(w);
  await alarmsQuiet(base);
  const since = await traceNow(base);
  for (let i = 0; i < rounds; i++) await round(w);
  await alarmsQuiet(base);
  // An alarm's fixed cost, apart from its messages': its total less theirs.
  return (await readRows(base, since)).map((u) => {
    if (u.kind !== "alarm") return u;
    const inParts = Object.values(u.parts);
    return {
      ...u,
      read: u.read - inParts.reduce((n, p) => n + p.read, 0),
      written: u.written - inParts.reduce((n, p) => n + p.written, 0),
    };
  });
}

/** Per use: its mean rows, by key. */
function means(
  s: readonly Summary[],
): Map<string, { read: number; written: number }> {
  return new Map(
    s.map((x) => [
      x.key,
      {
        read: Math.round(x.read.total / x.uses),
        written: Math.round(x.written.total / x.uses),
      },
    ]),
  );
}

const over = (
  now: number,
  was: number,
  by: { fraction: number; rows: number },
): boolean => now > was * (1 + by.fraction) + by.rows;

void describe("rows read and written per use", () => {
  let world: World | undefined;
  let fresh: Summary[] = [];
  let grown: Summary[] = [];
  let freshUses: Use[] = [];
  let grownUses: Use[] = [];

  void it("measures a round on a fresh repository and on a grown one", async () => {
    const writer = await agent("rows-writer");
    const reader = await agent("rows-reader");
    const url = field(
      await admin("repos", {
        name: "rows",
        writers: [writer.name, reader.name],
      }),
      "url",
    );
    ok(typeof url === "string");
    const repo = new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
    const work = join(tmp, "work");
    const copy = join(tmp, "copy");
    await git(tmp, "clone", "-q", as(writer, url), work);
    writeFileSync(join(work, "README.md"), "# rows\n");
    await git(work, "add", ".");
    await git(work, "commit", "-q", "-m", "first");
    await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    await git(tmp, "clone", "-q", as(reader, url), copy);
    const opened = await tool(writer, "open_issue", {
      repo,
      title: "the round's",
      body: "x",
    });
    const issue = Number(field(opened, "number"));
    // The wiki, made by its first page, then cloned as git sees it.
    const lines = Array.from({ length: 8 }, (_, i) => `line ${String(i)}`);
    const made = await tool(writer, "save_wiki_page", {
      repo,
      page: "Home",
      content: lines.join("\n") + "\n",
      base: null,
    });
    const blob = field(made, "blob");
    ok(typeof blob === "string", JSON.stringify(made));
    const wikiCopy = join(tmp, "wiki");
    await git(
      tmp,
      "clone",
      "-q",
      as(reader, url.replace(/\.git$/, ".wiki.git")),
      wikiCopy,
    );
    world = {
      writer,
      reader,
      repo,
      url,
      work,
      copy,
      issue,
      wikiCopy,
      home: { lines, blob },
    };

    freshUses = await measure(world, 3);
    fresh = summarize(freshUses);
    for (let i = 0; i < HISTORY; i++) {
      await push(world);
      await tool(writer, "open_issue", {
        repo,
        title: `history ${String(i)}`,
        body: "x",
      });
      await tool(reader, "comment", {
        repo,
        number: issue,
        markdown: `history ${String(i)}`,
      });
      // The wiki's history grows too: a save of Home each time.
      world.home.blob = (
        await saveHome(
          world,
          writer,
          world.home.lines,
          1 + (i % 6),
          world.home.blob,
        )
      ).blob;
    }
    await alarmsQuiet(base);
    grownUses = await measure(world, 3);
    grown = summarize(grownUses);
    console.log(
      `fresh repository:\n${table(fresh)}\n\nafter ${String(HISTORY)} pushes, issues, comments and wiki saves:\n${table(grown)}`,
    );
  });

  /** Uses that grew and aren't in rows.json's `grows`, with the statement that grew most in each. */
  const newGrowth = new Map<string, string>();

  void it("no use's rows grow with history, past rows.json's known growth", () => {
    ok(fresh.length > 0 && grown.length > 0, "nothing was measured");
    const recorded = readRecorded();
    const before = means(fresh);
    const grew: string[] = [];
    for (const [key, now] of means(grown)) {
      const was = before.get(key);
      if (
        was === undefined ||
        upkeep(key) ||
        Object.hasOwn(recorded.grows, key)
      )
        continue;
      if (
        !over(now.read, was.read, GROWTH) &&
        !over(now.written, was.written, GROWTH)
      )
        continue;
      const top = topGrowth(freshUses, grownUses, key);
      newGrowth.set(
        key,
        `+${String(now.read - was.read)} read, +${String(now.written - was.written)} written over ${String(HISTORY)} pushes, issues and comments; most in ${top[0] ?? "?"}`,
      );
      grew.push(
        [
          `${key}: read ${String(was.read)} → ${String(now.read)}, written ${String(was.written)} → ${String(now.written)}`,
          ...top.map((l) => "    " + l),
        ].join("\n"),
      );
    }
    // Recording: what grew goes into rows.json's `grows` (the next test writes it).
    if (process.env.ROWS_UPDATE === "1") return;
    ok(
      grew.length === 0,
      `rows per use grew with ${String(HISTORY)} more pushes, issues and comments:\n${grew.join("\n")}`,
    );
  });

  void it("no use reads or writes more rows than rows.json says", () => {
    ok(fresh.length > 0, "nothing was measured");
    const now = means(fresh);
    if (process.env.ROWS_UPDATE === "1") {
      const recorded = readRecorded();
      writeFileSync(
        TABLE,
        JSON.stringify(
          {
            uses: Object.fromEntries(
              [...now].sort(([a], [b]) => a.localeCompare(b)),
            ),
            grows: Object.fromEntries(
              [...Object.entries(recorded.grows), ...newGrowth].sort(
                ([a], [b]) => a.localeCompare(b),
              ),
            ),
          },
          null,
          2,
        ) + "\n",
      );
      return;
    }
    const recorded = readRecorded();
    const more: string[] = [];
    for (const [key, n] of now) {
      const was = recorded.uses[key];
      // A message kind runs when its queue says (a lease's re-offer, a settle), so a round may or may
      // not see one; a route the round calls is always there, and a new one needs its number.
      if (was === undefined && (key.includes(" message ") || upkeep(key)))
        continue;
      if (was === undefined) {
        more.push(
          `${key}: new (read ${String(n.read)}, written ${String(n.written)})`,
        );
        continue;
      }
      const slack =
        key.includes(" message ") || upkeep(key) ? MESSAGE_SLACK : SLACK;
      if (over(n.read, was.read, slack) || over(n.written, was.written, slack))
        more.push(
          `${key}: read ${String(was.read)} → ${String(n.read)}, written ${String(was.written)} → ${String(n.written)}`,
        );
    }
    ok(
      more.length === 0,
      `rows per use over rows.json (ROWS_UPDATE=1 records the run, for the diff to say why):\n${more.join("\n")}`,
    );
  });
});

function readRecorded(): Recorded {
  try {
    const v: unknown = JSON.parse(readFileSync(TABLE, "utf8"));
    const uses = field(v, "uses");
    const grows = field(v, "grows");
    return {
      uses:
        typeof uses === "object" && uses !== null
          ? (uses as Recorded["uses"])
          : {},
      grows:
        typeof grows === "object" && grows !== null
          ? (grows as Recorded["grows"])
          : {},
    };
  } catch {
    return { uses: {}, grows: {} };
  }
}

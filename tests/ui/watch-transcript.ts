// Watch a session's page tail its transcript, in Chrome and WebKit (scripts/seed-runners.ts must
// have seeded the host). It opens the live session's page at the bottom, appends lines as the
// runner does (PUT /api/runner/sessions/<id>/transcript), and takes a frame after each append, so
// the frames show the transcript moving and following; then it scrolls up and appends again (it
// should stay put and offer "Jump to latest"). With --end it then stops the session and the runner
// answers, so the last frames show the page notice the end.
//
//   node tests/ui/watch-transcript.ts <seed.json> <out dir> [--engine chromium|webkit] [--width 1440] [--dark] [--end]
//
// BASE is the host (default http://127.0.0.1:8787). Frames are screencast frames (tests/ui/capture.ts).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit, type Browser } from "playwright-core";
import { capture } from "./capture.ts";

const [seedFile, out] = process.argv.slice(2);
if (seedFile === undefined || out === undefined)
  throw new Error(
    "usage: node tests/ui/watch-transcript.ts <seed.json> <out dir> [--engine …] [--width …] [--dark] [--end]",
  );
const opt = (k: string) => {
  const i = process.argv.indexOf(k);
  return i < 0 ? undefined : process.argv[i + 1];
};
const engine = opt("--engine") ?? "chromium";
const width = Number(opt("--width") ?? 1440);
const dark = process.argv.includes("--dark");
const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const seed = JSON.parse(readFileSync(seedFile, "utf8")) as {
  human: string;
  token: string;
  runners: { runnerToken: string; sessions: { live: string } };
};
const live = seed.runners.sessions.live;
const runner = seed.runners.runnerToken;
mkdirSync(out, { recursive: true });

const session = (
  (await (
    await fetch(`${BASE}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: seed.human, token: seed.token }),
    })
  ).json()) as { session: string }
).session;

/** Where the transcript ends now. */
async function end(): Promise<number> {
  const r = await fetch(
    `${BASE}/api/v3/users/builder-7/sessions/${live}/transcript?offset=0`,
    { headers: { authorization: `Bearer ${seed.token}` } },
  );
  return Number(r.headers.get("x-githost-transcript-bytes") ?? 0);
}
let n = 0;
async function append(lines: object[]) {
  const at = await end();
  const body = new TextEncoder().encode(
    lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
  );
  const r = await fetch(
    `${BASE}/api/runner/sessions/${live}/transcript?offset=${at}`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${runner}`,
        "content-type": "application/octet-stream",
      },
      body,
    },
  );
  if (!r.ok) throw new Error(`append: ${r.status} ${await r.text()}`);
}
const now = () => new Date().toISOString();
const said = (text: string) => ({
  type: "assistant",
  uuid: `w-${++n}`,
  timestamp: now(),
  cwd: "/srv/githostd/agents/builder-7",
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const tool = (name: string, input: object, result: string) => {
  const id = `toolu_w${++n}`;
  return [
    {
      type: "assistant",
      uuid: `w-${n}a`,
      timestamp: now(),
      cwd: "/srv/githostd/agents/builder-7",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id, name, input }],
      },
    },
    {
      type: "user",
      uuid: `w-${n}b`,
      timestamp: now(),
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: result }],
      },
    },
  ];
};

let browser: Browser | undefined;
try {
  browser =
    engine === "webkit"
      ? await webkit.connect(process.env.PROGRAM_WEBKIT!, { timeout: 120_000 })
      : await chromium.connectOverCDP(process.env.PROGRAM_BROWSER!, {
          timeout: 120_000,
        });
  const ctx =
    browser.contexts()[0] !== undefined && engine !== "webkit"
      ? browser.contexts()[0]!
      : await browser.newContext();
  await ctx.addCookies([
    { name: "githost_session", value: session, url: BASE },
  ]);
  const page = await ctx.newPage();
  await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  await page.goto(`${BASE}/agents/builder-7/sessions/${live}`, {
    waitUntil: "networkidle",
  });
  // Each wait is for what the next frame is meant to show, never a fixed time: the island's status
  // line, the transcript's row count, and where the page is scrolled.
  const WAIT = { timeout: 30_000 };
  const status = (start: string) =>
    page.waitForFunction(
      (s) =>
        document
          .querySelector(".tx [role=status]")
          ?.textContent.startsWith(s) === true,
      start,
      WAIT,
    );
  const rows = () =>
    page.evaluate(() => document.querySelectorAll(".tx-list > li").length);
  const atBottom = () =>
    page.waitForFunction(
      () =>
        window.scrollY + window.innerHeight >=
        document.documentElement.scrollHeight - 2,
      undefined,
      WAIT,
    );
  const scrolledTo = (y: number) =>
    page.waitForFunction(
      (t) =>
        Math.abs(
          window.scrollY -
            Math.min(
              t,
              document.documentElement.scrollHeight - window.innerHeight,
            ),
        ) <= 1,
      y,
      WAIT,
    );
  /** After an append: its rows are in (more than `before`), laid out. */
  const grown = async (before: number) => {
    await page.waitForFunction(
      (b) => document.querySelectorAll(".tx-list > li").length > b,
      before,
      WAIT,
    );
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => r(null))),
    );
  };
  // Hydrated (the live status line, not the server's "Still going"), then at the bottom.
  await status("Live");
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await atBottom();
  const shot = async (name: string) => {
    const png = await capture(page);
    writeFileSync(
      join(out, `${engine}.${dark ? "dark" : "light"}.${width}.${name}.png`),
      png,
    );
    console.log("frame", name);
  };
  await shot("0-start");
  const steps: [string, object[]][] = [
    [
      "1-said",
      [
        said(
          "The index builder keys places by their stored name. Folding it there too, then rebuilding.",
        ),
      ],
    ],
    [
      "2-tool",
      tool(
        "Edit",
        {
          file_path:
            "/srv/githostd/agents/builder-7/atlas/scripts/build-index.ts",
          old_string: "index.set(place.name, place)",
          new_string: "index.set(fold(place.name), place)",
        },
        "The file has been updated.",
      ),
    ],
    [
      "3-tool",
      tool(
        "Bash",
        { command: "pnpm build-index && pnpm test" },
        "built 48,211 places\n ✓ 14 tests passed",
      ),
    ],
  ];
  for (const [name, lines] of steps) {
    const before = await rows();
    await append(lines);
    // The new rows arrive, and the page follows them to the bottom.
    await grown(before);
    await atBottom();
    await shot(name);
  }
  // Scrolled up, the page stays where the reader is and offers the way back.
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrolledTo(0);
  const before = await rows();
  await append([said("Rebuilt. Pushing the index change next.")]);
  await grown(before);
  await page.getByRole("button", { name: "Jump to latest" }).waitFor(WAIT);
  if ((await page.evaluate(() => window.scrollY)) !== 0)
    throw new Error("the page followed new lines while its reader was away");
  const near = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight - 400,
  );
  await page.evaluate((y) => window.scrollTo(0, y), near);
  await scrolledTo(near);
  await shot("4-away");
  if (process.argv.includes("--end")) {
    await fetch(`${BASE}/api/v3/users/builder-7/sessions/${live}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${seed.token}` },
    });
    // Take jobs until this session's stop: the seed leaves others queued (planner's start), which
    // stay leased and untouched here.
    type Job = { id: string; kind: string; session: string | null };
    const take = async () =>
      (
        (await (
          await fetch(`${BASE}/api/runner/jobs/take`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${runner}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ wait: 0 }),
          })
        ).json()) as { job: Job | null }
      ).job;
    let job: Job | null = null;
    for (let i = 0; i < 10 && job === null; i++) {
      const j = await take();
      if (j === null) break;
      if (j.kind === "stop" && j.session === live) job = j;
    }
    if (job === null) throw new Error("no stop job for the live session");
    // The island reads the session's state every few polls: it notices the stop on its own.
    await status("Stopping");
    await shot("5-stopping");
    await fetch(`${BASE}/api/runner/jobs/${job.id}/ack`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${runner}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true, kept: [] }),
    });
    await fetch(
      `${BASE}/api/runner/sessions/${live}/transcript?offset=${await end()}&final=1`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${runner}` },
        body: new Uint8Array(),
      },
    );
    await status("The session has ended");
    await page.evaluate(() =>
      window.scrollTo(0, document.documentElement.scrollHeight),
    );
    await atBottom();
    await shot("6-ended");
  }
} finally {
  await browser?.close();
}

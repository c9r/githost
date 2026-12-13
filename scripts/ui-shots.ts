#!/usr/bin/env node
// `node scripts/ui-shots.ts --shoot [--states | --rows [ids] [--scales 1,2]] [--executable PATH] [--out DIR] [--only id,id] [--base URL --seed FILE]`
// `node scripts/ui-shots.ts --check [...]`
//
// Screenshot every page and state of the web UI, in light and dark, at 1440 and 390 wide,
// full page, into <program>/ui-review/<githost-sha>/ with a README index, then refresh the
// README's images in docs/screenshots/ (WebP) and their captions.
//
// It serves githost (scripts/serve.ts on a free port), seeds it (scripts/seed-demo.ts),
// signs the seeded human admin in through POST /api/session, and drives Chrome through
// playwright-core: the platform browser at $PROGRAM_BROWSER (CDP) when set, else the installed Google Chrome, or any Chromium with --executable.
// With --base and --seed it uses a host that is already running and seeded.
// --check does everything except shooting: it fetches every URL with the session cookie and
// checks its status. With neither flag it prints the shot list.
// A whole shoot (no --only) also crops every interaction state (STATE_TARGETS: rest, hover, focus,
// active, at 2x) into states/; --states shoots those alone.
// --rows crops dense text rows (ROW_TARGETS: Lately, a review timeline, a table) into rows/, one
// page load per page, the first rows of each cut out of screencast frames at 2x (--scales 1,2 for
// 1x as well), light and dark, 1440 and 390. Alone, it shoots nothing else: for checking text on
// its baseline, a mark beside a name, a row's rhythm, up close.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright-core";
import { seedCi } from "./seed-ci.ts";
import { findCommits, shots } from "./ui-pages.ts";
import type { Seed, Shot } from "./ui-pages.ts";
import type { Dispatch } from "./seed-ci.ts";
import { startFakeRunner } from "../tests/api/fake-runner.ts";
import type { FakeRunner } from "../tests/api/fake-runner.ts";

// tests/ui/shoot.ts is checked under tests/ui/tsconfig.json, with the DOM lib its page.evaluate
// functions need and this program leaves out: a static import would pull it in here without that
// lib. So it is imported by a name tsc does not follow, and given the shape of what is used here.
interface Shoot {
  capture: (
    page: Page,
    opts?: { clip?: { x: number; y: number; width: number; height: number } },
  ) => Promise<Buffer>;
  captures: { n: number };
  fullShot: (page: Page) => Promise<Buffer>;
}
const shootModule = "../tests/ui/shoot.ts";
const {
  capture,
  captures,
  fullShot: fullPng,
}: Shoot = await import(shootModule);

// What page.evaluate() callbacks run against: the page's own globals (this tsconfig has no DOM lib).
interface PageElement {
  style: { position: string };
  scrollIntoView(o: { block: string }): void;
}
interface PageImage {
  src: string;
  width: number;
  height: number;
  decode(): Promise<void>;
}
interface PageContext2D {
  fillStyle: string;
  font: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  drawImage(img: PageImage, x: number, y: number): void;
}
interface PageCanvas {
  width: number;
  height: number;
  getContext(kind: "2d"): PageContext2D | null;
  toDataURL(type: string, quality?: number): string;
}
declare const document: {
  fonts: { ready: Promise<unknown> };
  documentElement: { scrollWidth: number };
  querySelectorAll(selector: string): Iterable<PageElement>;
  createElement(tag: "canvas"): PageCanvas;
};
declare const Image: { new (): PageImage };
declare const requestAnimationFrame: (cb: () => void) => number;
declare const getComputedStyle: (el: PageElement) => { position: string };

/** The seed file demo seeding writes (scripts/seed-demo.ts); `commits` and `ci` are added here. */
interface DemoSeed extends Seed {
  token: string;
}
// A focused text field's caret blinks, so no two screencast frames agree and capture() gives up
// (the sign-in pages autofocus the name). tests/ui's normalize() hides it the same way.
const still = (page: Page) =>
  page.addStyleTag({
    content: "*, *::before, *::after { caret-color: transparent !important; }",
  });

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (k: string) => args.includes(k);
const CHECK = flag("--check");
const SHOOT = flag("--shoot");
const EXECUTABLE = opt("--executable");
const ONLY = opt("--only")?.split(",");
// --states: the interaction-state crops (STATE_TARGETS); alone, or with --only, those pages too.
const STATES_ONLY = flag("--states");
const ROWS_ONLY = flag("--rows");
// `--rows counts,labels`: those ROW_TARGETS alone.
const rowsArg = opt("--rows");
const ROW_IDS =
  rowsArg && !rowsArg.startsWith("--") ? rowsArg.split(",") : null;
const SCALES = (opt("--scales") ?? "2").split(",").map(Number);
// Dense text rows (rowShots below): a page (by shot id, so seeded paths resolve) and the rows on it.
const ROW_TARGETS = [
  {
    id: "lately",
    title: "Overview, Lately",
    shot: "needs-you",
    rows: 'section[aria-labelledby="since-h"] li.event',
  },
  {
    id: "timeline",
    title: "A review's timeline",
    shot: "pull-branch",
    rows: "li.ev",
  },
  {
    id: "table",
    title: "A table (commits)",
    shot: "commits",
    rows: "table.data tbody tr",
  },
  {
    id: "counts",
    title: "Overview, section headings with a count",
    shot: "needs-you",
    rows: "h2:has(.count)",
  },
  {
    id: "counters",
    title: "Counters (/-/ui)",
    shot: "ui",
    rows: "#counters .row",
  },
  {
    id: "labels",
    title: "Labels in a timeline",
    shot: "pull-branch",
    rows: "li.ev:has(.label)",
  },
  {
    id: "pull-rows",
    title: "Pull request list rows",
    shot: "pulls",
    rows: "li.pull-row",
  },
  {
    id: "files",
    title: "A commit's changed files",
    shot: "commit",
    rows: "ul.filelist",
  },
  {
    id: "icon-rows",
    title: "Two-line rows with a leading icon (/-/ui)",
    shot: "ui",
    rows: "li.box-row:has(> .octicon:first-child + .box-row-main > .box-row-meta)",
  },
  {
    id: "merge-checks",
    title: "A pull request's merge checks",
    shot: "pull-branch",
    rows: "ul.mb-checks",
  },
  {
    id: "history",
    title: "The Code tab's latest-commit bar (History)",
    shot: "repo",
    rows: ".box-header.latest",
  },
];
const ROWS_PER_TARGET = 6;
const THEMES: ("light" | "dark")[] = ["light", "dark"];
const WIDTHS = [1440, 390];
// Interaction-state targets (see stateShots below).
const STATE_TARGETS = [
  {
    id: "underline-nav-current",
    title: "UnderlineNav, the current tab (the reference for selected)",
    path: "/acceptance/atlas",
    frame: "nav.underline-nav",
    el: 'nav.underline-nav a[aria-current="page"]',
  },
  {
    id: "underline-nav-other",
    title: "UnderlineNav, another tab",
    path: "/acceptance/atlas",
    frame: "nav.underline-nav",
    el: "nav.underline-nav a:not([aria-current])",
  },
  {
    id: "header-section-current",
    title: "Header section, current (Repositories)",
    path: "/acceptance/atlas",
    frame: "nav.sections",
    el: 'nav.sections a[aria-current="page"]',
    ref: "underline-nav-current",
  },
  {
    id: "header-section-other",
    title: "Header section, another",
    path: "/acceptance/atlas",
    frame: "nav.sections",
    el: "nav.sections a:not([aria-current])",
  },
  {
    id: "bell-current",
    title: "Notifications bell, on /notifications",
    path: "/notifications",
    frame: ".icon-btn.notif",
    pad: 16,
    el: ".icon-btn.notif",
    ref: "underline-nav-current",
  },
  {
    id: "bell",
    title: "Notifications bell, elsewhere",
    path: "/acceptance/atlas",
    frame: ".icon-btn.notif",
    pad: 16,
    el: ".icon-btn.notif",
  },
  {
    id: "subnav-current",
    title: "SubNav, the current item",
    path: "/acceptance/atlas/issues",
    frame: "nav.subnav",
    el: 'nav.subnav a[aria-current="page"]',
    ref: "underline-nav-current",
  },
  {
    id: "subnav-other",
    title: "SubNav, another item",
    path: "/acceptance/atlas/issues",
    frame: "nav.subnav",
    el: "nav.subnav a:not([aria-current])",
  },
  {
    id: "settings-nav-current",
    title: "Settings side nav, the current item",
    path: "/settings/tokens",
    frame: ".settings-nav",
    el: '.settings-nav a[aria-current="page"]',
    ref: "underline-nav-current",
  },
  {
    id: "settings-nav-other",
    title: "Settings side nav, another item",
    path: "/settings/tokens",
    frame: ".settings-nav",
    el: ".settings-nav a:not([aria-current])",
  },
  {
    id: "settings-nav-390-current",
    title: "Settings nav at 390 (tabs), the current item",
    width: 390,
    path: "/settings/agents",
    frame: ".settings-nav ul",
    el: '.settings-nav a[aria-current="page"]',
    ref: "underline-nav-current",
  },
  {
    id: "drawer-current",
    title: "Header drawer at 390, the current section",
    width: 390,
    path: "/acceptance/atlas",
    open: "details.drawer > summary",
    frame: ".drawer .nav-list",
    el: '.drawer .nav-list a[aria-current="page"]',
    ref: "underline-nav-current",
  },
  {
    id: "button-primary",
    title: "Primary button",
    path: "/settings/tokens",
    frame: ".page-header-actions .btn-primary",
    pad: 16,
    el: ".page-header-actions .btn-primary",
  },
  {
    id: "button",
    title: "Secondary button (an issues filter menu toggle)",
    path: "/acceptance/atlas/issues",
    frame: "details.menu > summary.btn:not(.btn-primary)",
    pad: 16,
    el: "details.menu > summary.btn:not(.btn-primary)",
  },
  {
    id: "menu-item",
    title: "Menu item, in the open account menu",
    path: "/acceptance/atlas",
    open: ".avatar-menu > summary",
    frame: ".avatar-menu .menu-panel",
    pad: 12,
    el: ".avatar-menu .menu-list a",
  },
  {
    id: "table-row",
    title: "Table row (commits)",
    path: "/acceptance/atlas/commits",
    frame: "table.data tbody tr",
    pad: 4,
    el: "table.data tbody tr a[href*='/commit/']",
    rowHover: true,
  },
  {
    id: "table-row-1024",
    title: "Table row (commits) at 1024: the pusher column keeps its names",
    width: 1024,
    path: "/acceptance/atlas/commits",
    frame: "table.data tbody tr",
    pad: 4,
    el: "table.data tbody tr a[href*='/commit/']",
    rowHover: true,
  },
  {
    id: "table-row-390",
    title: "Table row (commits) at 390, as a card",
    width: 390,
    path: "/acceptance/atlas/commits",
    frame: "table.data tbody tr",
    pad: 4,
    el: "table.data tbody tr a[href*='/commit/']",
    rowHover: true,
  },
];
const STATES = ["rest", "hover", "focus", "active"];

if (!CHECK && !SHOOT) {
  console.log(
    "Pass --shoot to shoot or --check to check. The shot list (review ids come from the seed):\n",
  );
  for (const s of shots({
    human: "<human>",
    reviews: new Proxy<Record<string, string>>(
      {},
      { get: (_, k) => `<${String(k)}>` },
    ),
    commits: new Proxy<Record<string, string>>(
      {},
      { get: (_, k) => `<${String(k)}>` },
    ),
    merged: { oid: "<merged>", method: "merge" },
  }))
    console.log(
      `${s.id.padEnd(22)} ${s.path}${s.auth === false ? "   (signed out)" : ""}`,
    );
  console.log(
    `\n${THEMES.length} themes x ${WIDTHS.length} widths, full page.`,
  );
  process.exit(0);
}

const sha = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const dirty =
  execFileSync("git", ["status", "--porcelain", "--", "apps/web"], {
    cwd: root,
    encoding: "utf8",
  }).trim() !== "";
const out = resolve(
  opt("--out") ??
    join(
      process.env.PROGRAM_DIR ?? join(root, "..", "program"),
      "ui-review",
      sha.slice(0, 12) + (dirty ? "-dirty" : ""),
    ),
);
const TOKEN = process.env.ACCEPTANCE_TOKEN || `shots-${process.pid}`;
let BASE = opt("--base");
let seedFile = opt("--seed");
let server: ChildProcessByStdio<null, Readable, Readable> | undefined;
let browser: Browser | undefined;
let runner: FakeRunner<Dispatch> | undefined;
// The seed's temp dir: its path is printed when made, and it is removed on every exit path
// (success, failure, SIGINT, SIGTERM, SIGHUP), so a crashed run leaves nothing behind.
let work: string | null = null;
const removeWork = () => {
  if (!work) return;
  const w = work;
  work = null;
  try {
    rmSync(w, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    console.error(`could not remove ${w}: ${(e as Error).message}`);
  }
};
process.on("exit", () => {
  server?.kill("SIGTERM");
  removeWork();
});
// On a signal the browser is closed first (at most 5 s), so no Chrome outlives the run.
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.once(sig, () =>
    Promise.race([
      browser?.close(),
      new Promise<void>((r) => setTimeout(r, 5000)),
    ])
      .catch(() => {})
      .finally(() => process.exit(code)),
  );

try {
  if (!BASE) {
    const port = process.env.PORT ? Number(process.env.PORT) : await freePort();
    BASE = `http://127.0.0.1:${port}`;
    // CI's runner side is played by the seed (scripts/seed-ci.ts) through a stand-in runner.
    runner = await startFakeRunner<Dispatch>();
    server = spawn(process.execPath, [join(root, "scripts/serve.ts")], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: TOKEN,
        GITHOST_DEV_CLOCK: "1",
        RUNNER_URL: runner.url,
        INTERNAL_SECRET: runner.secret,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stderr.pipe(process.stderr);
    await new Promise<void>((ok, bad) => {
      createInterface({ input: server!.stdout }).on(
        "line",
        (l) => l.includes("ready") && ok(),
      );
      server!.on("exit", (c) => bad(new Error(`serve exited (${c})`)));
    });
    // Just after "ready" the first requests can be canceled while the web worker connects: warm up first.
    for (let i = 0; i < 30; i++) {
      if (
        await fetch(`${BASE}/signin`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      await new Promise((ok) => setTimeout(ok, 500));
    }
    await new Promise((ok) => setTimeout(ok, 2000));
    console.error(`serving ${BASE}`);
  }
  if (!seedFile) {
    work = mkdtempSync(join(tmpdir(), "githost-shots-"));
    console.error(`temp dir ${work}`);
    const r = spawnSync(
      process.execPath,
      [join(root, "scripts/seed-demo.ts"), work],
      {
        env: { ...process.env, BASE, ACCEPTANCE_TOKEN: TOKEN },
        encoding: "utf8",
      },
    );
    if (r.status !== 0)
      throw new Error(
        `seed failed:\n${r.stdout.split("\n").slice(-6).join("\n")}\n${r.stderr.replace(/^.*xcrun_db.*\n/gm, "")}`,
      );
    seedFile = join(work, "seed.json");
    if (runner) {
      const demo: DemoSeed = JSON.parse(readFileSync(seedFile, "utf8"));
      demo.ci = await seedCi({
        base: BASE,
        admin: TOKEN,
        human: { name: demo.human, token: demo.token },
        runner,
      });
      writeFileSync(seedFile, JSON.stringify(demo, null, 2));
    }
    console.error("seeded");
  }
  const seed: DemoSeed = JSON.parse(readFileSync(seedFile, "utf8"));
  const session = await post("/api/session", {
    name: seed.human,
    token: seed.token,
  });
  const cookie = `githost_session=${session.session}`;
  seed.commits = await findCommits(BASE, seed, cookie);
  if (!ONLY || ONLY.some((id) => id.startsWith("search")))
    await waitForIndex(cookie);

  const list =
    (STATES_ONLY || ROWS_ONLY) && !ONLY
      ? []
      : shots(seed).filter((s) => !ONLY || ONLY.includes(s.id));
  let bad = 0;
  for (const s of list) {
    const res = await fetch(BASE + s.path, {
      headers: s.auth === false ? {} : { cookie },
      redirect: "manual",
    });
    const want = s.status ?? 200;
    if (res.status !== want) {
      bad++;
      console.error(
        `FAIL ${s.id}: ${s.path} -> ${res.status}, expected ${want}`,
      );
    } else if (CHECK) console.error(`ok   ${s.id}`);
  }
  if (CHECK) {
    console.error(
      bad
        ? `${bad} of ${list.length} failed`
        : `all ${list.length} pages answer as expected`,
    );
    process.exitCode = bad ? 1 : 0;
  } else {
    mkdirSync(out, { recursive: true });
    const { chromium } = await import("playwright-core");
    browser =
      process.env.PROGRAM_BROWSER && !EXECUTABLE
        ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER) // the platform's headless Chrome, outside the sandbox
        : await chromium.launch(
            EXECUTABLE ? { executablePath: EXECUTABLE } : { channel: "chrome" },
          );
    // Every image is a screencast frame (tests/ui/shoot.ts capture()), never a screenshot: a
    // screenshot holds a display-sleep assertion that keeps the owner's display awake. Pages taller
    // than the viewport are strips, one frame per window-height, stitched.
    const fullShot = async (page: Page, path: string) => {
      // No caret: a page that focuses an input on load (sign-in, search) blinks it, and then no two
      // frames agree. The focus ring still shows.
      await page.addStyleTag({
        content:
          "html { scrollbar-width: none; } html::-webkit-scrollbar { display: none; } * { caret-color: transparent !important; }",
      });
      writeFileSync(path, await fullPng(page));
    };
    for (const theme of THEMES)
      for (const width of WIDTHS) {
        const ctx = await browser!.newContext({
          viewport: { width, height: width < 600 ? 844 : 900 },
          colorScheme: theme,
          reducedMotion: "reduce",
        });
        for (const s of list) {
          await ctx.clearCookies();
          if (s.auth !== false)
            await ctx.addCookies([
              { name: "githost_session", value: session.session, url: BASE },
            ]);
          const page = await ctx.newPage();
          const res = await page.goto(BASE + s.path, { waitUntil: "load" });
          await page.evaluate(() => document.fonts.ready);
          // Let layout and paint settle: two animation frames.
          await page.evaluate(
            () =>
              new Promise<void>((r) =>
                requestAnimationFrame(() => requestAnimationFrame(() => r())),
              ),
          );
          if (res?.status() !== (s.status ?? 200)) {
            bad++;
            console.error(`FAIL ${s.id} ${theme} ${width}: ${res?.status()}`);
          }
          // No page scrolls sideways at any width (390 especially): wide content scrolls in its own frame.
          const sw = await page.evaluate(
            () => document.documentElement.scrollWidth,
          );
          if (sw > width) {
            bad++;
            console.error(
              `FAIL ${s.id} ${theme} ${width}: the page is ${sw}px wide, wider than the viewport`,
            );
          }
          if (s.focus) {
            await page.keyboard.press("Tab");
            const el = page.locator(s.focus).first();
            // At 390 the header's search sits in the drawer: a hidden target is skipped, not failed.
            if (!(await el.isVisible())) {
              console.error(
                `skip ${s.id} ${theme} ${width}: ${s.focus} isn't visible`,
              );
              await page.close();
              continue;
            }
            await el.focus();
            await el.scrollIntoViewIfNeeded();
          }
          await still(page);
          const shot = join(out, `${s.id}.${theme}.${width}.png`);
          if (s.focus) writeFileSync(shot, await capture(page));
          else await fullShot(page, shot);
          await page.close();
        }
        await ctx.close();
        console.error(`shot ${theme} ${width}`);
      }
    if (list.length) {
      writeReadme(out, list, sha, dirty);
      console.error(
        `${list.length * THEMES.length * WIDTHS.length} shots in ${out}${bad ? `, ${bad} failed` : ""}`,
      );
    }
    if (ROWS_ONLY)
      bad += await rowShots(out, session.session, sha, shots(seed));
    else {
      if (!ONLY && !STATES_ONLY) await readmeImages(out, sha);
      if (!ONLY || STATES_ONLY)
        bad += await stateShots(out, session.session, sha);
    }
    process.exitCode = bad ? 1 : 0;
  }
} finally {
  if (browser)
    console.error(`ui-shots: ${captures.n} captures, all screencast frames`);
  await browser?.close();
  server?.kill("SIGTERM");
  runner?.close();
  removeWork();
}

/**
 * Interaction states, cropped at 2x: each target in rest, hover, keyboard focus and active (mouse
 * held down), light and dark, at 1440 (or the target's `width`). `frame` is the crop (the target with its siblings, so a
 * selected item is seen beside unselected ones); `el` is the one put in each state. `ref` names
 * the system's reference for the role, to compare against (underline-nav's current tab for every
 * "selected" mark). Writes states/<id>.<state>.<theme>.png and a sheet per target,
 * states/<id>.png (states across, light above dark), and states/README.md.
 */

async function stateShots(
  dir: string,
  sessionId: string,
  sha: string,
): Promise<number> {
  const base = BASE;
  if (base === undefined) throw new Error("stateShots: BASE is not set");
  const sdir = join(dir, "states");
  mkdirSync(sdir, { recursive: true });
  let bad = 0;
  const done: string[] = [];
  for (const theme of THEMES)
    for (const width of [
      ...new Set(STATE_TARGETS.map((t) => t.width ?? 1440)),
    ]) {
      const ctx = await browser!.newContext({
        viewport: { width, height: width < 600 ? 844 : 900 },
        deviceScaleFactor: 2,
        colorScheme: theme,
        reducedMotion: "reduce",
      });
      await ctx.addCookies([
        { name: "githost_session", value: sessionId, url: base },
      ]);
      for (const t of STATE_TARGETS.filter((t) => (t.width ?? 1440) === width))
        for (const state of STATES) {
          const page = await ctx.newPage();
          try {
            await page.goto(base + t.path, { waitUntil: "load" });
            await page.evaluate(() => document.fonts.ready);
            await page.mouse.move(width - 1, width < 600 ? 843 : 899);
            if (t.open) await page.locator(t.open).first().click();
            const el = page.locator(t.el).first();
            // A row's state is the row's: hover the row itself, focus and press its link.
            const target =
              t.rowHover && state === "hover"
                ? page.locator(t.frame).first()
                : el;
            if (!(await el.isVisible()))
              throw new Error(`${t.el} isn't visible`);
            await el.scrollIntoViewIfNeeded();
            if (state === "hover") await target.hover();
            if (state === "focus") {
              await page.keyboard.press("Shift");
              await el.focus();
            }
            if (state === "active") {
              await el.hover();
              await page.mouse.down();
            }
            await page.evaluate(
              () =>
                new Promise<void>((r) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => r())),
                ),
            );
            const box = await page.locator(t.frame).first().boundingBox();
            const pad = t.pad ?? 8;
            const x = Math.max(0, box!.x - pad);
            const clip = {
              x,
              y: Math.max(0, box!.y - pad),
              width: Math.min(width - x, box!.width + 2 * pad),
              height: box!.height + 2 * pad,
            };
            await still(page);
            writeFileSync(
              join(sdir, `${t.id}.${state}.${theme}.png`),
              await capture(page, { clip }),
            );
            done.push(`${t.id}.${state}.${theme}`);
          } catch (e) {
            bad++;
            console.error(
              `FAIL state ${t.id} ${state} ${theme}: ${(e as Error).message.split("\n")[0]}`,
            );
          } finally {
            await page.close();
          }
        }
      await ctx.close();
    }
  // A sheet per target: states across, light above dark, each labeled.
  const page = await browser!.newPage();
  for (const t of STATE_TARGETS) {
    const cells = THEMES.map((theme) =>
      STATES.map((state) => {
        const f = join(sdir, `${t.id}.${state}.${theme}.png`);
        return done.includes(`${t.id}.${state}.${theme}`)
          ? {
              label: `${state} · ${theme}`,
              b64: readFileSync(f).toString("base64"),
            }
          : null;
      }),
    );
    const url = await page.evaluate(
      async (cells: ({ label: string; b64: string } | null)[][]) => {
        const rows: ({ img: PageImage; label: string } | null)[][] = [];
        for (const row of cells)
          rows.push(
            await Promise.all(
              row.map(async (c) => {
                if (!c) return null;
                const img = new Image();
                img.src = `data:image/png;base64,${c.b64}`;
                await img.decode();
                return { img, label: c.label };
              }),
            ),
          );
        const gap = 16,
          lh = 28;
        const w = Math.max(
          1,
          ...rows
            .flat()
            .filter(Boolean)
            .map((c) => c!.img.width),
        );
        const h = Math.max(
          1,
          ...rows
            .flat()
            .filter(Boolean)
            .map((c) => c!.img.height),
        );
        const c = document.createElement("canvas");
        const first = rows[0];
        if (!first) throw new Error("state sheet: no rows");
        c.width = gap + (w + gap) * first.length;
        c.height = gap + (h + lh + gap) * rows.length;
        const g = c.getContext("2d")!;
        g.fillStyle = "#888";
        g.fillRect(0, 0, c.width, c.height);
        g.font = "20px sans-serif";
        rows.forEach((row, i) =>
          row.forEach((cell, j) => {
            const x = gap + j * (w + gap),
              y = gap + i * (h + lh + gap);
            g.fillStyle = "#fff";
            g.fillText(cell ? cell.label : "missing", x, y + 20);
            if (cell) g.drawImage(cell.img, x, y + lh);
          }),
        );
        return c.toDataURL("image/png");
      },
      cells,
    );
    writeFileSync(
      join(sdir, `${t.id}.png`),
      Buffer.from(url.slice(url.indexOf(",") + 1), "base64"),
    );
  }
  await page.close();
  const rows = STATE_TARGETS.map(
    (t) =>
      `| ${t.title} | \`${t.path}\` | ${t.ref ? `compare [${t.ref}](${t.ref}.png)` : ""} | [sheet](${t.id}.png) · ${THEMES.flatMap((th) => STATES.map((st) => `[${st} ${th}](${t.id}.${st}.${th}.png)`)).join(" · ")} |`,
  );
  writeFileSync(
    join(sdir, "README.md"),
    `# Interaction states at githost ${sha.slice(0, 12)}\n\nTaken ${new Date().toISOString().slice(0, 16)}Z by \`scripts/ui-shots.ts\` (\`--states\` for these alone): 1440 wide (390 where the target says so) at 2x, light and dark; each target at rest, hovered, keyboard-focused and active (mouse held down), cropped to its frame. The sheets put the states across, light above dark. Check each against [CHECKLIST.md](../../CHECKLIST.md) "States".\n\n| Target | Page | Reference | Crops |\n|---|---|---|---|\n${rows.join("\n")}\n`,
  );
  console.error(
    `${done.length} state crops in ${sdir}${bad ? `, ${bad} failed` : ""}`,
  );
  return bad;
}

/**
 * Dense text rows, up close: for each ROW_TARGETS page, one load per theme, width and scale, then
 * the first ROWS_PER_TARGET rows, each scrolled to the middle and cut out of a screencast frame
 * (capture with a clip). Writes rows/<id>.<n>.<theme>.<width>@<scale>x.png and rows/README.md.
 */
async function rowShots(
  dir: string,
  sessionId: string,
  sha: string,
  all: Shot[],
): Promise<number> {
  const base = BASE;
  if (base === undefined) throw new Error("rowShots: BASE is not set");
  const rdir = join(dir, "rows");
  mkdirSync(rdir, { recursive: true });
  let bad = 0;
  const done: string[] = [];
  for (const scale of SCALES)
    for (const theme of THEMES)
      for (const width of WIDTHS) {
        const ctx = await browser!.newContext({
          viewport: { width, height: width < 600 ? 844 : 900 },
          deviceScaleFactor: scale,
          colorScheme: theme,
          reducedMotion: "reduce",
        });
        await ctx.addCookies([
          { name: "githost_session", value: sessionId, url: base },
        ]);
        for (const t of ROW_TARGETS.filter(
          (t) => !ROW_IDS || ROW_IDS.includes(t.id),
        )) {
          const path = all.find((s) => s.id === t.shot)?.path;
          const page = await ctx.newPage();
          try {
            if (!path) throw new Error(`no shot "${t.shot}"`);
            await page.goto(base + path, { waitUntil: "load" });
            await page.evaluate(() => document.fonts.ready);
            await page.mouse.move(width - 1, 1);
            // Sticky headers would cover a row scrolled under them.
            await page.evaluate(() => {
              for (const el of document.querySelectorAll("body *"))
                if (getComputedStyle(el).position === "sticky")
                  el.style.position = "static";
            });
            const rows = page.locator(t.rows);
            const n = Math.min(ROWS_PER_TARGET, await rows.count());
            if (!n) throw new Error(`no rows match ${t.rows}`);
            for (let i = 0; i < n; i++) {
              const row = rows.nth(i);
              await row.evaluate((el) =>
                el.scrollIntoView({ block: "center" }),
              );
              await page.evaluate(
                () =>
                  new Promise<void>((r) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => r()),
                    ),
                  ),
              );
              const box = await row.boundingBox();
              const pad = 6;
              const name = `${t.id}.${i + 1}.${theme}.${width}@${scale}x.png`;
              await still(page);
              writeFileSync(
                join(rdir, name),
                await capture(page, {
                  clip: {
                    x: box!.x - pad,
                    y: box!.y - pad,
                    width: box!.width + 2 * pad,
                    height: box!.height + 2 * pad,
                  },
                }),
              );
              done.push(name);
            }
          } catch (e) {
            bad++;
            console.error(
              `FAIL rows ${t.id} ${theme} ${width} @${scale}x: ${(e as Error).message.split("\n")[0]}`,
            );
          } finally {
            await page.close();
          }
        }
        await ctx.close();
      }
  const rows = ROW_TARGETS.filter(
    (t) => !ROW_IDS || ROW_IDS.includes(t.id),
  ).map(
    (t) =>
      `| ${t.title} | \`${t.rows}\` | ${done
        .filter((f) => f.startsWith(`${t.id}.`))
        .map((f) => `[${f.slice(t.id.length + 1, -4)}](${f})`)
        .join(" · ")} |`,
  );
  writeFileSync(
    join(rdir, "README.md"),
    `# Dense rows at githost ${sha.slice(0, 12)}\n\nTaken ${new Date().toISOString().slice(0, 16)}Z by \`scripts/ui-shots.ts --rows\`: the first ${ROWS_PER_TARGET} rows of each page, light and dark, 1440 and 390, at ${SCALES.map((s) => `${s}x`).join(" and ")}, each cut out of one screencast frame. Check text on its baseline, marks beside names, and each row's rhythm.\n\n| Rows | Selector | Crops (row.theme.width@scale) |\n|---|---|---|\n${rows.join("\n")}\n`,
  );
  console.error(
    `${done.length} row crops in ${rdir}${bad ? `, ${bad} failed` : ""}`,
  );
  return bad;
}

/** The README's seven images, as WebP (Chrome's canvas encodes them; no image library needed), and their captions' SHAs. */
async function readmeImages(dir: string, sha: string) {
  const page = await browser!.newPage();
  const webp = async (from: string, to: string, maxHeight?: number) => {
    const b64 = readFileSync(join(dir, from)).toString("base64");
    const url = await page.evaluate(
      async ({
        b64,
        maxHeight,
      }: {
        b64: string;
        maxHeight?: number | undefined;
      }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = Math.min(img.height, maxHeight ?? img.height);
        c.getContext("2d")!.drawImage(img, 0, 0);
        return c.toDataURL("image/webp", 0.85);
      },
      { b64, maxHeight },
    );
    writeFileSync(
      join(root, "docs/screenshots", to),
      Buffer.from(url.slice(url.indexOf(",") + 1), "base64"),
    );
  };
  // The Overview, a Record home and the pull request page, light and dark, and the pull request page on a phone.
  await webp("needs-you.light.1440.png", "overview.light.1440.webp");
  await webp("needs-you.dark.1440.png", "overview.dark.1440.webp");
  await webp("record.light.1440.png", "record.light.1440.webp");
  await webp("record.dark.1440.png", "record.dark.1440.webp");
  await webp("pull-branch.light.1440.png", "pull.light.1440.webp");
  await webp("pull-branch.dark.1440.png", "pull.dark.1440.webp");
  await webp("pull-branch.dark.390.png", "pull.dark.390.webp", 3200);
  await page.close();
  const readme = join(root, "README.md");
  const text = readFileSync(readme, "utf8");
  const [before, rest] = [
    text.slice(0, text.indexOf("## What it looks like")),
    text.slice(text.indexOf("## What it looks like")),
  ];
  const end = rest.indexOf("\n## ", 1);
  const section = rest
    .slice(0, end)
    .replace(/\n> \*\*Earlier build\.\*\*[^]*?\n\n/, "\n")
    .replace(/githost `[0-9a-f]{7,12}`/g, `githost \`${sha.slice(0, 7)}\``);
  writeFileSync(readme, before + section + rest.slice(end));
  console.error("README images and captions refreshed");
}

function writeReadme(dir: string, list: Shot[], sha: string, dirty: boolean) {
  const rows = list.map(
    (s) =>
      `| ${s.title} | \`${s.path.replace(/\|/g, "%7C")}\` | ${THEMES.flatMap((t) => WIDTHS.map((w) => `[${t} ${w}](${s.id}.${t}.${w}.png)`)).join(" · ")} |`,
  );
  writeFileSync(
    join(dir, "README.md"),
    `# UI screenshots at githost ${sha.slice(0, 12)}${dirty ? " (with uncommitted apps/web changes)" : ""}\n\nTaken ${new Date().toISOString().slice(0, 16)}Z by \`scripts/ui-shots.ts\`: seeded with \`scripts/seed-demo.ts\`, signed in as the seeded human administrator, full page, light and dark, 1440 and 390 wide. Critique: [CRITIQUE.md](CRITIQUE.md); checklist: [../CHECKLIST.md](../CHECKLIST.md).\n\n| Page | URL | Shots |\n|---|---|---|\n${rows.join("\n")}\n`,
  );
}

async function post(path: string, body: unknown): Promise<{ session: string }> {
  const r = await fetch(BASE + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`POST ${path} -> ${r.status} ${await r.text()}`);
  return r.json() as Promise<{ session: string }>;
}

/** The search queue indexes atlas's main a little after the seed pushes; shoot search once it has. */
async function waitForIndex(cookie: string) {
  const until = Date.now() + 90_000;
  let last = "";
  while (Date.now() < until) {
    const r = await fetch(
      `${BASE}/api/v3/search/code?q=${encodeURIComponent("repo:atlas forward")}`,
      { headers: { cookie, accept: "application/json" } },
    ).catch((e) => ({ ok: false as const, status: String(e) }));
    if (r.ok) {
      const b = (await r.json()) as {
        total_count: number;
        incomplete_results: boolean;
      };
      if (b.total_count > 0 && !b.incomplete_results)
        return console.error("search index ready");
      last = `total_count ${b.total_count}, incomplete ${b.incomplete_results}`;
    } else last = `status ${r.status}`;
    await new Promise((res) => setTimeout(res, 2000));
  }
  console.error(
    `WARN search index not ready after 90 s (${last}); the search shots will show an empty index`,
  );
}

function freePort() {
  return new Promise<number>((ok) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => ok(port));
    });
  });
}

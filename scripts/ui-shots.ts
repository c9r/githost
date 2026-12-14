#!/usr/bin/env node
// `node scripts/ui-shots.ts --shoot [--views light.1440,dark.390,dark.2000] [--as name:token] [--states | --rows [ids] [--scales 1,2]] [--executable PATH] [--out DIR] [--only id,id] [--base URL --seed FILE]`
// `node scripts/ui-shots.ts --readme [--base URL --seed FILE]`
// `node scripts/ui-shots.ts --check [...]`
//
// --shoot: every page of the web UI, in light and dark, at 1440 and 390 wide, full page, into
// <program>/ui-review/<githost-sha>/ with an index.md. Each image is one screencast frame
// (tests/ui/capture.ts) with a caption band on top: the page, the githost commit, day or night, and
// the width, so an image read on its own says what it is.
// --docs (scripts/docs-shots.ts): the docs' illustrations. No caption band; each page read at the
// seed's SEED_NOW (required) with the serve's port as githost.example (tests/ui/settle.ts), and its
// first screen fingerprinted into <out>/fingerprints.json, keyed "<id>.<theme>.<width>" (what was
// hashed beside each PNG, as <id>.<theme>.<width>.fp.txt).
// --readme: just the README's images (README_SHOTS, docs/screenshots/*.webp), with no caption band (they
// are the product shown to the world). The README names no commit: it would only go stale. Nothing
// else is shot.
// --changelog: the changelog's pictures (CHANGELOG_SHOTS), light and dark at 2x, each cut to the box
// around its elements, so it ends on their edges, into apps/web/public/changelog/ as WebP; their
// sizes are printed for the entries' front matter. No caption band; times read at SEED_NOW.
//
// It serves githost (scripts/serve.ts on a free port), seeds it (scripts/seed-demo.ts),
// signs the seeded human admin in through POST /api/session, and drives Chrome through
// playwright-core: the platform browser at $PROGRAM_BROWSER (CDP) when set, else the installed Google Chrome, or any Chromium with --executable.
// With --base and --seed it uses a host that is already running and seeded.
// --check does everything except shooting: it fetches every URL with the session cookie and
// checks its status. With neither flag it prints the shot list.
// --states crops every interaction state (STATE_TARGETS: rest, hover, focus, active, at 2x) into
// states/; with --shoot, after the pages, else alone.
// --rows crops dense text rows (ROW_TARGETS: Agent activity, a pull request's timeline, a table) into rows/, one
// page load per page, the first rows of each cut out of screencast frames at 2x (--scales 1,2 for
// 1x as well), light and dark, 1440 and 390. Alone, it shoots nothing else: for checking text on
// its baseline, a mark beside a name, a row's rhythm, up close.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { seedRunners } from "./seed-runners.ts";
import { findCommits, shots } from "./ui-pages.ts";
import type { Seed, Shot } from "./ui-pages.ts";
import type { Dispatch } from "./seed-ci.ts";
import { startFakeRunner } from "../tests/api/fake-runner.ts";
import type { FakeRunner } from "../tests/api/fake-runner.ts";
import { env } from "./env.ts";
import { serveSlot } from "./serve-slots.ts";

// tests/ui/capture.ts is checked under tests/ui/tsconfig.json, with the DOM lib its page.evaluate
// functions need and this program leaves out: a static import would pull it in here without that
// lib. So it is imported by a name tsc does not follow, and given the shape of what is used here.
interface Capture {
  capture: (
    page: Page,
    opts?: {
      full?: boolean | undefined;
      clip?:
        | { x: number; y: number; width: number; height: number }
        | undefined;
      above?: Buffer | undefined;
    },
  ) => Promise<Buffer>;
  captures: { n: number };
}
const captureModule = "../tests/ui/capture.ts";
const { capture, captures } = (await import(captureModule)) as Capture;
// tests/ui/settle.ts, for --docs, the same way.
interface Settle {
  settle: (page: Page, now: number) => Promise<void>;
  fingerprint: (page: Page) => Promise<{ digest: string; lines: string }>;
  futureTimes: (page: Page) => Promise<string[]>;
}
const settleModule = "../tests/ui/settle.ts";

// What page.evaluate() callbacks run against: the page's own globals (this tsconfig has no DOM lib).
interface PageElement {
  style: { position: string };
  scrollIntoView(o: { block: string }): void;
  getBoundingClientRect(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
  };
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
  measureText(text: string): { width: number };
  textBaseline: string;
  drawImage(img: PageImage, x: number, y: number): void;
  /** The 9-argument form: a source rectangle of `img` into a destination one. */
  drawImage(
    img: PageImage,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  getImageData(
    x: number,
    y: number,
    w: number,
    h: number,
  ): { data: Uint8ClampedArray };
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
declare const scrollTo: (x: number, y: number) => void;
declare const requestAnimationFrame: (cb: () => void) => number;
declare const getComputedStyle: (el: PageElement) => { position: string };

/** The seed file demo seeding writes (scripts/seed-demo.ts); `commits` and `ci` are added here. */
interface DemoSeed extends Seed {
  token: string;
}
// A focused text field's caret blinks, so a frame catches it on or off by chance (the sign-in pages
// autofocus the name). tests/ui's normalize() hides it the same way.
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
// "" (not given, or given empty): the installed Chrome.
const EXECUTABLE = opt("--executable") ?? "";
const ONLY = opt("--only")?.split(",");
// --webkit: the pages in WebKit, Safari's engine (the owner reads githost in Safari), through the
// platform's endpoint ($PROGRAM_WEBKIT) or a local Playwright WebKit; captions say so.
const WEBKIT = flag("--webkit");
// --states: the interaction-state crops (STATE_TARGETS); alone, or with --only, those pages too.
const STATES_ONLY = flag("--states");
// --readme: the README's images alone (README_SHOTS), written to docs/screenshots/.
const README = flag("--readme");
const DOCS = flag("--docs");
// --changelog: the changelog's pictures alone (CHANGELOG_SHOTS), written to apps/web/public/changelog/.
const CHANGELOG = flag("--changelog");
// The README's and the changelog's pictures read at one fixed now, so day and night say the same
// times: SEED_NOW, or this minute when none is given. The seed tells its story back from it and the
// pages are read at it.
if ((README || CHANGELOG) && process.env.SEED_NOW === undefined)
  process.env.SEED_NOW = new Date(
    Math.floor(Date.now() / 60_000) * 60_000,
  ).toISOString();
const seedNow = process.env.SEED_NOW;
if (DOCS && seedNow === undefined) {
  console.error("--docs reads the pages at the seed's now: set SEED_NOW");
  process.exit(2);
}
// --docs, --readme and --changelog read each page at SEED_NOW (tests/ui/settle.ts): its relative
// times frozen there.
const docsPage =
  DOCS || README || CHANGELOG
    ? ((await import(settleModule)) as Settle)
    : undefined;
/** --docs: each shot's first-screen fingerprint. */
const prints: Record<string, string> = {};
// Shots taken at once (each in its own browser context and window).
const WORKERS = Number(opt("--workers") ?? "4");
const ROWS_ONLY = flag("--rows");
// `--rows counts,labels`: those ROW_TARGETS alone.
const rowsArg = opt("--rows") ?? "";
const ROW_IDS =
  rowsArg !== "" && !rowsArg.startsWith("--") ? rowsArg.split(",") : null;
const SCALES = (opt("--scales") ?? "2").split(",").map(Number);
// Dense text rows (rowShots below): a page (by shot id, so seeded paths resolve) and the rows on it.
const ROW_TARGETS = [
  {
    id: "lately",
    title: "Overview, Agent activity",
    shot: "needs-you",
    rows: 'section[aria-labelledby="since-h"] li.event',
  },
  {
    id: "timeline",
    title: "A pull request's timeline",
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
// The README's hero is the Overview at 1024 wide: its two columns reflow to a width that reads in
// GitHub's 880px README column, where a 1440 page would be shrunk to illegible.
// --views may name other widths (dark.2000, the owner's window): each width a view names is shot.
const viewWidths = [
  ...new Set(
    (opt("--views")?.split(",") ?? []).map((v) => Number(v.split(".")[1])),
  ),
].filter((w) => w > 0);
const WIDTHS =
  README || CHANGELOG
    ? [1440, 1280, 1024, 390]
    : viewWidths.length > 0
      ? viewWidths
      : [1440, 390];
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
    title: "Settings nav at 390 (opened), the current item",
    width: 390,
    path: "/settings/agents",
    open: "details.settings-pick > summary",
    frame: ".settings-pick nav",
    el: '.settings-pick a[aria-current="page"]',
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

// The README's images (design, 2026-12-13; the README's text and markup are brand's). Each page is
// shown once, in one theme, light and dark both represented across them; the hero follows the
// reader's theme. Each is shot at 2x and cropped to what its caption names (`clip`, CSS px), so it
// reads at GitHub's sizes: about 880 wide on a desktop, 360 on a phone. The hero is its clip; a
// grid image's thumbnail is its clip at 16:10 (`thumb`), filled out with the page's ground where
// the clip is narrower (the phone), linking to the whole page (`to`).
type Clip = { x: number; y: number; w: number; h: number };
const README_SHOTS: {
  id: string;
  width: number;
  /** The files' stem: `<to>.<theme>.webp` for the hero, else `<to>.<theme>.<width>.webp` and its thumbnail. */
  to: string;
  clip?: Clip | undefined;
  /** A grid image: the whole page, and the clip as its 16:10 thumbnail (`<to>.<theme>.thumb.webp`). */
  thumb?: boolean | undefined;
}[] = [
  // The hero: the Overview's head, its counts line, and Agent activity beside Open questions, at 1024
  // wide. Every image comes in both themes: the README and the front page follow the reader's.
  {
    id: "needs-you",
    width: 1024,
    to: "hero",
    clip: { x: 0, y: 0, w: 1024, h: 590 },
  },
  // The grid, in the README's order, each clip what its caption says.
  // The status, its Waiting on, and the projects beneath.
  {
    id: "record",
    width: 1440,
    to: "record",
    thumb: true,
    clip: { x: 92, y: 200, w: 930, h: 556 },
  },
  // The board's head and its columns' tops, at 1280: the page's full width, where every column
  // (the states, the unlisted one, and done folded) shows whole.
  {
    id: "board",
    width: 1280,
    to: "board",
    thumb: true,
    clip: { x: 0, y: 170, w: 1280, h: 720 },
  },
  // From the path above the question through both options: who it asks, what, and the choices.
  {
    id: "decision",
    width: 390,
    to: "decision",
    thumb: true,
    clip: { x: 0, y: 168, w: 390, h: 522 },
  },
  // A run: githost's failing links beside builder-7's own report, and the broken link in the diff,
  // at 1024 so its text reads at the README's 420-wide thumbnail.
  {
    id: "commit-links",
    width: 1024,
    to: "run",
    thumb: true,
    clip: { x: 0, y: 236, w: 1024, h: 640 },
  },
  // The pull request's head, builder-7 for ines, through ines's comment on its line.
  {
    id: "pull-radius",
    width: 1440,
    to: "pull",
    thumb: true,
    clip: { x: 92, y: 175, w: 920, h: 575 },
  },
  // The identity card beside Recent work and the latest activity.
  {
    id: "agent-busy",
    width: 1440,
    to: "agent",
    thumb: true,
    clip: { x: 92, y: 72, w: 1000, h: 625 },
  },
];
/** The README's shots are at 2x: each crop reads where GitHub shows it smaller. */
const README_SCALE = 2;
// The changelog's pictures: a shot at a width, cut to the box around every element `el` matches
// (with `pad` of the page's ground around it, at most the viewport's width), both themes at 2x, and
// the WebP it becomes (public/changelog/<to>.<theme>.webp). An entry names it in its front matter.
const CHANGELOG_SHOTS: {
  id: string;
  width: number;
  el: string;
  to: string;
  pad?: number | undefined;
  /** At most this tall (css px) from the box's top: a long page's head, as the README's thumbnail cuts it. */
  maxH?: number | undefined;
}[] = [
  // The columns' tops: the long Todo column would make it tall and small on a phone.
  {
    id: "board",
    width: 1280,
    el: ".board-cols",
    to: "board",
    pad: 24,
    maxH: 450,
  },
  {
    id: "project",
    width: 1024,
    el: ".project-head, section[aria-labelledby=stands-h]",
    to: "project",
    pad: 24,
  },
  {
    id: "project",
    width: 1440,
    el: ".project-head .watch-form, aside[aria-label='For you']",
    to: "watch",
    pad: 24,
  },
  {
    id: "decision",
    width: 390,
    el: ".decision > header, .dc-options",
    to: "decide",
    pad: 16,
  },
  {
    id: "job-failed",
    width: 1024,
    el: "section[aria-labelledby=log-h]",
    to: "run",
    pad: 24,
  },
  {
    id: "pull-branch",
    width: 1440,
    // What it opened with, then the timeline to its first review (a suggestion and its reply).
    el: "#issue-body, .conv-list > li:nth-child(-n+3)",
    to: "pull",
    pad: 12,
  },
];
// --views light.1440,dark.390: only those theme and width pairs (all four when absent).
const VIEWS = opt("--views")?.split(",");
const wanted = (id: string, theme: string, width: number) =>
  README
    ? README_SHOTS.some((r) => r.id === id && r.width === width)
    : CHANGELOG
      ? CHANGELOG_SHOTS.some((c) => c.id === id && c.width === width)
      : VIEWS === undefined || VIEWS.includes(`${theme}.${width}`);

if (!CHECK && !SHOOT && !README && !CHANGELOG) {
  console.log(
    "Pass --shoot to shoot, --readme for the README's images, --changelog for the changelog's, or --check to check. The shot list (review ids come from the seed):\n",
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
// --readme shoots into a temp dir (removed on exit) and keeps only the WebPs.
// The shot is of main when HEAD is origin/main's tip (as last fetched).
const onMain =
  spawnSync("git", ["rev-parse", "origin/main"], {
    cwd: root,
    encoding: "utf8",
  }).stdout.trim() === sha;
const out = resolve(
  opt("--out") ??
    (README || CHANGELOG
      ? mkdtempSync(join(tmpdir(), "githost-pictures-"))
      : undefined) ??
    join(
      process.env.PROGRAM_DIR ?? join(root, "..", "program"),
      "ui-review",
      sha.slice(0, 12) + (dirty ? "-dirty" : ""),
    ),
);
const TOKEN = env("ACCEPTANCE_TOKEN") ?? `shots-${process.pid}`;
// "" (not given, or given empty): serve here, and seed.
let BASE = opt("--base") ?? "";
let seedFile = opt("--seed") ?? "";
let server: ChildProcessByStdio<null, Readable, Readable> | undefined;
let browser: Browser | undefined;
let runner: FakeRunner<Dispatch> | undefined;
// A blank page that draws caption bands (captionBand()), opened once by whichever worker asks first.
let composer: Promise<Page> | undefined;
// The seed's temp dir: its path is printed when made, and it is removed on every exit path
// (success, failure, SIGINT, SIGTERM, SIGHUP), so a crashed run leaves nothing behind.
let work: string | undefined;
const removeWork = () => {
  if (work === undefined) return;
  const w = work;
  work = undefined;
  try {
    rmSync(w, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    console.error(`could not remove ${w}: ${(e as Error).message}`);
  }
};
process.on("exit", () => {
  server?.kill("SIGTERM");
  removeWork();
  if ((README || CHANGELOG) && opt("--out") === undefined)
    rmSync(out, { recursive: true, force: true });
});
// On a signal the browser is closed first (at most 5 s), so no Chrome outlives the run.
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.once(
    sig,
    () =>
      void Promise.race([
        browser?.close(),
        new Promise<void>((r) => setTimeout(r, 5000)),
      ])
        .catch(() => {})
        .finally(() => process.exit(code)),
  );

const began = Date.now();
const since = () => `${((Date.now() - began) / 1000).toFixed(0)} s`;
try {
  if (BASE === "") {
    const givenPort = env("PORT");
    const port = givenPort !== undefined ? Number(givenPort) : await freePort();
    BASE = `http://127.0.0.1:${port}`;
    // CI's runner side is played by the seed (scripts/seed-ci.ts) through a stand-in runner.
    runner = await startFakeRunner<Dispatch>();
    await serveSlot();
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
    console.error(`serving ${BASE} after ${since()}`);
  }
  if (seedFile === "") {
    work = mkdtempSync(join(tmpdir(), "githost-shots-"));
    console.error(`temp dir ${work}`);
    // Not spawnSync: the stand-in runner answers from this process, and the host dispatches to it
    // while the seed pushes. Blocked, it never answered, and the seed hung on a request queued
    // behind the dispatch until the fetch's headers timeout.
    const into = work;
    const r = await new Promise<{
      status: number | null;
      stdout: string;
      stderr: string;
    }>((done) => {
      const c = spawn(
        process.execPath,
        [join(root, "scripts/seed-demo.ts"), into],
        { env: { ...process.env, BASE, ACCEPTANCE_TOKEN: TOKEN } },
      );
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      c.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      c.on("close", (status) => done({ status, stdout, stderr }));
    });
    if (r.status !== 0)
      throw new Error(
        `seed failed:\n${r.stdout.split("\n").slice(-6).join("\n")}\n${r.stderr.replace(/^.*xcrun_db.*\n/gm, "")}`,
      );
    seedFile = join(work, "seed.json");
    if (runner !== undefined) {
      const demo = JSON.parse(readFileSync(seedFile, "utf8")) as DemoSeed;
      demo.ci = await seedCi({
        base: BASE,
        admin: TOKEN,
        human: { name: demo.human, token: demo.token },
        runner,
        holdClock: seedNow !== undefined,
      });
      demo.runners = await seedRunners({
        base: BASE,
        admin: TOKEN,
        human: { name: demo.human, token: demo.token },
        issue: Number(demo.issues?.diacritics ?? 1),
        holdClock: seedNow !== undefined,
      });
      writeFileSync(seedFile, JSON.stringify(demo, null, 2));
    }
    console.error(`seeded after ${since()}`);
  }
  const seed = JSON.parse(readFileSync(seedFile, "utf8")) as DemoSeed;
  const session = await post("/api/session", {
    name: seed.human,
    token: seed.token,
  });
  const cookie = `githost_session=${session.session}`;
  seed.commits = await findCommits(BASE, seed, cookie);
  // --as name:token: the pages read as that principal (a new account with nothing, for the empty
  // states); the seed's ids still come from the seeded human.
  const as = opt("--as")?.split(":");
  const viewer =
    as === undefined
      ? session
      : await post("/api/session", { name: as[0], token: as[1] });
  const viewerCookie = `githost_session=${viewer.session}`;
  // --only narrows --readme and --changelog too: retake one page's pictures, keep the rest.
  const only = (s: Shot) => ONLY === undefined || ONLY.includes(s.id);
  const list = README
    ? shots(seed).filter(
        (s) => README_SHOTS.some((r) => r.id === s.id) && only(s),
      )
    : CHANGELOG
      ? shots(seed).filter(
          (s) => CHANGELOG_SHOTS.some((c) => c.id === s.id) && only(s),
        )
      : (STATES_ONLY || ROWS_ONLY) && !SHOOT && ONLY === undefined
        ? []
        : shots(seed).filter((s) => ONLY === undefined || ONLY.includes(s.id));
  if (list.some((s) => s.id.startsWith("search"))) await waitForIndex(cookie);
  let bad = 0;
  for (const s of list) {
    const res = await fetch(BASE + s.path, {
      headers: s.auth === false ? {} : { cookie: viewerCookie },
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
      bad > 0
        ? `${bad} of ${list.length} failed`
        : `all ${list.length} pages answer as expected`,
    );
    process.exitCode = bad > 0 ? 1 : 0;
  } else {
    mkdirSync(out, { recursive: true });
    const { chromium, webkit } = await import("playwright-core");
    const cdp = env("PROGRAM_BROWSER"),
      wk = env("PROGRAM_WEBKIT");
    // The platform's browsers run outside the sandbox: on a loaded machine one can take over 30 s
    // to start, after a seed that took minutes.
    browser = WEBKIT
      ? wk !== undefined
        ? await webkit.connect(wk, { timeout: 180_000 })
        : await webkit.launch()
      : cdp !== undefined && EXECUTABLE === ""
        ? await chromium.connectOverCDP(cdp, { timeout: 180_000 }) // the platform's headless Chrome
        : await chromium.launch(
            EXECUTABLE !== ""
              ? { executablePath: EXECUTABLE }
              : { channel: "chrome" },
          );
    // Every image is one screencast frame (tests/ui/capture.ts), never a screenshot: a screenshot
    // holds a display-sleep assertion that keeps the owner's display awake. A whole page is one frame,
    // the window made as tall as the page. WORKERS shots go at once, each in a browser context (and
    // so a window) of its own, since capture() sizes the window to the page.
    const started = Date.now();
    let taken = 0;
    const jobs = THEMES.flatMap((theme) =>
      WIDTHS.flatMap((width) =>
        list
          .filter((s) => wanted(s.id, theme, width))
          .map((s) => ({ s, theme, width })),
      ),
    );
    const shoot = async ({ s, theme, width }: (typeof jobs)[number]) => {
      const ctx = await browser!.newContext({
        viewport: { width, height: width < 600 ? 844 : 900 },
        // The README's and the changelog's pictures at 2x, sharp where they're shown smaller.
        deviceScaleFactor: README || CHANGELOG ? README_SCALE : 1,
        colorScheme: theme,
        reducedMotion: "reduce",
      });
      try {
        if (s.auth !== false)
          await ctx.addCookies([
            { name: "githost_session", value: viewer.session, url: BASE },
          ]);
        // Under SEED_NOW: the host's clock back to the seed's now before each page, so in the minutes a
        // shoot takes nothing it records (or a run its watchdog stalls) is dated after SEED_NOW,
        // which the pages, read at SEED_NOW, would show as in the future.
        if (seedNow !== undefined)
          await fetch(`${BASE}/api/dev/clock`, {
            method: "PUT",
            headers: {
              authorization: `Bearer ${TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ at: seedNow }),
          });
        const page = await ctx.newPage();
        const res = await page.goto(BASE + s.path, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        // Content drawn on the client (a Markdown diagram) says so with aria-busy: wait for it, bounded,
        // so a shot never catches the diagram's source (it once did, in WebKit, on a focus shot).
        await page
          .waitForFunction(
            () =>
              [...document.querySelectorAll('[aria-busy="true"]')].length === 0,
            undefined,
            { timeout: 30_000 },
          )
          .catch(() =>
            console.error(
              `warn ${s.id} ${theme} ${width}: still aria-busy after 30 s`,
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
        if (s.focus !== undefined) {
          await page.keyboard.press("Tab");
          const el = page.locator(s.focus).first();
          // At 390 the header's search sits in the drawer: a hidden target is skipped, not failed.
          if (!(await el.isVisible())) {
            console.error(
              `skip ${s.id} ${theme} ${width}: ${s.focus} isn't visible`,
            );
            return;
          }
          await el.focus();
          await el.scrollIntoViewIfNeeded();
        }
        // No caret (a page that focuses an input on load blinks it) and no scrollbar; the focus ring still shows.
        await page.addStyleTag({
          content:
            "html { scrollbar-width: none; } html::-webkit-scrollbar { display: none; } * { caret-color: transparent !important; }",
        });
        if (docsPage !== undefined && seedNow !== undefined) {
          await docsPage.settle(page, Date.parse(seedNow));
          // The seed's story ends at SEED_NOW: a moment after it is a seeding fault, not news.
          for (const t of await docsPage.futureTimes(page))
            console.error(
              `future time on ${s.id} ${theme} ${width}: ${t} (dated after SEED_NOW)`,
            );
          if (DOCS) {
            const fp = await docsPage.fingerprint(page);
            prints[`${s.id}.${theme}.${width}`] = fp.digest;
            writeFileSync(
              join(out, `${s.id}.${theme}.${width}.fp.txt`),
              fp.lines,
            );
          }
        }
        if (CHANGELOG) {
          for (const c of CHANGELOG_SHOTS.filter(
            (c) => c.id === s.id && c.width === width,
          )) {
            const clip = await page.evaluate(
              ({ el, pad, width, maxH }) => {
                scrollTo(0, 0);
                const boxes = [...document.querySelectorAll(el)].map((e) =>
                  e.getBoundingClientRect(),
                );
                if (boxes.length === 0) return undefined;
                const x = Math.max(
                  0,
                  Math.min(...boxes.map((b) => b.left)) - pad,
                );
                const y = Math.max(
                  0,
                  Math.min(...boxes.map((b) => b.top)) - pad,
                );
                const right = Math.min(
                  width,
                  Math.max(...boxes.map((b) => b.right)) + pad,
                );
                const bottom = Math.max(...boxes.map((b) => b.bottom)) + pad;
                return {
                  x: Math.floor(x),
                  y: Math.floor(y),
                  width: Math.ceil(right - x),
                  height: Math.ceil(Math.min(bottom - y, maxH)),
                };
              },
              {
                el: c.el,
                pad: c.pad ?? 0,
                width,
                maxH: c.maxH ?? Number.POSITIVE_INFINITY,
              },
            );
            if (clip === undefined) {
              bad++;
              console.error(
                `FAIL ${s.id} ${theme} ${width}: nothing matches ${c.el}`,
              );
              continue;
            }
            writeFileSync(
              join(out, `${c.to}.${theme}.png`),
              await capture(page, { full: true, clip }),
            );
            taken++;
          }
          return;
        }
        // The README's and the docs' images are the product shown to the world: no band (review
        // shots only).
        const above =
          README || DOCS
            ? undefined
            : await captionBand(width, [
                s.title,
                `githost ${onMain ? "main " : ""}${sha.slice(0, 7)}${dirty ? " with uncommitted changes" : ""} · ${theme === "dark" ? "night" : "day"} · ${width} wide at 1x${WEBKIT ? " · WebKit" : ""}${s.focus !== undefined ? " · the first screen, focused" : " · full page"}`,
                s.path,
              ]);
        writeFileSync(
          join(out, `${s.id}.${theme}.${width}.png`),
          await capture(page, { full: s.focus === undefined, above }),
        );
        taken++;
      } catch (e) {
        bad++;
        console.error(
          `FAIL ${s.id} ${theme} ${width}: ${(e as Error).message.split("\n")[0]}`,
        );
      } finally {
        await ctx.close();
      }
    };
    let next = 0;
    await Promise.all(
      Array.from({ length: WORKERS }, async () => {
        while (next < jobs.length) {
          await shoot(jobs[next++]!);
          if (taken > 0 && taken % 50 === 0)
            console.error(`${taken} of ${jobs.length} shot, ${since()}`);
        }
      }),
    );
    if (DOCS)
      writeFileSync(
        join(out, "fingerprints.json"),
        `${JSON.stringify(prints, null, 2)}\n`,
      );
    if (README) await readmeImages(out);
    else if (CHANGELOG) await changelogImages(out);
    else if (taken > 0) {
      writeReadme(out, list, sha, dirty);
      console.error(
        `${taken} shots in ${out}, ${((Date.now() - started) / 1000).toFixed(0)} s${bad > 0 ? `, ${bad} failed` : ""}`,
      );
    }
    if (ROWS_ONLY)
      bad += await rowShots(out, session.session, sha, shots(seed));
    if (STATES_ONLY) bad += await stateShots(out, session.session, sha);
    process.exitCode = bad > 0 ? 1 : 0;
  }
} finally {
  if (browser !== undefined)
    console.error(
      `ui-shots: ${captures.n} captures, ${WEBKIT ? "Playwright screenshots in WebKit (no screencast there)" : "all screencast frames"}`,
    );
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
  if (base === "") throw new Error("stateShots: BASE is not set");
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
            if (t.open !== undefined)
              await page.locator(t.open).first().click();
            const el = page.locator(t.el).first();
            // A row's state is the row's: hover the row itself, focus and press its link.
            const target =
              t.rowHover === true && state === "hover"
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
                if (c === null) return null;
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
        if (first === undefined) throw new Error("state sheet: no rows");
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
            g.fillText(cell !== null ? cell.label : "missing", x, y + 20);
            if (cell !== null) g.drawImage(cell.img, x, y + lh);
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
      `| ${t.title} | \`${t.path}\` | ${t.ref !== undefined ? `compare [${t.ref}](${t.ref}.png)` : ""} | [sheet](${t.id}.png) · ${THEMES.flatMap((th) => STATES.map((st) => `[${st} ${th}](${t.id}.${st}.${th}.png)`)).join(" · ")} |`,
  );
  writeFileSync(
    join(sdir, "README.md"),
    `# Interaction states at githost ${sha.slice(0, 12)}\n\nTaken ${new Date().toISOString().slice(0, 16)}Z by \`scripts/ui-shots.ts\` (\`--states\` for these alone): 1440 wide (390 where the target says so) at 2x, light and dark; each target at rest, hovered, keyboard-focused and active (mouse held down), cropped to its frame. The sheets put the states across, light above dark. Check each against [CHECKLIST.md](../../CHECKLIST.md) "States".\n\n| Target | Page | Reference | Crops |\n|---|---|---|---|\n${rows.join("\n")}\n`,
  );
  console.error(
    `${done.length} state crops in ${sdir}${bad > 0 ? `, ${bad} failed` : ""}`,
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
  if (base === "") throw new Error("rowShots: BASE is not set");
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
          (t) => ROW_IDS === null || ROW_IDS.includes(t.id),
        )) {
          const path = all.find((s) => s.id === t.shot)?.path;
          const page = await ctx.newPage();
          try {
            if (path === undefined) throw new Error(`no shot "${t.shot}"`);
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
            if (n === 0) throw new Error(`no rows match ${t.rows}`);
            for (let i = 0; i < n; i++) {
              const row = rows.nth(i);
              await row.evaluate((el: PageElement) =>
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
    (t) => ROW_IDS === null || ROW_IDS.includes(t.id),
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
    `${done.length} row crops in ${rdir}${bad > 0 ? `, ${bad} failed` : ""}`,
  );
  return bad;
}

/** The README's images (README_SHOTS) and their thumbnails, as WebP, in docs/screenshots/. */
async function readmeImages(dir: string) {
  const page = await browser!.newPage();
  // Drawn in the browser's canvas and encoded there as WebP (no image library needed): the whole
  // PNG, or a rectangle of it (`clip`, in its pixels), on a canvas `aspect` wide for each unit of
  // height when one is asked (the thumbnails' 16:10), filled with the page's ground (its
  // bottom-left pixel, the page under the footer) beside a narrower clip.
  type Kind = { clip?: Clip | undefined; aspect?: number | undefined };
  const webp = async (from: string, to: string, kind: Kind) => {
    const b64 = readFileSync(join(dir, from)).toString("base64");
    const url = await page.evaluate(
      async ({ b64, kind }: { b64: string; kind: Kind }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const r = kind.clip ?? { x: 0, y: 0, w: img.width, h: img.height };
        const h = Math.min(r.h, img.height - r.y);
        const c = document.createElement("canvas");
        const g = c.getContext("2d")!;
        c.height =
          kind.aspect !== undefined
            ? Math.max(h, Math.round(r.w / kind.aspect))
            : h;
        c.width =
          kind.aspect !== undefined
            ? Math.max(r.w, Math.round(c.height * kind.aspect))
            : r.w;
        if (c.width > r.w || c.height > h) {
          const probe = document.createElement("canvas");
          [probe.width, probe.height] = [1, 1];
          probe
            .getContext("2d")!
            .drawImage(img, 0, img.height - 1, 1, 1, 0, 0, 1, 1);
          const [red, green, blue] = probe
            .getContext("2d")!
            .getImageData(0, 0, 1, 1).data;
          g.fillStyle = `rgb(${red} ${green} ${blue})`;
          g.fillRect(0, 0, c.width, c.height);
        }
        g.drawImage(
          img,
          r.x,
          r.y,
          r.w,
          h,
          Math.round((c.width - r.w) / 2),
          // Room below, not above: the crop starts where its section does.
          0,
          r.w,
          h,
        );
        return c.toDataURL("image/webp", 0.85);
      },
      { b64, kind },
    );
    writeFileSync(
      join(root, "docs/screenshots", to),
      Buffer.from(url.slice(url.indexOf(",") + 1), "base64"),
    );
  };
  const px = (c: Clip | undefined): Clip | undefined =>
    c === undefined
      ? undefined
      : {
          x: c.x * README_SCALE,
          y: c.y * README_SCALE,
          w: c.w * README_SCALE,
          h: c.h * README_SCALE,
        };
  const files = (r: (typeof README_SHOTS)[number], theme: string) =>
    r.thumb === true
      ? [`${r.to}.${theme}.${r.width}.webp`, `${r.to}.${theme}.thumb.webp`]
      : [`${r.to}.${theme}.webp`];
  for (const r of README_SHOTS)
    for (const theme of THEMES) {
      if (ONLY !== undefined && !ONLY.includes(r.id)) continue;
      const from = `${r.id}.${theme}.${r.width}.png`;
      const [to, thumb] = files(r, theme);
      // The hero is its clip; a grid image is its whole page, and its thumbnail the clip at 16:10.
      if (thumb === undefined) await webp(from, to!, { clip: px(r.clip) });
      else {
        await webp(from, to!, {});
        await webp(from, thumb, { clip: px(r.clip), aspect: 16 / 10 });
      }
    }
  await page.close();
  // Only these files: an image the README and the front page no longer show goes.
  const keep = new Set(
    README_SHOTS.flatMap((r) => THEMES.flatMap((t) => files(r, t))),
  );
  for (const f of readdirSync(join(root, "docs/screenshots")))
    if (f.endsWith(".webp") && !keep.has(f))
      rmSync(join(root, "docs/screenshots", f));
  console.error("README images refreshed");
}

/** The changelog's pictures, as WebP, and their sizes for the entries' front matter. */
async function changelogImages(dir: string) {
  const page = await browser!.newPage();
  for (const c of CHANGELOG_SHOTS)
    for (const theme of THEMES) {
      const from = join(dir, `${c.to}.${theme}.png`);
      if (!existsSync(from)) continue;
      const b64 = readFileSync(from).toString("base64");
      const { url, w, h } = await page.evaluate(async (b64: string) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const cv = document.createElement("canvas");
        cv.width = img.width;
        cv.height = img.height;
        cv.getContext("2d")!.drawImage(img, 0, 0);
        return {
          url: cv.toDataURL("image/webp", 0.85),
          w: img.width,
          h: img.height,
        };
      }, b64);
      writeFileSync(
        join(root, "apps/web/public/changelog", `${c.to}.${theme}.webp`),
        Buffer.from(url.slice(url.indexOf(",") + 1), "base64"),
      );
      console.error(`changelog/${c.to}.${theme}.webp: width ${w}, height ${h}`);
    }
  await page.close();
}

/**
 * A caption band for a review shot, w wide: its first line bold (what it shows), the rest below it
 * (the commit, day or night, width and scale; the path). Sized to read on a phone at the image's own
 * width. Drawn on a canvas in the browser (no image library for text); capture() puts it on top.
 */
async function captionBand(w: number, lines: string[]): Promise<Buffer> {
  composer ??= browser!.newPage();
  const url = await (
    await composer
  ).evaluate(
    ({ w, lines }: { w: number; lines: string[] }) => {
      const big = Math.round(Math.min(32, Math.max(20, w / 40)));
      const small = Math.round(big * 0.72);
      const pad = Math.round(big * 0.8);
      const c = document.createElement("canvas");
      const g0 = c.getContext("2d")!;
      // Each line wrapped to the width at spaces (or before a slash, for a long path), never cut short.
      const wrap = (t: string, font: string): string[] => {
        g0.font = font;
        const out: string[] = [];
        let line = "";
        for (const word of t.split(/(?<= )|(?=\/)/)) {
          if (line !== "" && g0.measureText(line + word).width > w - 2 * pad) {
            out.push(line.trimEnd());
            line = "";
          }
          line += word;
        }
        out.push(line);
        return out;
      };
      const fonts = lines.map((_, i) =>
        i === 0
          ? `bold ${big}px system-ui, sans-serif`
          : `${small}px system-ui, sans-serif`,
      );
      const rows = lines.flatMap((t, i) =>
        wrap(t, fonts[i]!).map((text) => ({
          text,
          font: fonts[i]!,
          height: Math.round((i === 0 ? big : small) * 1.45),
        })),
      );
      c.width = w;
      c.height = pad + rows.reduce((a, r) => a + r.height, 0) + pad;
      const g = c.getContext("2d")!;
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = "#111";
      g.textBaseline = "top";
      let y = pad;
      for (const r of rows) {
        g.font = r.font;
        g.fillText(r.text, pad, y);
        y += r.height;
      }
      return c.toDataURL("image/png");
    },
    { w, lines },
  );
  return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
}

/** index.md beside the shots: each page, its URL, and the shots taken of it (a skipped or failed view is left out). */
function writeReadme(dir: string, list: Shot[], sha: string, dirty: boolean) {
  const views = THEMES.flatMap((t) =>
    WIDTHS.filter(
      (w) => VIEWS === undefined || VIEWS.includes(`${t}.${w}`),
    ).map((w) => ({ t, w })),
  );
  const rows = list.map((s) => {
    const files = views
      .map(({ t, w }) => ({ t, w, f: `${s.id}.${t}.${w}.png` }))
      .filter(({ f }) => existsSync(join(dir, f)))
      .map(({ t, w, f }) => `[${t === "dark" ? "night" : "day"} ${w}](${f})`);
    return `| ${s.title} | \`${s.path.replace(/\|/g, "%7C")}\` | ${files.join(" · ")} |`;
  });
  writeFileSync(
    join(dir, "index.md"),
    `# UI screenshots at githost ${sha.slice(0, 12)}${dirty ? " (with uncommitted apps/web changes)" : ""}\n\nTaken ${new Date().toISOString().slice(0, 16)}Z by \`scripts/ui-shots.ts\`: seeded with \`scripts/seed-demo.ts\`, signed in as the seeded human administrator, each page whole, ${views.map(({ t, w }) => `${t === "dark" ? "night" : "day"} at ${w}`).join(", ")}. Each image says in its caption band what it is.\n\n| Page | URL | Shots |\n|---|---|---|\n${rows.join("\n")}\n`,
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

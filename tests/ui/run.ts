#!/usr/bin/env node
// The UI gate: measured layout defects on every page, in the DOM; no pixels, no images.
//
//   node tests/ui/run.ts --serve --rule all --every-page
//                                             the gate (gate.ts suite "ui", pnpm test:ui): every page
//                                             scripts/ui-pages.ts lists answers its status, fits its width,
//                                             keeps its lines on their baseline and its heads on their
//                                             sheet's inset, at 1440 and 390, by day
//   node tests/ui/run.ts --serve --baselines DIR [--update]
//                                             shoot into DIR, or compare with it: scripts/ui-same.ts's
//                                             proof that a refactor changes no pixel (nothing is committed)
//   node tests/ui/run.ts --dry-run            the plan and its capture count, with no browser, serve or seed
//   node tests/ui/run.ts --serve --rule baseline|overflow|all|margins [--paths /a,/b]
//                                             the DOM checks alone (pnpm ui:rule): no captures, no self-test;
//                                             --debug lists every component measured, passing or not;
//                                             margins lists outer margins that add to a parent's gap
//   [--only ui,needs-you] [--plant shift|baseline|overflow] [--base URL --seed FILE] [--keep]
//   [--engines chromium|chromium,webkit]      the DOM checks in WebKit too: by default whenever
//                                             $PROGRAM_WEBKIT is set (the platform's WebKit endpoint)
//   --every-page                              every page scripts/ui-pages.ts lists (not only the nine key
//                                             pages), with its expected status, signed out where it says
//   --visual-only                             pixels alone: skip the overflow and line checks
//   --no-selftest                             skip step 1 (ui-same runs it once, not per tree)
//   $UI_SESSION                               with --base: the githost_session cookie of somebody signed in there
//   $UI_ROOT                                  serve and seed the githost at this path (default: this file's tree)
//
// 0. tests/ui/inline-baseline.ts: no inline box with overflow (Safari lifts its text off the line).
// 1. Self-test (tests/ui/selftest.ts), when comparing pixels (ui-same): a planted 1px shift, faint
//    fill, misaligned name, ref, mark, count and icon, and a page wider than its viewport must each
//    fail; clean controls pass. The gate (--rule) skips it.
// 2. Serve githost (scripts/serve.ts, GITHOST_PREBUILT honored) with the dev clock, seed it with
//    scripts/seed-demo.ts and seed-ci.ts at a fixed SEED_NOW, so commit ids and recorded times repeat.
// 3. For every page, at 1440 and 390 (and light and dark when shooting): load it signed in as the seeded admin, then
//    measure, in the DOM, horizontal overflow, inline components off their line and heads off their
//    sheet's inset (rule.ts), with every <details> open. With --baselines (ui-same), also freeze
//    relative times at SEED_NOW (shoot.ts normalize), shoot the full page at 1x and compare it with
//    DIR/<page>.<theme>.<width>.png (pixelmatch).
// Fails (exit 1) on any page wider than its viewport, component off its line or head off its inset,
// with page, theme, width and selector; with --baselines, on any differing page, its diff, actual
// and baseline images written to $UI_DIFF_DIR (else a temp dir) and their paths printed.
// --plant injects a known violation into every page, to see a failing run (docs/contributing/ui.md).
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Browser } from "playwright-core";
import { startFakeRunner } from "../api/fake-runner.ts";
import type { FakeRunner } from "../api/fake-runner.ts";
import { seedCi } from "../../scripts/seed-ci.ts";
import { seedRunners } from "../../scripts/seed-runners.ts";
import type { Dispatch } from "../../scripts/seed-ci.ts";
import { servePort } from "../port.ts";
import {
  baselineRule,
  insetRule,
  marginsRule,
  overflowRule,
  squareRule,
  centerRule,
  seatRule,
  trailRule,
  h1Rule,
  rowRule,
  widthRule,
} from "./rule.ts";
import type { Overflow } from "./rule.ts";
import {
  captures,
  compare,
  fullShot,
  normalize,
  normalized,
  openDetails,
  pack,
} from "./shoot.ts";
import { SELFTEST_CAPTURES, selfTest } from "./selftest.ts";
import { scan as inlineBaseline } from "./inline-baseline.ts";
import { findCommits, shots as allPages } from "../../scripts/ui-pages.ts";
import type { Seed } from "../../scripts/ui-pages.ts";
import { oldGateway } from "../../scripts/old-gateway.ts";

/** A page the gate loads. `mask`: selectors hidden in the shot (what the seed can't freeze); `hide`: taking no space. */
interface UiPage {
  id: string;
  path: string;
  auth?: boolean;
  status?: number;
  mask?: string[];
  hide?: string[];
}
/** scripts/seed-demo.ts's seed.json: the shot list's Seed, with the human's token and the pull requests it opened. */
interface DemoSeed extends Seed {
  token: string;
  pulls: Record<string, string | number>;
}

/** A value given and not empty (what a bare truth test meant here in JavaScript). */
const given = (s: string | undefined): s is string =>
  s !== undefined && s !== "";
const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

const args = process.argv.slice(2);
const opt = (k: string): string | undefined => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (k: string): boolean => args.includes(k);
// The tree served and seeded: this one, or $UI_ROOT (ui-same serves an older tree with this harness).
const UI_ROOT = process.env.UI_ROOT;
const root = given(UI_ROOT)
  ? resolve(UI_ROOT)
  : join(dirname(fileURLToPath(import.meta.url)), "../..");
// Its scripts (serve, seed-demo): .ts since step 1 of the TypeScript change, .mjs in an older tree.
// seed-ci and ui-pages are imported, from this harness's own tree (ui-same copies them beside it).
const script = (name: string): string =>
  join(
    root,
    existsSync(join(root, `scripts/${name}.ts`))
      ? `scripts/${name}.ts`
      : `scripts/${name}.mjs`,
  );
const BASELINES_DIR = opt("--baselines");
// No baselines are committed: the gate compares no pixels. Shooting and comparing is ui-same's
// (scripts/ui-same.ts), which shoots both trees into a folder of its own and passes it here.
const BASELINES = given(BASELINES_DIR) ? resolve(BASELINES_DIR) : "";
const EVERY_PAGE = flag("--every-page");
const BASE_NAME = BASELINES;
const UPDATE = flag("--update");
const ONLY = opt("--only")?.split(",");
const PLANT = opt("--plant");
// --rule: the DOM checks alone, on the gate's pages (--only) and/or any paths (--paths), taking no
// captures, so any branch can check its CSS cheaply.
const RULE = opt("--rule");
if (given(RULE) && !["baseline", "overflow", "all", "margins"].includes(RULE)) {
  console.error("--rule: one of baseline, overflow, all, margins");
  process.exit(2);
}
if (!given(RULE) && BASELINES === "" && !flag("--dry-run")) {
  console.error(
    "tests/ui/run.ts: the gate is --rule all (pnpm test:ui); comparing pixels needs --baselines DIR (scripts/ui-same.ts)",
  );
  process.exit(2);
}
const PATHS = opt("--paths")?.split(",").filter(Boolean);
// --all-pages: also every other page scripts/ui-pages.ts lists (no shots): it loads with its
// expected status and fits its width.
const ALL_PAGES = flag("--all-pages");
// The story's "now": every seeded time is before it, and relative times are read at it.
const SEED_NOW = "2026-12-01T12:00:00.000Z";
// Pages measured at once in each of the four views (light and dark, 1440 and 390). The DOM checks
// share nothing between pages; a capture uses the window's one screencast, so shooting goes one by one.
const CONCURRENCY = given(RULE) ? 6 : 1;
/** Run `work` over `items`, at most `n` at a time. */
async function pool<T>(
  items: readonly T[],
  n: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i];
      if (item !== undefined) await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}
// The DOM checks measure geometry, which the moods share (they differ in color alone; axe checks
// contrast in both, in apps/web/test/ui.test.ts), so the gate measures by day; pixels need both.
const THEMES = given(RULE)
  ? (["light"] as const)
  : (["light", "dark"] as const);
const WIDTHS = [1440, 390];
// --engines: which browsers measure. The gate's checks run in Chromium and, wherever the platform
// gives an endpoint ($PROGRAM_WEBKIT), WebKit too; comparing pixels (ui-same) is Chromium's alone.
type Engine = "chromium" | "webkit";
const ENGINES_OPT = opt("--engines")?.split(",");
if (
  ENGINES_OPT !== undefined &&
  (!ENGINES_OPT.includes("chromium") ||
    ENGINES_OPT.some((e) => e !== "chromium" && e !== "webkit"))
) {
  console.error("--engines: chromium, or chromium,webkit");
  process.exit(2);
}
const wantWebkit =
  given(RULE) &&
  (ENGINES_OPT !== undefined
    ? ENGINES_OPT.includes("webkit")
    : given(process.env.PROGRAM_WEBKIT));

/** The pages, from the seed's ids. `mask`: selectors hidden in the shot (what the seed can't freeze). */
const PAGES = (s: { pulls: Record<string, string | number> }): UiPage[] => [
  { id: "ui", path: "/-/ui" },
  { id: "needs-you", path: "/" },
  // The public front page: what a signed-out visitor sees at / (this instance has no PLANS).
  { id: "front", path: "/", auth: false },
  { id: "pull", path: `/acceptance/atlas/pull/${s.pulls.diacritics}` },
  {
    id: "pull-files",
    path: `/acceptance/atlas/pull/${s.pulls.diacritics}/files`,
  },
  // A required gate githost ran itself (app_id 15368) beside a reported check: ready to merge.
  { id: "pull-satisfied", path: `/acceptance/atlas/pull/${s.pulls.satisfied}` },
  { id: "code", path: "/acceptance/atlas" },
  // A record repository's home (.githost/config), and a long notebook read as a document.
  { id: "record", path: "/acceptance/orbit" },
  {
    id: "notebook",
    path: "/acceptance/orbit/blob?ref=main&path=projects%2Fgeocoding%2Fnotebooks%2Flatency.md",
  },
  // Who works here, and for whom: every source, grouped (the code page's "Access" → Everyone with access).
  { id: "people", path: "/acceptance/atlas/people" },
  // A list with a labeled row (target sizes: a label in a title line).
  { id: "pulls", path: "/acceptance/atlas/pulls" },
  { id: "actions", path: "/acceptance/atlas/actions" },
  { id: "notifications", path: "/notifications" },
  { id: "settings", path: "/settings/profile" },
];
const PLANTS: Record<string, string> = {
  // Every page's main content 2000px wide: wider than either viewport.
  overflow: "main { min-width: 2000px; }",
  // Every name and ref in running text, 3px below the line's baseline.
  baseline: ".who, .ref { position: relative; top: 3px; }",
  // Every page's first heading, 1px down.
  shift: "main h1, main h2 { position: relative; top: 1px; }",
};
if (given(PLANT) && !(PLANT in PLANTS)) {
  console.error(`--plant: one of ${Object.keys(PLANTS).join(", ")}`);
  process.exit(2);
}

// --dry-run: walk the plan (self-test, pages × themes × widths) and count the captures a real run
// takes, one per page view (fullShot) plus the self-test's, launching nothing.
if (flag("--dry-run")) {
  const placeholder = {
    pulls: new Proxy<Record<string, string>>(
      {},
      { get: (_, k) => `<${String(k)}>` },
    ),
  };
  const plan = PAGES(placeholder).filter(
    (p) => ONLY === undefined || ONLY.includes(p.id),
  );
  // Page heights from the committed baselines (their PNG header); a page without one counts as one capture.
  const heightOf = (name: string): number | null => {
    const f = join(BASELINES, `${name}.png`);
    return existsSync(f) ? readFileSync(f).readUInt32BE(20) : null;
  };
  let n = SELFTEST_CAPTURES;
  console.log(`ui --dry-run: self-test ${SELFTEST_CAPTURES} captures`);
  for (const p of plan)
    for (const theme of THEMES)
      for (const width of WIDTHS) {
        const vh = width < 600 ? 844 : 900,
          h = heightOf(`${p.id}.${theme}.${width}`) ?? vh;
        const strips = Math.ceil(h / vh);
        n += strips;
        console.log(
          `  ${`${p.id}.${theme}.${width}`.padEnd(26)} ${String(h).padStart(5)}px  ${strips} capture${strips > 1 ? "s" : ""}`,
        );
      }
  console.log(
    `ui: ${n} captures (dry run), all screencast frames (no display-sleep assertions; no screenshot fallback)`,
  );
  process.exit(0);
}

const t0 = performance.now();
const say = (s: string) =>
  console.log(
    `[ui ${((performance.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${s}`,
  );
const ACCEPTANCE_TOKEN = process.env.ACCEPTANCE_TOKEN;
const TOKEN = given(ACCEPTANCE_TOKEN)
  ? ACCEPTANCE_TOKEN
  : `ui-gate-${process.pid}`;
// "" when not given: served and seeded here.
let BASE = opt("--base") ?? "",
  seedFile = opt("--seed") ?? "";
let server: ChildProcess | undefined,
  runner: FakeRunner<Dispatch> | undefined,
  browser: Browser | undefined;
// Browsers besides Chromium (WebKit), closed with it.
const browsers: Browser[] = [];
// The seed's temp dir, while there is one.
let work = "";
const cleanup = () => {
  // SIGTERM to serve.ts alone: it stops each of its children's process groups (scripts/serve.ts),
  // which a SIGKILL to it, or to its group, would orphan.
  server?.kill("SIGTERM");
  if (work !== "")
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  work = "";
};
// The browser is closed on every exit path: the finally below on success, failure and exceptions;
// on a signal, here, before exiting (process.exit skips finally), with a 5 s cap so a hung
// browser can't hold the exit. A connected platform browser also ends when its socket closes.
// Nothing retries a capture.
const closeBrowser = (): Promise<void> =>
  Promise.race([
    Promise.all(
      [browser, ...browsers.splice(0)]
        .filter((x) => x !== undefined)
        .map((x) => x.close().catch(() => {})),
    ),
    new Promise((r) => setTimeout(r, 5000)),
  ]).then(() => {
    browser = undefined;
  });
process.on("exit", () => {
  cleanup();
  console.log(
    `ui: ${captures.n} captures, all screencast frames (${captures.frames} frames, ${captures.retakes} retaken until two agreed; no display-sleep assertions; a frame that won't come fails the run, never a screenshot)`,
  );
});
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.once(sig, () => {
    void closeBrowser().finally(() => process.exit(code));
  });

let failures = 0;
// 0. Safari's baseline, read from the source (Chromium can't see it): no inline box clips its own text.
for (const f of inlineBaseline()) {
  console.log(
    `FAIL inline-baseline: ${f.file}:${f.line} ${f.selector}: an inline box with overflow has its baseline at its bottom edge in Safari (docs/contributing/ui.md "Baselines")`,
  );
  failures++;
}
try {
  const { chromium } = await import("playwright-core");
  const PROGRAM_BROWSER = process.env.PROGRAM_BROWSER,
    executable = opt("--executable");
  const b = given(PROGRAM_BROWSER)
    ? await chromium.connectOverCDP(PROGRAM_BROWSER, { timeout: 180_000 })
    : await chromium.launch(
        given(executable)
          ? { executablePath: executable }
          : { channel: "chrome" },
      );
  browser = b;
  const version = b.version();
  // The same views in WebKit, Safari's engine (the owner reads githost in Safari): through the
  // platform's endpoint ($PROGRAM_WEBKIT, at the Playwright version $PROGRAM_WEBKIT_PLAYWRIGHT
  // names), else a local Playwright WebKit when --engines asks for it. The checks measure the DOM,
  // so they hold in any engine; ui-same's pixels stay Chromium's (its captures are DevTools frames).
  const ENGINES: { engine: Engine; browser: Browser }[] = [
    { engine: "chromium", browser: b },
  ];
  if (wantWebkit) {
    const { webkit } = await import("playwright-core");
    const PROGRAM_WEBKIT = process.env.PROGRAM_WEBKIT;
    const w = given(PROGRAM_WEBKIT)
      ? await webkit.connect(PROGRAM_WEBKIT, { timeout: 180_000 })
      : await webkit.launch();
    browsers.push(w);
    ENGINES.push({ engine: "webkit", browser: w });
    say(`webkit ${w.version()} beside chromium ${version}`);
  } else if (given(RULE))
    say(
      ENGINES_OPT !== undefined
        ? "webkit: not run (--engines chromium)"
        : "webkit: not run (no $PROGRAM_WEBKIT; --engines chromium,webkit runs a local Playwright WebKit)",
    );

  // 1. The gate's own proof (not in --rule: it captures).
  const st = given(RULE) || flag("--no-selftest") ? [] : await selfTest(b);
  for (const f of st) console.log(`FAIL self-test: ${f}`);
  failures += st.length;
  if (!given(RULE) && !flag("--no-selftest"))
    say(
      st.length > 0
        ? "self-test FAILED"
        : "self-test passed: a name 3px low, an ellipsis ref off its baseline, a mark's letter 3px below its name's baseline, a count 3px low, an icon 3px low, a label centered on a chip in a row, a pill hanging under its heading, a page wider than its viewport, a 1px shift and a faint fill each fail; a planted late raster is retaken, a page that never settles fails capture; clean controls pass",
    );

  // 2. A seeded host.
  if (BASE === "") {
    const port = await servePort();
    BASE = `http://127.0.0.1:${port}`;
    runner = await startFakeRunner<Dispatch>();
    const srv = spawn(process.execPath, oldGateway(), {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: TOKEN,
        GITHOST_DEV_CLOCK: "1",
        // Notifications without settling: seeding reads them right after acting.
        GITHOST_NOTIFY_SETTLE: "0",
        RUNNER_URL: runner.url,
        INTERNAL_SECRET: runner.secret,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server = srv;
    srv.stderr.on("data", () => {});
    await new Promise<void>((ok, bad) => {
      createInterface({ input: srv.stdout }).on("line", (l) => {
        if (l.includes("ready")) ok();
      });
      srv.on("exit", (c) => bad(new Error(`serve exited (${c})`)));
    });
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
    say(`serving ${BASE}`);
  }
  /** The seed hands the host back to the real clock when its story ends, and pages are read at
   * SEED_NOW, so anything the host records later (a pull request's mergeability, computed on a
   * first visit) would read "in 12 d". Set the host's clock to SEED_NOW before each page (it
   * advances in real time from there). A host served without the dev clock answers 404: no-op. */
  const holdClock = async (): Promise<void> => {
    await fetch(`${BASE}/api/dev/clock`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ at: SEED_NOW }),
    });
  };
  if (seedFile === "") {
    work = mkdtempSync(join(resolve(tmpdir()), "githost-ui-"));
    const env = { ...process.env, BASE, ACCEPTANCE_TOKEN: TOKEN, SEED_NOW };
    const r = spawnSync(process.execPath, [script("seed-demo"), work], {
      env,
      encoding: "utf8",
    });
    if (r.status !== 0)
      throw new Error(
        `seed failed:\n${r.stdout.split("\n").slice(-6).join("\n")}\n${r.stderr}`,
      );
    seedFile = join(work, "seed.json");
    const demo = JSON.parse(readFileSync(seedFile, "utf8")) as DemoSeed;
    process.env.SEED_NOW = SEED_NOW; // seed-ci reads it
    if (runner !== undefined)
      demo.ci = await seedCi({
        base: BASE,
        admin: TOKEN,
        human: { name: demo.human, token: demo.token },
        runner,
        holdClock: true,
      });
    demo.runners = await seedRunners({
      base: BASE,
      admin: TOKEN,
      human: { name: demo.human, token: demo.token },
      issue: Number(demo.issues?.diacritics ?? 1),
      holdClock: true,
    });
    writeFileSync(seedFile, JSON.stringify(demo));
    say("seeded");
  }
  // The platform's endpoints close a connection left idle for minutes, as one is through a seed:
  // an engine whose browser went away connects again before the pages, rather than failing them.
  for (const e of ENGINES) {
    if (e.browser.isConnected()) continue;
    const { chromium, webkit } = await import("playwright-core");
    const again =
      e.engine === "chromium"
        ? given(process.env.PROGRAM_BROWSER)
          ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER, {
              timeout: 180_000,
            })
          : undefined
        : given(process.env.PROGRAM_WEBKIT)
          ? await webkit.connect(process.env.PROGRAM_WEBKIT, {
              timeout: 180_000,
            })
          : undefined;
    if (again === undefined) continue;
    say(`${e.engine}: connected again after the seed`);
    e.browser = again;
    browsers.push(again);
  }
  const seed = JSON.parse(readFileSync(seedFile, "utf8")) as DemoSeed;
  // The deployed system signs people in through their provider, and has no /api/session.
  const session = given(process.env.UI_SESSION)
    ? { session: process.env.UI_SESSION }
    : ((await (
        await fetch(`${BASE}/api/session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: seed.human, token: seed.token }),
        })
      ).json()) as { session: string });
  if (EVERY_PAGE) {
    const cookie = `githost_session=${session.session}`;
    seed.commits = await findCommits(BASE, seed, cookie);
    // A list shows a pull request's mergeability as last computed, and GET pull computes it: which
    // page a run reaches first would decide what the Overview says ("unchecked" or "fast-forward").
    // Open every open pull request first, so every run shoots the same state.
    // Open in every sense the lists use (pulls.astro: open, approved, rejected): a pull request with
    // changes requested left out here got its size from whichever context opened its page first,
    // so /pulls showed "+1 −1" in some views and not others.
    const open = (await (
      await fetch(`${BASE}/api/pulls?state=open,approved,rejected&limit=100`, {
        headers: { cookie },
      })
    ).json()) as { pulls?: { repo: string; number?: number; id?: number }[] };
    for (const r of open.pulls ?? [])
      await fetch(`${BASE}/api/repos/${r.repo}/pulls/${r.number ?? r.id}`, {
        headers: { cookie },
      });
  }
  const pages: UiPage[] = EVERY_PAGE
    ? // Every page and state ui-shots lists, by its id; focus shots are the same pages again.
      allPages(seed).filter(
        (p) => !given(p.focus) && (ONLY === undefined || ONLY.includes(p.id)),
      )
    : [
        ...PAGES(seed).filter((p) =>
          ONLY !== undefined ? ONLY.includes(p.id) : PATHS === undefined,
        ),
        ...(PATHS ?? []).map((path) => ({ id: path, path })),
      ];
  let rulePages: UiPage[] = [];
  // Not when shooting baselines, nor for --paths or the baseline rule alone.
  if (
    ALL_PAGES &&
    !EVERY_PAGE &&
    PATHS === undefined &&
    !UPDATE &&
    RULE !== "baseline"
  ) {
    seed.commits = await findCommits(
      BASE,
      seed,
      `githost_session=${session.session}`,
    );
    const shot = new Set(pages.map((p) => p.path));
    // Focus shots are the same pages again; ui-shots' list keeps its own ids and expected statuses.
    rulePages = allPages(seed).filter(
      (p) =>
        !given(p.focus) &&
        !shot.has(p.path) &&
        (ONLY === undefined || ONLY.includes(p.id)),
    );
  }

  // 3. Shoot, compare, check.
  const UI_DIFF_DIR = process.env.UI_DIFF_DIR;
  const diffDir = given(UI_DIFF_DIR)
    ? resolve(UI_DIFF_DIR)
    : mkdtempSync(join(resolve(tmpdir()), "githost-ui-diff-"));
  mkdirSync(diffDir, { recursive: true });
  if (UPDATE) mkdirSync(BASELINES, { recursive: true });
  const manifestPath = join(BASELINES, "manifest.json");
  const manifest = existsSync(manifestPath)
    ? (JSON.parse(readFileSync(manifestPath, "utf8")) as { browser?: string })
    : null;
  if (!UPDATE && manifest !== null && manifest.browser !== version)
    console.log(
      `WARN baselines were shot with ${manifest.browser}, this browser is ${version}: anti-aliasing may differ (shoot both trees in one run, as ui-same does)`,
    );
  const visual: string[] = [],
    overflows: string[] = [],
    baselines: string[] = [],
    // Content-Security-Policy violations (apps/web/astro.config.ts, the gateway's PAGE_POLICY): a
    // page whose own scripts, islands or images the policy refuses is broken, whatever it looks like.
    refused: string[] = [];
  // Warm the server's Mermaid chunks before any page is measured. A diagram is drawn on the client
  // from about 20 chunks fetched in a chain; a server's first serving of them took 22 s on an idle
  // machine (8 s, then 3 s, warm), so under load the first diagram page in a lane could pass
  // normalize()'s 30 s bound on aria-busy. One page with a diagram (atlas's README), drawn here
  // with a generous bound, and every page after it gets the chunks warm. A miss only costs time.
  {
    const warm = await (ENGINES[0]?.browser ?? b).newContext({
      viewport: { width: 1440, height: 900 },
    });
    await warm.addCookies([
      { name: "githost_session", value: session.session, url: BASE },
    ]);
    const page = await warm.newPage();
    await page
      .goto(`${BASE}/acceptance/atlas`, { waitUntil: "load", timeout: 120_000 })
      .then(() =>
        page.waitForFunction(
          () => document.querySelector('[aria-busy="true"]') === null,
          undefined,
          { timeout: 120_000 },
        ),
      )
      .catch(() => undefined);
    await warm.close();
  }
  const overflowed = (p: UiPage, view: string, o: Overflow) =>
    `${p.id} (${p.path}) ${view}: ${o.scrollWidth}px wide in a ${o.width}px viewport${o.culprits.length > 0 ? `\n    past the edge: ${o.culprits.join("; ")}` : ""}`;
  const written: string[] = [],
    changed: string[] = [],
    retaken: string[] = [];
  await Promise.all(
    ENGINES.flatMap(({ engine, browser: eb }) =>
      THEMES.flatMap((theme) =>
        WIDTHS.map(async (width) => {
          // How a failure names its view: "light 390", and "light 390 webkit" in WebKit.
          const view = `${theme} ${width}${engine === "chromium" ? "" : ` ${engine}`}`;
          const ctx = await eb.newContext({
            viewport: { width, height: width < 600 ? 844 : 900 },
            deviceScaleFactor: 1,
            colorScheme: theme,
            reducedMotion: "reduce",
          });
          ctx.setDefaultTimeout(120_000); // a loaded machine (the gate runs beside its other suites)
          await ctx.addCookies([
            { name: "githost_session", value: session.session, url: BASE },
          ]);
          // Signed-out pages in a context of their own, so pages can load side by side.
          const anon = await eb.newContext({
            viewport: { width, height: width < 600 ? 844 : 900 },
            deviceScaleFactor: 1,
            colorScheme: theme,
            reducedMotion: "reduce",
          });
          anon.setDefaultTimeout(120_000);
          try {
            await pool(pages, CONCURRENCY, async (p) => {
              const name = `${p.id}.${theme}.${width}${engine === "chromium" ? "" : `.${engine}`}`;
              const page = await (p.auth === false ? anon : ctx).newPage();
              page.on("console", (m) => {
                if (/Content Security Policy/i.test(m.text()))
                  refused.push(`${name} (${p.path}): ${m.text()}`);
              });
              try {
                await holdClock();
                const res = await page.goto(BASE + p.path, {
                  waitUntil: "load",
                });
                if (res?.status() !== (p.status ?? 200)) {
                  visual.push(
                    `${name}: ${p.path} answered ${res?.status()}, expected ${p.status ?? 200}`,
                  );
                  return;
                }
                await normalize(page, {
                  now: Date.parse(SEED_NOW),
                  mask: p.mask,
                  hide: p.hide,
                });
                if (given(PLANT))
                  await page.addStyleTag({ content: PLANTS[PLANT] ?? "" });
                if (RULE === "margins") {
                  // A probe, not a check: listed, never failed.
                  for (const v of await page.evaluate(marginsRule))
                    console.log(
                      `  margin ${p.id} ${view}: ${v.margin}px beside a ${v.gap}px gap: ${v.selector} (in ${v.parent})`,
                    );
                  return;
                }
                if (given(RULE)) {
                  if (RULE !== "baseline") {
                    const o = await page.evaluate(overflowRule);
                    if (o !== null) overflows.push(overflowed(p, view, o));
                  }
                  await openDetails(page);
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(baselineRule, {
                      debug: flag("--debug"),
                    }))
                      if (v.ok)
                        console.log(
                          `  ok ${p.id} ${view}: ${v.offset}px ${v.selector} "${v.text}"`,
                        );
                      else
                        baselines.push(
                          `${p.id} (${p.path}) ${view}: ${v.offset > 0 ? "+" : ""}${v.offset}px ${v.mark === true ? "off the name's middle" : v.row === true ? "off the row's baseline" : "off the line's baseline"}: ${v.selector} "${v.text}"`,
                        );
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(insetRule, {}))
                      baselines.push(
                        `${p.id} (${p.path}) ${view}: ${v.offset > 0 ? "+" : ""}${v.offset}px a head off its sheet's inset: ${v.selector} ${v.text}`,
                      );
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(squareRule))
                      baselines.push(
                        `${p.id} (${p.path}) ${view}: a square sheet: ${v.selector} ${v.text}`,
                      );
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(centerRule, {}))
                      baselines.push(
                        `${p.id} (${p.path}) ${view}: ${v.offset > 0 ? "+" : ""}${v.offset}px a control's words off its middle: ${v.selector} ${v.text}`,
                      );
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(seatRule, {}))
                      baselines.push(
                        `${p.id} (${p.path}) ${view}: a pill out of its line: ${v.selector} ${v.text}`,
                      );
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(trailRule, {}))
                      baselines.push(
                        `${p.id} (${p.path}) ${view}: ${v.offset > 0 ? "+" : ""}${v.offset}px a head's last control off its content's edge: ${v.selector} ${v.text}`,
                      );
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(h1Rule))
                      baselines.push(
                        `${p.id} (${p.path}) ${view}: one h1 per page, not ${v.selector}: ${v.text}`,
                      );
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(rowRule, {}))
                      baselines.push(
                        `${p.id} (${p.path}) ${view}: a table row: ${v.selector} (${v.text})`,
                      );
                  if (RULE !== "overflow")
                    for (const v of await page.evaluate(widthRule, {}))
                      baselines.push(
                        `${p.id} (${p.path}) ${view}: a box ${v.offset}px short of its column, with nothing past it: ${v.selector} (${v.text})`,
                      );
                  return;
                }
                const shot = await fullShot(page);
                // Under load a page once came out with none of normalize()'s changes (live times, raw ids,
                // smoothed text): fail loudly rather than compare an unnormalized page.
                if (!(await normalized(page)))
                  throw new Error(
                    `${name}: the page lost its normalization before it was captured (it reloaded?)`,
                  );
                let png = pack(shot);
                const file = `${name}.png`;
                if (UPDATE) {
                  // Rewrite only what changed: an unchanged page leaves its file (and git) alone.
                  const old = existsSync(join(BASELINES, file))
                    ? readFileSync(join(BASELINES, file))
                    : null;
                  if (old === null || compare(png, old).pixels !== 0) {
                    writeFileSync(join(BASELINES, file), png);
                    changed.push(file);
                  }
                  written.push(file);
                } else if (!existsSync(join(BASELINES, file))) {
                  writeFileSync(join(diffDir, `${name}.actual.png`), png);
                  visual.push(
                    `${name}: no baseline ${join(BASE_NAME, file)}\n    actual   ${join(diffDir, `${name}.actual.png`)}`,
                  );
                } else {
                  let r = compare(png, readFileSync(join(BASELINES, file)));
                  // A whole load can draw differently under load (every glyph's anti-aliasing once), and
                  // frames of that load agree with each other: a mismatch is shot again on a fresh load,
                  // and fails only if that one differs too (a real change differs on every load).
                  if (!r.ok) {
                    const first = r.why;
                    await holdClock();
                    await page.goto(BASE + p.path, { waitUntil: "load" });
                    await normalize(page, {
                      now: Date.parse(SEED_NOW),
                      mask: p.mask,
                      hide: p.hide,
                    });
                    if (given(PLANT))
                      await page.addStyleTag({ content: PLANTS[PLANT] ?? "" });
                    const again = pack(await fullShot(page));
                    if (!(await normalized(page)))
                      throw new Error(
                        `${name}: the page lost its normalization before it was captured (it reloaded?)`,
                      );
                    r = compare(again, readFileSync(join(BASELINES, file)));
                    if (r.ok) retaken.push(`${name} (first load: ${first})`);
                    else png = again;
                  }
                  if (!r.ok) {
                    writeFileSync(join(diffDir, `${name}.actual.png`), png);
                    writeFileSync(
                      join(diffDir, `${name}.baseline.png`),
                      readFileSync(join(BASELINES, file)),
                    );
                    if (r.diff !== null)
                      writeFileSync(join(diffDir, `${name}.diff.png`), r.diff);
                    visual.push(
                      `${name} (${p.path}): ${r.why}\n` +
                        (r.diff !== null
                          ? `    diff     ${join(diffDir, `${name}.diff.png`)}\n`
                          : "") +
                        `    actual   ${join(diffDir, `${name}.actual.png`)}\n    baseline ${join(diffDir, `${name}.baseline.png`)}`,
                    );
                  }
                }
                if (flag("--visual-only")) return;
                // Overflow as the page loads (menus opened all at once could reach past an edge, which a
                // reader never sees); then every <details> open, so their contents are measured too.
                const o = await page.evaluate(overflowRule);
                if (o !== null) overflows.push(overflowed(p, view, o));
                await openDetails(page);
                for (const v of await page.evaluate(baselineRule, {}))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: ${v.offset > 0 ? "+" : ""}${v.offset}px ${v.mark === true ? "off the name's middle" : v.row === true ? "off the row's baseline" : "off the line's baseline"}: ${v.selector} "${v.text}"`,
                  );
                for (const v of await page.evaluate(insetRule, {}))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: ${v.offset > 0 ? "+" : ""}${v.offset}px a head off its sheet's inset: ${v.selector} ${v.text}`,
                  );
                for (const v of await page.evaluate(squareRule))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: a square sheet: ${v.selector} ${v.text}`,
                  );
                for (const v of await page.evaluate(centerRule, {}))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: ${v.offset > 0 ? "+" : ""}${v.offset}px a control's words off its middle: ${v.selector} ${v.text}`,
                  );
                for (const v of await page.evaluate(seatRule, {}))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: a pill out of its line: ${v.selector} ${v.text}`,
                  );
                for (const v of await page.evaluate(trailRule, {}))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: ${v.offset > 0 ? "+" : ""}${v.offset}px a head's last control off its content's edge: ${v.selector} ${v.text}`,
                  );
                for (const v of await page.evaluate(h1Rule))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: one h1 per page, not ${v.selector}: ${v.text}`,
                  );
                for (const v of await page.evaluate(rowRule, {}))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: a table row: ${v.selector} (${v.text})`,
                  );
                for (const v of await page.evaluate(widthRule, {}))
                  baselines.push(
                    `${p.id} (${p.path}) ${view}: a box ${v.offset}px short of its column, with nothing past it: ${v.selector} (${v.text})`,
                  );
              } catch (e) {
                // One page that won't settle (a diagram still busy under load) is that page's failure,
                // named with its view; the other pages are still measured.
                overflows.push(
                  `${p.id} (${p.path}) ${view}: ${message(e).split("\n")[0]}`,
                );
              } finally {
                await page.close();
              }
            });
            for (const p of rulePages) {
              if (p.auth === false) await ctx.clearCookies();
              const page = await ctx.newPage();
              try {
                await holdClock();
                const res = await page.goto(BASE + p.path, {
                  waitUntil: "load",
                });
                if (res?.status() !== (p.status ?? 200)) {
                  overflows.push(
                    `${p.id} (${p.path}) ${view}: answered ${res?.status()}, expected ${p.status ?? 200}`,
                  );
                  continue;
                }
                await page.evaluate(() => document.fonts.ready);
                const o = await page.evaluate(overflowRule);
                if (o !== null) overflows.push(overflowed(p, view, o));
              } catch (e) {
                overflows.push(
                  `${p.id} (${p.path}) ${view}: ${message(e).split("\n")[0]}`,
                );
              } finally {
                await page.close();
                if (p.auth === false)
                  await ctx.addCookies([
                    {
                      name: "githost_session",
                      value: session.session,
                      url: BASE,
                    },
                  ]);
              }
            }
          } finally {
            await anon.close();
            await ctx.close();
          }
        }),
      ),
    ),
  );
  const shots = pages.length * THEMES.length * WIDTHS.length * ENGINES.length;
  const views =
    (pages.length + rulePages.length) *
    THEMES.length *
    WIDTHS.length *
    ENGINES.length;
  if (UPDATE) {
    // Baselines no page makes any more go, so the folder holds only what is checked.
    if (ONLY === undefined)
      for (const f of readdirSync(BASELINES))
        if (f.endsWith(".png") && !written.includes(f))
          unlinkSync(join(BASELINES, f));
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          browser: version,
          seedNow: SEED_NOW,
          widths: WIDTHS,
          themes: THEMES,
          pages: (EVERY_PAGE ? pages : PAGES(seed)).map((p) => p.id),
        },
        null,
        2,
      ) + "\n",
    );
    say(
      `${changed.length} of ${written.length} baselines changed in ${BASE_NAME} (${version})${changed.length > 0 && !given(BASELINES_DIR) ? `: ${changed.join(", ")}; review them (git diff --stat, open the PNGs) and commit them with the change` : ""}`,
    );
  } else if (given(RULE)) {
    if (visual.length > 0) for (const v of visual) console.log(`FAIL ${v}`);
  } else if (visual.length > 0) {
    console.log(
      `\nFAIL visual: ${visual.length} of ${shots} shots differ from ${BASE_NAME}. If the change was meant to move pixels, it isn't a refactor: nothing is retaken.`,
    );
    for (const v of visual) console.log(`  ${v}`);
  } else say(`visual: ${shots} shots match their baselines`);
  if (retaken.length > 0)
    say(
      `visual: ${retaken.length} matched only on a second load (a flake, not a change):\n    ${retaken.join("\n    ")}`,
    );
  if (overflows.length > 0) {
    console.log(
      `\nFAIL pages: ${overflows.length} page views are wider than their viewport or didn't load (docs/contributing/ui.md "Checking your page"):`,
    );
    for (const r of overflows) console.log(`  ${r}`);
  } else if (RULE !== "baseline")
    say(`overflow: every page fits its width, on ${views} page views`);
  if (baselines.length > 0) {
    console.log(
      `\nFAIL baseline rule: ${baselines.length} inline components sit off their line (text more than 0.5px off its baseline, a box more than 2px off its text's middle; docs/contributing/ui.md "Checking your page"):`,
    );
    for (const b of baselines) console.log(`  ${b}`);
  } else if (RULE !== "overflow")
    say(
      `baseline rule: every name, ref and label in running text on its line's baseline, on ${shots} page views`,
    );
  if (refused.length > 0) {
    console.log(
      `\nFAIL csp: ${refused.length} things the Content-Security-Policy refused (apps/web/astro.config.ts):`,
    );
    for (const r of refused) console.log(`  ${r}`);
  } else say(`csp: nothing refused, on ${views} page views`);
  failures +=
    (UPDATE ? 0 : visual.length) +
    overflows.length +
    baselines.length +
    refused.length;
} catch (e) {
  failures++;
  console.log(
    `FAIL ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
  );
} finally {
  await closeBrowser();
  runner?.close();
  cleanup();
}
say(failures > 0 ? `FAILED (${failures})` : "passed");
process.exit(failures > 0 ? 1 : 0);

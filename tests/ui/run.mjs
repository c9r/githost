#!/usr/bin/env node
// The UI gate: visual regressions and measured layout defects, on /-/ui and the key pages.
//
//   node tests/ui/run.mjs --serve [--all-pages]  check against tests/ui/baselines; --all-pages also checks
//                                             that every page scripts/ui-pages.ts lists loads and fits its
//                                             width (gate.ts suite "ui")
//   node tests/ui/run.mjs --serve --update    shoot new baselines (pnpm ui:baselines), then commit them
//   node tests/ui/run.mjs --dry-run           the plan and its capture count, with no browser, serve or seed
//   node tests/ui/run.mjs --serve --rule baseline|overflow|all|margins [--paths /a,/b]
//                                             the DOM checks alone (pnpm ui:rule): no captures, no self-test;
//                                             --debug lists every component measured, passing or not;
//                                             margins lists outer margins that add to a parent's gap
//   [--only ui,needs-you] [--plant shift|baseline|overflow] [--base URL --seed FILE] [--keep]
//   --every-page                              shoot every page scripts/ui-pages.ts lists (not only the
//                                             gate's nine), with its expected status, signed out where it says
//   --baselines DIR                           compare with (or, with --update, shoot into) DIR instead of
//                                             tests/ui/baselines; scripts/ui-same.ts uses both
//   --visual-only                             pixels alone: skip the overflow and line checks
//   --no-selftest                             skip step 1 (ui-same runs it once, not per tree)
//   $UI_ROOT                                  serve and seed the githost at this path (default: this file's tree)
//
// 0. tests/ui/inline-baseline.ts: no inline box with overflow (Safari lifts its text off the line).
// 1. Self-test (tests/ui/selftest.mjs): a planted 1px shift, faint fill, misaligned name, ref,
//    mark, count and icon, and a page wider than its viewport must each fail; clean controls pass.
// 2. Serve githost (scripts/serve.ts, GITHOST_PREBUILT honored) with the dev clock, seed it with
//    scripts/seed-demo.ts and seed-ci.ts at a fixed SEED_NOW, so commit ids and recorded times repeat.
// 3. For every page, light and dark, 1440 and 390: load it signed in as the seeded admin, freeze
//    relative times at SEED_NOW (shoot.mjs normalize), shoot the full page at 1x and compare it with
//    tests/ui/baselines/<page>.<theme>.<width>.png (pixelmatch); then measure, in the DOM, horizontal
//    overflow and inline components off their line (rule.mjs), with every <details> open.
// Fails (exit 1) on any differing page, with the diff, actual and baseline images written to
// $UI_DIFF_DIR (gate.ts sets it beside its logs; else a temp dir) and their paths printed, and on
// any page wider than its viewport or component off its line, with page, theme, width and selector.
// --plant injects a known violation into every page, to see a failing run (docs/contributing/ui.md).
import { spawn, spawnSync } from "node:child_process";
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
import { startFakeRunner } from "../api/fake-runner.ts";
import { seedCi } from "../../scripts/seed-ci.ts";
import { servePort } from "../port.ts";
import { baselineRule, marginsRule, overflowRule } from "./rule.mjs";
import {
  captures,
  compare,
  fullShot,
  normalize,
  normalized,
  openDetails,
  pack,
} from "./shoot.mjs";
import { SELFTEST_CAPTURES, selfTest } from "./selftest.mjs";
import { scan as inlineBaseline } from "./inline-baseline.ts";
import { findCommits, shots as allPages } from "../../scripts/ui-pages.ts";

const args = process.argv.slice(2);
const opt = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (k) => args.includes(k);
// The tree served and seeded: this one, or $UI_ROOT (ui-same serves an older tree with this harness).
const root = process.env.UI_ROOT
  ? resolve(process.env.UI_ROOT)
  : join(dirname(fileURLToPath(import.meta.url)), "../..");
// Its scripts: .ts since step 1 of the TypeScript change, .mjs in an older tree.
const script = (name) =>
  join(
    root,
    existsSync(join(root, `scripts/${name}.ts`))
      ? `scripts/${name}.ts`
      : `scripts/${name}.mjs`,
  );
const BASELINES = opt("--baselines")
  ? resolve(opt("--baselines"))
  : join(root, "tests/ui/baselines");
const EVERY_PAGE = flag("--every-page");
const BASE_NAME = opt("--baselines") ? BASELINES : "tests/ui/baselines";
const UPDATE = flag("--update");
const ONLY = opt("--only")?.split(",");
const PLANT = opt("--plant");
// --rule: the DOM checks alone, on the gate's pages (--only) and/or any paths (--paths), taking no
// captures, so any branch can check its CSS cheaply.
const RULE = opt("--rule");
if (RULE && !["baseline", "overflow", "all", "margins"].includes(RULE)) {
  console.error("--rule: one of baseline, overflow, all, margins");
  process.exit(2);
}
const PATHS = opt("--paths")?.split(",").filter(Boolean);
// --all-pages: also every other page scripts/ui-pages.ts lists (no shots): it loads with its
// expected status and fits its width.
const ALL_PAGES = flag("--all-pages");
// The story's "now": every seeded time is before it, and relative times are read at it.
const SEED_NOW = "2026-12-01T12:00:00.000Z";
const THEMES = ["light", "dark"];
const WIDTHS = [1440, 390];

/** The pages, from the seed's ids. `mask`: selectors hidden in the shot (what the seed can't freeze). */
const PAGES = (s) => [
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
  { id: "record", path: "/acceptance/orbit/record" },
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
const PLANTS = {
  // Every page's main content 2000px wide: wider than either viewport.
  overflow: "main { min-width: 2000px; }",
  // Every name and ref in running text, 3px below the line's baseline.
  baseline: ".who, .ref { position: relative; top: 3px; }",
  // Every page's first heading, 1px down.
  shift: "main h1, main h2 { position: relative; top: 1px; }",
};
if (PLANT && !PLANTS[PLANT]) {
  console.error(`--plant: one of ${Object.keys(PLANTS).join(", ")}`);
  process.exit(2);
}

// --dry-run: walk the plan (self-test, pages × themes × widths) and count the captures a real run
// takes, one per page view (fullShot) plus the self-test's, launching nothing.
if (flag("--dry-run")) {
  const placeholder = {
    pulls: new Proxy({}, { get: (_, k) => `<${String(k)}>` }),
  };
  const plan = PAGES(placeholder).filter((p) => !ONLY || ONLY.includes(p.id));
  // Page heights from the committed baselines (their PNG header); a page without one counts as one capture.
  const heightOf = (name) => {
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
const say = (s) =>
  console.log(
    `[ui ${((performance.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${s}`,
  );
const TOKEN = process.env.ACCEPTANCE_TOKEN || `ui-gate-${process.pid}`;
let BASE = opt("--base"),
  seedFile = opt("--seed");
let server, runner, browser, work;
const cleanup = () => {
  server?.kill("SIGTERM");
  if (work) rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  work = null;
};
// The browser is closed on every exit path: the finally below on success, failure and exceptions;
// on a signal, here, before exiting (process.exit skips finally), with a 5 s cap so a hung
// browser can't hold the exit. A connected platform browser also ends when its socket closes.
// Nothing retries a capture.
const closeBrowser = () =>
  browser
    ? Promise.race([
        browser.close().catch(() => {}),
        new Promise((r) => setTimeout(r, 5000)),
      ]).then(() => {
        browser = null;
      })
    : Promise.resolve();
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
])
  process.once(sig, () => {
    closeBrowser().finally(() => process.exit(code));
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
  browser = process.env.PROGRAM_BROWSER
    ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER)
    : await chromium.launch(
        opt("--executable")
          ? { executablePath: opt("--executable") }
          : { channel: "chrome" },
      );
  const version = browser.version();

  // 1. The gate's own proof (not in --rule: it captures).
  const st = RULE || flag("--no-selftest") ? [] : await selfTest(browser);
  for (const f of st) console.log(`FAIL self-test: ${f}`);
  failures += st.length;
  if (!RULE && !flag("--no-selftest"))
    say(
      st.length
        ? "self-test FAILED"
        : "self-test passed: a name 3px low, an ellipsis ref off its baseline, a mark's letter 3px below its name's baseline, a count 3px low, an icon 3px low, a label centered on a chip in a row, a page wider than its viewport, a 1px shift and a faint fill each fail; a planted late raster is retaken, a page that never settles fails capture; clean controls pass",
    );

  // 2. A seeded host.
  if (!BASE) {
    const port = await servePort();
    BASE = `http://127.0.0.1:${port}`;
    runner = await startFakeRunner();
    server = spawn(process.execPath, [script("serve")], {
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
    server.stderr.on("data", () => {});
    await new Promise((ok, bad) => {
      createInterface({ input: server.stdout }).on(
        "line",
        (l) => l.includes("ready") && ok(),
      );
      server.on("exit", (c) => bad(new Error(`serve exited (${c})`)));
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
  if (!seedFile) {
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
    const demo = JSON.parse(readFileSync(seedFile, "utf8"));
    process.env.SEED_NOW = SEED_NOW; // seed-ci reads it
    if (runner)
      demo.ci = await seedCi({
        base: BASE,
        admin: TOKEN,
        human: { name: demo.human, token: demo.token },
        runner,
      });
    writeFileSync(seedFile, JSON.stringify(demo));
    say("seeded");
  }
  const seed = JSON.parse(readFileSync(seedFile, "utf8"));
  const session = await (
    await fetch(`${BASE}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: seed.human, token: seed.token }),
    })
  ).json();
  if (EVERY_PAGE) {
    const cookie = `githost_session=${session.session}`;
    seed.commits = await findCommits(BASE, seed, cookie);
    // A list shows a pull request's mergeability as last computed, and GET pull computes it: which
    // page a run reaches first would decide what the Overview says ("unchecked" or "fast-forward").
    // Open every open pull request first, so every run shoots the same state.
    // Open in every sense the lists use (pulls.astro: open, approved, rejected): a pull request with
    // changes requested left out here got its size from whichever context opened its page first,
    // so /pulls showed "+1 −1" in some views and not others.
    const open = await (
      await fetch(`${BASE}/api/pulls?state=open,approved,rejected&limit=100`, {
        headers: { cookie },
      })
    ).json();
    for (const r of open.pulls ?? [])
      await fetch(`${BASE}/api/repos/${r.repo}/pulls/${r.number ?? r.id}`, {
        headers: { cookie },
      });
  }
  const pages = EVERY_PAGE
    ? // Every page and state ui-shots lists, by its id; focus shots are the same pages again.
      allPages(seed).filter((p) => !p.focus && (!ONLY || ONLY.includes(p.id)))
    : [
        ...PAGES(seed).filter((p) => (ONLY ? ONLY.includes(p.id) : !PATHS)),
        ...(PATHS ?? []).map((path) => ({ id: path, path })),
      ];
  let rulePages = [];
  // Not when shooting baselines, nor for --paths or the baseline rule alone.
  if (ALL_PAGES && !EVERY_PAGE && !PATHS && !UPDATE && RULE !== "baseline") {
    seed.commits = await findCommits(
      BASE,
      seed,
      `githost_session=${session.session}`,
    );
    const shot = new Set(pages.map((p) => p.path));
    // Focus shots are the same pages again; ui-shots' list keeps its own ids and expected statuses.
    rulePages = allPages(seed).filter(
      (p) => !p.focus && !shot.has(p.path) && (!ONLY || ONLY.includes(p.id)),
    );
  }

  // 3. Shoot, compare, check.
  const diffDir = process.env.UI_DIFF_DIR
    ? resolve(process.env.UI_DIFF_DIR)
    : mkdtempSync(join(resolve(tmpdir()), "githost-ui-diff-"));
  mkdirSync(diffDir, { recursive: true });
  if (UPDATE) mkdirSync(BASELINES, { recursive: true });
  const manifestPath = join(BASELINES, "manifest.json");
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : null;
  if (!UPDATE && manifest && manifest.browser !== version)
    console.log(
      `WARN baselines were shot with ${manifest.browser}, this browser is ${version}: anti-aliasing may differ (pnpm ui:baselines to reshoot)`,
    );
  const visual = [],
    overflows = [],
    baselines = [];
  const overflowed = (p, theme, width, o) =>
    `${p.id} (${p.path}) ${theme} ${width}: ${o.scrollWidth}px wide in a ${o.width}px viewport${o.culprits.length ? `\n    past the edge: ${o.culprits.join("; ")}` : ""}`;
  const written = [],
    changed = [],
    retaken = [];
  await Promise.all(
    THEMES.flatMap((theme) =>
      WIDTHS.map(async (width) => {
        const ctx = await browser.newContext({
          viewport: { width, height: width < 600 ? 844 : 900 },
          deviceScaleFactor: 1,
          colorScheme: theme,
          reducedMotion: "reduce",
        });
        ctx.setDefaultTimeout(120_000); // a loaded machine (the gate runs beside its other suites)
        await ctx.addCookies([
          { name: "githost_session", value: session.session, url: BASE },
        ]);
        try {
          for (const p of pages) {
            const name = `${p.id}.${theme}.${width}`;
            if (p.auth === false) await ctx.clearCookies();
            const page = await ctx.newPage();
            try {
              const res = await page.goto(BASE + p.path, { waitUntil: "load" });
              if (res?.status() !== (p.status ?? 200)) {
                visual.push(
                  `${name}: ${p.path} answered ${res?.status()}, expected ${p.status ?? 200}`,
                );
                continue;
              }
              await normalize(page, {
                now: Date.parse(SEED_NOW),
                mask: p.mask,
                hide: p.hide,
              });
              if (PLANT) await page.addStyleTag({ content: PLANTS[PLANT] });
              if (RULE === "margins") {
                // A probe, not a check: listed, never failed.
                for (const v of await page.evaluate(marginsRule))
                  console.log(
                    `  margin ${p.id} ${theme} ${width}: ${v.margin}px beside a ${v.gap}px gap: ${v.selector} (in ${v.parent})`,
                  );
                continue;
              }
              if (RULE) {
                if (RULE !== "baseline") {
                  const o = await page.evaluate(overflowRule);
                  if (o) overflows.push(overflowed(p, theme, width, o));
                }
                await openDetails(page);
                if (RULE !== "overflow")
                  for (const v of await page.evaluate(baselineRule, {
                    debug: flag("--debug"),
                  }))
                    if (v.ok)
                      console.log(
                        `  ok ${p.id} ${theme} ${width}: ${v.offset}px ${v.selector} "${v.text}"`,
                      );
                    else
                      baselines.push(
                        `${p.id} (${p.path}) ${theme} ${width}: ${v.offset > 0 ? "+" : ""}${v.offset}px ${v.mark ? "off the name's middle" : v.row ? "off the row's baseline" : "off the line's baseline"}: ${v.selector} "${v.text}"`,
                      );
                continue;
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
                if (!old || compare(png, old).pixels !== 0) {
                  writeFileSync(join(BASELINES, file), png);
                  changed.push(file);
                }
                written.push(file);
              } else if (!existsSync(join(BASELINES, file))) {
                writeFileSync(join(diffDir, `${name}.actual.png`), png);
                visual.push(
                  `${name}: no baseline ${join(BASE_NAME, file)}${opt("--baselines") ? "" : " (pnpm ui:baselines makes it)"}\n    actual   ${join(diffDir, `${name}.actual.png`)}`,
                );
              } else {
                let r = compare(png, readFileSync(join(BASELINES, file)));
                // A whole load can draw differently under load (every glyph's anti-aliasing once), and
                // frames of that load agree with each other: a mismatch is shot again on a fresh load,
                // and fails only if that one differs too (a real change differs on every load).
                if (!r.ok) {
                  const first = r.why;
                  await page.goto(BASE + p.path, { waitUntil: "load" });
                  await normalize(page, {
                    now: Date.parse(SEED_NOW),
                    mask: p.mask,
                    hide: p.hide,
                  });
                  if (PLANT) await page.addStyleTag({ content: PLANTS[PLANT] });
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
                  if (r.diff)
                    writeFileSync(join(diffDir, `${name}.diff.png`), r.diff);
                  visual.push(
                    `${name} (${p.path}): ${r.why}\n` +
                      (r.diff
                        ? `    diff     ${join(diffDir, `${name}.diff.png`)}\n`
                        : "") +
                      `    actual   ${join(diffDir, `${name}.actual.png`)}\n    baseline ${join(diffDir, `${name}.baseline.png`)}`,
                  );
                }
              }
              if (flag("--visual-only")) continue;
              // Overflow as the page loads (menus opened all at once could reach past an edge, which a
              // reader never sees); then every <details> open, so their contents are measured too.
              const o = await page.evaluate(overflowRule);
              if (o) overflows.push(overflowed(p, theme, width, o));
              await openDetails(page);
              for (const v of await page.evaluate(baselineRule, {}))
                baselines.push(
                  `${p.id} (${p.path}) ${theme} ${width}: ${v.offset > 0 ? "+" : ""}${v.offset}px ${v.mark ? "off the name's middle" : v.row ? "off the row's baseline" : "off the line's baseline"}: ${v.selector} "${v.text}"`,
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
          for (const p of rulePages) {
            if (p.auth === false) await ctx.clearCookies();
            const page = await ctx.newPage();
            try {
              const res = await page.goto(BASE + p.path, { waitUntil: "load" });
              if (res?.status() !== (p.status ?? 200)) {
                overflows.push(
                  `${p.id} (${p.path}) ${theme} ${width}: answered ${res?.status()}, expected ${p.status ?? 200}`,
                );
                continue;
              }
              await page.evaluate(() => document.fonts.ready);
              const o = await page.evaluate(overflowRule);
              if (o) overflows.push(overflowed(p, theme, width, o));
            } catch (e) {
              overflows.push(
                `${p.id} (${p.path}) ${theme} ${width}: ${e.message.split("\n")[0]}`,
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
          await ctx.close();
        }
      }),
    ),
  );
  const shots = pages.length * THEMES.length * WIDTHS.length;
  const views =
    (pages.length + rulePages.length) * THEMES.length * WIDTHS.length;
  if (UPDATE) {
    // Baselines no page makes any more go, so the folder holds only what is checked.
    if (!ONLY)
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
      `${changed.length} of ${written.length} baselines changed in ${BASE_NAME} (${version})${changed.length && !opt("--baselines") ? `: ${changed.join(", ")}; review them (git diff --stat, open the PNGs) and commit them with the change` : ""}`,
    );
  } else if (RULE) {
    if (visual.length) for (const v of visual) console.log(`FAIL ${v}`);
  } else if (visual.length) {
    console.log(
      `\nFAIL visual: ${visual.length} of ${shots} shots differ from ${BASE_NAME}. If the change is intended, \`pnpm ui:baselines\` and commit the new PNGs with it.`,
    );
    for (const v of visual) console.log(`  ${v}`);
  } else say(`visual: ${shots} shots match their baselines`);
  if (retaken.length)
    say(
      `visual: ${retaken.length} matched only on a second load (a flake, not a change):\n    ${retaken.join("\n    ")}`,
    );
  if (overflows.length) {
    console.log(
      `\nFAIL pages: ${overflows.length} page views are wider than their viewport or didn't load (docs/contributing/ui.md "Checking your page"):`,
    );
    for (const r of overflows) console.log(`  ${r}`);
  } else if (RULE !== "baseline")
    say(`overflow: every page fits its width, on ${views} page views`);
  if (baselines.length) {
    console.log(
      `\nFAIL baseline rule: ${baselines.length} inline components sit off their line (text more than 0.5px off its baseline, a box more than 2px off its text's middle; docs/contributing/ui.md "Checking your page"):`,
    );
    for (const b of baselines) console.log(`  ${b}`);
  } else if (RULE !== "overflow")
    say(
      `baseline rule: every name, ref and label in running text on its line's baseline, on ${shots} page views`,
    );
  failures +=
    (UPDATE ? 0 : visual.length) + overflows.length + baselines.length;
} catch (e) {
  failures++;
  console.log(`FAIL ${e.stack ?? e.message}`);
} finally {
  await closeBrowser();
  runner?.close();
  cleanup();
}
say(failures ? `FAILED (${failures})` : "passed");
process.exit(failures ? 1 : 0);

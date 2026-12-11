// UI tests: build the Astro Worker, run it in workerd (wrangler dev) against a mock of the JSON
// API (test/mock), drive it with a real Chrome, and require every page to be axe-clean
// (WCAG 2.2 A/AA plus best practices) in both light and dark themes.
//
// Chrome: $CHROME_PATH, else the usual install locations. Without one, the browser tests skip.
// UI_TEST_BROWSER=0 skips them too (gate.mjs, unless the change touches pages);
// UI_TEST_PROGRAM_BROWSER=1 uses the platform browser instead of launching a local Chrome;
// UI_TEST_AXE_OFF=rule,rule turns named axe rules off (gate.mjs: target-size, until its fix lands).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..");
const require = createRequire(import.meta.url);

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => p && existsSync(p));
}

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const PAGES = [
  ["/signin", "Sign in"],
  ["/", "Needs you"],
  ["/repos", "Repositories"],
  ["/pulls", "Pull requests"],
  ["/agents", "Agents and people"],
  ["/agents/builder-1", "builder-1"],
  ["/activity", "Activity"],
  ["/agents/builder-1?confirm=rotate", "builder-1"],
  ["/agents/builder-1?confirm=revoke", "builder-1"],
  ["/agents/old-bot", "old-bot"],
  ["/acceptance/atlas", "atlas"],
  ["/acceptance/empty-repo", "empty-repo"],
  ["/acceptance/atlas/log", "Ref log"],
  ["/acceptance/atlas/commits", "Commits"],
  [`/acceptance/atlas/commit/${"a1".repeat(20)}`, "parse: split on commas outside quotes"],
  ["/acceptance/atlas/tree?ref=refs/heads/main", "Files"],
  ["/acceptance/atlas/tree?ref=refs/heads/main&path=src", "Files"],
  ["/acceptance/atlas/blob?ref=refs/heads/main&path=README.md", "README.md"],
  ["/acceptance/atlas/pulls", "Pull requests"],
  ["/acceptance/atlas/pulls?state=all", "Pull requests"],
  ["/acceptance/atlas/pull/3", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/3/files", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/3/commits", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/2", "Document the parse API"],
  ["/acceptance/atlas/pull/1", "Initial parser"],
  ["/acceptance/atlas/issues", "Issues"],
  ["/acceptance/atlas/issues?state=closed", "Issues"],
  ["/acceptance/atlas/issues/new", "New issue"],
  ["/acceptance/atlas/issues/5", "Empty input crashes parse()"],
  ["/acceptance/empty-repo/issues", "Issues"],
  ["/acceptance/nope", "Not found"],
];

const chromePath = findChrome();
let server;
let base;
let browser;
let browserError = "no Chrome found (set CHROME_PATH)";

const state = join(tmpdir(), `githost-web-test-${process.pid}`);
// Backstop: however the run ends, its persisted state goes (after() does it in order first).
process.on("exit", () => {
  try { rmSync(state, { recursive: true, force: true }); } catch {}
});

before(async () => {
  execFileSync(process.execPath, [join(app, "node_modules/astro/bin/astro.mjs"), "build", "--silent"], {
    cwd: app,
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(
    process.execPath,
    [
      join(app, "node_modules/wrangler/bin/wrangler.js"), "dev",
      "-c", join(here, "mock/wrangler.jsonc"),
      "-c", join(app, "dist/server/wrangler.json"),
      "--ip", "127.0.0.1", "--port", String(port),
      "--persist-to", join(state, "wrangler"),
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: app,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(state, "logs"), XDG_CONFIG_HOME: join(state, "config") },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  server.stdout.on("data", (d) => (out += d));
  server.stderr.on("data", (d) => (out += d));
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/signin`);
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline || server.exitCode !== null) throw new Error(`wrangler dev didn't come up:\n${out}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  if (process.env.UI_TEST_BROWSER === "0") {
    // Off (scripts/gate.mjs sets it unless the change touches pages): no browser at all, so
    // nothing keeps the owner's display awake; the jsdom audit below still runs.
    browserError = "UI_TEST_BROWSER=0: in-browser checks off";
  } else if (process.env.PROGRAM_BROWSER && process.env.UI_TEST_PROGRAM_BROWSER) {
    // Opt-in (UI_TEST_PROGRAM_BROWSER=1): the platform browser, a DevTools endpoint that reaches
    // loopback, so no local Chrome is needed.
    const { chromium } = require("playwright-core");
    try {
      browser = await chromium.connectOverCDP(process.env.PROGRAM_BROWSER);
    } catch (e) {
      if (process.env.REQUIRE_BROWSER) throw e;
      browserError = `PROGRAM_BROWSER: ${String(e.message).split("\n")[0]}`;
    }
  } else if (chromePath) {
    const { chromium } = require("playwright-core");
    try {
      browser = await chromium.launch({ executablePath: chromePath, headless: true });
    } catch (e) {
      // Some sandboxes (macOS Seatbelt) forbid Chromium's mach-port rendezvous. Say so; the
      // jsdom audit below still runs. Set REQUIRE_BROWSER=1 to make this fatal.
      if (process.env.REQUIRE_BROWSER) throw e;
      browserError = String(e.message).split("\n")[0];
      console.warn(`warning: Chrome would not start, skipping in-browser checks: ${browserError}`);
    }
  }
});

after(async () => {
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server.once("exit", r));
    server.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
  }
  // wrangler's persisted state (DO and R2 storage): runs left behind fill the disk.
  rmSync(state, { recursive: true, force: true, maxRetries: 3 });
});

describe("server rendering", () => {
  test("the front page sorts reviews into ready, awaiting and blocked, with one-click actions", async () => {
    const html = await (await fetch(`${base}/`, { headers: { cookie: "githost_session=s-ada" } })).text();
    const section = (id) => html.split(`id="${id}"`)[1]?.split("</section>")[0] ?? "";
    assert.match(section("ready-h"), /Document the parse API[\s\S]*Merge<span class="sr-only"[^>]*> Document the parse API/);
    assert.match(section("await-h"), /Speed up quoting[\s\S]*Approve<span class="sr-only"[^>]*> Speed up quoting/);
    assert.match(section("blocked-h"), /Quote-aware CSV parsing[\s\S]*src\/parse\.ts[\s\S]*Ask to rebase/);
    assert.match(section("since-h"), /builder-1/);
  });

  test("tokens: rotate and revoke only after a confirmation step; a new token is shown once, never in a URL", async () => {
    const get = (path) => fetch(`${base}${path}`, { headers: { cookie: "githost_session=s-ada" } }).then((r) => r.text());
    assert.doesNotMatch(await get("/agents/builder-1"), /name="action" value="(rotate|revoke)"/);
    assert.match(await get("/agents/builder-1?confirm=revoke"), /Yes, revoke access/);
    const post = (action) => fetch(`${base}/agents/builder-1`, { method: "POST", body: new URLSearchParams({ action }), headers: { origin: base, "content-type": "application/x-www-form-urlencoded", cookie: "githost_session=s-ada" }, redirect: "manual" });
    const rotated = await post("rotate");
    assert.equal(rotated.status, 200);
    assert.match(await rotated.text(), /value="ghat_rotated_token"/);
    const revoked = await post("revoke");
    assert.equal(revoked.status, 303);
    assert.match(new URL(revoked.headers.get("location"), base).searchParams.get("done"), /revoked/);
    assert.match(await get("/agents/old-bot"), /Issue a new token/);
  });

  test("signed-out requests redirect to sign-in", async () => {
    const res = await fetch(`${base}/acceptance/atlas`, { redirect: "manual" });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/signin?next=%2Facceptance%2Fatlas");
  });

  test("a bad token is refused, a good one sets an HttpOnly session cookie", async () => {
    const form = (token) => new URLSearchParams({ name: "ada", token });
    const headers = { origin: base, "content-type": "application/x-www-form-urlencoded" };
    const bad = await fetch(`${base}/signin`, { method: "POST", body: form("nope"), headers, redirect: "manual" });
    assert.equal(bad.status, 401);
    assert.match(await bad.text(), /don&#39;t match|don't match/);
    const ok = await fetch(`${base}/signin?next=/reviews`, { method: "POST", body: form("secret"), headers, redirect: "manual" });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), "/reviews");
    assert.match(ok.headers.get("set-cookie") ?? "", /githost_session=s-ada;.*HttpOnly/i);
  });

  test("sign-in never redirects off-site", async () => {
    const headers = { origin: base, "content-type": "application/x-www-form-urlencoded" };
    const res = await fetch(`${base}/signin?next=//evil.example/`, { method: "POST", body: new URLSearchParams({ name: "ada", token: "secret" }), headers, redirect: "manual" });
    assert.equal(res.headers.get("location"), "/");
  });

  test("cross-origin form posts are refused", async () => {
    const res = await fetch(`${base}/acceptance/atlas/pull/2`, {
      method: "POST",
      body: new URLSearchParams({ action: "merge" }),
      headers: { origin: "http://evil.example", "content-type": "application/x-www-form-urlencoded", cookie: "githost_session=s-ada" },
      redirect: "manual",
    });
    assert.equal(res.status, 403);
  });

  test("review actions post, then redirect with the outcome", async () => {
    const post = (id, body) =>
      fetch(`${base}/acceptance/atlas/pull/${id}`, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: { origin: base, "content-type": "application/x-www-form-urlencoded", cookie: "githost_session=s-ada" },
        redirect: "manual",
      });
    const outcome = (res) => new URL(res.headers.get("location"), base).searchParams;
    const c = await post(3, { action: "comment", body: "Please add a test." });
    assert.equal(c.status, 303);
    assert.match(outcome(c).get("done"), /^Comment posted/);
    const m = await post(3, { action: "merge" });
    assert.match(outcome(m).get("failed"), /conflicts in src\/parse\.ts/);
    const ok = await post(2, { action: "merge" });
    assert.match(outcome(ok).get("done"), /^Merged into main as [0-9a-f]{8}\./);
    const inline = await post(4, { action: "verdict", verdict: "approve", return: "/", title: "Speed up quoting" });
    assert.equal(inline.headers.get("location").split("?")[0], "/");
    assert.match(outcome(inline).get("done"), /^“Speed up quoting”: Approved/);
    const offsite = await post(4, { action: "verdict", verdict: "approve", return: "//evil.example/" });
    assert.match(offsite.headers.get("location"), /^\/acceptance\/atlas\/pull\/4\?/);
    const page = await fetch(`${base}${ok.headers.get("location")}`, { headers: { cookie: "githost_session=s-ada" } });
    const html = await page.text();
    assert.match(html, /role="status"/);
    assert.match(html, /Merged into main as cccccccc\./);
  });
});

describe("axe in jsdom (structure, names, ARIA; no layout, so contrast is checked in contrast.test.mjs)", () => {
  const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
  test("every page is axe-clean", async () => {
    const { JSDOM, VirtualConsole } = require("jsdom");
    const failures = [];
    for (const [path, heading] of PAGES) {
      const res = await fetch(base + path, { headers: { cookie: "githost_session=s-ada" } });
      const html = await res.text();
      const dom = new JSDOM(html, { url: base + path, runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
      const { window } = dom;
      const h1 = window.document.querySelector("h1")?.textContent?.trim() ?? "";
      if (!h1.includes(heading)) failures.push(`${path}: h1 is "${h1}", expected "${heading}"`);
      window.document.querySelectorAll("details").forEach((d) => (d.open = true));
      window.eval(axeSource);
      const result = await window.axe.run(window.document, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] },
        rules: { "color-contrast": { enabled: false } },
      });
      for (const v of result.violations)
        failures.push(`${path} ${v.id} (${v.impact}): ${v.help}\n    ${v.nodes.slice(0, 3).map((n) => n.target.join(" ") + " — " + n.failureSummary.replace(/\n/g, " ")).join("\n    ")}`);
      window.close();
    }
    assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
  });
});

describe("in a browser", () => {
  const AXE_OFF = (process.env.UI_TEST_AXE_OFF ?? "").split(",").filter(Boolean);
  const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

  async function signedIn(colorScheme) {
    const ctx = await browser.newContext({ colorScheme, viewport: { width: 1280, height: 900 } });
    const url = new URL(base);
    await ctx.addCookies([{ name: "githost_session", value: "s-ada", domain: url.hostname, path: "/", httpOnly: true }]);
    return ctx;
  }

  for (const scheme of ["light", "dark"]) {
    test(`every page is axe-clean (${scheme})`, async (t) => {
      if (!browser) return t.skip(browserError);
      const ctx = await signedIn(scheme);
      const page = await ctx.newPage();
      const failures = [];
      for (const [path, heading] of PAGES) {
        // "load", not "networkidle": the activity island long-polls, so the network is never idle.
        await page.goto(base + path, { waitUntil: "load" });
        const h1 = (await page.locator("h1").first().innerText()).trim();
        if (!h1.includes(heading)) failures.push(`${path}: h1 is "${h1}", expected "${heading}"`);
        // Open collapsed content so it's audited too.
        await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
        await page.addScriptTag({ content: axeSource });
        const result = await page.evaluate(
          (off) =>
            // eslint-disable-next-line no-undef
            axe.run(document, {
              runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] },
              rules: Object.fromEntries(off.map((id) => [id, { enabled: false }])),
            }),
          AXE_OFF,
        );
        for (const v of result.violations)
          failures.push(`${path} [${scheme}] ${v.id} (${v.impact}): ${v.help}\n    ${v.nodes.slice(0, 3).map((n) => n.target.join(" ") + " — " + n.failureSummary.replace(/\n/g, " ")).join("\n    ")}`);
      }
      await ctx.close();
      assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
    });
  }

  test("keyboard: the first Tab reaches a visible skip link that moves focus to the content", async (t) => {
    if (!browser) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    await page.goto(`${base}/acceptance/atlas`);
    await page.keyboard.press("Tab");
    const skip = page.locator("a.skip");
    assert.equal(await skip.evaluate((el) => el === document.activeElement), true);
    const box = await skip.boundingBox();
    assert.ok(box && box.y >= 0, "skip link is on screen when focused");
    const outline = await skip.evaluate((el) => getComputedStyle(el).outlineStyle);
    assert.notEqual(outline, "none", "focus is visible");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "main");
    await ctx.close();
  });

  test("the activity island hydrates and polls the events API", async (t) => {
    if (!browser) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    const polled = page.waitForRequest((r) => r.url().includes("/api/events?") && r.url().includes("after="));
    await page.goto(`${base}/activity`);
    await polled;
    await page.getByRole("button", { name: "Pause updates" }).click();
    assert.equal(await page.getByRole("button", { name: "Resume updates" }).getAttribute("aria-pressed"), "true");
    await ctx.close();
  });
});

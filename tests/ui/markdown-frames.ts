// Frames of a Markdown fixture on githost beside a GitHub-style reference, for judging the
// renderer (program repository, projects/platform/notebooks/markdown.md). Each frame is the
// repository page's README box on githost, left, and the same document in GitHub's README box
// styled with github-markdown-css, right, at a width and in a theme.
//
// The reference shows how GitHub's own stylesheet presents the same document. Its markup is the
// renderer's own HTML (which writes GitHub's shapes: alerts, align, MathML), not GitHub's server
// output: sending the fixture to GitHub's API would publish it. So it judges the look against
// GitHub's, and the markup only as far as both stylesheets read it the same way.
//
//   node tests/ui/markdown-frames.ts --base http://127.0.0.1:$PORT --admin $ACCEPTANCE_TOKEN \
//     --images http://127.0.0.1:$IMAGES_PORT --css <dir with github-markdown-light.css and -dark.css> \
//     --out <dir> [--fixture tests/markdown/fixture] [--widths 1440,390]
//
// Needs a serve with IMAGE_PROXY_PRIVATE_TARGETS=allow (the image host is on loopback), the image
// host (`node tests/images/service.ts --port N`), and a browser ($PROGRAM_BROWSER, or a local
// Chrome). Frames are screencast frames (tests/ui/capture.ts), never screenshots.

import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { chromium, type Browser, type Page } from "playwright-core";
import { capture } from "./capture.ts";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : fallback;
  if (v === undefined) throw new Error(`--${name} is required`);
  return v;
}

const BASE = arg("base");
const ADMIN = arg("admin");
const IMAGES = arg("images");
const CSS = arg("css");
const OUT = arg("out");
const FIXTURE = arg("fixture", "tests/markdown/fixture");
const WIDTHS = arg("widths", "1440,390").split(",").map(Number);
const THEMES = ["light", "dark"] as const;

async function admin<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ADMIN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json() as Promise<T>;
}

/** Push the fixture (IMAGES/ pointed at the image host) to a new repository; its name and a session. */
async function publish(): Promise<{ repo: string; session: string }> {
  const stamp = Date.now().toString(36);
  const agent = await admin<{ name: string; token: string }>(
    "/acceptance/agents",
    { name: `md-${stamp}` },
  );
  const repo = `md-fixture-${stamp}`;
  const { url } = await admin<{ url: string }>("/acceptance/repos", {
    name: repo,
    writers: [agent.name],
    readers: [],
  });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "md-fixture-"));
  cpSync(FIXTURE, dir, { recursive: true });
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".md")))
    writeFileSync(
      join(dir, f),
      readFileSync(join(dir, f), "utf8").replaceAll("IMAGES/", `${IMAGES}/`),
    );
  const git = (...a: string[]) =>
    execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@githost.test",
    "commit",
    "-q",
    "-m",
    "fixture",
  );
  const authed = new URL(url);
  authed.username = agent.name;
  authed.password = agent.token;
  git("push", "-q", authed.href, "main");
  const s = await fetch(`${BASE}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: agent.name, token: agent.token }),
  });
  if (!s.ok) throw new Error(`session: ${s.status} ${await s.text()}`);
  const { session } = (await s.json()) as { session: string };
  return { repo, session };
}

/** GitHub's README box around `html`, styled with github-markdown-css in `theme`. */
function reference(
  html: string,
  theme: "light" | "dark",
  width: number,
): string {
  const css = readFileSync(join(CSS, `github-markdown-${theme}.css`), "utf8");
  const bg = theme === "light" ? "#ffffff" : "#0d1117";
  const border = theme === "light" ? "#d1d9e0" : "#3d444d";
  const fg = theme === "light" ? "#1f2328" : "#f0f6fc";
  const pad = width < 600 ? 16 : 32;
  return `<!doctype html><html><head><meta charset="utf-8"><base href="${BASE}/">
<meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}
body{margin:0;background:${bg};color:${fg};font:14px -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans",Helvetica,Arial,sans-serif}
.wrap{max-width:1012px;margin:16px auto;padding:0 ${width < 600 ? 0 : 16}px}
#readme{border:1px solid ${border};border-radius:${width < 600 ? 0 : 6}px}
#readme>header{padding:8px 16px;border-bottom:1px solid ${border};font-weight:600}
.markdown-body{padding:${pad}px;background:transparent}</style></head>
<body><div class="wrap"><div id="readme"><header>README.md</header><article class="markdown-body">${html}</article></div></div></body></html>`;
}

/** The element `sel` on `page`, captured whole. */
async function shot(page: Page, sel: string): Promise<PNG> {
  const box = await page.locator(sel).first().boundingBox();
  if (box === null) throw new Error(`${sel}: not on the page`);
  const png = await capture(page, {
    full: true,
    clip: { x: box.x, y: box.y, width: box.width, height: box.height },
  });
  return PNG.sync.read(png);
}

/** a and b side by side, top-aligned, with a gutter. */
function beside(a: PNG, b: PNG): Buffer {
  const gap = 24;
  const out = new PNG({
    width: a.width + gap + b.width,
    height: Math.max(a.height, b.height),
  });
  out.data.fill(128);
  PNG.bitblt(a, out, 0, 0, a.width, a.height, 0, 0);
  PNG.bitblt(b, out, 0, 0, b.width, b.height, a.width + gap, 0);
  return PNG.sync.write(out, { deflateLevel: 3 });
}

const { repo, session } = await publish();
const env = process.env.PROGRAM_BROWSER;
const browser: Browser =
  env !== undefined && env !== ""
    ? await chromium.connectOverCDP(env)
    : await chromium.launch();
mkdirSync(OUT, { recursive: true });
try {
  const readme = await fetch(`${BASE}/api/repos/${repo}/readme`, {
    headers: { cookie: `githost_session=${session}` },
  });
  if (!readme.ok) throw new Error(`readme: ${readme.status}`);
  const { html } = (await readme.json()) as { html: string };
  for (const theme of THEMES)
    for (const width of WIDTHS) {
      const ctx = await browser.newContext({
        viewport: { width, height: 900 },
        deviceScaleFactor: 1,
        colorScheme: theme,
        reducedMotion: "reduce",
      });
      await ctx.addCookies([
        { name: "githost_session", value: session, url: BASE },
      ]);
      const page = await ctx.newPage();
      await page.goto(`${BASE}/acceptance/${repo}`, {
        waitUntil: "networkidle",
      });
      const ours = await shot(page, "#readme");
      // Served at githost's origin, so the proxied images (CORP same-origin) load as they do there.
      const at = `${BASE}/-/markdown-reference`;
      await page.route(at, (r) =>
        r.fulfill({
          contentType: "text/html",
          body: reference(html, theme, width),
        }),
      );
      await page.goto(at, { waitUntil: "networkidle" });
      const theirs = await shot(page, "#readme");
      const file = join(OUT, `markdown.${theme}.${width}.png`);
      writeFileSync(file, beside(ours, theirs));
      console.log(`${file}: githost left, GitHub's stylesheet right`);
      await ctx.close();
    }
} finally {
  await browser.close();
}

// Deterministic shots and their comparison, for tests/ui/run.mjs and its self-test.
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import { stateRule, FORCE_SELECTOR } from "./rule.mjs";

// pixelmatch's per-pixel color threshold and how many differing pixels a page may have. Exact:
// with text unsmoothed and the seed frozen, repeated runs differ by 0 pixels (program repo,
// projects/design/notebooks/gate.md), and pixelmatch's default 0.1 let a light fill
// (rgb(221,221,238) on rgb(246,247,249)) through. Anti-aliased pixels (icons) are still ignored.
export const THRESHOLD = 0;
export const MAX_DIFF_PIXELS = 0;

/**
 * Freeze what the seed can't: every <time> reads as it would at the seed's "now" (Time.astro's
 * relative(), copied), not at the wall clock's; `mask` selectors are painted over in a flat color.
 * Also hides the caret and scrollbars, stops animations and transitions, and turns off font smoothing.
 */
export async function normalize(page, { now, mask = [] }) {
  await page.evaluate(({ now, mask }) => {
    const relative = (ms) => {
      const s = Math.round((now - ms) / 1000);
      if (s < 45) return "just now";
      const m = Math.round(s / 60);
      if (m < 60) return `${m} min ago`;
      const h = Math.round(m / 60);
      if (h < 24) return `${h} h ago`;
      const d = Math.round(h / 24);
      if (d < 30) return `${d} d ago`;
      return new Date(ms).toISOString().slice(0, 10);
    };
    for (const t of document.querySelectorAll("time[datetime]")) {
      const at = Date.parse(t.getAttribute("datetime"));
      // Only the relative ones: Time.astro's "long" dates are already fixed by the seed.
      if (!Number.isNaN(at) && /^(just now|\d+ (min|h|d) ago|\d{4}-\d\d-\d\d)$/.test(t.textContent.trim())) t.textContent = relative(at);
    }
    // What the seed can't fix: the serve's port (clone URLs); ids of commits the host makes itself
    // (merges: their time is the host's, to the second); a running job's elapsed time, measured
    // from the seed's past against the wall clock (format.ts span(): always ≥ 10 h here).
    const fix = (t) => t
      .replace(/\b(127\.0\.0\.1|localhost):\d+/g, "githost.test")
      .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g, (m) => "0".repeat(m.length))
      .replace(/\b\d{2,} h \d\d m\b/g, "1 h 00 m");
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) { const v = fix(n.nodeValue); if (v !== n.nodeValue) n.nodeValue = v; }
    for (const el of document.querySelectorAll("input, textarea")) { const v = fix(el.value); if (v !== el.value) el.value = v; }
    const style = document.createElement("style");
    // Aliased text: the same layout and glyphs, but no anti-aliasing noise, and PNGs about 5x smaller
    // (notebook gate.md). Shots are for machines; review pages with scripts/ui-shots.mjs.
    style.textContent = `*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; -webkit-font-smoothing: none !important; }
      html { scrollbar-width: none; } html::-webkit-scrollbar { display: none; }
      ${mask.length ? `${mask.join(", ")} { visibility: hidden !important; }` : ""}`;
    document.head.append(style);
  }, { now, mask });
  await page.evaluate(() => document.fonts.ready);
  await settle(page);
}

export const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

/** Every screenshot the gate takes goes through capture(), which counts them (run.mjs prints the count). */
export const captures = { n: 0 };
export async function capture(page, opts = {}) {
  captures.n++;
  return page.screenshot({ animations: "disabled", caret: "hide", ...opts });
}

// Above this a page is shot in strips: a viewport stretched to a very tall page has come out tiled
// in this CDP Chrome (design-signal's studies; why ui-shots stitches). Below it, one capture.
export const SAFE_HEIGHT = 4000;

/**
 * Whether single tall captures can be trusted in this browser. Checked once per run, on the first
 * page that needs a tall viewport (one extra capture), and on every page for free (see fullShot).
 * Once false, every page is shot in strips for the rest of the run.
 */
export const tall = { ok: true, checked: false, why: "" };

const rowsEqual = (png, y0, y1, n) => {
  const w = png.width * 4;
  return png.data.subarray(y0 * w, (y0 + n) * w).equals(png.data.subarray(y1 * w, (y1 + n) * w));
};

/**
 * A full-page PNG. Up to SAFE_HEIGHT: one capture, the viewport made as tall as the page and put
 * back after (anything sized in vh grows with it, the same way every run). Checked: the second
 * window-height of the capture must not repeat the first exactly (the tiling seen before), and, once
 * a run, its top must equal a plain viewport capture. Taller pages, or after a failed check: strips,
 * a viewport at a time, stitched (sticky made static, fixed hidden after the first strip).
 */
export async function fullShot(page) {
  const before = page.viewportSize();
  const vh = before.height;
  const h = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
  if (h <= vh) return capture(page);
  if (h > SAFE_HEIGHT || !tall.ok) return stripShot(page);
  let top = null;
  if (!tall.checked) top = PNG.sync.read(await capture(page)); // the once-a-run reference
  let png;
  try {
    await page.setViewportSize({ width: before.width, height: h });
    await settle(page);
    png = await capture(page);
  } finally {
    await page.setViewportSize(before);
    await settle(page);
  }
  const img = PNG.sync.read(png);
  const band = Math.min(vh, img.height - vh);
  if (band > 50 && rowsEqual(img, 0, vh, band)) { tall.ok = false; tall.why = "the second window-height repeated the first (tiled)"; }
  if (top && tall.ok) {
    tall.checked = true;
    // The top window-height, less its bottom 100px (content sized in vh may differ there).
    const n = Math.max(0, vh - 100);
    const same = top.width === img.width && top.data.subarray(0, n * top.width * 4).equals(img.data.subarray(0, n * img.width * 4));
    if (!same) { tall.ok = false; tall.why = "the tall capture's top differed from a plain viewport capture"; }
  }
  if (!tall.ok) {
    console.log(`WARN ui: single tall captures disabled for this run: ${tall.why}; shooting in strips`);
    return stripShot(page);
  }
  return png;
}

/** The strip stitcher (one capture per window-height), for pages above SAFE_HEIGHT and as the fallback. */
async function stripShot(page) {
  const { h, vh, w } = await page.evaluate(() => ({ h: Math.ceil(document.documentElement.scrollHeight), vh: window.innerHeight, w: window.innerWidth }));
  await page.evaluate(() => { for (const el of document.querySelectorAll("body *")) if (getComputedStyle(el).position === "sticky") el.style.position = "static"; });
  const strips = [];
  for (let y = 0; y < h; y += vh) {
    const at = await page.evaluate((y) => { window.scrollTo(0, y); return window.scrollY; }, y);
    if (strips.length === 1)
      await page.evaluate(() => { for (const el of document.querySelectorAll("body *")) if (getComputedStyle(el).position === "fixed") el.style.visibility = "hidden"; });
    await settle(page);
    strips.push({ at, data: (await capture(page)).toString("base64") });
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  const png = await page.evaluate(async ({ strips, w, h }) => {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d");
    for (const s of strips) {
      const img = new Image();
      img.src = `data:image/png;base64,${s.data}`;
      await img.decode();
      g.drawImage(img, 0, s.at);
    }
    return c.toDataURL("image/png");
  }, { strips, w, h });
  return Buffer.from(png.slice(png.indexOf(",") + 1), "base64");
}

/** A PNG as the baselines store it: RGB, deflate level 9 (about a quarter smaller than Chrome's). */
export function pack(buf) {
  return PNG.sync.write(PNG.sync.read(buf), { colorType: 2, deflateLevel: 9 });
}

/** Compare two PNGs: { ok, pixels, size, diff (PNG buffer, or null when sizes differ) }. */
export function compare(actualBuf, baselineBuf) {
  const a = PNG.sync.read(actualBuf), b = PNG.sync.read(baselineBuf);
  if (a.width !== b.width || a.height !== b.height)
    return { ok: false, pixels: null, why: `size ${a.width}x${a.height}, baseline ${b.width}x${b.height}`, diff: null };
  const diff = new PNG({ width: a.width, height: a.height });
  const pixels = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: THRESHOLD, includeAA: false, alpha: 0.2 });
  return { ok: pixels <= MAX_DIFF_PIXELS, pixels, why: `${pixels} pixels differ`, diff: pixels ? PNG.sync.write(diff) : null };
}

/**
 * The state rule on the page as it is, at rest and with every interactive item forced into
 * hover, focus(-visible) and active through CDP. Closed <details> are opened first, so menus and
 * the phone drawer are checked too. Returns the violations, each with its state.
 */
export async function checkStates(page, cdp, { scope } = {}) {
  await page.evaluate(() => { for (const d of document.querySelectorAll("details:not([open])")) d.open = true; });
  await settle(page);
  const out = [...(await page.evaluate(stateRule, { state: "rest", scope }))];
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
  const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: scope ? `${scope} :is(${FORCE_SELECTOR})` : FORCE_SELECTOR });
  const force = (classes) => Promise.all(nodeIds.map((nodeId) => cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: classes })));
  for (const [state, classes] of [["hover", ["hover"]], ["focus", ["focus", "focus-visible"]], ["active", ["hover", "active"]]]) {
    await force(classes);
    await settle(page);
    out.push(...(await page.evaluate(stateRule, { state, scope })));
  }
  await force([]);
  await cdp.send("CSS.disable");
  await cdp.send("DOM.disable");
  // One line per item and problem: the same item usually fails in several states.
  const merged = new Map();
  for (const v of out) {
    const k = `${v.selector}\u0000${v.problem}\u0000${v.indicators.join(",")}`;
    if (merged.has(k)) merged.get(k).states.push(v.state);
    else merged.set(k, { ...v, states: [v.state] });
  }
  return [...merged.values()];
}

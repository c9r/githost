// Deterministic shots and their comparison, for tests/ui/run.mjs and its self-test.
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import { stateRule, FORCE_SELECTOR } from "./rule.mjs";

// pixelmatch's per-pixel colour threshold and how many differing pixels a page may have. Exact:
// with text unsmoothed and the seed frozen, repeated runs differ by 0 pixels (program repo,
// projects/design/notebooks/gate.md), and pixelmatch's default 0.1 let a light fill
// (rgb(221,221,238) on rgb(246,247,249)) through. Anti-aliased pixels (icons) are still ignored.
export const THRESHOLD = 0;
export const MAX_DIFF_PIXELS = 0;

/**
 * Freeze what the seed can't: every <time> reads as it would at the seed's "now" (Time.astro's
 * relative(), copied), not at the wall clock's; `mask` selectors are painted over in a flat colour.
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

/**
 * A full-page PNG. Playwright's fullPage over CDP sometimes tiles the first window-height down the
 * page (scripts/ui-shots.mjs), so: a viewport at a time, stitched in a canvas, sticky things made
 * static first and fixed ones hidden after the first strip.
 */
export async function fullShot(page) {
  const opts = { animations: "disabled", caret: "hide" };
  const { h, vh, w } = await page.evaluate(() => ({ h: Math.ceil(document.documentElement.scrollHeight), vh: window.innerHeight, w: window.innerWidth }));
  if (h <= vh) return page.screenshot(opts);
  await page.evaluate(() => { for (const el of document.querySelectorAll("body *")) if (getComputedStyle(el).position === "sticky") el.style.position = "static"; });
  const strips = [];
  for (let y = 0; y < h; y += vh) {
    const at = await page.evaluate((y) => { window.scrollTo(0, y); return window.scrollY; }, y);
    if (strips.length === 1)
      await page.evaluate(() => { for (const el of document.querySelectorAll("body *")) if (getComputedStyle(el).position === "fixed") el.style.visibility = "hidden"; });
    await settle(page);
    strips.push({ at, data: (await page.screenshot(opts)).toString("base64") });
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

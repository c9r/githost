// Deterministic shots and their comparison, for tests/ui/run.ts and its self-test.
import type { CDPSession, Page } from "playwright-core";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";

/** A region in CSS pixels, relative to the viewport (as boundingBox() gives it). */
export interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Size {
  width: number;
  height: number;
}
/** Runs after each screencast frame, with its index (the self-test plants a late raster with it). */
export type OnFrame = (i: number) => unknown;
export interface CaptureOptions {
  clip?: Clip | undefined;
  onFrame?: OnFrame | undefined;
}
/** What compare() finds. */
export interface Comparison {
  ok: boolean;
  pixels: number | null;
  noise?: number;
  why: string;
  diff: Buffer | null;
}

// pixelmatch's per-pixel color threshold and how many differing pixels a page may have. Exact:
// with text unsmoothed and the seed frozen, repeated runs differ by 0 pixels (program repo,
// projects/design/notebooks/gate.md), and pixelmatch's default 0.1 let a light fill
// (rgb(221,221,238) on rgb(246,247,249)) through. Anti-aliased pixels (icons) are still ignored.
export const THRESHOLD = 0;
export const MAX_DIFF_PIXELS = 0;

/**
 * Every relative <time> ("3 h ago") reads as it would at `now` rather than at the wall clock: the
 * seed fixes when things happened (SEED_NOW), and this fixes when the page is read. Time.astro's
 * relative(), copied, with its no-break spaces ("3\u00a0h ago", "in\u00a030\u00a0d"). Its "long" dates are already fixed by
 * the seed, so they're left alone.
 */
export async function freezeTimes(page: Page, now: number): Promise<void> {
  await page.evaluate((now) => {
    const relative = (ms: number): string => {
      const ahead = ms > now;
      const s = Math.round(Math.abs(now - ms) / 1000);
      if (s < 45) return "just now";
      const say = (n: number, unit: string): string =>
        ahead ? `in\u00a0${n}\u00a0${unit}` : `${n}\u00a0${unit} ago`;
      const m = Math.round(s / 60);
      if (m < 60) return say(m, "min");
      const h = Math.round(m / 60);
      if (h < 24) return say(h, "h");
      const d = Math.round(h / 24);
      if (d < 30) return say(d, "d");
      return new Date(ms).toISOString().slice(0, 10);
    };
    for (const t of document.querySelectorAll("time[datetime]")) {
      const at = Date.parse(t.getAttribute("datetime") ?? "");
      // Only the relative ones: Time.astro's "long" dates are already fixed by the seed.
      if (
        !Number.isNaN(at) &&
        /^(just now|\d+[ \u00a0](min|h|d) ago|in[ \u00a0]\d+[ \u00a0](min|h|d)|\d{4}-\d\d-\d\d)$/.test(
          t.textContent.trim(),
        )
      )
        t.textContent = relative(at);
    }
  }, now);
}

/**
 * Freeze what the seed can't: every relative <time> reads at the seed's "now" (freezeTimes);
 * `mask` selectors are painted over in a flat color; `hide` selectors take no space (what only a scroll position shows, which a strip shot changes).
 * Also hides the caret and scrollbars, stops animations and transitions, and turns off font smoothing.
 */
export async function normalize(
  page: Page,
  {
    now,
    mask = [],
    hide = [],
  }: {
    now: number;
    mask?: string[] | undefined;
    hide?: string[] | undefined;
  },
): Promise<void> {
  // Islands first: one that hydrates after this would re-render its rows from the wall clock (raw
  // relative times, unmasked ids) under a mark that says the page is normalized. client:visible
  // islands wait to be seen, so each is scrolled to in turn; Astro drops `ssr` once it has hydrated.
  await page.evaluate(async () => {
    const islands = [...document.querySelectorAll("astro-island[ssr]")];
    if (islands.length === 0) return;
    const frame = () =>
      new Promise<void>((r) => requestAnimationFrame(() => r()));
    for (const el of islands) {
      // An island is display: contents, with no box of its own to scroll to: scroll to the first
      // of its elements that has one (a scroll to the island itself goes nowhere, and one below the
      // fold would never be seen).
      const boxed = [el, ...el.querySelectorAll("*")].find(
        (e) => e.getClientRects().length > 0,
      );
      (boxed ?? el).scrollIntoView({ block: "center" });
      for (let i = 0; el.hasAttribute("ssr") && i < 600; i++) await frame();
      if (el.hasAttribute("ssr"))
        throw new Error(
          `an island never hydrated: ${el.getAttribute("component-url")}`,
        );
    }
    window.scrollTo(0, 0);
    await frame();
    await frame();
  });
  await freezeTimes(page, now);
  await page.evaluate(
    ({ now, mask, hide }) => {
      // What the seed can't fix: the serve's port (clone URLs); ids of commits the host makes itself
      // (merges: their time is the host's, to the second); a running job's elapsed time, measured
      // from the seed's past against the wall clock (format.ts span(): always ≥ 10 h here); seconds in
      // a run's minutes-long duration.
      const fix = (t: string): string =>
        t
          .replace(/\b(127\.0\.0\.1|localhost):\d+/g, "githost.test")
          .replace(
            /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g,
            (m) => "0".repeat(m.length),
          )
          .replace(/\b\d{2,} h \d\d m\b/g, "1 h 00 m")
          // A run's duration can land a second either side (the seed's host clock runs in real time).
          .replace(/\b(\d+) m \d\d s\b/g, "$1 m 00 s");
      const walk = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
      for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) {
        const t = n as Text;
        const v = fix(t.data);
        if (v !== t.data) t.data = v;
      }
      // An id that happens to be all digits ("64242990") has no letter to tell it from a number:
      // inside a link to a commit, any 7–40 hex token is an id.
      for (const a of document.querySelectorAll(
        'a[href*="/commit/"], a[href*="/commits/"], a[href*="/tree/"], a[href*="/blob/"]',
      ))
        for (const t of [...a.childNodes].concat(
          [...a.querySelectorAll("*")].flatMap((e) => [...e.childNodes]),
        ))
          if (t.nodeType === 3 && /\b[0-9a-f]{7,40}\b/.test((t as Text).data))
            (t as Text).data = (t as Text).data.replace(
              /\b[0-9a-f]{7,40}\b/g,
              (m) => "0".repeat(m.length),
            );
      for (const el of document.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement
      >("input, textarea")) {
        const v = fix(el.value);
        if (v !== el.value) el.value = v;
      }
      const style = document.createElement("style");
      // Aliased text: the same layout and glyphs, but no anti-aliasing noise, and PNGs about 5x smaller
      // (notebook gate.md). Shots are for machines; review pages with scripts/ui-shots.ts.
      style.textContent = `*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; -webkit-font-smoothing: none !important; }
      html { scrollbar-width: none; } html::-webkit-scrollbar { display: none; }
      ${mask.length > 0 ? `${mask.join(", ")} { visibility: hidden !important; }` : ""}
      ${hide.length > 0 ? `${hide.join(", ")} { display: none !important; }` : ""}`;
      document.head.append(style);
      // A mark that this document was normalized: a page that reloads itself afterwards loses it.
      document.documentElement.dataset.uiNormalized = String(now);
    },
    { now, mask, hide },
  );
  await page.evaluate(() => document.fonts.ready);
  // Content still being drawn on the client (a Markdown diagram) says so with aria-busy: wait, bounded.
  // Still busy at the bound fails the capture rather than shooting the half-drawn page (a cold
  // server's first mermaid chunk once came after 15 s, and the shot showed the diagram's source).
  await page
    .waitForFunction(
      () => document.querySelector('[aria-busy="true"]') === null,
      undefined,
      { timeout: 30000 },
    )
    .catch(() => {
      throw new Error(
        "still aria-busy after 30 s: content drawn on the client never finished",
      );
    });
  await settle(page);
}

export const settle = (page: Page): Promise<void> =>
  page.evaluate(
    () =>
      new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r())),
      ),
  );

/**
 * Every image the gate takes goes through capture(), counted. It is one frame of a DevTools
 * screencast (Page.startScreencast), not Page.captureScreenshot: a screenshot makes Chromium take a
 * "Capturing" display-sleep wake lock (WebContentsImpl::IncrementCapturerCount, stay_awake), which
 * keeps the owner's display awake; a screencast frame comes from a frame-sink video capturer and
 * takes none (measured with pmset: 0 assertions, and frames byte-identical to screenshots). The
 * frame is the window's surface, so its size is checked against the viewport; on a mismatch the
 * window is resized once, and failing that capture() throws: never a screenshot (no fallback, so
 * nothing can take the lock unnoticed).
 */
export const captures = { n: 0, frames: 0, retakes: 0 };
/**
 * A PNG of the viewport (or of `clip`, in CSS pixels relative to the viewport, as boundingBox()
 * gives), at the page's devicePixelRatio. For a batch of your own: `import { capture, fullShot }
 * from "<githost>/tests/ui/shoot.ts"`, then `writeFileSync(path, await capture(page))`.
 */
export async function capture(
  page: Page,
  { clip, onFrame }: CaptureOptions = {},
): Promise<Buffer> {
  captures.n++;
  const vp = page.viewportSize();
  if (vp === null) throw new Error("capture: the page has no viewport size");
  const dpr = await page.evaluate(() =>
    window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
  );
  const W = Math.round(vp.width * dpr),
    H = Math.round(vp.height * dpr);
  let why = "no frame";
  const cdp = await page.context().newCDPSession(page);
  try {
    if (dpr > 1) {
      const png = await zoomed(
        page,
        cdp,
        clip ?? { x: 0, y: 0, width: vp.width, height: vp.height },
        vp,
        dpr,
        onFrame,
      );
      if (png !== null) return png;
      why = `no frame at ${dpr}x`;
      throw null;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const img = await agreedFrame(page, cdp, onFrame);
      if (img === null) {
        why = "no two frames agreed, or none came";
        break;
      }
      // A window can't be narrower than 500px: a 390px viewport comes in a wider frame, the page at
      // its left. Crop to the viewport (or the clip).
      if (img.width >= W && img.height === H) {
        const r =
          clip !== undefined
            ? clipRect(clip, vp, dpr)
            : { x: 0, y: 0, width: W, height: H };
        if (
          r.x === 0 &&
          r.y === 0 &&
          r.width === img.width &&
          r.height === img.height
        )
          return PNG.sync.write(img);
        const out = new PNG({ width: r.width, height: r.height });
        PNG.bitblt(img, out, r.x, r.y, r.width, r.height, 0, 0);
        return PNG.sync.write(out);
      }
      why = `frame ${img.width}x${img.height}, viewport ${W}x${H} device px`;
      // The window's surface isn't the viewport: make the window the viewport plus its chrome, once.
      const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget");
      await cdp.send("Browser.setWindowBounds", {
        windowId,
        bounds: {
          windowState: "normal",
          width:
            (bounds.width ?? 0) + Math.max(0, Math.ceil((W - img.width) / dpr)),
          height: (bounds.height ?? 0) + Math.round((H - img.height) / dpr),
        },
      });
      await settle(page);
    }
  } catch (e) {
    // null: thrown above, `why` already says it.
    if (e instanceof Error) why = e.message.split("\n")[0] ?? e.message;
    else if (e !== null) throw e;
  } finally {
    await cdp.detach().catch(() => {});
    // Detaching drops the device metrics this session set, Playwright's with them: have Playwright
    // put its own back (the page's size and devicePixelRatio).
    // (A same-size call is a no-op, hence the step through another size.)
    if (dpr > 1) {
      await page.setViewportSize({ width: vp.width + 1, height: vp.height });
      await page.setViewportSize(vp);
    }
  }
  throw new Error(
    `capture: the screencast gave no usable frame (${why}); no screenshot is taken instead`,
  );
}

/**
 * A screencast frame is the window's surface at 1x whatever the emulated devicePixelRatio, so a
 * crop at 2x is rendered the way a clipped screenshot is: the device metrics' `viewport` override
 * draws a region of the page, scaled, at the frame's top-left, unseen by the page. Layout runs at 1x
 * meanwhile (the region scaled up); the page's own metrics are put back after. A region larger
 * than one frame comes in tiles.
 */
async function zoomed(
  page: Page,
  cdp: CDPSession,
  clip: Clip,
  vp: Size,
  scale: number,
  onFrame: OnFrame | undefined,
): Promise<Buffer | null> {
  const { sx, sy } = await page.evaluate(() => ({
    sx: window.scrollX,
    sy: window.scrollY,
  }));
  const x = Math.max(0, clip.x),
    y = Math.max(0, clip.y);
  const r = {
    x,
    y,
    width: Math.min(vp.width, clip.x + clip.width) - x,
    height: Math.min(vp.height, clip.y + clip.height) - y,
  };
  const out = new PNG({
    width: Math.round(r.width * scale),
    height: Math.round(r.height * scale),
  });
  const metrics = { width: vp.width, height: vp.height, mobile: false };
  try {
    let tw = 0,
      th = 0;
    for (let ty = 0; ty < r.height; ty += th)
      for (let tx = 0; tx < r.width; tx += tw) {
        // The first tile learns the frame's size; later tiles fill it.
        const w = tw !== 0 ? tw : Math.min(r.width, 200),
          h = th !== 0 ? th : Math.min(r.height, 100);
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          ...metrics,
          deviceScaleFactor: 1,
          viewport: {
            x: sx + r.x + tx,
            y: sy + r.y + ty,
            width: w,
            height: h,
            scale,
          },
        });
        await settle(page);
        const img = await agreedFrame(page, cdp, onFrame);
        if (img === null) return null;
        if (tw === 0) {
          tw = Math.floor(img.width / scale);
          th = Math.floor(img.height / scale);
          tx -= tw;
          continue;
        } // retake at full size
        const cw = Math.min(img.width, out.width - Math.round(tx * scale)),
          ch = Math.min(img.height, out.height - Math.round(ty * scale));
        PNG.bitblt(
          img,
          out,
          0,
          0,
          cw,
          ch,
          Math.round(tx * scale),
          Math.round(ty * scale),
        );
      }
  } finally {
    await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  }
  return PNG.sync.write(out);
}

/** Whether the page still carries normalize()'s changes (it hasn't reloaded or been replaced since). */
export const normalized = (page: Page): Promise<boolean> =>
  page.evaluate(
    () => (document.documentElement.dataset.uiNormalized ?? "") !== "",
  );

/** A clip (CSS px, viewport-relative) in device pixels, kept inside the viewport. */
function clipRect(clip: Clip, vp: Size, dpr: number): Clip {
  const x0 = Math.max(0, clip.x),
    y0 = Math.max(0, clip.y);
  const x1 = Math.min(vp.width, clip.x + clip.width),
    y1 = Math.min(vp.height, clip.y + clip.height);
  const x = Math.round(x0 * dpr),
    y = Math.round(y0 * dpr);
  return {
    x,
    y,
    width: Math.max(1, Math.round(x1 * dpr) - x),
    height: Math.max(1, Math.round(y1 * dpr) - y),
  };
}

/**
 * A frame two screencasts agree on, or null. Under load a frame can come out before every tile is
 * rasterized (a code block left blank at a strip's edge) or with its text drawn differently: so a
 * frame is accepted only when the next one, taken after the page settles again, is pixel for pixel
 * the same; a frame that differs from the one before it is retaken, up to AGREE_FRAMES in all, and
 * then the capture fails (never a screenshot). A screencast that sends nothing is restarted once.
 * `onFrame(i)` runs after each frame: the self-test plants a late raster with it.
 */
async function agreedFrame(
  page: Page,
  cdp: CDPSession,
  onFrame: OnFrame | undefined,
): Promise<PNG | null> {
  let prev: PNG | null = null,
    empty = 0;
  for (let i = 0; i < AGREE_FRAMES; i++) {
    const img = await screencastFrame(page, cdp);
    captures.frames++;
    if (img === null) {
      if (++empty > 1) return null;
      i--;
      continue;
    }
    if (
      prev !== null &&
      prev.width === img.width &&
      prev.height === img.height &&
      prev.data.equals(img.data)
    )
      return img;
    if (prev !== null) captures.retakes++;
    prev = img;
    await onFrame?.(i);
    await settle(page);
  }
  return null;
}
export const AGREE_FRAMES = 5;

/**
 * One current screencast frame, decoded, or null. A frame carries the scroll offset it was
 * composited at, so one from before the last scroll is skipped: the first frame whose offset is the
 * page's is kept, waiting up to 5 s for it (a scroll paints a new one).
 */
interface ScreencastFrame {
  data: string;
  sessionId: number;
  metadata: { scrollOffsetY: number };
}
async function screencastFrame(
  page: Page,
  cdp: CDPSession,
): Promise<PNG | null> {
  const y = Math.round(await page.evaluate(() => window.scrollY));
  // Set before anything awaits (the promise's executor runs at once).
  let on: (f: ScreencastFrame) => void = () => {};
  try {
    return await new Promise<PNG | null>((ok) => {
      // The first frame at the right scroll offset can still lack tiles that are rasterized later
      // (a code block's box drawn, its text not yet): a frame is taken only once QUIET ms pass with
      // no newer one, so a later, complete frame replaces it.
      let last: string | null = null,
        quiet: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        ok(
          last !== null && last !== ""
            ? PNG.sync.read(Buffer.from(last, "base64"))
            : null,
        );
      };
      const timer = setTimeout(done, 15_000);
      on = (f) =>
        void (async () => {
          await cdp
            .send("Page.screencastFrameAck", { sessionId: f.sessionId })
            .catch(() => {});
          if (Math.round(f.metadata.scrollOffsetY) !== y) return;
          last = f.data;
          clearTimeout(quiet);
          quiet = setTimeout(done, QUIET);
        })();
      cdp.on("Page.screencastFrame", on);
      cdp
        .send("Page.startScreencast", { format: "png", everyNthFrame: 1 })
        .catch(() => ok(null));
    });
  } finally {
    cdp.off("Page.screencastFrame", on);
    await cdp.send("Page.stopScreencast").catch(() => {});
  }
}
const QUIET = 250;

/** A full-page PNG at the page's devicePixelRatio: one capture when the page fits the viewport, else strips stitched. */
export async function fullShot(page: Page): Promise<Buffer> {
  const vp = page.viewportSize();
  if (vp === null) throw new Error("fullShot: the page has no viewport size");
  const vh = vp.height;
  const h = await page.evaluate(() =>
    Math.ceil(document.documentElement.scrollHeight),
  );
  // Strips: every capture is a viewport-sized screencast frame, which holds no display-sleep
  // assertion, so their number costs the display nothing, and strips repeat exactly run to run.
  return h <= vh ? capture(page) : stripShot(page);
}

/** The strip stitcher: one capture per window-height (sticky made static, fixed hidden after the first strip). */
async function stripShot(page: Page): Promise<Buffer> {
  const { h, vh, w, scale } = await page.evaluate(() => ({
    h: Math.ceil(document.documentElement.scrollHeight),
    vh: window.innerHeight,
    w: window.innerWidth,
    scale: window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
  }));
  await page.evaluate(() => {
    for (const el of document.querySelectorAll<HTMLElement>("body *"))
      if (getComputedStyle(el).position === "sticky")
        el.style.position = "static";
  });
  const strips: { at: number; data: string }[] = [];
  for (let y = 0; y < h; y += vh) {
    const at = await page.evaluate((y) => {
      window.scrollTo(0, y);
      return window.scrollY;
    }, y);
    if (strips.length === 1)
      await page.evaluate(() => {
        for (const el of document.querySelectorAll<HTMLElement>("body *"))
          if (getComputedStyle(el).position === "fixed")
            el.style.visibility = "hidden";
      });
    await settle(page);
    strips.push({ at, data: (await capture(page)).toString("base64") });
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  const png = await page.evaluate(
    async ({ strips, w, h, scale }) => {
      const c = document.createElement("canvas");
      c.width = w * scale;
      c.height = h * scale;
      const g = c.getContext("2d");
      if (g === null) throw new Error("stripShot: no 2d canvas");
      for (const s of strips) {
        const img = new Image();
        img.src = `data:image/png;base64,${s.data}`;
        await img.decode();
        g.drawImage(img, 0, s.at * scale);
      }
      return c.toDataURL("image/png");
    },
    { strips, w, h, scale },
  );
  return Buffer.from(png.slice(png.indexOf(",") + 1), "base64");
}

/** A PNG as the baselines store it: RGB, deflate level 9 (about a quarter smaller than Chrome's). */
export function pack(buf: Buffer): Buffer {
  return PNG.sync.write(PNG.sync.read(buf), { colorType: 2, deflateLevel: 9 });
}

// Raster noise: a page shot in one stretched capture can differ run to run by a few isolated
// anti-aliased edge pixels (rounded corners, borders), a few units off (measured: ≤ 11). A differing
// pixel is noise when its cluster (8-connected) has at most NOISE_CLUSTER pixels and none differs by
// more than NOISE_DELTA in a channel. A faint fill (a region) and a 1px shift (lines) are never noise.
export const NOISE_CLUSTER = 3;
export const NOISE_DELTA = 16;

/** Compare two PNGs: { ok, pixels (counted, noise excluded), noise, why, diff (PNG, or null when sizes differ) }. */
export function compare(actualBuf: Buffer, baselineBuf: Buffer): Comparison {
  const a = PNG.sync.read(actualBuf),
    b = PNG.sync.read(baselineBuf);
  if (a.width !== b.width || a.height !== b.height)
    return {
      ok: false,
      pixels: null,
      why: `size ${a.width}x${a.height}, baseline ${b.width}x${b.height}`,
      diff: null,
    };
  const W = a.width,
    H = a.height;
  const diff = new PNG({ width: W, height: H });
  const flagged = pixelmatch(a.data, b.data, diff.data, W, H, {
    threshold: THRESHOLD,
    includeAA: false,
    alpha: 0.2,
  });
  if (flagged === 0)
    return {
      ok: true,
      pixels: 0,
      noise: 0,
      why: "0 pixels differ",
      diff: null,
    };
  const isDiff = (i: number) =>
    diff.data[i * 4] === 255 &&
    diff.data[i * 4 + 1] === 0 &&
    diff.data[i * 4 + 2] === 0;
  const delta = (i: number) =>
    Math.max(
      Math.abs((a.data[i * 4] ?? 0) - (b.data[i * 4] ?? 0)),
      Math.abs((a.data[i * 4 + 1] ?? 0) - (b.data[i * 4 + 1] ?? 0)),
      Math.abs((a.data[i * 4 + 2] ?? 0) - (b.data[i * 4 + 2] ?? 0)),
    );
  const seen = new Uint8Array(W * H);
  let pixels = 0,
    noise = 0;
  for (let i = 0; i < W * H; i++) {
    if (seen[i] === 1 || !isDiff(i)) continue;
    const stack = [i],
      cluster: number[] = [];
    seen[i] = 1;
    for (let j = stack.pop(); j !== undefined; j = stack.pop()) {
      cluster.push(j);
      const x = j % W,
        y = (j - x) / W;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx,
            ny = y + dy,
            k = ny * W + nx;
          if (
            nx >= 0 &&
            ny >= 0 &&
            nx < W &&
            ny < H &&
            seen[k] !== 1 &&
            isDiff(k)
          ) {
            seen[k] = 1;
            stack.push(k);
          }
        }
    }
    if (
      cluster.length <= NOISE_CLUSTER &&
      cluster.every((j) => delta(j) <= NOISE_DELTA)
    )
      noise += cluster.length;
    else pixels += cluster.length;
  }
  return {
    ok: pixels <= MAX_DIFF_PIXELS,
    pixels,
    noise,
    why: `${pixels} pixels differ${noise > 0 ? ` (+${noise} isolated noise pixels ignored)` : ""}`,
    diff: pixels > 0 ? PNG.sync.write(diff) : null,
  };
}

/** Opens every closed <details> (menus, the phone drawer), so the DOM checks read their contents too. */
export async function openDetails(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const d of document.querySelectorAll<HTMLDetailsElement>(
      "details:not([open])",
    ))
      d.open = true;
  });
  await settle(page);
}

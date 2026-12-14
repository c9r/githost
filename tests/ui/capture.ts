// One screencast frame per view: the capture for looking at pages (scripts/ui-shots.ts, and the gate if it
// likes). A frame of a DevTools screencast (Page.startScreencast), never a screenshot: Page.captureScreenshot
// makes Chromium hold a display-sleep wake lock, which keeps the owner's display awake; a screencast frame
// comes from a frame-sink capturer and holds none.
//
// A screencast frame is the window's content area at 1x, whatever the emulated viewport. So:
//   - a whole page is one frame: the viewport and the window are made as tall as the page first;
//   - at 2x and above, or for a page taller than a frame can be (MAX_FRAME), the region is drawn into
//     the frame through the device metrics' viewport override (as a clipped screenshot is), the
//     layout still at the page's own size, in bands that are stacked;
//   - the frame is taken once no newer one has come for QUIET ms. No second frame to agree with, no strips,
//     no tiles: each view is captured once.
//
//   import { capture } from "../tests/ui/capture.ts";
//   writeFileSync("page.png", await capture(page, { full: true }));
//   writeFileSync("crop.png", await capture(page, { clip: { x: 0, y: 0, width: 600, height: 300 } }));
import { PNG } from "pngjs";
import type { CDPSession, Page } from "playwright-core";

export interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface CaptureOptions {
  /** The whole page, top to bottom, at the viewport's width. */
  full?: boolean | undefined;
  /** A region in CSS pixels, relative to the viewport (as boundingBox() gives); with full, to the page. */
  clip?: Clip | undefined;
  /** A PNG as wide as the capture to put above it (a caption band), in the same encode. */
  above?: Buffer | undefined;
}

/** Frames taken, for a run's summary. */
export const captures = { n: 0 };

/** How long a frame must stand with no newer one before it's taken (late tiles land in a newer frame). */
const QUIET = 120;
/** Headroom for the window's own chrome below the content area (measured: 87px headless). */
const CHROME = 160;
/** Quick deflate: pngjs defaults to the slowest level, a second or two on a tall page, for a few percent. */
const FAST = { deflateLevel: 3 };
/** The tallest frame asked for, in device pixels: a much taller window gets no frame at all (the
 *  component gallery, /-/ui, is one such page), and the platform browser's window tops out near
 *  5,580 device px, so a band asked for at 8000 came back short at 2x ("smaller than it should
 *  hold"). 5000 leaves room for the window's chrome. */
const MAX_FRAME = 5000;
/** How long to wait for a frame: QUICK before asking for the window's size again, WAIT at most. */
const QUICK = 4_000;
const WAIT = 15_000;
/** A window can't be narrower than this; a narrower viewport sits at the frame's left. */
const MIN_WINDOW = 500;

/** A PNG of the viewport, the whole page (full) or a clip of either, at the page's devicePixelRatio. */
export async function capture(
  page: Page,
  { full = false, clip, above }: CaptureOptions = {},
): Promise<Buffer> {
  captures.n++;
  const vp = page.viewportSize();
  if (vp === null) throw new Error("capture: the page has no viewport size");
  // WebKit (Safari's engine, scripts/ui-shots.ts --webkit) has no DevTools screencast: Playwright's
  // screenshot, which in headless WebKit draws offscreen and holds no display-sleep assertion.
  if (page.context().browser()?.browserType().name() === "webkit")
    return webkitShot(page, { full, clip, above });
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  let height = vp.height;
  if (full) {
    await page.evaluate(() => window.scrollTo(0, 0));
    // The page's height at its width; a layout that depends on the viewport's height can change it, so
    // measure again at the new size (twice at most).
    for (let i = 0; i < 2; i++) {
      const h = await page.evaluate(() =>
        Math.ceil(document.documentElement.scrollHeight),
      );
      if (h === height) break;
      height = h;
      await page.setViewportSize({ width: vp.width, height });
    }
  }
  const r = region(clip, vp.width, height);
  const W = Math.round(r.width * dpr),
    H = Math.round(r.height * dpr);
  // At 1x a region that fits one frame is cut straight out of it. Otherwise (2x, or taller than a
  // frame can be) the region is drawn into the frame's top-left through the device metrics' viewport
  // override, a band at a time, the layout kept at the page's own size (so sticky and fixed
  // elements sit where they do on the whole page), and the bands stacked.
  const direct = dpr === 1 && r.y + r.height <= MAX_FRAME;
  const band = Math.floor(MAX_FRAME / dpr);
  const cdp = await page.context().newCDPSession(page);
  try {
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    const size = () =>
      cdp.send("Browser.setWindowBounds", {
        windowId,
        bounds: {
          windowState: "normal",
          width: Math.max(MIN_WINDOW, direct ? vp.width : W),
          height:
            (direct ? height : Math.min(H, Math.ceil(band * dpr))) + CHROME,
        },
      });
    await size();
    const { sx, sy } = await page.evaluate(() => ({
      sx: window.scrollX,
      sy: window.scrollY,
    }));
    const top = above === undefined ? undefined : PNG.sync.read(above);
    if (top !== undefined && top.width !== W)
      throw new Error(`above is ${top.width} wide, the capture ${W}`);
    const A = top?.height ?? 0;
    const out = new PNG({ width: W, height: A + H });
    if (top !== undefined) PNG.bitblt(top, out, 0, 0, W, A, 0, 0);
    if (direct) {
      await frames(page);
      let img = await frame(cdp, sy, r.y + H, QUICK);
      // With several windows at once a resize is now and then not applied: ask again, once.
      if (img === undefined || img.height < r.y + H) {
        await size();
        await frames(page);
        img = await frame(cdp, sy, r.y + H, WAIT);
      }
      if (img === undefined) throw new Error(`none came in ${WAIT / 1000} s`);
      fits(img, r.x + W, r.y + H);
      PNG.bitblt(img, out, r.x, r.y, W, H, 0, A);
    } else
      for (let off = 0; off < r.height; off += band) {
        const rows = Math.min(band, r.height - off);
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: vp.width,
          height,
          mobile: false,
          deviceScaleFactor: 1,
          viewport: {
            x: sx + r.x,
            y: sy + r.y + off,
            width: r.width,
            height: rows,
            scale: dpr,
          },
        });
        await frames(page);
        const img = await frame(cdp, undefined, undefined, WAIT);
        if (img === undefined) throw new Error(`none came in ${WAIT / 1000} s`);
        const y = Math.round(off * dpr);
        const h = Math.min(H - y, Math.round(rows * dpr));
        fits(img, W, h);
        PNG.bitblt(img, out, 0, 0, W, h, 0, A + y);
      }
    return PNG.sync.write(out, FAST);
  } catch (e) {
    throw new Error(
      `capture: no usable screencast frame (${(e as Error).message}); no screenshot is taken instead`,
    );
  } finally {
    if (!direct)
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await cdp.detach().catch(() => {});
    // Put Playwright's own metrics back (a same-size call is a no-op, hence the step through another size).
    await page.setViewportSize({ width: vp.width + 1, height: vp.height });
    await page.setViewportSize(vp);
  }
}

/** The frame holds a width × height region at its top-left, or the capture fails. */
function fits(img: PNG, width: number, height: number): void {
  if (img.width < width || img.height < height)
    throw new Error(
      `the frame is ${img.width}x${img.height}, smaller than the ${width}x${height} it should hold`,
    );
}

/** The region to keep, in CSS pixels, inside a width × height page or viewport. */
function region(clip: Clip | undefined, width: number, height: number): Clip {
  if (clip === undefined) return { x: 0, y: 0, width, height };
  const x = Math.max(0, clip.x),
    y = Math.max(0, clip.y);
  return {
    x,
    y,
    width: Math.max(1, Math.min(width, clip.x + clip.width) - x),
    height: Math.max(1, Math.min(height, clip.y + clip.height) - y),
  };
}

/** Two animation frames: layout and paint have caught up with the last change. */
const frames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r())),
      ),
  );

/**
 * The newest screencast frame once none newer has come for QUIET ms: at the page's scroll offset
 * and at least minHeight tall, when they're given. Within wait ms, else the last frame seen (too
 * short, say), or undefined if none came at all.
 */
async function frame(
  cdp: CDPSession,
  scrollY: number | undefined,
  minHeight: number | undefined,
  wait: number,
): Promise<PNG | undefined> {
  let on: ((f: Frame) => void) | undefined;
  try {
    const data = await new Promise<string | null>((ok) => {
      let last: string | null = null;
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const timer = setTimeout(() => ok(last), wait);
      on = (f: Frame) => {
        void cdp
          .send("Page.screencastFrameAck", { sessionId: f.sessionId })
          .catch(() => {});
        if (
          scrollY !== undefined &&
          Math.round(f.metadata.scrollOffsetY) !== Math.round(scrollY)
        )
          return;
        // A frame drawn before the window grew to the page (seen with several windows at once). Its
        // metadata gives the emulated size, not the frame's: read the PNG's own height (IHDR, byte 20).
        if (
          minHeight !== undefined &&
          Buffer.from(f.data.slice(0, 44), "base64").readUInt32BE(20) <
            minHeight
        ) {
          last ??= f.data;
          return;
        }
        last = f.data;
        clearTimeout(quiet);
        quiet = setTimeout(() => {
          clearTimeout(timer);
          ok(last);
        }, QUIET);
      };
      cdp.on("Page.screencastFrame", on);
      cdp
        .send("Page.startScreencast", { format: "png", everyNthFrame: 1 })
        .catch(() => ok(null));
    });
    return data === null
      ? undefined
      : PNG.sync.read(Buffer.from(data, "base64"));
  } finally {
    if (on !== undefined) cdp.off("Page.screencastFrame", on);
    await cdp.send("Page.stopScreencast").catch(() => {});
  }
}
interface Frame {
  data: string;
  sessionId: number;
  metadata: { scrollOffsetY: number };
}

/** capture() in WebKit: a Playwright screenshot (full page or clip), the caption band put on top. */
async function webkitShot(
  page: Page,
  { full, clip, above }: CaptureOptions,
): Promise<Buffer> {
  if (full === true) await page.evaluate(() => window.scrollTo(0, 0));
  // As the screencast path does: the viewport made as tall as the page (twice at most, for a layout
  // that depends on the viewport's height), so lazy images load and 100vh is the page, as in Chrome's
  // shots; then every image decoded. The page's own size is put back after.
  const vp = page.viewportSize();
  if (full === true && vp !== null)
    for (let i = 0, h = vp.height; i < 2; i++) {
      const next = await page.evaluate(() =>
        Math.ceil(document.documentElement.scrollHeight),
      );
      if (next === h) break;
      h = next;
      await page.setViewportSize({ width: vp.width, height: h });
    }
  await page.evaluate(() =>
    Promise.all(
      [...document.images].map((img) => img.decode().catch(() => undefined)),
    ),
  );
  let shot: Buffer;
  try {
    shot = await page.screenshot({
      fullPage: full === true,
      ...(clip !== undefined ? { clip } : {}),
      animations: "disabled",
      caret: "hide",
    });
  } finally {
    if (full === true && vp !== null) await page.setViewportSize(vp);
  }
  if (above === undefined) return shot;
  const img = PNG.sync.read(shot),
    top = PNG.sync.read(above);
  if (top.width !== img.width)
    throw new Error(`above is ${top.width} wide, the capture ${img.width}`);
  const out = new PNG({ width: img.width, height: top.height + img.height });
  PNG.bitblt(top, out, 0, 0, top.width, top.height, 0, 0);
  PNG.bitblt(img, out, 0, 0, img.width, img.height, 0, top.height);
  return PNG.sync.write(out, FAST);
}

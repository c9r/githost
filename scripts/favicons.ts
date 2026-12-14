// `node scripts/favicons.ts`: the raster favicons, drawn from apps/web/public/favicon.svg.
//
// favicon.ico (16, 32 and 48, each a PNG inside the .ico, as every current browser reads it) is
// the legacy fallback beside the SVG (Layout.astro says why): the mark on a transparent ground, so
// a tab, a bookmark or a history row shows the page's own bar behind it. A raster can't follow
// the color scheme as the SVG does, so it carries the day drawing: its blue and orange hold their
// shape on a dark tab bar, where the night drawing's light cyan would vanish on a light one. The
// touch and app icons are another matter: iOS fills a transparent touch icon with black, so those
// stay on their own paper and ink tiles.
//
// It draws in Chrome through playwright-core (the platform browser at $PROGRAM_BROWSER when set,
// else the installed Google Chrome), with the page's color scheme forced to light.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

// What page.evaluate() runs against: the page's own globals (scripts have no DOM lib).
interface PageImage {
  src: string;
  decode(): Promise<void>;
}
interface PageCanvas {
  width: number;
  height: number;
  getContext(kind: "2d"): {
    drawImage(img: PageImage, x: number, y: number, w: number, h: number): void;
  } | null;
  toDataURL(type: string): string;
}
declare const Image: { new (): PageImage };
declare const document: { createElement(tag: "canvas"): PageCanvas };

const pub = join(dirname(fileURLToPath(import.meta.url)), "../apps/web/public");
const svg = readFileSync(join(pub, "favicon.svg"), "utf8");

const browser =
  process.env.PROGRAM_BROWSER !== undefined
    ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER)
    : await chromium.launch({ channel: "chrome" });
try {
  const ctx = await browser.newContext({ colorScheme: "light" });
  const page = await ctx.newPage();
  await page.setContent("<!doctype html><title>favicons</title>");
  const sizes = [16, 32, 48];
  const pngs = new Map<number, Buffer>();
  for (const size of sizes) {
    const url = await page.evaluate(
      async ({ svg, size }: { svg: string; size: number }) => {
        const img = new Image();
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = size;
        c.height = size;
        c.getContext("2d")!.drawImage(img, 0, 0, size, size);
        return c.toDataURL("image/png");
      },
      { svg, size },
    );
    pngs.set(size, Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  }

  // The .ico: a 6-byte header, a 16-byte entry per image, then the images (PNG, whole).
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  for (const [i, size] of sizes.entries()) {
    const png = pngs.get(size)!;
    const e = 6 + 16 * i;
    head.writeUInt8(size, e);
    head.writeUInt8(size, e + 1);
    head.writeUInt8(0, e + 2);
    head.writeUInt8(0, e + 3);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += png.length;
  }
  writeFileSync(
    join(pub, "favicon.ico"),
    Buffer.concat([head, ...sizes.map((s) => pngs.get(s)!)]),
  );
  console.error(`favicons: favicon.ico (${sizes.join(", ")})`);
} finally {
  await browser.close();
}

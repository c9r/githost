// `pnpm brand`: every file githost's mark appears in, remade from the masters in brand/mark/.
//
// The masters are brand/mark/g-critter.ts (the G critter, drawn in code by the colony's own rules),
// brand/mark/wordmark.svg (the word, outlined) and brand/mark/lockup.ts and social.ts (how they're set). Change the
// mark there and run this; never edit an output by hand. It writes:
//
//   apps/web/src/assets/brand/lockup{,-on-dark}.svg     the header's and the front page's lockup, inlined
//   apps/web/public/brand/lockup{,-on-dark}.svg         the same, served (the README's header)
//   apps/web/public/favicon.svg                         the free G, day and night inside, by prefers-color-scheme
//   apps/web/public/favicon.ico                         16, 32 and 48, the night tile (as the app icon), for both tab bars
//   apps/web/public/app-icon-{day,night}.svg            the critter on its tile, hanging from its stem
//   apps/web/public/icon-{day,night}-{180,192,512}.png  full bleed: iOS and the manifest round or mask them
//   apps/web/public/icon-maskable-512.png               the night ground, the critter inside the 80% safe zone
//   apps/web/public/badge-96.png                        the body's silhouette, which Android tints
//   apps/web/public/social-card.png                     1200 × 630, link previews
//   brand/kit/*.png                                     the upload files, one per slot (brand/kit.ts)
//
// The bitmaps are drawn in Chrome, which is what shows them: the platform browser at $PROGRAM_BROWSER when set,
// else the installed Google Chrome. The same Chrome gives the same bytes, so a rerun with no change to the masters
// changes nothing. brand/test/kit.test.ts checks every upload file against its platform's rules.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { chromium, type Page } from "playwright-core";
import { gCritter, gSilhouette } from "./mark/g-critter.ts";
import { favicon, safe } from "./mark/icons.ts";
import { lockup, wordOf } from "./mark/lockup.ts";
import { LINE, SOCIAL, socialCard } from "./mark/social.ts";
import { UPLOADS } from "./kit.ts";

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
declare const document: {
  createElement(tag: "canvas"): PageCanvas;
  fonts: { ready: Promise<unknown> };
};

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (p: string) => join(root, p);
const web = (p: string) => at(join("apps/web", p));
const written: string[] = [];
const write = (path: string, data: string | Buffer) => {
  writeFileSync(at(path), data);
  written.push(path);
};

// ——— the vector files ———
const word = wordOf(readFileSync(at("brand/mark/wordmark.svg"), "utf8"));
for (const [suffix, mode] of [
  ["", "day"],
  ["-on-dark", "night"],
] as const) {
  const svg = lockup(word, mode);
  write(`apps/web/src/assets/brand/lockup${suffix}.svg`, svg);
  write(`apps/web/public/brand/lockup${suffix}.svg`, svg);
}

const faviconSvg = favicon();
write("apps/web/public/favicon.svg", faviconSvg);
write(
  "apps/web/public/app-icon-day.svg",
  gCritter("day", 512, { label: "githost" }),
);
write(
  "apps/web/public/app-icon-night.svg",
  gCritter("night", 512, { label: "githost" }),
);

// ——— the bitmaps ———
const font = (f: string) =>
  "data:font/woff2;base64," +
  readFileSync(realpathSync(web(join("node_modules/@fontsource", f)))).toString(
    "base64",
  );

const shots: {
  path: string;
  html: string;
  width: number;
  height: number;
  transparent?: boolean;
}[] = [
  ...[180, 192, 512].flatMap((n) =>
    (["day", "night"] as const).map((mode) => ({
      path: `apps/web/public/icon-${mode}-${n}.png`,
      html: gCritter(mode, n, { ground: "square" }),
      width: n,
      height: n,
    })),
  ),
  {
    path: "apps/web/public/icon-maskable-512.png",
    html: safe(512),
    width: 512,
    height: 512,
  },
  {
    path: "apps/web/public/badge-96.png",
    html: gSilhouette(96),
    width: 96,
    height: 96,
    transparent: true,
  },
  {
    path: "apps/web/public/social-card.png",
    html: socialCard({
      lockup: lockup(word, "day"),
      mark: gCritter("day", 600, { ground: "none", bleed: true, label: "" }),
      line: LINE,
      font: font("host-grotesk/files/host-grotesk-latin-600-normal.woff2"),
    }),
    ...SOCIAL,
  },
];

// The upload files, in resvg: no browser, and each PNG is exactly what the vector says.
for (const u of UPLOADS) {
  const svg =
    u.drawing === "icon"
      ? gCritter("night", u.width, { ground: "square" })
      : gCritter("night", u.width, { ground: "none" });
  write(
    u.file,
    new Resvg(svg, { fitTo: { mode: "width", value: u.width } })
      .render()
      .asPng(),
  );
}

const browser =
  process.env.PROGRAM_BROWSER !== undefined
    ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER)
    : await chromium.launch({ channel: "chrome" });
try {
  const ctx = await browser.newContext({
    colorScheme: "light",
    deviceScaleFactor: 1,
  });
  const page = await ctx.newPage();
  for (const s of shots) {
    await page.setViewportSize({ width: s.width, height: s.height });
    await page.setContent(
      `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block}</style>${s.html}`,
    );
    await page.evaluate(() => document.fonts.ready);
    const png = await page.screenshot({
      omitBackground: s.transparent === true,
      clip: { x: 0, y: 0, width: s.width, height: s.height },
    });
    write(s.path, png);
  }
  write(
    "apps/web/public/favicon.ico",
    await ico(page, gCritter("night", 512, { ground: "tile" }), [16, 32, 48]),
  );
} finally {
  await browser.close();
}
console.error(`brand: ${written.length} files\n  ${written.join("\n  ")}`);

/** The .ico: each size drawn from the SVG in a canvas, each a whole PNG inside the .ico, as every current browser
 * reads it. Only browsers that ignore favicon.svg use it, and a raster can't follow the color scheme as the SVG does,
 * so it carries the one drawing that reads on light and dark tab bars alike: the night tile, the app icon's own, in
 * its thin drawing (drawn at 512 and scaled; never the thickened small drawing). The day drawing faded on dark bars. */
async function ico(page: Page, svg: string, sizes: number[]): Promise<Buffer> {
  const pngs: Buffer[] = [];
  for (const size of sizes) {
    const url = await page.evaluate(
      async ({ svg, size }: { svg: string; size: number }) => {
        const img = new Image();
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = size;
        c.height = size;
        c.getContext("2d")?.drawImage(img, 0, 0, size, size);
        return c.toDataURL("image/png");
      },
      { svg, size },
    );
    pngs.push(Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  }
  // A 6-byte header, a 16-byte entry per image, then the images.
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  for (const [i, size] of sizes.entries()) {
    const png = pngs[i] ?? Buffer.alloc(0);
    const e = 6 + 16 * i;
    head.writeUInt8(size, e);
    head.writeUInt8(size, e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += png.length;
  }
  return Buffer.concat([head, ...pngs]);
}

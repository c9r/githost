// The brand kit: every upload file against its platform's rules (brand/kit.ts, quoted in brand/kit/README.md), the
// README's table against the files, the product's served icons against their sizes, and the vector files against
// the masters that make them. It checks the bitmaps as files; `pnpm brand` remakes them.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PNG as PNGImage } from "pngjs";
import { UPLOADS } from "../kit.ts";
import { gCritter } from "../mark/g-critter.ts";
import { favicon } from "../mark/icons.ts";
import { lockup, wordOf } from "../mark/lockup.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => readFileSync(join(root, p));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A PNG's width and height, from its IHDR (which the format puts first). */
function png(path: string): { width: number; height: number } {
  const b = read(path);
  assert.ok(b.subarray(0, 8).equals(PNG), `${path}: not a PNG`);
  assert.equal(b.toString("latin1", 12, 16), "IHDR", `${path}: no IHDR first`);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** The files the README's first table, "Where to upload what", links to, from the repository's root. */
function uploadTable(): string[] {
  const md = read("brand/kit/README.md").toString("utf8");
  const first = /^## (.+)$/m.exec(md);
  assert.equal(
    first?.[1],
    "Where to upload what",
    "the README opens with where to upload what",
  );
  const section = md.slice(first.index).split(/^## /m)[1] ?? "";
  return [...section.matchAll(/^\|.*$/gm)].flatMap((row) =>
    [...row[0].matchAll(/\]\(([^)#\s]+)\)/g)]
      .map((m) => m[1] ?? "")
      .filter((target) => !/^[a-z]+:/.test(target))
      .map((target) => relative(root, join(root, "brand/kit", target))),
  );
}

void test("every upload file meets its platform's rules", () => {
  for (const u of UPLOADS) {
    const { width, height } = png(u.file);
    // The icon is opaque to every edge; the floating drawing is clear in its bottom corners, where nothing is drawn.
    const { data } = PNGImage.sync.read(read(u.file));
    const alphaAt = (x: number, y: number) => data[(y * width + x) * 4 + 3];
    if (u.drawing === "icon")
      for (let i = 3; i < data.length; i += 4)
        assert.equal(data[i], 255, `${u.file}: a pixel that isn't opaque`);
    else
      for (const x of [0, width - 1])
        assert.equal(alphaAt(x, height - 1), 0, `${u.file}: not transparent`);
    assert.deepEqual(
      { width, height },
      { width: u.width, height: u.height },
      u.file,
    );
    assert.ok(
      Math.min(width, height) >= u.minSide,
      `${u.file}: under ${u.minSide} px`,
    );
    const bytes = statSync(join(root, u.file)).size;
    assert.ok(
      bytes <= u.maxBytes,
      `${u.file}: ${bytes} bytes, over ${u.maxBytes}`,
    );
  }
});

void test("the README names every upload file, and every file it names exists", () => {
  const named = uploadTable();
  for (const u of UPLOADS)
    assert.ok(named.includes(u.file), `README's table leaves out ${u.file}`);
  for (const f of named)
    assert.ok(
      existsSync(join(root, f)),
      `README's table links ${f}, which isn't there`,
    );
});

void test("the served icons are the sizes their tags and the manifest say", () => {
  const sizes: [string, number, number][] = [
    ...[180, 192, 512].flatMap((n): [string, number, number][] => [
      [`apps/web/public/icon-day-${n}.png`, n, n],
      [`apps/web/public/icon-night-${n}.png`, n, n],
    ]),
    ["apps/web/public/icon-maskable-512.png", 512, 512],
    ["apps/web/public/badge-96.png", 96, 96],
    // Open Graph and X's summary_large_image: 1200 × 630 (Meta: "at least 1200 x 630", "must not exceed 8 MB";
    // LinkedIn: 5 MB).
    ["apps/web/public/social-card.png", 1200, 630],
  ];
  for (const [file, width, height] of sizes) {
    const p = png(file);
    assert.deepEqual([p.width, p.height], [width, height], file);
  }
  assert.ok(
    statSync(join(root, "apps/web/public/social-card.png")).size < 5_000_000,
  );

  // favicon.ico: 16, 32 and 48, each a PNG inside.
  const ico = read("apps/web/public/favicon.ico");
  assert.equal(ico.readUInt16LE(2), 1, "favicon.ico: an icon");
  const n = ico.readUInt16LE(4);
  const inside = Array.from({ length: n }, (_, i) => {
    const e = 6 + 16 * i;
    const at = ico.readUInt32LE(e + 12);
    assert.ok(
      ico.subarray(at, at + 8).equals(PNG),
      "favicon.ico: each image a PNG",
    );
    return ico.readUInt8(e);
  });
  assert.deepEqual(inside, [16, 32, 48]);
});

void test("the served vectors are what the masters draw (made by `pnpm brand`, never by hand)", () => {
  const word = wordOf(read("brand/mark/wordmark.svg").toString("utf8"));
  for (const [suffix, mode] of [
    ["", "day"],
    ["-on-dark", "night"],
  ] as const) {
    const svg = lockup(word, mode);
    assert.equal(
      read(`apps/web/src/assets/brand/lockup${suffix}.svg`).toString("utf8"),
      svg,
      `lockup${suffix}.svg`,
    );
    assert.equal(
      read(`apps/web/public/brand/lockup${suffix}.svg`).toString("utf8"),
      svg,
      `public lockup${suffix}.svg`,
    );
  }
  assert.equal(
    read("apps/web/public/favicon.svg").toString("utf8"),
    favicon(),
    "favicon.svg",
  );
  for (const mode of ["day", "night"] as const)
    assert.equal(
      read(`apps/web/public/app-icon-${mode}.svg`).toString("utf8"),
      gCritter(mode, 512, { label: "githost" }),
      `app-icon-${mode}.svg`,
    );
});

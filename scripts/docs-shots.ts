#!/usr/bin/env node
// `pnpm docs:shots` (node scripts/docs-shots.ts [--check] [--base URL --seed FILE]):
// the documentation's screenshots, generated, never hand-made (the owner).
//
// A docs page names a shot in plain Markdown by a page id from scripts/ui-pages.ts:
//   ![The pull request page](../shots/pull-branch.webp)
// This finds every shot the docs name, shoots those pages with scripts/ui-shots.ts (it serves
// githost, seeds the demo, signs in, and shoots full pages in light and dark at 1440 and 390),
// and writes docs/shots/<id>.light.webp and .dark.webp (the first screen at 1440) and
// .light.390.webp and .dark.390.webp (the first screen on a phone), with docs/shots/shots.json
// saying each shot's size. The /docs build turns the Markdown image into a <picture> that follows
// the reader's theme, and fails on a shot that isn't here with both cuts. Shots no page names are
// removed.
//
// --check shoots nothing: it fails when a page names a shot that isn't a page id, or that
// docs/shots lacks a cut of.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { shots } from "./ui-pages.ts";
import type { Seed } from "./ui-pages.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const docs = join(root, "docs");
const dir = join(docs, "shots");
const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** The first screen of each cut, in CSS pixels (the shots are taken at 1x). */
const CUTS = [
  { suffix: "", width: 1440, height: 900 },
  { suffix: ".390", width: 390, height: 844 },
] as const;

/** Every shot a docs page names, with the pages naming it. */
export function named(): Map<string, string[]> {
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((f) => {
      const p = join(d, f);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".md") ? [p] : [];
    });
  const out = new Map<string, string[]>();
  for (const file of walk(docs)) {
    const fence = { open: false };
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (/^\s*(```|~~~)/.test(line)) fence.open = !fence.open;
      if (fence.open) continue;
      for (const m of line.matchAll(
        /!\[[^\]]*\]\((?:\.\.\/)*shots\/([a-z0-9-]+)\.(?:webp|png)(?:\s+"[^"]*")?\)/g,
      ))
        out.set(m[1]!, [...(out.get(m[1]!) ?? []), relative(root, file)]);
    }
  }
  return out;
}

/** The ids ui-pages.ts can shoot: its list with a stand-in seed whose every id is present. */
const anyId = new Proxy<Record<string, string>>({}, { get: () => "1" });
const standIn: Seed = {
  human: "x",
  reviews: anyId,
  issues: anyId,
  pulls: anyId,
  commits: anyId,
  merged: { oid: "0".repeat(40), method: "merge" },
  ci: { main: "x", runs: anyId, jobs: anyId },
};
const ids = new Set(shots(standIn).map((s) => s.id));

function check(want: Map<string, string[]>): string[] {
  const problems: string[] = [];
  // Only which shots it lists matters here; apps/web reads the sizes.
  const file = join(dir, "shots.json");
  const listed: unknown = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : {};
  const inManifest = (id: string): boolean =>
    typeof listed === "object" && listed !== null && Object.hasOwn(listed, id);
  for (const [id, pages] of want) {
    if (!ids.has(id)) {
      problems.push(
        `${pages.join(", ")}: shots/${id}.webp isn't a page in scripts/ui-pages.ts`,
      );
      continue;
    }
    const cuts = ["light", "dark", "light.390", "dark.390"];
    const missing = cuts.filter(
      (c) => !existsSync(join(dir, `${id}.${c}.webp`)),
    );
    if (missing.length > 0 || !inManifest(id))
      problems.push(
        `${pages.join(", ")}: shots/${id} lacks ${missing.length > 0 ? missing.join(", ") : "its shots.json entry"} (pnpm docs:shots)`,
      );
  }
  return problems;
}

const want = named();
if (args.includes("--check")) {
  const problems = check(want);
  if (problems.length > 0) {
    console.error(`docs shots:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`docs shots: ${want.size} named, all with light and dark cuts`);
  process.exit(0);
}

const unknown = [...want.keys()].filter((id) => !ids.has(id));
if (unknown.length > 0) {
  console.error(
    `not pages in scripts/ui-pages.ts: ${unknown.map((id) => `${id} (${want.get(id)!.join(", ")})`).join("; ")}`,
  );
  process.exit(1);
}
if (want.size === 0) {
  console.log("docs shots: no page names a shot");
  process.exit(0);
}

mkdirSync(dir, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "docs-shots-"));
try {
  const pass = ["--base", "--seed", "--executable"].flatMap((f) => {
    const v = opt(f);
    return v === undefined ? [] : [f, v];
  });
  execFileSync(
    process.execPath,
    [
      join(root, "scripts/ui-shots.ts"),
      "--shoot",
      "--only",
      [...want.keys()].join(","),
      "--out",
      work,
      ...pass,
    ],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  // WebP through Chrome's canvas, as ui-shots does for the README (no image library).
  const { chromium } = await import("playwright-core");
  const endpoint = process.env.PROGRAM_BROWSER;
  const browser =
    endpoint !== undefined && endpoint !== ""
      ? await chromium.connectOverCDP(endpoint)
      : await chromium.launch();
  const page = await browser.newPage();
  const manifest: Record<
    string,
    { width: number; height: number; phone: boolean }
  > = {};
  for (const id of want.keys()) {
    for (const theme of ["light", "dark"])
      for (const cut of CUTS) {
        const png = join(work, `${id}.${theme}.${cut.width}.png`);
        const b64 = readFileSync(png).toString("base64");
        // Runs in the page (its own DOM): decode the PNG, crop it to the cut, encode WebP.
        const url: unknown = await page.evaluate(
          `(async () => {
            const img = new Image();
            img.src = "data:image/png;base64,${b64}";
            await img.decode();
            const c = document.createElement("canvas");
            c.width = Math.min(img.width, ${cut.width});
            c.height = Math.min(img.height, ${cut.height});
            c.getContext("2d").drawImage(img, 0, 0);
            return c.toDataURL("image/webp", 0.85);
          })()`,
        );
        if (typeof url !== "string" || !url.startsWith("data:image/webp"))
          throw new Error(
            `${id} ${theme} ${cut.width}: the browser made no WebP`,
          );
        writeFileSync(
          join(dir, `${id}.${theme}${cut.suffix}.webp`),
          Buffer.from(url.slice(url.indexOf(",") + 1), "base64"),
        );
      }
    // A PNG's height is in its header (IHDR, bytes 20–23).
    const h = readFileSync(join(work, `${id}.light.1440.png`)).readUInt32BE(20);
    manifest[id] = {
      width: CUTS[0].width,
      height: Math.min(h, CUTS[0].height),
      phone: true,
    };
  }
  await browser.close();
  // Shots no page names any more go.
  for (const f of readdirSync(dir))
    if (f.endsWith(".webp") && !want.has(f.slice(0, f.indexOf("."))))
      rmSync(join(dir, f));
  writeFileSync(
    join(dir, "shots.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  console.log(`docs shots: ${want.size} written to docs/shots/`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

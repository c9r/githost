#!/usr/bin/env node
// `pnpm docs:shots` (node scripts/docs-shots.ts [--stale | --check] [--base URL --seed FILE]):
// the documentation's screenshots, generated, never hand-made.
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
// The story is told back from the moment it's seeded, and the pages are read at the seed's end
// (ui-shots --docs), so two seedings say the same relative times. Each shot's first screens are
// fingerprinted (tests/ui/settle.ts: text, boxes, styles; times and commit ids left out) into
// docs/shots/fingerprints.json, with the commit they were taken at. A date a page prints outside a
// <time> still differs from day to day, and reads as a change.
//
// --stale: the maintainer's pass after UI landings, and a release step. It shoots every named
// page, but writes only the shots whose fingerprints changed (and any missing), so the diff it
// leaves is exactly the shots that went stale, ready to land as their own commit; it prints the
// commit message, naming the apps/web commits since the last retake. Nothing fails because a shot
// is stale, and no landing waits for one.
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
import { FEATURES } from "../apps/web/src/lib/features.ts";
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
  // /features shows each area's real page as one of these shots, so they're named there too, and a
  // docs edit that drops one doesn't take /features' picture with it.
  for (const s of FEATURES)
    out.set(s.shot.id, [
      ...(out.get(s.shot.id) ?? []),
      "apps/web/src/lib/features.ts",
    ]);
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
  kept: { tip: "0".repeat(40), deleted: "0".repeat(40) },
  ci: { main: "x", runs: anyId, jobs: anyId, links: anyId },
  runners: { runner: "1", offline: "1", sessions: anyId },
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

/** docs/shots/fingerprints.json: the commit the shots were taken at, and each cut's fingerprint. */
interface Prints {
  taken: string;
  shots: Record<string, Record<string, string>>;
}
const VIEWS = ["light.1440", "dark.1440", "light.390", "dark.390"];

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

const stale = args.includes("--stale");
const git = (...a: string[]): string =>
  execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const printsFile = join(dir, "fingerprints.json");
const before: Prints = existsSync(printsFile)
  ? (JSON.parse(readFileSync(printsFile, "utf8")) as Prints)
  : { taken: "", shots: {} };
const manifestFile = join(dir, "shots.json");
type Manifest = Record<
  string,
  { width: number; height: number; phone: boolean }
>;
const manifest: Manifest = existsSync(manifestFile)
  ? (JSON.parse(readFileSync(manifestFile, "utf8")) as Manifest)
  : {};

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
      "--docs",
      "--only",
      [...want.keys()].join(","),
      "--out",
      work,
      ...pass,
    ],
    { cwd: root, stdio: "inherit" },
  );
  const taken = JSON.parse(
    readFileSync(join(work, "fingerprints.json"), "utf8"),
  ) as Record<string, string>;
  const cutFiles = (id: string): string[] =>
    ["light", "dark"].flatMap((t) =>
      CUTS.map((c) => join(dir, `${id}.${t}${c.suffix}.webp`)),
    );
  /** The shots to write: all of them, or with --stale those whose page changed or that are missing. */
  const kept: string[] = [];
  const changed = [...want.keys()].filter((id) => {
    if (!stale) return true;
    const was = before.shots[id];
    if (
      was === undefined ||
      !Object.hasOwn(manifest, id) ||
      cutFiles(id).some((f) => !existsSync(f))
    )
      return true;
    // A page the demo no longer makes wasn't shot at all: that isn't a change, and the old picture stays.
    if (VIEWS.some((v) => taken[`${id}.${v}`] === undefined)) {
      kept.push(id);
      return false;
    }
    return VIEWS.some((v) => was[v] !== taken[`${id}.${v}`]);
  });
  if (kept.length > 0)
    console.warn(
      `docs shots: ${String(kept.length)} not shot, because the demo doesn't make their pages; the old pictures stay: ${kept.join(", ")}`,
    );
  // WebP through Chrome's canvas, as ui-shots does for the README (no image library).
  const { chromium } = await import("playwright-core");
  const endpoint = process.env.PROGRAM_BROWSER;
  const browser =
    endpoint !== undefined && endpoint !== ""
      ? await chromium.connectOverCDP(endpoint)
      : await chromium.launch({ channel: "chrome" });
  const page = await browser.newPage();
  for (const id of changed) {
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
  const gone = Object.keys(manifest).filter((id) => !want.has(id));
  for (const id of gone) delete manifest[id];
  for (const f of readdirSync(dir))
    if (f.endsWith(".webp") && !want.has(f.slice(0, f.indexOf("."))))
      rmSync(join(dir, f));
  if (changed.length === 0 && gone.length === 0) {
    console.log(`docs shots: all ${want.size} current; nothing to commit`);
  } else {
    const sorted: Manifest = {};
    for (const id of Object.keys(manifest).sort()) sorted[id] = manifest[id]!;
    writeFileSync(manifestFile, `${JSON.stringify(sorted, null, 2)}\n`);
    const head = git("rev-parse", "HEAD");
    const shots: Prints["shots"] = {};
    for (const id of [...want.keys()].sort())
      shots[id] = changed.includes(id)
        ? Object.fromEntries(VIEWS.map((v) => [v, taken[`${id}.${v}`] ?? ""]))
        : before.shots[id]!;
    writeFileSync(
      printsFile,
      `${JSON.stringify({ taken: head, shots } satisfies Prints, null, 2)}\n`,
    );
    // The commits the retake is for: what changed the web app since the shots were last taken.
    // Since the commit that last wrote fingerprints.json: always in this branch's history, where
    // the commit stored in it (`taken`) may have been rebased away.
    const last = git(
      "log",
      "-1",
      "--format=%H",
      "--",
      "docs/shots/fingerprints.json",
    );
    const since =
      last === ""
        ? []
        : git(
            "log",
            "--format=%h",
            `${last}..${head}`,
            "--",
            "apps/web",
            "scripts/ui-pages.ts",
            "scripts/seed-system.ts",
          )
            .split("\n")
            .filter((l) => l !== "");
    console.log(
      `docs shots: ${changed.length} of ${want.size} retaken (${changed.join(", ")})${gone.length > 0 ? `; ${gone.length} no page names removed (${gone.join(", ")})` : ""}`,
    );
    if (git("status", "--porcelain", "--", "apps/web") !== "")
      console.log(
        "  (apps/web has uncommitted changes: these shots show them)",
      );
    console.log(
      `\nCommit docs/shots as:\n  Docs shots: retaken for ${since.length > 0 ? since.slice(0, 8).join(", ") + (since.length > 8 ? ` and ${since.length - 8} more` : "") : head.slice(0, 9)}`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

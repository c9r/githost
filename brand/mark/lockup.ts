// The lockup: the G critter's free drawing beside githost's wordmark (wordmark.svg, Host Grotesk 600 outlined, with
// its cuts softened; brand-lead's). Pure: lockup(word, mode) => SVG string.
//
// The rule is the owner's, kept from the curl-G: the G overshoots the baseline and the ascender by the font's own
// 1.2 units, as the word's o and s do, so its body's ink runs from 1.2 below the baseline to 1.2 above the ascender
// (73.9). It reads as a solid letter, so it's set at the letter's size, not the airy colony mark's 1.15×.
//
// One drawing at every size the file is shown (the header, the front page, the README): the critter's full thin
// drawing, never the small one and with no line floors (the owner, 2026-12-14: every thickening of it was the wrong
// fix). The wordmark lockup has no stem; the stem belongs to the icons (brand-lead, 2026-12-14).
import { gCritter, freeInk } from "./g-critter.ts";
import type { Mode } from "../../apps/web/src/lib/critters/colony.ts";

export const ASC = 73.9;
const OVER = 1.2;
const DESC = 31.5;
/** The word's inks, day and night. */
const INK = { day: "#1d1a17", night: "#ebe8e3" } as const;

export interface Word {
  d: string;
  left: number;
  right: number;
}

/** The word's path from wordmark.svg, and its left and right ink. */
export function wordOf(wordmarkSvg: string): Word {
  const m = /<path d="([^"]+)"/.exec(wordmarkSvg);
  if (m?.[1] === undefined) throw new Error("wordmark.svg: no path");
  const d = m[1];
  const xs = [...d.matchAll(/(-?\d+(?:\.\d+)?)[ ,](-?\d+(?:\.\d+)?)/g)].map(
    (p) => Number(p[1]),
  );
  return { d, left: Math.min(...xs), right: Math.max(...xs) };
}

export function lockup(word: Word, mode: Mode): string {
  const inkH = ASC + 2 * OVER;
  const svgG = gCritter(mode, 96, { free: true });
  const vb = (/viewBox="([^"]+)"/.exec(svgG)?.[1] ?? "")
    .split(" ")
    .map(Number) as [number, number, number, number];
  const [ix0, iy0, ix1, iy1] = freeInk().ink as [
    number,
    number,
    number,
    number,
  ];
  const u = inkH / (iy1 - iy0);
  const gy = -ASC - OVER - (iy0 - vb[1]) * u,
    gw = vb[2] * u,
    gh = vb[3] * u;
  const x = -(ix0 - vb[0]) * u;
  const inkRight = (ix1 - ix0) * u;
  const tx = inkRight + 0.3 * ASC - word.left;
  const left = Math.min(-1, x),
    top = Math.min(-101.5, gy),
    right = tx + word.right + 1;
  const inner = svgG.replace(
    /^<svg [^>]*>/,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.join(" ")}" x="${x.toFixed(2)}" y="${gy.toFixed(2)}" width="${gw.toFixed(2)}" height="${gh.toFixed(2)}" overflow="visible">`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${left.toFixed(2)} ${top.toFixed(2)} ${(right - left).toFixed(2)} ${(DESC - top).toFixed(2)}">${inner}<g transform="translate(${tx.toFixed(2)} 0)"><path d="${word.d}" fill="${INK[mode]}"/></g></svg>`;
}

// The social card (1200 × 630, by day: a card has no color scheme), as a page brand/render.ts captures at 1x.
// The lockup, the front page's line set as its hero sets it (Host Grotesk 600, the turn in the accent), and the G
// critter hanging large on the right from a stem that runs off the card's edges, as the critters' stems run out of
// their rounds. No URL: the file ships in every instance, and a self-hosted githost mustn't announce githost.ai.
import { gCritter } from "./g-critter.ts";

export const SOCIAL = { width: 1200, height: 630 } as const;

/** `font` is Host Grotesk 600 as a woff2 data: URL, embedded so the browser needn't reach the package store. */
export function socialCard(lockupSvg: string, font: string): string {
  const g = gCritter("day", 600, { ground: "none", bleed: true, label: "" });
  return `<!doctype html><meta charset="utf-8"><style>
@font-face{font-family:"Host Grotesk";font-weight:600;src:url(${font})}
html,body{margin:0}
.card{position:relative;width:${SOCIAL.width}px;height:${SOCIAL.height}px;overflow:hidden;background:#f4f1ea;color:#1d1a17}
.lockup{position:absolute;left:72px;top:64px}.lockup svg{display:block;height:${((26 * 133) / 73.9).toFixed(1)}px;width:auto}
h1{position:absolute;left:72px;top:176px;width:640px;margin:0;font:600 76px/0.98 "Host Grotesk";letter-spacing:-0.035em}
.turn{color:#19648c;display:block}
.g{position:absolute;left:640px;top:40px;width:600px;height:600px}.g svg{display:block}
</style><div class="card"><div class="g">${g}</div><div class="lockup">${lockupSvg}</div><h1>Be your<br>agents’ lead, <span class="turn">not their<br>go&#8209;between.</span></h1></div>`;
}

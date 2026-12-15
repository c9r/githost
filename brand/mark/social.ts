// The social card (1200 × 630, by day: a card has no color scheme), as a page brand/render.ts captures at 1x.
// The lockup, a line set as the front page's hero sets it (Host Grotesk 600, the turn in the accent), and the G
// mark (the G critter today) hanging large on the right from a stem that runs off the card's edges, as the critters' stems run out of
// their rounds. No URL: the file ships in every instance, and a self-hosted githost mustn't announce githost.ai.
export const SOCIAL = { width: 1200, height: 630 } as const;

/** The card's line, as the front page's hero sets it: `lead`, then `turn` in the accent. Each is HTML, so a line
 * break (<br>) or a non-breaking space can be placed as the hero places them. */
export interface Line {
  lead: string;
  turn: string;
}

/** The line the card carries now (the hero's, before the headline changed on the front page). */
export const LINE: Line = {
  lead: "Be your<br>agents’ lead, ",
  turn: "not their<br>go&#8209;between.",
};

export interface Card {
  /** The wordmark lockup, as SVG. */
  lockup: string;
  /** The mark on the right: a 600 × 600 SVG, drawn on no ground and free to run past its box (the G critter today,
   * gCritter("day", 600, { ground: "none", bleed: true })). A redrawn mark drops in here. */
  mark: string;
  line: Line;
  /** Host Grotesk 600 as a woff2 data: URL, embedded so the browser needn't reach the package store. */
  font: string;
}

export function socialCard({
  lockup: lockupSvg,
  mark: g,
  line,
  font,
}: Card): string {
  return `<!doctype html><meta charset="utf-8"><style>
@font-face{font-family:"Host Grotesk";font-weight:600;src:url(${font})}
html,body{margin:0}
.card{position:relative;width:${SOCIAL.width}px;height:${SOCIAL.height}px;overflow:hidden;background:#f4f1ea;color:#1d1a17}
.lockup{position:absolute;left:72px;top:64px}.lockup svg{display:block;height:${((26 * 133) / 73.9).toFixed(1)}px;width:auto}
h1{position:absolute;left:72px;top:176px;width:640px;margin:0;font:600 76px/0.98 "Host Grotesk";letter-spacing:-0.035em}
.turn{color:#19648c;display:block}
.g{position:absolute;left:640px;top:40px;width:600px;height:600px}.g svg{display:block}
</style><div class="card"><div class="g">${g}</div><div class="lockup">${lockupSvg}</div><h1>${line.lead}<span class="turn">${line.turn}</span></h1></div>`;
}

// The icons that set the G critter in a square: the favicon and the full-bleed safe tile. Pure: => SVG string.
import { CREATURE } from "../../apps/web/src/lib/critters/colony.ts";
import { gCritter } from "./g-critter.ts";

const inner = (svg: string) =>
  svg.replace(/^<svg [^>]*>/, "").replace(/<\/svg>$/, "");

/** The favicon: square, the free G centered by its box, the day and night drawings inside. */
export function favicon(): string {
  const day = gCritter("day", 16, { free: true, id: "fd" }),
    night = gCritter("night", 16, { free: true, id: "fn" });
  const vb = (/viewBox="([^"]+)"/.exec(day)?.[1] ?? "")
    .split(" ")
    .map(Number) as [number, number, number, number];
  const side = Math.max(vb[2], vb[3]),
    x = vb[0] - (side - vb[2]) / 2,
    y = vb[1] - (side - vb[3]) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x.toFixed(2)} ${y.toFixed(2)} ${side.toFixed(2)} ${side.toFixed(2)}" width="32" height="32"><style>.n{display:none}@media (prefers-color-scheme:dark){.d{display:none}.n{display:inline}}</style><g class="d">${inner(day)}</g><g class="n">${inner(night)}</g></svg>`;
}
/** Full bleed on the night tile, the critter's body inside the central 80% (the maskable safe zone), so a circle,
 * a rounded square or a badge never cuts it. Its stem runs on to the edges, as the critters' stems run out of
 * their rounds. The maskable icon is this drawing; without its tile (transparent), Google's consent logo. */
export function safe(n: number, tile = true): string {
  const g = gCritter("night", n, {
    ground: "none",
    bleed: true,
    id: `safe${n}`,
  });
  const m = n * 0.1;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 ${n} ${n}">${tile ? `<rect width="${n}" height="${n}" fill="${CREATURE.night.tile}"/>` : ""}<svg x="${m}" y="${m}" width="${n - 2 * m}" height="${n - 2 * m}" viewBox="0 0 100 100" overflow="visible">${inner(g)}</svg></svg>`;
}

// Critter avatars: each person's and agent's creature, from brand's colony kit (./colony.ts). Pure: a
// name in, SVG out, the same bytes on the server and in an island, so a page of avatars costs no
// subrequests and stays inline (about 2 KB a person or agent with both moods, and gzip folds repeats).
//
// Both moods are drawn and CSS shows the one for the page's scheme (components.css, ".mark.critter"):
// the day creature by day, the night one by night, each drawn for its own light. The kit clips each to
// its kind's shape (round for a person, a slab for an agent), and the mark's ground, a 4% wash of our ink
// over whatever is beneath it, fills that shape (tokens.css --critter-ground), so the shape is there
// without color. By night the kit's tile glow is left out (glow: false): on githost's charcoal it read
// as a lit box behind every agent; the creature's own lights still bloom.
import { individual } from "./colony";

/** A person's or an agent's creature at a size, day and night, as two SVG strings. Decorative (aria-hidden). */
export function critter(
  name: string,
  person: boolean,
  size: number,
  id: string,
): { day: string; night: string } {
  const draw = (mode: "day" | "night") =>
    individual(name, person ? "person" : "agent", mode, size, {
      ground: "none",
      shape: person ? "round" : "slab",
      glow: false,
      id: `${id}${mode[0]}`,
    }).replace("<svg ", `<svg class="cr-${mode}" `);
  return { day: draw("day"), night: draw("night") };
}

// One id per drawn avatar, so a creature never borrows its clip or blur from a copy of itself in a
// closed menu or in the other mood's hidden SVG.
let seq = 0;
export const critterId = (): string =>
  `cr${(seq = (seq + 1) % 0x7fffffff).toString(36)}`;

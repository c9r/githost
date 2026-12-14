// The front page's deep colony (brand's kit, ./critters/colony.ts hero()): the long colony, the far
// ones behind it and the water's motes, set full bleed behind the line. With background: false the
// page's own ground shows through.
//
// It's drawn in two layers, both without SVG filters (halo: true), because a filter is what makes a
// wide scene slow to paint: the far colonies once, softened by a CSS blur on their layer, and the
// near colony and the motes, which move. A moving frame changes only numbers (positions, angles,
// opacities), never which shapes there are, so the page keeps the shapes and writes the numbers.
import { hero, STILL, type Mode } from "./critters/colony";

/** One layer of the colony at time t, in a mood. */
export function deep(
  mode: Mode,
  layer: "far" | "near",
  t: number,
  id: string,
): string {
  return hero(mode, { t, background: false, id, layer, halo: true });
}

type Stills = Record<Mode, Record<"far" | "near", string>>;
let stills: Stills | undefined;
/** The still moment, both moods and layers, drawn once per isolate: a request to / pays nothing for it. */
export function deepStills(): Stills {
  stills ??= {
    day: {
      far: deep("day", "far", STILL.hero, "fdfd"),
      near: deep("day", "near", STILL.hero, "fdnd"),
    },
    night: {
      far: deep("night", "far", STILL.hero, "fdfn"),
      near: deep("night", "near", STILL.hero, "fdnn"),
    },
  };
  return stills;
}

const TAG = /<([a-zA-Z][\w-]*)((?:\s+[\w:-]+="[^"]*")*)\s*\/?>/g;
const ATTR = /([\w:-]+)="([^"]*)"/g;

/**
 * Paints successive drawings of the same shapes into `host` by setting only the attributes that
 * changed, in document order. It takes over the drawing already in `host` (the server's still), so
 * moving starts without re-making a shape. If a drawing's shapes differ from what's there (another
 * mood), it's painted afresh.
 */
export function painter(host: Element): (svg: string) => void {
  let els: Element[] = [...host.querySelectorAll("*")];
  let last: string[] = els.map(() => "");
  return (svg) => {
    const tags = [...svg.matchAll(TAG)];
    const same =
      tags.length === els.length &&
      tags.every((m, i) => els[i]?.localName === m[1]);
    if (!same) {
      host.innerHTML = svg;
      els = [...host.querySelectorAll("*")];
      last = tags.map((m) => m[2] ?? "");
      return;
    }
    tags.forEach((m, i) => {
      const attrs = m[2] ?? "";
      if (attrs === last[i]) return;
      const el = els[i]!;
      const before = new Map(
        [...(last[i] ?? "").matchAll(ATTR)].map((a) => [a[1]!, a[2]!]),
      );
      for (const [, name, value] of attrs.matchAll(ATTR))
        if (before.get(name!) !== value) el.setAttribute(name!, value!);
      last[i] = attrs;
    });
  };
}

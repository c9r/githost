// The front page's deep colony (brand's kit, ./critters/colony.ts hero()): the long colony, the far
// ones behind it and the water's motes. The front page sets it full bleed under the line; with
// background: false the page's own ground shows through.
import { hero, STILL, type Mode } from "./critters/colony";

/** The colony at time t, in a mood. */
export function deep(mode: Mode, t: number, id: string): string {
  return hero(mode, { t, background: false, id });
}

let stills: { day: string; night: string } | undefined;
/** The still moment, both moods, drawn once per isolate: a request to / pays nothing for it. */
export function deepStills(): { day: string; night: string } {
  stills ??= {
    day: deep("day", STILL.hero, "fdeepd"),
    night: deep("night", STILL.hero, "fdeepn"),
  };
  return stills;
}

// The front page's colony: creatures of the brand's kit hanging from one living stem.
import { individual } from "../../lib/critters/colony";

export type P = [number, number];
/** Points hung on a stem, as percentages of the band it crosses; `size` in px. */
export interface Member {
  who: string;
  person?: boolean;
  x: number;
  y: number;
  size: number;
}

/** A smooth path through points (Catmull-Rom as cubic Béziers), in a 100 × 100 box. */
export function stem(pts: P[]): string {
  const at = (i: number): P =>
    pts[Math.max(0, Math.min(pts.length - 1, i))] ?? [0, 0];
  const f = (x: number, y: number) => `${x.toFixed(2)},${y.toFixed(2)}`;
  let d = `M${f(...at(0))}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const [a, b, c, e] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    d += ` C${f(b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6)} ${f(c[0] - (e[0] - b[0]) / 6, c[1] - (e[1] - b[1]) / 6)} ${f(...c)}`;
  }
  return d;
}

/** A member's drawings, day and night, hanging by a stalk whose top is where the stem passes. */
export function draw(m: Member, tag: string) {
  const one = (mode: "day" | "night") =>
    individual(m.who, m.person === true ? "person" : "agent", mode, m.size, {
      ground: "none",
      glow: false,
      attach: "stalk",
      id: `${tag}${m.who}${mode[0]}`,
    });
  return { day: one("day"), night: one("night") };
}

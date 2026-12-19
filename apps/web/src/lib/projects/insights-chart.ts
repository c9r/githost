// An insights chart's drawing (components/projects/InsightsChart.astro): its series in the fixed
// categorical order, folded into "Other" past the palette, its scale's clean ticks, and each X
// value's total. The method is the dataviz skill's: color follows the group (its place in the
// field's order, never its rank), one axis, a legend for two or more series.

import type { Insights } from "@githost/repo/projects";

/** The categorical slots (--viz-1 … --viz-8 in the component); a ninth group and on fold into Other. */
export const SLOTS = 8;

export interface Series {
  readonly key: string;
  readonly name: string;
  /** Its slot, 1 to SLOTS; 0 for Other. */
  readonly slot: number;
  /** One value per X value, in order. */
  readonly values: readonly number[];
}

export interface ChartModel {
  readonly x: readonly { readonly key: string; readonly name: string }[];
  readonly series: readonly Series[];
  /** Each X value's sum over the series. */
  readonly totals: readonly number[];
  /** The scale's top and its ticks, from 0. */
  readonly top: number;
  readonly ticks: readonly number[];
  readonly stacked: boolean;
  readonly horizontal: boolean;
  readonly line: boolean;
}

/** Clean ticks from 0 past `max`: steps of 1, 2 or 5 times a power of ten, about four of them. */
export function ticksOf(
  max: number,
  whole: boolean,
): { top: number; ticks: number[] } {
  if (!(max > 0)) return { top: 1, ticks: [0, 1] };
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  let step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
  if (whole) step = Math.max(1, Math.round(step));
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let t = 0; t <= top + step / 2; t += step)
    ticks.push(Number(t.toPrecision(12)));
  return { top, ticks };
}

/** A number as an axis or a label writes it: in full under 10,000, compact past it. */
export function numberText(n: number): string {
  if (Math.abs(n) >= 10_000)
    return new Intl.NumberFormat("en-US", {
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(n);
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(n);
}

export function chartModel(read: Insights): ChartModel {
  const { chart, x, groups, values } = read;
  // "No <field>" is neutral, as Other is, and takes no slot: the strong colors go to real values.
  const indexed = groups.map((g, i) => ({ g, i }));
  const set = indexed.filter(({ g }) => g.key !== "none");
  const fold = set.length > SLOTS;
  const kept = fold ? set.slice(0, SLOTS - 1) : set;
  const folded = fold ? set.slice(SLOTS - 1) : [];
  const series: Series[] = indexed.flatMap(({ g, i }) => {
    const slot = g.key === "none" ? 0 : kept.findIndex((k) => k.i === i) + 1;
    return slot === 0 && g.key !== "none"
      ? []
      : [
          {
            key: g.key,
            name: g.name,
            slot,
            values: x.map((_, xi) => values[xi]?.[i] ?? 0),
          },
        ];
  });
  if (fold)
    series.push({
      key: "other",
      name: `Other (${String(folded.length + read.more.groups)})`,
      slot: 0,
      values: x.map((_, xi) =>
        folded.reduce((a, { i }) => a + (values[xi]?.[i] ?? 0), 0),
      ),
    });
  const totals = x.map((_, xi) =>
    series.reduce((a, s) => a + (s.values[xi] ?? 0), 0),
  );
  const stacked =
    chart.layout === "stacked_column" || chart.layout === "stacked_bar";
  const line = chart.layout === "line";
  const max = stacked
    ? Math.max(0, ...totals)
    : Math.max(0, ...series.flatMap((s) => s.values));
  const whole = series.every((s) => s.values.every((v) => Number.isInteger(v)));
  const { top, ticks } = ticksOf(max, whole);
  return {
    x: x.map((h) => ({ key: h.key, name: h.name })),
    series,
    totals,
    top,
    ticks,
    stacked,
    horizontal: chart.layout === "bar" || chart.layout === "stacked_bar",
    line,
  };
}

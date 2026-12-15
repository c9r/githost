// githost's G as a critter: one individual of the colony whose glass body is the G.
// Drawn in individual()'s own hand (apps/web/src/lib/critters/colony.ts, vendored from brand's longroom kit): the same glass (a 1.3-unit line, a faint
// fill), the bell's inner line and highlight, the same light() (blurred bloom, core, cream heart), hanging from
// the colony's stem as every critter does. Pure: (mode, size, opts) => SVG string.
import {
  CREATURE,
  spine,
  squircle,
  type Mode,
  type Pt,
} from "../../apps/web/src/lib/critters/colony.ts";

const f = (n: number) => n.toFixed(2);
const gauss = (u: number, c: number, s: number) =>
  Math.exp(-(((u - c) / s) ** 2));
const smooth = (a: number, b: number, u: number) => {
  const x = Math.max(0, Math.min(1, (u - a) / (b - a)));
  return x * x * (3 - 2 * x);
};

// The curl-G's centerline (the shipped mark's), head at the top right, around the bowl, ending in the bar.
// Centered on 0 and scaled to a critter's body.
const CURL: Pt[] = [
  [71, 33.5],
  [60, 28.6],
  [48, 27],
  [37, 28.6],
  [28, 34.5],
  [22, 44],
  [20.5, 55.5],
  [24.5, 66.5],
  [33, 74.5],
  [44, 78.6],
  [55, 77.2],
  [64, 71],
  [68.6, 62],
  [67.4, 55.6],
  [61.5, 53.6],
  [52.5, 54],
];

export type Opts = {
  /** 'tile' (the app icon's squircle), 'square' (full bleed, for a platform that rounds or masks the corners itself),
   * 'round' (an avatar's circle, as the critters sit), or 'none'. */
  ground?: "tile" | "square" | "round" | "none";
  label?: string;
  id?: string;
  /** Free: no ground and no stem, the viewBox trimmed to the body and its lights' blooms, for the lockup and the
   * favicon. `size` is then the drawing's rendered height in CSS px; the size rules follow from it. */
  free?: boolean;
  /** Free only: keep a short length of the colony's stem it hangs from, fading out at both ends. */
  stem?: boolean;
  /** Unclipped: the stem runs on past the 100 box (overflow visible), to the edge of whatever holds it (the social card). */
  bleed?: boolean;
};

/** The free drawing's box in the 100 drawing, for the scale `k` and offset `dy` the size rules choose. */
function freeBox(
  small: boolean,
  stem = false,
): [number, number, number, number] {
  const sp = body(0.9),
    k = small ? 1.22 : 1.08,
    dy = small ? 50 : 55,
    a = 0;
  let x0 = 1e9,
    y0 = 1e9,
    x1 = -1e9,
    y1 = -1e9;
  for (let i = 0; i <= 200; i++) {
    const { p, t } = sp.at(i / 200),
      w = halfWidth(i / 200) + 1;
    for (const sgn of [-1, 1]) {
      const x = p[0] - sgn * t[1] * w,
        y = p[1] + sgn * t[0] * w;
      const X = 50 + k * (x * Math.cos(a) - y * Math.sin(a)),
        Y = dy + k * (x * Math.sin(a) + y * Math.cos(a));
      x0 = Math.min(x0, X);
      x1 = Math.max(x1, X);
      y0 = Math.min(y0, Y);
      y1 = Math.max(y1, Y);
    }
  }
  if (stem) y0 -= STEM_RISE * k;
  return [x0, y0, x1, y1];
}
const STEM_RISE = 7; // how far above the body's top the free drawing's stem passes, in body units
/** Where the body's ink sits in the free drawing's viewBox (for setting it beside type): [x0, y0, x1, y1] and the box. */
export function freeInk() {
  const [x0, y0, x1, y1] = freeBox(false);
  return { ink: [x0, y0, x1, y1], box: freeView() };
}
const PAD = 4; // room for the lights' blooms past the glass
function freeView(stem = false): [number, number, number, number] {
  const [x0, y0, x1, y1] = freeBox(false, stem);
  return [x0 - PAD, y0 - PAD, x1 - x0 + 2 * PAD, y1 - y0 + 2 * PAD];
}
/** The body's half-width along the spine, 0 (head) to 1 (the bar's tip). A head that swells like a flask's bulb,
 * a neck where it hangs, a belly round the bowl, and a tail that tapers into the bar but never to a hair. */
export function halfWidth(u: number) {
  return 1.3 + 6.4 * gauss(u, 0.43, 0.3) + 0.9 * smooth(0.7, 1, u);
}

/** How the G hangs: turned on its hanging point, its weight low, as any hanging thing settles. Upright, the G critter
 * shared Google's G at a glance (a circle with a flat bar into the center); hung, it reads as a creature on its stem
 * (the owner, lead and brand-lead, 2026-12-14; projects/brand/identity/creature/, g-apart move 1). The turn is in the
 * body's own points, so the stem it hangs from stays level. */
const HANG = -27;

function body(sc: number) {
  const a = (HANG * Math.PI) / 180;
  const pts = CURL.map(([x, y]) => {
    const X = (x - 46.5) * sc,
      Y = (y - 52.5) * sc;
    return [
      X * Math.cos(a) - Y * Math.sin(a),
      X * Math.sin(a) + Y * Math.cos(a),
    ] as Pt;
  });
  return spine(pts);
}

function outline(sp: ReturnType<typeof spine>) {
  return (
    "M" +
    ring(sp)
      .map((p) => p.map(f).join(","))
      .join("L") +
    "Z"
  );
}
function ring(sp: ReturnType<typeof spine>): Pt[] {
  const N = 160,
    L: Pt[] = [],
    R: Pt[] = [];
  for (let i = 0; i <= N; i++) {
    const u = i / N,
      { p, t } = sp.at(u),
      w = halfWidth(u);
    L.push([p[0] - t[1] * w, p[1] + t[0] * w]);
    R.push([p[0] + t[1] * w, p[1] - t[0] * w]);
  }
  // round caps: a half-circle about each end, as the palpon's tip is round
  const cap = (u: number, dir: 1 | -1) => {
    const { p, t } = sp.at(u),
      w = halfWidth(u),
      out: Pt[] = [];
    for (let k = 1; k < 12; k++) {
      const a = (k / 12) * Math.PI;
      // from the R side round through the tip to the L side (tail), or L round to R (head)
      const n: Pt = dir === 1 ? [-t[1], t[0]] : [t[1], -t[0]];
      out.push([
        p[0] + n[0] * w * Math.cos(a) + dir * t[0] * w * Math.sin(a),
        p[1] + n[1] * w * Math.cos(a) + dir * t[1] * w * Math.sin(a),
      ]);
    }
    return out;
  };
  return [...L, ...cap(1, 1), ...[...R].reverse(), ...cap(0, -1)];
}

/** The G critter, on the app icon's tile by default. */
export function gCritter(mode: Mode, size: number, o: Opts = {}) {
  const day = mode === "day";
  const free = o.free === true;
  const id =
    o.id ??
    `gc${mode[0]}${String(size).replace(".", "_")}${free ? (o.stem === true ? "s" : "f") : (o.ground ?? "tile")[0]}`;
  const stemFree = free && o.stem === true;
  // free (the lockup, the favicon): always the critter's full thin drawing, as drawn, scaled to wherever it is shown;
  // no small drawing and no floors (the owner, 2026-12-14: every thickening of it was the wrong fix)
  const eq = free ? Infinity : size;
  const sp = body(0.9);
  const line = day ? "#1c5680" : CREATURE.night.glass;
  const warm = day ? CREATURE.day.person : CREATURE.night.person;
  const cool = day ? CREATURE.day.agent : CREATURE.night.agent;
  // individual()'s own size rules, exactly: under 28px the small drawing (a 2.6 line, lights 1.3x, no stem, no inner
  // lines, scale 1.22), and by night at 40px and under no line finer than NIGHT_LINE_PX (1.25 CSS px)
  const small = eq < 28;
  const floor =
    !day && eq <= 40 ? (1.25 * 100) / eq / (small ? 1.22 : 1.08) : 0;
  const sw = (w: number) => f(Math.max(w, floor));
  const glass = day
    ? `fill="rgba(40,110,160,${small ? ".12" : ".07"})" stroke="#1c5680" stroke-opacity="${small ? ".95" : ".7"}" stroke-width="${sw(small ? 2.6 : 1.3)}"`
    : `fill="rgba(170,225,255,.10)" stroke="#cdeeff" stroke-opacity="${floor > 0 ? ".8" : ".62"}" stroke-width="${sw(small ? 2.6 : 1.3)}"`;
  // free (lockup, favicon): the bloom is a radial gradient, not a blur filter, which WebKit draws badly at tab sizes
  const light = (
    x: number,
    y: number,
    R0: number,
    c: string,
    R = R0 * (small || (free && eq <= 64) ? 1.3 : 1),
  ) =>
    (free
      ? `<circle cx="${f(x)}" cy="${f(y)}" r="${f(R * 2)}" fill="url(#${id}${c === warm ? "w" : "k"})"/>`
      : `<circle cx="${f(x)}" cy="${f(y)}" r="${f(R * 2.1)}" fill="${c}" opacity="${day ? 0.45 : 0.55}" filter="url(#${id}b)"${day ? ' style="mix-blend-mode:multiply"' : ""}/>`) +
    `<circle cx="${f(x)}" cy="${f(y)}" r="${f(R)}" fill="${c}"/><circle cx="${f(x)}" cy="${f(y)}" r="${f(R * 0.45)}" fill="#fffaf0"/>`;

  // offset a run of the spine to one side, for the inner line and the highlight
  const side = (u0: number, u1: number, k: number, n = 60) =>
    "M" +
    Array.from({ length: n }, (_, i) => {
      const u = u0 + ((u1 - u0) * i) / (n - 1),
        { p, t } = sp.at(u),
        w = halfWidth(u) * k;
      return [p[0] - t[1] * w, p[1] + t[0] * w].map(f).join(",");
    }).join("L");

  let s = "";
  // it hangs from the colony's stem, which passes out of frame on either side. A hanging thing settles with its mass
  // straight below where it hangs, so the drop meets the upper edge above the body's center of mass (weighted by the
  // glass's width along the spine); hung from the head's tip instead, the turn read as the stem pulling it askew.
  let mw = 0,
    mx = 0;
  for (let i = 0; i <= 100; i++) {
    const w = halfWidth(i / 100);
    mw += w;
    mx += sp.at(i / 100).p[0] * w;
  }
  const cx = mx / mw,
    pts = ring(sp),
    peak = pts.reduce((q, p) => (p[1] < q[1] ? p : q)),
    edge = pts
      .filter((p) => Math.abs(p[0] - cx) < 1.2)
      .reduce((q, p) => (p[1] < q[1] ? p : q));
  const hang: Pt = [cx, peak[1]],
    top = peak[1],
    reach = edge[1]; // where the drop meets the glass
  const sc = day ? "#c9772f" : CREATURE.night.body;
  if (!small && !free)
    s += `<path d="M${f(-80)},${f(top - 30 - 8)} Q${f(hang[0] - 22)},${f(top - 4)} ${f(hang[0])},${f(top - 3)} T${f(80)},${f(top - 34 + 8)}" fill="none" stroke="${sc}" stroke-opacity=".55" stroke-width="${sw(1.7)}" stroke-linecap="round"/><path d="M${f(hang[0])},${f(top - 3)} L${f(hang[0])},${f(reach + 1)}" stroke="${sc}" stroke-opacity=".55" stroke-width="${sw(1.4)}"/>`;
  if (stemFree) {
    // a short length of the stem, its ends fading, so the G still hangs from the colony beside the word
    const yT = top - 3,
      x0 = hang[0] - 26,
      x1 = hang[0] + 26;
    s += `<defs><linearGradient id="${id}s" gradientUnits="userSpaceOnUse" x1="${f(x0)}" y1="0" x2="${f(x1)}" y2="0"><stop offset="0" stop-color="${sc}" stop-opacity="0"/><stop offset=".35" stop-color="${sc}" stop-opacity=".6"/><stop offset=".65" stop-color="${sc}" stop-opacity=".6"/><stop offset="1" stop-color="${sc}" stop-opacity="0"/></linearGradient></defs><path d="M${f(x0)},${f(yT - 4.5)} Q${f(hang[0])},${f(yT + 1.5)} ${f(x1)},${f(yT - 6)}" fill="none" stroke="url(#${id}s)" stroke-width="${sw(1.7)}" stroke-linecap="round"/><path d="M${f(hang[0])},${f(yT - 1)} L${f(hang[0])},${f(reach + 1)}" stroke="${sc}" stroke-opacity=".55" stroke-width="${sw(1.4)}"/>`;
  }
  s += `<path d="${outline(sp)}" ${glass} stroke-linejoin="round"/>`;
  // the inner line, as the bell's: a line close inside the curved edge is how glass shows its thickness (without it the
  // G went flat, board 14)
  if (!small)
    s += `<path d="${side(0.05, 0.86, -0.5)}" fill="none" stroke="${line}" stroke-opacity=".3" stroke-width="${sw(0.8)}" stroke-linecap="round"/>`;
  // the highlight, on the outer shoulder where the light falls
  if (!small)
    s += `<path d="${side(0.13, 0.29, 0.6, 24)}" fill="none" stroke="${day ? "#1c5680" : "#fff"}" stroke-opacity="${day ? 0.35 : 0.7}" stroke-width="${sw(1.2)}" stroke-linecap="round"/>`;
  // two lights in one body: a person's, warm, in the belly, and an agent's, cool, low in the bowl toward the bar
  const h = sp.at(0.46).p,
    a = sp.at(0.68).p;
  s += light(h[0] + 0.6, h[1] + 1.2, 5, warm);
  s += light(a[0], a[1] + 0.6, 3.2, cool);

  const ground = free ? "none" : (o.ground ?? "tile");
  const sq = squircle();
  const clip =
    ground === "round"
      ? `<circle cx="50" cy="50" r="50"/>`
      : ground === "square" || ground === "none"
        ? `<rect width="100" height="100"/>`
        : `<path d="${sq}"/>`;
  const fill =
    ground === "none"
      ? ""
      : `<rect width="100" height="100" fill="${day ? CREATURE.day.ground : CREATURE.night.tile}"/>`;
  const glow =
    day || ground === "none"
      ? ""
      : `<rect width="100" height="100" fill="url(#${id}r)"/>`;
  const a11y =
    o.label !== undefined && o.label !== ""
      ? `role="img" aria-label="${o.label}"`
      : `aria-hidden="true"`;
  const inner = `<g transform="translate(50,${small ? 50 : 55}) scale(${small ? 1.22 : 1.08})">${s}</g>`;
  if (free) {
    const v = freeView(stemFree);
    const g = (k: string, c: string) =>
      `<radialGradient id="${id}${k}"><stop offset="0" stop-color="${c}" stop-opacity="${day ? 0.5 : 0.6}"/><stop offset=".45" stop-color="${c}" stop-opacity="${day ? 0.2 : 0.25}"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></radialGradient>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${v.map(f).join(" ")}" width="${f((size * v[2]) / v[3])}" height="${size}" overflow="visible" ${a11y}><defs>${g("w", warm)}${g("k", cool)}</defs>${inner}</svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${size}" height="${size}"${o.bleed === true ? ' overflow="visible"' : ""} ${a11y}><defs><clipPath id="${id}c">${clip}</clipPath><filter id="${id}b" x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="${small ? 2.2 : 3}"/></filter><radialGradient id="${id}r" cx="50%" cy="55%" r="60%"><stop offset="0" stop-color="${warm}" stop-opacity=".2"/><stop offset="1" stop-color="${warm}" stop-opacity="0"/></radialGradient></defs><g${o.bleed === true ? "" : ` clip-path="url(#${id}c)"`}>${fill}${glow}<g transform="translate(50,${small ? 50 : 55}) scale(${small ? 1.22 : 1.08})">${s}</g></g>${day && ground === "tile" ? `<path d="${sq}" fill="none" stroke="${CREATURE.day.tileEdge}" stroke-width="${f(100 / size)}"/>` : ""}</svg>`;
}

/** The G's body as one solid shape, in white on transparent: the notification badge, which the system tints. */
export function gSilhouette(size: number) {
  const [x0, y0, x1, y1] = freeBox(false);
  const pad = 6,
    w = x1 - x0 + 2 * pad,
    h = y1 - y0 + 2 * pad,
    side = Math.max(w, h);
  const cx = (x0 + x1) / 2,
    cy = (y0 + y1) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${f(cx - side / 2)} ${f(cy - side / 2)} ${f(side)} ${f(side)}" width="${size}" height="${size}"><g transform="translate(50,55) scale(1.08)"><path d="${outline(body(0.9))}" fill="#fff"/></g></svg>`;
}

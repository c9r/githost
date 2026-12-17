// The generator behind the critter avatars and the front page's colony. It began as brand's kit (by
// lr-room, projects/brand/longroom/room/kit/colony.ts on the program repository's project/brand),
// which is now the frozen record of those rounds: this copy is the master, and fixes land here
// (brand-lead, 2026-12-15). Changes to how a creature looks stay opt-in, so every avatar already
// drawn stays as it was. The kit's colony mark(), the mark before the G critter, is left out, so no
// one reaches for an old mark (githost's mark is in assets/brand).
//
// The colony, as a kit. Pure functions from a name (or seed) to an SVG string.
// No I/O, no randomness, no DOM: the same input gives the same bytes, on the server or in the browser.
//
// Two moods, each drawn for its own light (never one inverted from the other):
//   night: the deep version. Glass that glows, lights that bloom, on the deep tile.
//   day:   clear on white. The same creature under daylight: hairline glass, caustic shadows, saturated lights.
//
//   individual(name, kind, mode, size)       a person or an agent: one individual of the colony
//   repository(name, roster, mode, size)     a repository: a colony, grown by its roster
//   organization(name, repos, mode, size)    an organization: a school of colonies
//   hero(mode, t)                            the front-page scene, 1440 × 560, any time t in seconds
//
// Accessibility: every function takes `label`. With a label the SVG is role="img" with that name;
// without one it's decorative (aria-hidden), which is right wherever the name is already in text beside it.
// Ids inside each SVG are derived from its inputs, so many on one page never collide, and server and
// client render the same markup.

export type Mode = "night" | "day";
export type Kind = "person" | "agent";
export type Pt = [number, number];
/** `xs[i]`, for an index the geometry guarantees is in range (a miss is a bug: it throws). */
function nth<T>(xs: readonly T[], i: number): T {
  const x = xs[i];
  if (x === undefined)
    throw new RangeError(`colony: index ${i} of ${xs.length}`);
  return x;
}
/** `x || 1` for a number, said as what it tests: a zero (or NaN) divisor or length becomes 1. */
const or1 = (x: number): number => (x === 0 || Number.isNaN(x) ? 1 : x);
type Common = { label?: string | undefined; id?: string | undefined };

/** One loop of the living colony, in seconds: the light runs head to tail once. Bells beat once a second, in turn. */
export const LOOP = 4;
export const BEAT = 1;
/** Moments to show when nothing moves (prefers-reduced-motion, no JavaScript, print). */
export const STILL = { mark: 0.35, hero: 1.5 };

// ——— seeded randomness ———
export function rng(seed: number) {
  let s = seed >>> 0 === 0 ? 1 : seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
}
export function hash(s: string) {
  let h = 2166136261;
  for (const c of s) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
const f = (n: number) => n.toFixed(2);
const idFor = (...parts: unknown[]) =>
  "lr" + hash(JSON.stringify(parts)).toString(36);
const esc = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );
function svgOpen(
  viewBox: string,
  size: number | [number | string, number | string],
  o: Common,
  extra = "",
) {
  const [w, h] = typeof size === "number" ? [size, size] : size;
  const a11y =
    o.label !== undefined && o.label !== ""
      ? `role="img" aria-label="${esc(o.label)}"`
      : 'aria-hidden="true" focusable="false"';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${w}" height="${h}" ${a11y}${extra}>`;
}
const blur = (id: string, std: number) =>
  `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${std}"/></filter>`;

/** The app-icon shape: a superellipse (n = 4.6), centered in a 100 box. */
export function squircle(
  cx = 50,
  cy = 50,
  a = 50,
  b = 50,
  n = 4.6,
  steps = 160,
) {
  let d = "";
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * Math.PI * 2,
      c = Math.cos(t),
      s = Math.sin(t);
    d +=
      (i !== 0 ? "L" : "M") +
      f(cx + a * Math.sign(c) * Math.abs(c) ** (2 / n)) +
      "," +
      f(cy + b * Math.sign(s) * Math.abs(s) ** (2 / n));
  }
  return d + "Z";
}

// ——— the colors the creature is drawn in (the UI's own colors are in tokens.json) ———
export const CREATURE = {
  night: {
    deep: "#03050a",
    tile: "#071019",
    glass: "#cdeeff",
    person: "#ffc46b",
    agent: "#8fe3ff",
    body: "#ffd9a8",
    float: "#fff4dc",
  },
  day: {
    ground: "#ffffff",
    tileTop: "#f8fafb",
    tileBottom: "#e9f0f3",
    tileEdge: "rgba(20,60,80,.07)",
    rim: "#12465f",
    caustic: "#8fd0e8",
    body: "#d98a45",
    person: "#ff9a14",
    agent: "#14aee6",
  },
} as const;
const PERSON = CREATURE.night.person,
  AGENT = CREATURE.night.agent; // member tokens: warm means a person, cool an agent
const NIGHT_LIGHTS = ["#ffc46b", "#ffd98f", "#ffb04d", "#ffe7bd"];

// ——— the body ———
/** A smooth spine through control points (Catmull-Rom), sampled evenly by arc length. */
export function spine(ctrl: Pt[]) {
  const raw: Pt[] = [];
  for (let i = 0; i < ctrl.length - 1; i++) {
    const p0 = nth(ctrl, Math.max(0, i - 1)),
      p1 = nth(ctrl, i),
      p2 = nth(ctrl, i + 1),
      p3 = nth(ctrl, Math.min(ctrl.length - 1, i + 2));
    for (let t = 0; t < 1; t += 0.02) {
      const t2 = t * t,
        t3 = t2 * t;
      raw.push(
        [0, 1].map(
          (k) =>
            0.5 *
            (2 * nth(p1, k) +
              (-nth(p0, k) + nth(p2, k)) * t +
              (2 * nth(p0, k) - 5 * nth(p1, k) + 4 * nth(p2, k) - nth(p3, k)) *
                t2 +
              (-nth(p0, k) + 3 * nth(p1, k) - 3 * nth(p2, k) + nth(p3, k)) *
                t3),
        ) as Pt,
      );
    }
  }
  raw.push(nth(ctrl, ctrl.length - 1));
  const L = [0];
  for (let i = 1; i < raw.length; i++) {
    const [x, y] = nth(raw, i),
      [px, py] = nth(raw, i - 1);
    L.push(nth(L, i - 1) + Math.hypot(x - px, y - py));
  }
  const total = nth(L, L.length - 1);
  const at = (u: number): { p: Pt; t: Pt } => {
    const d = Math.max(0, Math.min(1, u)) * total;
    let j = 1;
    while (j < L.length - 1 && nth(L, j) < d) j++;
    const a = nth(raw, j - 1),
      b = nth(raw, j),
      s = (d - nth(L, j - 1)) / or1(nth(L, j) - nth(L, j - 1));
    const l = or1(Math.hypot(b[0] - a[0], b[1] - a[1]));
    return {
      p: [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s],
      t: [(b[0] - a[0]) / l, (b[1] - a[1]) / l],
    };
  };
  return {
    at,
    total,
    d: "M" + raw.map((p) => p.map(f).join(",")).join("L"),
    coarse:
      "M" +
      raw
        .filter((_, i) => i % 5 === 0 || i === raw.length - 1)
        .map((p) => p.map((n) => n.toFixed(1)).join(","))
        .join("L"),
  };
}

/** Swimming: a wave across the body that grows toward the tail, plus a drift. */
export function swim(ctrl: Pt[], t: number, amp: number, drift: Pt = [0, 0]) {
  const n = ctrl.length;
  return ctrl.map((p, i) => {
    const a = nth(ctrl, Math.max(0, i - 1)),
      b = nth(ctrl, Math.min(n - 1, i + 1));
    const dx = b[0] - a[0],
      dy = b[1] - a[1],
      l = or1(Math.hypot(dx, dy));
    const k =
      Math.pow(i / (n - 1), 1.1) *
      amp *
      Math.sin(2 * Math.PI * (t / LOOP) - i * 0.85);
    return [
      p[0] - (dy / l) * k + drift[0],
      p[1] + (dx / l) * k + drift[1],
    ] as Pt;
  });
}

export type Body = {
  seed: number;
  ctrl: Pt[];
  bells: number;
  groups: number;
  scale: number;
  members?: string[] | undefined;
  t?: number | undefined;
  headEnd?: number | undefined;
  tail?: number | undefined;
  stemW?: number | undefined;
  tentacles?: number | undefined;
  tentLen?: number | undefined;
  bracts?: boolean | undefined;
  soft?: boolean | undefined;
  bellScale?: number | undefined;
  taper?: boolean | undefined;
  lightGlow?: number | undefined;
  spread?: number | undefined;
  wash?: boolean | undefined;
  glowBlend?: "multiply" | "normal" | undefined;
  /** Write paths at icon resolution (for under 40px): the same geometry, a fraction of the bytes. */
  coarse?: boolean | undefined;
  /**
   * Draw the glow without a filter, as soft halos (radial gradients) about as wide as the blur of this
   * standard deviation would spread it. A blur filter is repainted whole on every frame that changes,
   * which no browser does at a display's rate over a wide scene; halos cost what plain shapes cost.
   */
  halo?: number | undefined;
  /**
   * Each individual hangs from the shared thread on a tether of its own, its light at the tether's
   * end, instead of sitting on the thread with its tentacles trailing below. The tether starts at a
   * knot on the thread and swings slowly with it, so at every moment it reads as attached. The front
   * page's picture: every agent hanging from one shared thread (the owner, 2026-12-15).
   */
  hang?: boolean | undefined;
};

/**
 * The falloff of a blurred light, as a radial gradient's stops: from the light's core out to where a
 * blur of about the halo's softness would fade it to nothing.
 */
/**
 * The glow group's opacity, which halos carry each on their own: an opacity on the group would make
 * a browser draw the whole glow apart and blend it back on every frame, which doubled the cost of
 * painting a moving colony in Chrome (measured on the front page, 2026-12-14).
 */
const HALO_GROUP = 0.9;

const HALO_STOPS: [number, number][] = [
  [0, 1],
  [0.22, 0.93],
  [0.42, 0.72],
  [0.6, 0.38],
  [0.76, 0.14],
  [0.9, 0.03],
  [1, 0],
];

/** One colony as SVG content (no <svg> wrapper). `id` prefixes its defs; the caller adds blur(`${id}b`). */
export function colony(o: Body, mode: Mode, id: string) {
  const day = mode === "day";
  const r = rng(o.seed),
    S = o.scale,
    T = o.t ?? 0;
  // By day the colony is glass in sunlight: crisp edges, small saturated lights, little halo, and a
  // stem a step darker than the page, so nothing hazes the cream (design-head, 2026-12-13).
  const stem = day ? "#a65a1e" : CREATURE.night.body,
    glowC = day ? "#2aa7e0" : "#58c8ff",
    tentC = day ? "rgba(150,80,25,.5)" : "rgba(255,214,160,0.42)";
  const sat = (c: string) =>
    !day ? c : /^#ff/i.test(c) ? CREATURE.day.person : CREATURE.day.agent;
  const glass = `url(#${id}g)`;
  const sp0 = spine(o.ctrl),
    sp = o.coarse === true ? { ...sp0, d: sp0.coarse } : sp0;
  const g = o.coarse === true ? (n: number) => n.toFixed(1) : f;
  const headEnd = o.headEnd ?? 0.2;
  let back = "",
    bells = "",
    stemParts = "",
    lights = "",
    glowParts = "";
  // The glow: blurred by a filter, or (o.halo) drawn as halos that fall off as that blur would. A
  // blurred disk of radius r is about as bright at its center as 1 - e^(-r²/2σ²) and fades out by
  // r + 2σ, though a small one's visible spread is less (so the halo's reach shrinks with the light,
  // or a colony's small tail lights read as blobs); a blurred line of width w peaks at about w / 2.5σ.
  const sd = o.halo;
  const haloIds = new Map<string, string>();
  const haloOf = (c: string) => {
    let h = haloIds.get(c);
    if (h === undefined) haloIds.set(c, (h = `${id}h${haloIds.size}`));
    return `url(#${h})`;
  };
  /** A glowing disk: a circle under the filter, or its halo. */
  const disk = (cx: number, cy: number, rad: number, c: string, op = 1) =>
    sd === undefined
      ? `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(rad)}" fill="${c}"${op === 1 ? "" : ` opacity="${f(op)}"`}/>`
      : `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(rad + 2 * sd * Math.min(1, rad / (3 * sd)))}" fill="${haloOf(c)}" opacity="${f(HALO_GROUP * op * (1 - Math.exp(-(rad * rad) / (2 * sd * sd))))}"/>`;
  /** A glowing patch rx by ry in its own frame (a lip's line, a cup's shadow), as a halo. */
  const patch = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    c: string,
    op: number,
  ) =>
    `<ellipse cx="${f(cx)}" cy="${f(cy)}" rx="${f(rx + 2 * (sd ?? 0))}" ry="${f(ry + 2 * (sd ?? 0))}" fill="${haloOf(c)}" opacity="${f(HALO_GROUP * op)}"/>`;
  if (o.taper === true) {
    const N = o.coarse === true ? 40 : 120,
      L: Pt[] = [],
      R: Pt[] = [];
    for (let i = 0; i <= N; i++) {
      const u = i / N,
        a = sp.at(u);
      const wv = S * (o.stemW ?? 0.5) * (0.95 - 0.8 * Math.pow(u, 0.8));
      L.push([a.p[0] - a.t[1] * wv, a.p[1] + a.t[0] * wv]);
      R.push([a.p[0] + a.t[1] * wv, a.p[1] - a.t[0] * wv]);
    }
    stemParts += `<path d="M${L.map((p) => p.map(g).join(",")).join("L")}L${R.reverse()
      .map((p) => p.map(g).join(","))
      .join(
        "L",
      )}Z" fill="${day ? "#b8692b" : stem}" opacity="${day ? 0.9 : 0.9}"/>`;
    stemParts += `<path d="${sp.d}" fill="none" stroke="${day ? "#fff3df" : "#fff8ec"}" stroke-width="${f(S * 0.12)}" opacity="${day ? 0.7 : 0.55}"/>`;
  } else
    stemParts += `<path d="${sp.d}" fill="none" stroke="${stem}" stroke-width="${f(S * (o.stemW ?? 0.5))}" stroke-linecap="round" opacity=".75"/>`;
  // the float, at the very head: by night a pale lamp, by day a white-hot sun in an amber bloom
  const h0 = sp.at(0),
    fr = (Math.atan2(h0.t[1], h0.t[0]) * 180) / Math.PI - 90;
  lights += `<ellipse cx="${f(h0.p[0])}" cy="${f(h0.p[1])}" rx="${f(S * 2.2)}" ry="${f(S * 3.2)}" transform="rotate(${f(fr)} ${f(h0.p[0])} ${f(h0.p[1])})" fill="${day ? "#fffaf0" : CREATURE.night.float}"${day ? ` stroke="rgba(230,140,30,.55)" stroke-width="${f(S * 0.14)}"` : ""}/>${day ? `<ellipse cx="${f(h0.p[0] - S * 0.5)}" cy="${f(h0.p[1] - S * 0.8)}" rx="${f(S * 0.8)}" ry="${f(S * 1.1)}" fill="#fffdf6"/>` : ""}`;
  glowParts += disk(
    h0.p[0],
    h0.p[1],
    S * (day ? 4 : 7),
    day ? "#ff9f1a" : CREATURE.night.float,
    day ? 0.55 : 1,
  );
  if (day && o.wash === true)
    glowParts += `<path d="${sp.d}" fill="none" stroke="#cfeaf2" stroke-width="${f(S * 16)}" stroke-linecap="round" opacity=".55"/>`;
  // the swimming bells: glass cups in two files along the head, each contracting in turn
  for (let i = 0; i < o.bells; i++) {
    const u = 0.02 + (i / Math.max(1, o.bells - 1)) * (headEnd - 0.035);
    const { p, t } = sp.at(u);
    const side = i % 2 !== 0 ? 1 : -1,
      nx = -t[1],
      ny = t[0];
    const k = Math.sin(Math.PI * (0.3 + (0.7 * (i + 0.5)) / o.bells));
    const bs = o.bellScale ?? 1,
      w = bs * S * (10 + 3.5 * k) * (0.94 + r() * 0.12),
      h = bs * S * (8.5 + 3 * k);
    const spr = o.spread ?? 0.3,
      cx = p[0] + nx * side * w * spr,
      cy = p[1] + ny * side * w * spr;
    const ang =
      (Math.atan2(t[1], t[0]) * 180) / Math.PI -
      90 +
      side * (8 + r() * 6) * 2.2;
    const cup =
      o.soft === true
        ? `M0,${f(-h * 0.55)} C${f(w * 0.42)},${f(-h * 0.55)} ${f(w * 0.56)},${f(-h * 0.05)} ${f(w * 0.44)},${f(h * 0.5)} Q0,${f(h * 0.36)} ${f(-w * 0.44)},${f(h * 0.5)} C${f(-w * 0.56)},${f(-h * 0.05)} ${f(-w * 0.42)},${f(-h * 0.55)} 0,${f(-h * 0.55)}Z`
        : `M${f(-w * 0.36)},${f(-h * 0.5)} Q0,${f(-h * 0.62)} ${f(w * 0.36)},${f(-h * 0.5)} Q${f(w * 0.52)},${f(-h * 0.4)} ${f(w * 0.5)},${f(h * 0.1)} L${f(w * 0.46)},${f(h * 0.5)} L${f(-w * 0.46)},${f(h * 0.5)} L${f(-w * 0.5)},${f(h * 0.1)} Q${f(-w * 0.52)},${f(-h * 0.4)} ${f(-w * 0.36)},${f(-h * 0.5)}Z`;
    const lip =
      o.soft === true
        ? `M${f(-w * 0.44)},${f(h * 0.5)} Q0,${f(h * 0.36)} ${f(w * 0.44)},${f(h * 0.5)}`
        : `M${f(-w * 0.46)},${f(h * 0.5)} L${f(w * 0.46)},${f(h * 0.5)}`;
    const pulse = Math.pow(
      Math.max(0, Math.sin(2 * Math.PI * (T / BEAT) - i * 0.9)),
      3,
    );
    const gtr = `translate(${f(cx)},${f(cy)}) rotate(${f(ang)}) scale(${f(1 - 0.1 * pulse)},${f(1 + 0.05 * pulse)})`;
    const ridge = (k2: number) =>
      `M${f(-w * 0.44 * k2)},${f(h * 0.48)} C${f(-w * 0.5 * k2)},${f(-h * 0.05)} ${f(-w * 0.36 * k2)},${f(-h * 0.5 * k2)} 0,${f(-h * 0.52 * k2)} C${f(w * 0.36 * k2)},${f(-h * 0.5 * k2)} ${f(w * 0.5 * k2)},${f(-h * 0.05)} ${f(w * 0.44 * k2)},${f(h * 0.48)}`;
    const shine = `M${f(-w * 0.3)},${f(-h * 0.32)} Q${f(-w * 0.12)},${f(-h * 0.5)} ${f(w * 0.08)},${f(-h * 0.48)}`;
    if (day) {
      bells += `<g transform="${gtr}"><path d="${cup}" fill="${glass}"/><path d="${ridge(0.72)}" fill="none" stroke="rgba(20,90,125,.16)" stroke-width="${f(S * 0.1)}"/><path d="${ridge(0.42)}" fill="none" stroke="rgba(20,90,125,.12)" stroke-width="${f(S * 0.09)}"/><path d="${cup}" fill="none" stroke="rgba(25,100,140,.5)" stroke-width="${f(S * 0.11)}"/><path d="${shine}" fill="none" stroke="#fff" stroke-width="${f(S * 0.42)}" stroke-linecap="round"/><path d="M${f(-w * 0.27)},${f(-h * 0.25)} Q${f(-w * 0.1)},${f(-h * 0.41)} ${f(w * 0.06)},${f(-h * 0.4)}" fill="none" stroke="rgba(18,70,100,.22)" stroke-width="${f(S * 0.08)}" stroke-linecap="round"/><path d="${lip}" fill="none" stroke="rgba(30,150,200,${f(0.55 + 0.35 * pulse)})" stroke-width="${f(S * 0.24)}" stroke-linecap="round"/></g>`;
      // daylight through glass: a caustic shadow on the page, below and behind
      glowParts +=
        sd === undefined
          ? `<g transform="translate(${f(S * 2.5)},${f(S * 4)}) ${gtr}"><path d="${cup}" fill="${CREATURE.day.caustic}" opacity=".3"/><path d="${lip}" fill="none" stroke="#5cc0e6" stroke-width="${f(S * 0.8)}" opacity=".35"/></g>`
          : `<g transform="translate(${f(S * 2.5)},${f(S * 4)}) ${gtr}">${patch(0, 0, w * 0.4, h * 0.4, CREATURE.day.caustic, 0.24)}${patch(0, h * 0.48, w * 0.42, S * 0.4, "#5cc0e6", 0.35 * Math.min(1, (S * 0.8) / (2.5 * sd)))}</g>`;
    } else {
      bells += `<g transform="${gtr}" style="mix-blend-mode:screen"><path d="${cup}" fill="${glass}"/><path d="${cup}" fill="none" stroke="rgba(215,243,255,.55)" stroke-width="${f(S * 0.2)}"/><path d="${ridge(0.72)}" fill="none" stroke="rgba(190,235,255,.28)" stroke-width="${f(S * 0.16)}"/><path d="${ridge(0.42)}" fill="none" stroke="rgba(190,235,255,.18)" stroke-width="${f(S * 0.14)}"/><path d="${shine}" fill="none" stroke="rgba(255,255,255,.85)" stroke-width="${f(S * 0.32)}" stroke-linecap="round"/><path d="${lip}" fill="none" stroke="rgba(225,248,255,${f(0.75 + 0.25 * pulse)})" stroke-width="${f(S * 0.42)}" stroke-linecap="round"/></g>`;
    }
    const lipOp = day ? 0.06 + 0.2 * pulse : 0.35 + 0.4 * pulse;
    glowParts +=
      sd === undefined
        ? `<g transform="${gtr}"><path d="${lip}" fill="none" stroke="${glowC}" stroke-width="${f(S * 2.2)}" opacity="${f(lipOp)}"/></g>`
        : `<g transform="${gtr}">${patch(0, h * 0.46, w * 0.42, S * 1.1, glowC, lipOp * Math.min(1, (S * 2.2) / (2.5 * sd)))}</g>`;
  }
  // the long body: repeated groups, each an individual with its light
  const tail = o.tail ?? 1;
  const lightsOf = o.members ?? NIGHT_LIGHTS;
  // hanging draws from a stream of its own, so the creature it isn't asked for is unchanged
  const rh = rng(o.seed * 31 + 7);
  const tether = day ? "#a65a1e" : "rgba(255,222,180,.62)";
  for (let i = 0; i < o.groups; i++) {
    const q = i / Math.max(1, o.groups - 1);
    const u = headEnd + 0.03 + (tail - headEnd - 0.05) * Math.pow(q, 0.9);
    const { p, t } = sp.at(u);
    const size = S * (1 - 0.55 * q),
      side = i % 2 !== 0 ? 1 : -1;
    if (o.hang === true) {
      // the tether: from a knot on the thread, down and swinging slowly, every second one longer so
      // neighbors' lights never meet; the individual hangs at its end, turned as the tether turns
      const len = S * (7 + 5 * rh() + (i % 2 !== 0 ? 6 : 0)) * (1 - 0.4 * q),
        swing =
          0.16 * Math.sin(2 * Math.PI * (T / LOOP) - i * 0.55 + rh()) +
          (rh() - 0.5) * 0.16;
      const ex = p[0] + Math.sin(swing) * len,
        ey = p[1] + Math.cos(swing) * len,
        mx = p[0] + Math.sin(swing * 0.35) * len * 0.5,
        my = p[1] + len * 0.5;
      const down = (-Math.atan2(ex - mx, ey - my) * 180) / Math.PI;
      back += `<path d="M${f(p[0])},${f(p[1])} Q${f(mx)},${f(my)} ${f(ex)},${f(ey)}" fill="none" stroke="${tether}" stroke-width="${f(S * (day ? 0.2 : 0.24))}" stroke-linecap="round"${day ? ' opacity=".8"' : ""}/>`;
      const knot = `<circle cx="${f(p[0])}" cy="${f(p[1])}" r="${f(S * (day ? 0.5 : 0.55) * (1 - 0.35 * q))}" fill="${day ? "#8a4a16" : "#fff1dc"}"/>`;
      const lc = nth(lightsOf, i % lightsOf.length);
      const ph = ((T / LOOP) % 1) * 1.6 - 0.3,
        wave = Math.exp(-Math.pow((q - ph) / 0.07, 2));
      const lum = o.t === undefined ? 1 : 0.55 + 0.9 * wave;
      const pl = S * (5.5 + 2.5 * rh()) * (1 - 0.45 * q),
        pw = pl * 0.36;
      const flask = `M0,0 C${f(pw * 0.5)},${f(pl * 0.2)} ${f(pw * 0.7)},${f(pl * 0.7)} 0,${f(pl)} C${f(-pw * 0.7)},${f(pl * 0.7)} ${f(-pw * 0.5)},${f(pl * 0.2)} 0,0Z`;
      lights +=
        knot +
        (day
          ? `<g transform="translate(${f(ex)},${f(ey)}) rotate(${f(down)})"><path d="${flask}" fill="rgba(150,205,230,.12)" stroke="rgba(18,70,100,.38)" stroke-width="${f(S * 0.09)}"/><circle cx="0" cy="${f(pl * 0.74)}" r="${f(pw * 0.78)}" fill="${sat(lc)}"/><circle cx="0" cy="${f(pl * 0.74)}" r="${f(pw * 0.24)}" fill="#fffdf7"/></g>`
          : `<g transform="translate(${f(ex)},${f(ey)}) rotate(${f(down)})"><path d="${flask}" fill="rgba(170,225,255,.08)" stroke="rgba(205,240,255,.4)" stroke-width="${f(S * 0.16)}"/><circle cx="0" cy="${f(pl * 0.74)}" r="${f(pw * 0.62)}" fill="${lc}" opacity=".55"/><circle cx="0" cy="${f(pl * 0.74)}" r="${f(pw * 0.26)}" fill="#fffdf7"/></g>`);
      const gx = ex - Math.sin((down * Math.PI) / 180) * pl * 0.74,
        gy = ey + Math.cos((down * Math.PI) / 180) * pl * 0.74;
      if (day)
        lights += `<circle cx="${f(gx)}" cy="${f(gy)}" r="${f(pw * 1.2 * (0.85 + 0.3 * lum))}" fill="${sat(lc)}" opacity="${f(Math.min(1, 0.16 * lum))}"/>`;
      else
        glowParts += disk(
          gx,
          gy,
          pw * (o.lightGlow ?? 2.6) * (0.8 + 0.45 * lum),
          sat(lc),
          Math.min(1, 0.9 * lum),
        );
      continue;
    }
    const ba =
      (Math.atan2(t[1], t[0]) * 180) / Math.PI - 90 + side * (40 + r() * 25);
    if (o.bracts !== false)
      back += `<path d="M0,0 C${f(7 * size * 0.7)},${f(-10 * size * 0.1)} ${f(7 * size * 0.6)},${f(10 * size * 0.8)} 0,${f(10 * size)} C${f(-7 * size * 0.2)},${f(10 * size * 0.6)} ${f(-7 * size * 0.1)},${f(10 * size * 0.2)} 0,0Z" transform="translate(${f(p[0])},${f(p[1])}) rotate(${f(ba)})" fill="${glass}" stroke="rgba(210,242,255,.45)" stroke-width="${f(S * 0.16)}" opacity=".9"/>`;
    const nt = o.tentacles ?? 1 + (r() > 0.4 ? 1 : 0);
    for (let k = 0; k < nt; k++) {
      const len = (30 + r() * 70) * (o.tentLen ?? 1) * size * (1 - 0.3 * q),
        sway =
          (r() - 0.5) * 0.35 +
          0.07 * Math.sin(2 * Math.PI * (T / LOOP) + i * 0.7 + k);
      const ex = p[0] + (sway - 0.12) * len,
        ey = p[1] + len,
        mx = p[0] + sway * len * 0.2 - t[0] * len * 0.15,
        my = p[1] + len * 0.5;
      back += `<path d="M${f(p[0])},${f(p[1])} Q${f(mx)},${f(my)} ${f(ex)},${f(ey)}" fill="none" stroke="${tentC}" stroke-width="${f(S * 0.22)}" stroke-linecap="round"/>`;
      for (let b = 1; b <= 5; b++) {
        const s2 = b / 5.6;
        const bx =
            (1 - s2) * (1 - s2) * p[0] + 2 * (1 - s2) * s2 * mx + s2 * s2 * ex,
          by =
            (1 - s2) * (1 - s2) * p[1] + 2 * (1 - s2) * s2 * my + s2 * s2 * ey;
        back += `<circle cx="${f(bx)}" cy="${f(by)}" r="${f(S * 0.32 * (1 - s2 * 0.5))}" fill="${sat(nth(NIGHT_LIGHTS, (i + b) % 4))}" opacity="${f(0.85 - s2 * 0.5)}"/>`;
      }
    }
    const lc = nth(lightsOf, i % lightsOf.length);
    // a wave of light runs head to tail: one individual tells the next
    const ph = ((T / LOOP) % 1) * 1.6 - 0.3,
      wave = Math.exp(-Math.pow((q - ph) / 0.07, 2));
    const lum = o.t === undefined ? 1 : 0.55 + 0.9 * wave;
    const pl = S * (5.5 + 2.5 * r()) * (1 - 0.45 * q),
      pw = pl * 0.36;
    r(); // (a reserved draw: keeps every seed's creature as it was first drawn)
    const down = side * 18 + (r() - 0.5) * 20;
    const flask = `M0,0 C${f(pw * 0.5)},${f(pl * 0.2)} ${f(pw * 0.7)},${f(pl * 0.7)} 0,${f(pl)} C${f(-pw * 0.7)},${f(pl * 0.7)} ${f(-pw * 0.5)},${f(pl * 0.2)} 0,0Z`;
    lights += day
      ? `<g transform="translate(${f(p[0])},${f(p[1])}) rotate(${f(down)})"><path d="${flask}" fill="rgba(150,205,230,.12)" stroke="rgba(18,70,100,.38)" stroke-width="${f(S * 0.09)}"/><circle cx="0" cy="${f(pl * 0.74)}" r="${f(pw * 0.78)}" fill="${sat(lc)}"/><circle cx="0" cy="${f(pl * 0.74)}" r="${f(pw * 0.24)}" fill="#fffdf7"/></g>`
      : `<g transform="translate(${f(p[0])},${f(p[1])}) rotate(${f(down)})"><path d="${flask}" fill="rgba(170,225,255,.08)" stroke="rgba(205,240,255,.4)" stroke-width="${f(S * 0.16)}"/><circle cx="0" cy="${f(pl * 0.74)}" r="${f(pw * 0.62)}" fill="${lc}" opacity=".55"/><circle cx="0" cy="${f(pl * 0.74)}" r="${f(pw * 0.26)}" fill="#fffdf7"/></g>`;
    const gx = p[0] - Math.sin((down * Math.PI) / 180) * pl * 0.78,
      gy = p[1] + Math.cos((down * Math.PI) / 180) * pl * 0.78;
    if (day)
      lights += `<circle cx="${f(gx)}" cy="${f(gy)}" r="${f(pw * 1.2 * (0.85 + 0.3 * lum))}" fill="${sat(lc)}" opacity="${f(Math.min(1, 0.16 * lum))}"/>`;
    else
      glowParts += disk(
        gx,
        gy,
        pw * (o.lightGlow ?? 2.6) * (0.8 + 0.45 * lum),
        sat(lc),
        Math.min(1, 0.9 * lum),
      );
  }
  // by night the stem glows along its length: under the filter a stroke; as a halo, ten nested bands
  // out to 4σ, each weighted so that together they fall off as the blur's bell curve does, and the
  // outermost edge is too faint to show as a step
  const stemPeak = 0.22 * Math.min(1, (S * 1.6) / (2.5 * (sd ?? 1)));
  const bell = (d: number) => Math.exp(-(d * d) / (2 * (sd ?? 1) * (sd ?? 1)));
  const stemGlow = day
    ? ""
    : sd === undefined
      ? `<path d="${sp.d}" fill="none" stroke="${stem}" stroke-width="${f(S * 1.6)}" opacity=".22"/>`
      : Array.from({ length: 10 }, (_, k) => {
          const reach = (k + 1) * 0.4 * sd;
          const weight = bell(k * 0.4 * sd) - bell(reach);
          return `<path d="${sp.d}" fill="none" stroke="${stem}" stroke-width="${f(S * 1.6 + 2 * reach)}" stroke-linecap="round" opacity="${(HALO_GROUP * stemPeak * weight).toFixed(4)}"/>`;
        }).join("");
  const glow = `<g${sd === undefined ? ` filter="url(#${id}b)" opacity=".9"` : ""}${day ? ` style="mix-blend-mode:${o.glowBlend ?? "multiply"}"` : ""}>${glowParts}${stemGlow}</g>`;
  const halos = [...haloIds]
    .map(
      ([c, h]) =>
        `<radialGradient id="${h}">${HALO_STOPS.map(([at, a]) => `<stop offset="${at}" stop-color="${c}" stop-opacity="${a}"/>`).join("")}</radialGradient>`,
    )
    .join("");
  const grad = day
    ? `<stop offset="0" stop-color="#ffffff" stop-opacity=".55"/><stop offset=".7" stop-color="#cfe9f3" stop-opacity=".3"/><stop offset="1" stop-color="#9fd0e4" stop-opacity=".45"/>`
    : `<stop offset="0" stop-color="#9adfff" stop-opacity=".03"/><stop offset=".7" stop-color="#9adfff" stop-opacity=".1"/><stop offset="1" stop-color="#c8efff" stop-opacity=".32"/>`;
  return `<defs><radialGradient id="${id}g" cx=".5" cy=".42" r=".62">${grad}</radialGradient>${halos}</defs>${glow}${back}${stemParts}${bells}${lights}`;
}

// ——— individuals: people and agents ———
const WARM = ["#ffc46b", "#ffb35c", "#ffd27a", "#ffa772", "#ffcf9a"];
const COOL = ["#8fe3ff", "#7fcfff", "#9cf0e4", "#a8c6ff", "#b6f0ff"];
const WARM_DAY = ["#ff9a14", "#ff8a1f", "#f5a300", "#ff7a2e", "#f29a3a"];
const COOL_DAY = ["#14aee6", "#1d9ff0", "#12b8b0", "#4f7bf0", "#1fc0e0"];
/** The kinds of individual a colony is made of. Each identity is one, chosen by its name. */
export const MORPHS = ["flask", "palpon", "bell", "berries", "coil"] as const;
export type GroundOpts = Common & {
  /** The round's fill. Default: the deep tile by night, the page's white by day. 'none' for transparent. */
  ground?: string | undefined;
};
/** A person or an agent: one individual of the colony, alone in its round. Warm light for people, cool for agents. */
/** The finest line a night creature draws on a tile of 40px or under, in CSS pixels. */
const NIGHT_LINE_PX = 1.25;

export function individual(
  name: string,
  kind: Kind,
  mode: Mode,
  size: number,
  o: GroundOpts & {
    morph?: (typeof MORPHS)[number] | undefined;
    /** A faint ground tinted by kind, as faint by day as by night (about 4%), filling the shape: no outline. */ tint?:
      | boolean
      | undefined;
    /** Default: round for a person, slab for an agent. */ shape?:
      | "round"
      | "slab";
    /** Night only. false skips the radial glow that fills the round, for a UI's own dark ground (githost's night ground), where it reads as a tinted box. Default true. */ glow?:
      | boolean
      | undefined;
    /**
     * How it's attached, where a page draws the colony's body itself (the front page). "stalk": upright,
     * on a short stalk whose top is at (50, 4) in the tile, so a page that puts that point on its stem
     * has it hanging there, whatever its form. "none": upright and free, centered as usual, with no
     * stretch of body at all (a member apart from the colony, or one shown on its own). Default: the
     * avatar's own stretch of colony body, tilted, as everywhere else in the app.
     */ attach?: "stalk" | "none" | undefined;
  } = {},
) {
  const day = mode === "day";
  const r = rng(hash(name + "/" + kind));
  const id =
    o.id ??
    (o.glow === false
      ? idFor(
          "individual",
          name,
          kind,
          mode,
          size,
          o.ground,
          o.morph,
          o.tint,
          "noglow",
        )
      : o.attach !== undefined
        ? idFor(
            "individual",
            name,
            kind,
            mode,
            size,
            o.ground,
            o.morph,
            o.tint,
            o.attach,
          )
        : idFor(
            "individual",
            name,
            kind,
            mode,
            size,
            o.ground,
            o.morph,
            o.tint,
          ));
  const glow = !day && o.glow !== false;
  // a second stream for the traits that tell neighbors apart (form, light count and place); it never disturbs the first
  const v = rng(hash(name + "/" + kind + "/traits"));
  const small = size < 28;
  // By night, on a tile of 40px or under, no line is finer than NIGHT_LINE_PX: pale glass on a dark
  // ground fades to nothing thinner than that (a fine-line creature read as a dim smudge at 32px). In
  // drawing units, through the creature's scale; by day, and on larger tiles, every line is as drawn.
  const floor =
    !day && size <= 40
      ? (NIGHT_LINE_PX * 100) / size / (small ? 1.22 : 1.08)
      : 0;
  /** A line's width: as drawn (`as`, its text today), or the night floor where that is wider. */
  const sw = (w: number, as = String(w)): string => (floor > w ? f(floor) : as);
  const pick = Math.floor(r() * 5);
  const lc = (
    day
      ? kind === "person"
        ? WARM_DAY
        : COOL_DAY
      : kind === "person"
        ? WARM
        : COOL
  )[pick];
  let morph = o.morph ?? MORPHS[Math.floor(r() * MORPHS.length)];
  // the tube is the least distinct form when small: half of those that land on it take a rounder one
  const reroll = v(),
    alt = (["flask", "bell", "berries"] as const)[Math.floor(v() * 3)];
  const agentTraits = kind === "agent"; // people were never alike enough to need it; their faces stay as first drawn
  if (
    agentTraits &&
    o.morph === undefined &&
    morph === "palpon" &&
    reroll < 0.5
  )
    morph = alt;
  const lights = agentTraits ? 1 + Math.floor(v() * 3) : 0,
    place = agentTraits ? v() : -1,
    girth = agentTraits ? nth([1, 1.6, 2.2], Math.floor(v() * 3)) : 1;
  const tilt = (r() - 0.5) * 50;
  const line = day ? "#1c5680" : CREATURE.night.glass;
  const glass = day
    ? `fill="rgba(40,110,160,${small ? ".12" : ".07"})" stroke="#1c5680" stroke-opacity="${small ? ".95" : ".7"}" stroke-width="${small ? 2.6 : 1.3}"`
    : `fill="rgba(170,225,255,.10)" stroke="#cdeeff" stroke-opacity="${floor > 0 ? ".8" : ".62"}" stroke-width="${sw(small ? 2.6 : 1.3)}"`;
  const light = (x: number, y: number, R0: number) => {
    const R = R0 * (small ? 1.3 : 1);
    return `<circle cx="${f(x)}" cy="${f(y)}" r="${f(R * 2.1)}" fill="${lc}" opacity="${day ? 0.45 : 0.55}" filter="url(#${id}b)"${day ? ' style="mix-blend-mode:multiply"' : ""}/><circle cx="${f(x)}" cy="${f(y)}" r="${f(R)}" fill="${lc}"/><circle cx="${f(x)}" cy="${f(y)}" r="${f(R * 0.45)}" fill="#fffaf0"/>`;
  };
  const sa = r() * Math.PI * 2;
  let body = "",
    cy = 0;
  const k = small ? 1.25 : 1;
  if (morph === "flask") {
    const pw = (13 + r() * 7) * k,
      pl = 50 + r() * 10,
      nk = 0.15 + r() * 0.25;
    body =
      `<path d="M0,${f(-pl / 2)} C${f(pw * 0.45)},${f(-pl / 2 + pl * nk)} ${f(pw * 1.05)},${f(pl * 0.12)} 0,${f(pl / 2)} C${f(-pw * 1.05)},${f(pl * 0.12)} ${f(-pw * 0.45)},${f(-pl / 2 + pl * nk)} 0,${f(-pl / 2)}Z" ${glass}/>` +
      (lights === 3
        ? light(0, -pl * 0.02, pw * 0.3) + light(0, pl * 0.26, pw * 0.36)
        : light(0, place < 0.7 ? pl * 0.18 : -pl * 0.05, pw * 0.42));
    cy = -pl / 2;
  } else if (morph === "palpon") {
    const pl = 64 + r() * 10,
      pw = (6 + r() * 3) * k * girth,
      bend = (r() - 0.5) * 30;
    body = `<path d="M${f(-pw)},${f(-pl / 2)} Q${f(-pw + bend)},0 ${f(-pw * 0.4)},${f(pl / 2)} Q0,${f(pl / 2 + pw)} ${f(pw * 0.4)},${f(pl / 2)} Q${f(pw + bend)},0 ${f(pw)},${f(-pl / 2)}Z" ${glass}/>`;
    const n = lights !== 0 ? lights : small ? 2 : 3;
    for (let i = 0; i < n; i++) {
      const q =
        place < 0
          ? (i + 0.7) / (n + 0.2)
          : n === 1
            ? place < 0.5
              ? 0.25
              : 0.85
            : place < 0.4
              ? 0.15 + i * 0.22
              : place < 0.7
                ? (i + 0.7) / (n + 0.2)
                : 0.9 - i * 0.22;
      body += light(
        bend * 0.5 * Math.sin(q * Math.PI),
        -pl / 2 + q * pl * 0.92,
        (3.2 - i * 0.5) * k,
      );
    }
    cy = -pl / 2;
  } else if (morph === "bell") {
    const w = (26 + r() * 8) * k,
      h = 34 + r() * 8;
    body =
      `<path d="M${f(-w)},${f(h / 2)} C${f(-w)},${f(-h * 0.9)} ${f(w)},${f(-h * 0.9)} ${f(w)},${f(h / 2)} Q0,${f(h / 2 - 16)} ${f(-w)},${f(h / 2)}Z" ${glass}/>` +
      (small
        ? ""
        : `<path d="M${f(-w * 0.6)},${f(h / 2 - 3)} C${f(-w * 0.6)},${f(-h * 0.45)} ${f(w * 0.6)},${f(-h * 0.45)} ${f(w * 0.6)},${f(h / 2 - 3)}" fill="none" stroke="${line}" stroke-opacity=".3" stroke-width="${sw(0.8, ".8")}"/><path d="M${f(-w * 0.55)},${f(-h * 0.3)} Q${f(-w * 0.2)},${f(-h * 0.55)} ${f(w * 0.2)},${f(-h * 0.52)}" fill="none" stroke="${day ? "#1c5680" : "#fff"}" stroke-opacity="${day ? 0.35 : 0.7}" stroke-width="${sw(1.2)}" stroke-linecap="round"/>`) +
      (lights === 3
        ? light(-w * 0.32, h * 0.1, 3.6 * k) + light(w * 0.32, h * 0.1, 3.6 * k)
        : light(0, place < 0.5 ? -h * 0.05 : h * 0.22, 5.5 * k));
    cy = -h * 0.42;
  } else if (morph === "berries") {
    let n = small ? 3 : 4 + Math.floor(r() * 3);
    // an agent's berries: how many, and which of them are lit, follow its light traits, so two agents of this form differ
    if (lights !== 0) n = small ? 2 + lights : n;
    const cls = place < 0.4 ? 0 : place < 0.7 ? 1 : 2;
    const lit = (i: number) =>
      lights === 0 ||
      (cls === 0
        ? i < lights
        : cls === 1
          ? i % 2 === 0 && i / 2 < lights
          : i >= n - lights);
    // the stalk the cluster hangs on; standing free (attach "none") it would be a line to nothing
    const bend = f(4 - r() * 8);
    body =
      o.attach === "none"
        ? ""
        : `<path d="M0,-30 Q${bend},-8 0,6" fill="none" stroke="${line}" stroke-opacity=".5" stroke-width="${sw(small ? 2.4 : 1.2)}"/>`;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + r(),
        d = i === 0 ? 0 : 9 + r() * 4;
      const R = small ? (lights !== 0 ? 9 - n * 0.6 : 9) : 7 + r() * 3;
      const x = Math.cos(a) * d,
        y = 12 + Math.sin(a) * d * 0.9;
      body +=
        `<circle cx="${f(x)}" cy="${f(y)}" r="${f(R)}" ${glass}/>` +
        (lit(i) ? light(x, y, R * 0.38) : "");
    }
    cy = -30;
  } else {
    // coil: a long fishing tentacle wound into a spring, beaded with light
    const turns = 2.2 + r() * 1.2,
      R0 = (14 + r() * 6) * k;
    const pts: Pt[] = [];
    for (let i = 0; i <= 80; i++) {
      const q = i / 80,
        a = q * turns * Math.PI * 2;
      const R = R0 * (1 - q * 0.55);
      const x = Math.sin(a) * R,
        y = -26 + q * 56 + Math.cos(a) * R * 0.35;
      pts.push([x, y]);
    }
    // its line runs up from the spring to where it hangs; a coil standing free has no line to nothing
    const d =
      (o.attach === "none" ? "M" : "M0,-36 L") +
      pts.map(([x, y]) => `${f(x)},${f(y)}`).join(" L");
    body = `<path d="${d}" fill="none" stroke="${lc}" stroke-opacity=".75" stroke-width="${sw(small ? 3.2 : 1.6)}" stroke-linecap="round"/>`;
    let n = small ? 2 : 4 + Math.floor(r() * 3);
    // an agent's coil: its beads of light follow its traits, in count and in where along the spring they sit
    if (lights !== 0) n = small ? lights : lights + 2;
    const at = (i: number) =>
      lights !== 0
        ? place < 0.4
          ? 0.12 + i * 0.16
          : place < 0.7
            ? (i + 1) / (n + 1)
            : 0.88 - i * 0.16
        : (i + 1) / (n + 1);
    for (let i = 0; i < n; i++) {
      const [x, y] = nth(pts, Math.min(80, Math.floor(at(i) * 80)));
      body += light(x, y, (2.6 + (i === 0 ? 1.4 : 0)) * k);
    }
    cy = -36;
  }
  // it hangs from the colony's body, which passes out of frame on either side
  const side = Math.cos(sa) > 0 ? 1 : -1,
    sag = 6 + r() * 10,
    sc = day ? "#c9772f" : CREATURE.night.body;
  const stem = small
    ? ""
    : `<path d="M${f(-80 * side)},${f(cy - 30 - sag)} Q${f(-20 * side)},${f(cy - 4)} 0,${f(cy - 3)} T${f(80 * side)},${f(cy - 34 + sag)}" fill="none" stroke="${sc}" stroke-opacity=".55" stroke-width="${sw(1.7)}" stroke-linecap="round"/><path d="M0,${f(cy - 3)} L0,${f(cy + 1)}" stroke="${sc}" stroke-opacity=".55" stroke-width="${sw(1.4)}"/>`;
  // on a stalk: the stalk's top at (50, STALK_TOP) in the tile for every form, a little smaller than
  // an avatar's creature so the longest form still ends inside the tile
  const STALK = 9,
    STALK_TOP = 4,
    stalkScale = 0.95;
  // the stalk takes the page's stem color where the page sets one (--stem), so stalk and stem are one body
  const stalk = `<path d="M0,${f(cy - STALK)} L0,${f(cy + 1)}" fill="none" stroke="${sc}" style="stroke:var(--stem,${sc})" stroke-opacity=".75" stroke-width="${sw(1.5)}" stroke-linecap="round"/>`;
  const turn = o.attach !== undefined ? 0 : tilt;
  const hanger = o.attach === "stalk" ? stalk : o.attach === "none" ? "" : stem;
  const where =
    o.attach === "stalk"
      ? `translate(50,${f(STALK_TOP - (cy - STALK) * stalkScale)}) scale(${stalkScale})`
      : `translate(50,${f(small ? 50 : 54)}) rotate(${f(turn)}) scale(${small ? 1.22 : 1.08})`;
  const ground = o.ground ?? (day ? CREATURE.day.ground : CREATURE.night.tile);
  return `${svgOpen("0 0 100 100", size, o)}<defs><clipPath id="${id}c">${kind === "agent" && o.shape !== "round" ? '<rect width="100" height="100" rx="24"/>' : '<circle cx="50" cy="50" r="50"/>'}</clipPath>${blur(
    id + "b",
    small ? 2.2 : 3,
  )
    .replace("-50%", "-80%")
    .replace("-50%", "-80%")
    .replace(
      /200%/g,
      "260%",
    )}${!glow ? "" : `<radialGradient id="${id}r" cx="50%" cy="55%" r="60%"><stop offset="0" stop-color="${lc}" stop-opacity=".2"/><stop offset="1" stop-color="${lc}" stop-opacity="0"/></radialGradient>`}</defs><g clip-path="url(#${id}c)">${ground === "none" ? "" : `<rect width="100" height="100" fill="${ground}"/>`}${o.tint === true ? `<rect width="100" height="100" fill="${day ? (kind === "person" ? "rgba(255,154,20,.045)" : "rgba(20,174,230,.04)") : kind === "person" ? "rgba(255,214,160,.09)" : "rgba(170,225,255,.08)"}"/>` : ""}${!glow ? "" : `<rect width="100" height="100" fill="url(#${id}r)"/>`}<g transform="${where}">${hanger}${body}</g></g></svg>`;
}

// ——— repositories and organizations ———
const POSTURES = ["hook", "wave", "hook", "loop", "arc", "wave"] as const;
/** A posture (hook, wave, loop or arc) with seeded proportions, mirrored and turned to its own heading. Head first. */
export function curl(seed: number): Pt[] {
  const r = rng(seed);
  const kind = POSTURES[Math.floor(r() * POSTURES.length)];
  let pts: Pt[] = [];
  if (kind === "hook") {
    const span = Math.PI * (1.1 + r() * 0.8),
      R = 20 + r() * 8,
      shrink = 0.3 + r() * 0.4;
    pts = [
      [0, -36],
      [0, -18],
    ];
    for (let i = 0; i <= 6; i++) {
      const q = i / 6,
        a = Math.PI + q * span,
        rr = R * (1 - shrink * q);
      pts.push([R + Math.cos(a) * rr, -Math.sin(a) * rr * 0.9]);
    }
  } else if (kind === "wave") {
    const amp = 8 + r() * 10,
      waves = 1 + r() * 0.8;
    for (let i = 0; i <= 8; i++) {
      const q = i / 8;
      pts.push([
        q * 90,
        Math.sin(q * waves * Math.PI * 2 + 0.6) * amp * (0.5 + q * 0.6),
      ]);
    }
  } else if (kind === "loop") {
    const R = 24 + r() * 6;
    pts = [[-R * 1.3, -R * 1.1]];
    for (let i = 0; i <= 8; i++) {
      const q = i / 8,
        a = -Math.PI * 0.8 + q * Math.PI * 1.75;
      const rr = R * (1 - q * 0.5);
      pts.push([Math.cos(a) * rr, Math.sin(a) * rr]);
    }
  } else {
    const bend = 0.6 + r() * 0.5;
    for (let i = 0; i <= 7; i++) {
      const q = i / 7,
        a = (-bend * Math.PI) / 2 + q * bend * Math.PI;
      pts.push([Math.sin(a) * 40, -Math.cos(a) * 40 * (0.6 + r() * 0.08)]);
    }
  }
  const mirror = r() > 0.5 ? -1 : 1,
    rot = (r() - 0.5) * (kind === "hook" ? 1.2 : 2.4);
  const c = Math.cos(rot),
    sn = Math.sin(rot);
  let out = pts.map(
    ([x, y]) => [(x * c - y * sn) * mirror, x * sn + y * c] as Pt,
  );
  // a colony swims head up or across, never hanging from its tail
  const my = out.reduce((a, p) => a + p[1], 0) / out.length;
  if (nth(out, 0)[1] > my) out = out.map(([x, y]) => [x, 2 * my - y] as Pt);
  return out;
}
function fit(pts: Pt[], lo: number, hi: number): Pt[] {
  const xs = pts.map((p) => p[0]),
    ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs),
    x1 = Math.max(...xs),
    y0 = Math.min(...ys),
    y1 = Math.max(...ys);
  const s = (hi - lo) / Math.max(x1 - x0, y1 - y0);
  const ox = (100 - (x1 - x0) * s) / 2,
    oy = (100 - (y1 - y0) * s) / 2;
  return pts.map(([x, y]) => [ox + (x - x0) * s, oy + (y - y0) * s] as Pt);
}

/** A repository: its own colony, curled on its tile. The roster (who may push, in order) sets its lights; a bigger roster grows a longer body. */
export function repository(
  name: string,
  roster: Kind[],
  mode: Mode,
  size: number,
  o: GroundOpts & { t?: number | undefined } = {},
) {
  const day = mode === "day";
  const h = hash("repo/" + name),
    r = rng(h);
  const full = fit(curl(h), 24, 76);
  const grown = Math.min(1, 0.4 + (0.6 * (roster.length - 2)) / 14);
  const part = full.slice(0, Math.max(3, Math.round(full.length * grown)));
  const half = 17 + 9 * grown;
  const ctrl = fit(part, 50 - half, 50 + half);
  const n = Math.max(3, Math.min(14, or1(roster.length)));
  const members = Array.from({ length: n }, (_, i) =>
    roster[Math.floor((i / n) * roster.length)] === "person" ? PERSON : AGENT,
  );
  const id =
    o.id ?? idFor("repository", name, roster, mode, size, o.ground, o.t);
  const small = size < 40;
  const c = colony(
    {
      seed: h % 997,
      ctrl,
      bells: small ? 3 : 3 + Math.floor(r() * 3),
      groups: small ? Math.min(n, 5) : n,
      scale: small ? 1.45 : 1.15 - n * 0.012,
      headEnd: 0.22 + r() * 0.08,
      tentacles: 0,
      soft: true,
      bracts: false,
      bellScale: small ? 1.4 : 1.1 + r() * 0.3,
      taper: true,
      lightGlow: small ? 2.2 : 1.6,
      stemW: small ? 1.15 : 0.7,
      spread: 0.42,
      t: o.t ?? STILL.mark,
      members,
      glowBlend: "normal",
      wash: false,
      coarse: small,
    },
    mode,
    id,
  );
  const ground = o.ground ?? (day ? CREATURE.day.ground : CREATURE.night.tile);
  return `${svgOpen("0 0 100 100", size, o)}<defs>${blur(id + "b", size >= 100 ? 2 : size >= 40 ? 1.5 : 1.2)}</defs>${ground === "none" ? "" : `<rect width="100" height="100" rx="22" fill="${ground}"/>`}${c}</svg>`;
}

/** An organization: a school of its repositories' colonies, swimming the same way at different depths. */
export function organization(
  name: string,
  repos: number,
  mode: Mode,
  size: number,
  o: GroundOpts = {},
) {
  const day = mode === "day";
  const h = hash("org/" + name),
    r = rng(h);
  const id = o.id ?? idFor("organization", name, repos, mode, size, o.ground);
  const small = size < 40;
  const n = small ? 3 : Math.max(3, Math.min(5, repos));
  const heading = (r() - 0.5) * 0.6 + (r() > 0.5 ? Math.PI : 0);
  let out = "";
  for (let i = 0; i < n; i++) {
    const depth = i / or1(n - 1);
    const sc = 0.62 - depth * 0.28 + r() * 0.06;
    const len = 34 + r() * 16;
    const base: Pt[] = Array.from({ length: 6 }, (_, k) => {
      const q = k / 5,
        w = Math.sin(q * Math.PI * 1.6 + r() * 0.3 + i) * 5;
      return [-q * len, w] as Pt;
    });
    const cx = 50 + (i % 2 !== 0 ? 12 : -10) + (r() - 0.5) * 14,
      cy = 24 + i * (52 / or1(n - 1)) + (r() - 0.5) * 4;
    const c = Math.cos(heading),
      sn = Math.sin(heading);
    const ctrl = base.map(
      ([x, y]) =>
        [
          cx + (x * c - y * sn) * sc * 1.4 + Math.cos(heading) * len * sc * 0.6,
          cy + (x * sn + y * c) * sc * 1.4,
        ] as Pt,
    );
    const m = Array.from({ length: 6 }, () => (r() > 0.6 ? PERSON : AGENT));
    out +=
      `<g opacity="${f(1 - depth * (day ? 0.35 : 0.45))}">` +
      colony(
        {
          seed: (h + i) % 997,
          ctrl,
          bells: small ? 2 : 3,
          groups: small ? 3 : 5,
          scale: (small ? 1.1 : 0.8) * (sc / 0.6),
          headEnd: 0.24,
          tentacles: 0,
          soft: true,
          bracts: false,
          bellScale: 1.0,
          taper: true,
          lightGlow: 1.8,
          stemW: small ? 1.1 : 0.75,
          spread: 0.42,
          t: STILL.mark + i * 0.3,
          members: m,
          glowBlend: "normal",
          wash: false,
          coarse: small,
        },
        mode,
        `${id}-${i}`,
      ).replace(new RegExp(`${id}-${i}b`, "g"), `${id}b`) +
      "</g>";
  }
  const ground = o.ground ?? (day ? CREATURE.day.ground : CREATURE.night.tile);
  return `${svgOpen("0 0 100 100", size, o)}<defs>${blur(id + "b", size >= 100 ? 1.6 : 1.1)}<clipPath id="${id}c"><circle cx="50" cy="50" r="50"/></clipPath></defs><g clip-path="url(#${id}c)">${ground === "none" ? "" : `<rect width="100" height="100" fill="${ground}"/>`}${out}</g></svg>`;
}

// ——— the front-page scene ———
export const HERO = { width: 1440, height: 560 } as const;
/**
 * The front page's colony: one long colony crossing the page, two far ones behind, and the water's motes
 * (marine snow falling by night, bubbles rising by day). Server-render it at STILL.hero for the page without
 * JavaScript. It scales to any width (viewBox, slice).
 *
 * With `halo: true` it uses no SVG filter at all: the glow is drawn as halos (see Body.halo), and the
 * far colonies lose their depth blur, which the caller gives back by softening their layer (a CSS
 * blur of about 2 units, which a browser applies to a layer on its GPU). Filters are what make a wide
 * scene slow to paint: seconds for its first frame on a loaded machine, too slow to ever move.
 *
 * To move it, draw it in two layers: `layer: "far"` once, and `layer: "near"` (the main colony and
 * the motes) each frame, both with `halo: true`. A still drawn that way and a moving one are the same
 * creature.
 */
export function hero(
  mode: Mode,
  o: Common & {
    t?: number | undefined;
    width?: number | string | undefined;
    height?: number | string | undefined;
    background?: boolean | undefined;
    /** The glow as halos, without a blur filter (see Body.halo). */
    halo?: boolean | undefined;
    /** Only the far colonies, or only the main colony and the motes; both by default. */
    layer?: "far" | "near" | undefined;
  } = {},
) {
  const day = mode === "day",
    t = o.t ?? STILL.hero,
    ph = (2 * Math.PI * t) / LOOP;
  const id = o.id ?? "lrhero" + (day ? "d" : "n");
  const halo = o.halo === true ? 10 : undefined,
    far_ = o.layer !== "near",
    near = o.layer !== "far";
  const people = (n: number) =>
    Array.from({ length: n }, (_, i) => (i % 3 === 0 ? PERSON : AGENT));
  const far = (
    k: number,
    seed: number,
    ctrl: Pt[],
    sc: number,
    op: number,
    n: number,
    phase: number,
  ) => {
    const d: Pt = [6 * Math.sin(ph + phase), 4 * Math.sin(ph + phase + 1)];
    const body: Body = {
      seed,
      ctrl: swim(ctrl, t + phase, 10 * sc, d),
      bells: 5,
      groups: n,
      scale: sc,
      headEnd: 0.18,
      members: people(n),
      lightGlow: day ? 2.6 : 2.4,
      stemW: 0.45,
      t: t + phase,
      tentLen: 0.8,
      spread: 0.42,
      taper: !day,
      halo,
      hang: true,
    };
    // The invisible full-canvas rect widens the group's paint bounds. Without it,
    // Chrome clips the nested blurs at large sizes and a hard square shows around
    // the far colony's head (front-a, 2026-12-13).
    return `<g opacity="${op}"${halo === undefined ? ` filter="url(#${id}f${k})"><rect x="-200" y="-200" width="1840" height="960" fill="#000" fill-opacity="0"/>` : ">"}${colony(body, mode, `${id}${k}`).replace(new RegExp(`${id}${k}b`, "g"), `${id}b`)}</g>`;
  };
  const ctrl: Pt[] = [
    [180, 110],
    [210, 200],
    [320, 280],
    [520, 300],
    [700, 250],
    [900, 270],
    [1110, 340],
    [1300, 320],
    [1420, 280],
  ];
  const d: Pt = [8 * Math.sin(ph), 6 * Math.sin(ph + 1.2)];
  let motes = "";
  if (day) {
    let s0 = 23;
    const r = () => (s0 = (s0 * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < 46; i++) {
      const x = r() * 1440,
        y0 = r() * 560,
        sp = 18 + r() * 30,
        rr = 1.6 + r() * 3.4;
      const y = (((y0 - sp * t) % 560) + 560) % 560;
      motes += `<circle cx="${(x + 4 * Math.sin(ph * 2 + i)).toFixed(1)}" cy="${y.toFixed(1)}" r="${(rr * 0.3).toFixed(2)}" fill="#1e5a7a" opacity="${(0.05 + rr * 0.015).toFixed(3)}"/>`;
    }
  } else {
    let s0 = 17;
    const r = () => (s0 = (s0 * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < 110; i++) {
      const x = r() * 1440,
        y0 = r() * 560,
        sp = 10 + r() * 22,
        rr = 0.5 + r() * 1.3;
      const y = (y0 + sp * t) % 560;
      motes += `<circle cx="${(x + 3 * Math.sin(ph + i)).toFixed(1)}" cy="${y.toFixed(1)}" r="${rr.toFixed(2)}" fill="${r() > 0.75 ? "#ffd9a8" : "#bfe6ff"}" opacity="${(0.12 + r() * 0.3).toFixed(2)}"/>`;
    }
  }
  const main: Body = {
    seed: 21,
    ctrl: swim(ctrl, t, 22, d),
    bells: 7,
    groups: 24,
    scale: 4,
    headEnd: 0.16,
    members: people(24),
    lightGlow: day ? 2.6 : 2.4,
    taper: true,
    spread: 0.42,
    stemW: 0.45,
    t,
    halo,
    hang: true,
  };
  const bg =
    o.background === false
      ? ""
      : `<rect width="1440" height="560" fill="${day ? CREATURE.day.ground : CREATURE.night.deep}"/>`;
  return `${svgOpen("0 0 1440 560", [o.width ?? "100%", o.height ?? "100%"], o, ' preserveAspectRatio="xMidYMid slice"')}<defs>${halo !== undefined ? "" : blur(id + "b", 10)}${halo === undefined && far_ ? `<filter id="${id}f1"><feGaussianBlur stdDeviation="${day ? 1.4 : 2.2}"/></filter><filter id="${id}f2"><feGaussianBlur stdDeviation="${day ? 1.4 : 1.2}"/></filter>` : ""}</defs>${bg}
${
  far_
    ? far(
        1,
        51,
        [
          [980, 40],
          [990, 80],
          [1030, 110],
          [1110, 118],
          [1180, 100],
          [1260, 115],
          [1330, 140],
        ],
        1.5,
        day ? 0.35 : 0.45,
        12,
        1.3,
      )
    : ""
}
${
  far_
    ? far(
        2,
        77,
        [
          [300, 380],
          [312, 420],
          [350, 450],
          [430, 462],
          [500, 445],
          [570, 460],
          [640, 490],
        ],
        1.9,
        day ? 0.45 : 0.55,
        12,
        2.6,
      )
    : ""
}
${near ? motes : ""}
${near ? colony(main, mode, id) : ""}</svg>`;
}

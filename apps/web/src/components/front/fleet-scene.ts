// The fleet's scene: who hangs from whom, and what happens when. Everything that moves is a function
// of the time in the loop, so the loop has no seam, any moment can be held as a still, and every build
// gives the same picture. Fleet.astro draws the creatures; fleet-play.ts moves them and paints the rest.

export type Pt = [number, number];

export interface Agent {
  id: string;
  /** Who started it. */
  by?: string;
  /** Where it hangs from (the top of its stalk), and its size, in the layout's own units. */
  x: number;
  y: number;
  size: number;
  /** Its name sits beside it, not under it, where threads to the agents it started pass below. */
  beside?: boolean;
}
export type Act =
  /** A message. `bow` is how far its path rises (negative) or dips between two agents; without it, it runs along the thread that joins them. */
  | {
      do: "message";
      at: number;
      from: string;
      to: string;
      bow?: number;
      say?: string;
      takes?: number;
    }
  /** Finished work falls to main and becomes a commit. */
  | { do: "land"; at: number; who: string; say?: string }
  /** An agent starts others; they fold away again at `until`, shortly before the loop comes back to here. */
  | { do: "start"; at: number; until: number; who: string[]; say?: string };
export interface Layout {
  w: number;
  h: number;
  /** The height of the line that is main. */
  main: number;
  /** Seconds. */
  loop: number;
  /** How fast main carries its commits away, in units a second. */
  drift: number;
  /** The moment shown when nothing moves, and the one the motion starts from. */
  still: number;
  from: number;
  agents: Agent[];
  acts: Act[];
}

/** How long finished work gathers in its agent before it falls. */
export const GATHER = 0.9;

export const WIDE: Layout = {
  w: 1440,
  h: 700,
  main: 588,
  loop: 36,
  drift: 17,
  still: 13.05,
  from: 8.6,
  agents: [
    { id: "lead", x: 668, y: 22, size: 144, beside: true },

    { id: "design", by: "lead", x: 198, y: 186, size: 96, beside: true },
    { id: "search", by: "lead", x: 462, y: 232, size: 84, beside: true },
    { id: "runner", by: "lead", x: 734, y: 238, size: 122, beside: true },
    { id: "mods", by: "lead", x: 1000, y: 204, size: 98, beside: true },
    { id: "docs", by: "lead", x: 1262, y: 168, size: 94, beside: true },

    { id: "motion", by: "design", x: 72, y: 346, size: 58 },
    { id: "color", by: "design", x: 136, y: 420, size: 54 },
    { id: "editor", by: "design", x: 206, y: 368, size: 74 },
    { id: "themes", by: "design", x: 274, y: 432, size: 54 },
    { id: "forms", by: "design", x: 340, y: 352, size: 70 },

    { id: "index", by: "search", x: 410, y: 426, size: 54 },
    { id: "queries", by: "search", x: 478, y: 384, size: 60 },
    { id: "tokens", by: "search", x: 548, y: 440, size: 56 },

    { id: "queue", by: "runner", x: 630, y: 410, size: 60 },
    { id: "sandbox", by: "runner", x: 712, y: 376, size: 72, beside: true },
    { id: "images", by: "runner", x: 812, y: 428, size: 56 },
    { id: "caches", by: "sandbox", x: 700, y: 482, size: 48 },

    { id: "hooks", by: "mods", x: 888, y: 366, size: 56 },
    { id: "sdk", by: "mods", x: 954, y: 430, size: 56 },
    { id: "templates", by: "mods", x: 1026, y: 374, size: 70 },
    { id: "triggers", by: "mods", x: 1094, y: 436, size: 56 },

    { id: "guides", by: "docs", x: 1164, y: 352, size: 76 },
    { id: "api", by: "docs", x: 1232, y: 420, size: 56 },
    { id: "wiki", by: "docs", x: 1302, y: 356, size: 56 },
    { id: "changelog", by: "docs", x: 1374, y: 416, size: 58 },
  ],
  acts: [
    { do: "message", at: 0.4, from: "lead", to: "design" },
    { do: "message", at: 1.5, from: "queue", to: "index", bow: 70 },
    {
      do: "start",
      at: 2.7,
      until: 34.2,
      who: ["themes", "forms"],
      say: "started two agents",
    },
    { do: "message", at: 4.4, from: "hooks", to: "images", bow: -60 },
    { do: "land", at: 5.4, who: "queue" },
    {
      do: "message",
      at: 5.3,
      from: "sdk",
      to: "api",
      bow: 78,
      say: "review, please",
      takes: 2.8,
    },
    { do: "message", at: 7.6, from: "design", to: "search", bow: -84 },
    {
      do: "message",
      at: 8.2,
      from: "api",
      to: "sdk",
      bow: 74,
      say: "looks good",
      takes: 2.5,
    },
    { do: "land", at: 10.4, who: "sdk", say: "merged" },
    {
      do: "message",
      at: 11.9,
      from: "editor",
      to: "queue",
      bow: 130,
      takes: 2.3,
    },
    { do: "land", at: 11.35, who: "motion" },
    { do: "message", at: 11.9, from: "docs", to: "mods", bow: -84 },
    { do: "message", at: 14.4, from: "sandbox", to: "runner" },
    { do: "message", at: 15.3, from: "guides", to: "images", bow: 128 },
    { do: "land", at: 15.9, who: "tokens", say: "merged" },
    { do: "message", at: 17.3, from: "lead", to: "docs" },
    { do: "message", at: 18.4, from: "themes", to: "index", bow: 64 },
    { do: "start", at: 19.4, until: 16.6, who: ["templates"] },
    { do: "land", at: 17.9, who: "wiki" },
    { do: "message", at: 21.0, from: "color", to: "queries", bow: 130 },
    { do: "message", at: 22.6, from: "runner", to: "search", bow: -76 },
    { do: "land", at: 23.2, who: "images" },
    { do: "message", at: 24.4, from: "changelog", to: "triggers", bow: 90 },
    {
      do: "message",
      at: 26.2,
      from: "triggers",
      to: "motion",
      bow: 148,
      takes: 3.4,
    },
    { do: "message", at: 27.0, from: "runner", to: "lead" },
    { do: "land", at: 30.6, who: "color", say: "merged" },
    { do: "message", at: 29.8, from: "tokens", to: "hooks", bow: 116 },
    { do: "land", at: 29.6, who: "guides" },
    { do: "message", at: 31.6, from: "mods", to: "runner", bow: -70 },
    { do: "message", at: 33.4, from: "editor", to: "design" },
    { do: "message", at: 34.2, from: "queries", to: "caches", bow: 66 },
  ],
};

// A phone: three teams, each a string of lanterns hanging down, so every name has room.
export const NARROW: Layout = {
  w: 390,
  h: 660,
  main: 566,
  loop: 26,
  drift: 16,
  still: 10.6,
  from: 6.4,
  agents: [
    { id: "lead", x: 178, y: 14, size: 112, beside: true },

    { id: "design", by: "lead", x: 66, y: 148, size: 78, beside: true },
    { id: "runner", by: "lead", x: 198, y: 182, size: 100, beside: true },
    { id: "docs", by: "lead", x: 318, y: 138, size: 76, beside: true },

    { id: "editor", by: "design", x: 38, y: 282, size: 64 },
    { id: "motion", by: "design", x: 104, y: 336, size: 52 },
    { id: "themes", by: "design", x: 71, y: 424, size: 50 },

    { id: "queue", by: "runner", x: 158, y: 396, size: 54 },
    { id: "sandbox", by: "runner", x: 240, y: 320, size: 64 },
    { id: "caches", by: "runner", x: 203, y: 446, size: 46 },

    { id: "guides", by: "docs", x: 296, y: 278, size: 64 },
    { id: "api", by: "docs", x: 354, y: 332, size: 50 },
    { id: "wiki", by: "docs", x: 327, y: 414, size: 50 },
  ],
  acts: [
    { do: "message", at: 0.3, from: "lead", to: "design" },
    {
      do: "start",
      at: 2.4,
      until: 24.4,
      who: ["themes"],
      say: "started an agent",
    },
    { do: "message", at: 3.6, from: "sandbox", to: "guides", bow: -50 },
    { do: "land", at: 7.0, who: "queue" },
    { do: "message", at: 5.4, from: "docs", to: "runner", bow: -54 },
    {
      do: "message",
      at: 5.7,
      from: "caches",
      to: "wiki",
      bow: 54,
      say: "looks good",
      takes: 2.4,
    },
    { do: "land", at: 7.9, who: "wiki", say: "merged" },
    {
      do: "message",
      at: 9.4,
      from: "motion",
      to: "sandbox",
      bow: -56,
      takes: 2.2,
    },
    { do: "land", at: 9.0, who: "themes" },
    { do: "message", at: 9.8, from: "lead", to: "docs" },
    { do: "message", at: 12.8, from: "caches", to: "themes", bow: 80 },
    { do: "land", at: 13.3, who: "api" },
    { do: "message", at: 15.2, from: "design", to: "runner", bow: -50 },
    {
      do: "message",
      at: 16.6,
      from: "guides",
      to: "motion",
      bow: 72,
      takes: 2.6,
    },
    { do: "land", at: 17.5, who: "motion", say: "merged" },
    { do: "message", at: 19.4, from: "runner", to: "lead" },
    { do: "message", at: 20.8, from: "sandbox", to: "api", bow: 60 },
    { do: "land", at: 19.6, who: "caches" },
    { do: "message", at: 23.4, from: "editor", to: "design" },
  ],
};

/** The width, in pixels, from which the wide layout is drawn. The component's styles switch there too. */
export const WIDE_FROM = 700;

// ---- Curves

export type Cubic = [Pt, Pt, Pt, Pt];
const mix = (a: Pt, b: Pt, u: number): Pt => [
  a[0] + (b[0] - a[0]) * u,
  a[1] + (b[1] - a[1]) * u,
];
export function on([a, b, c, d]: Cubic, u: number): Pt {
  const v = 1 - u,
    A = v * v * v,
    B = 3 * v * v * u,
    C = 3 * v * u * u,
    D = u * u * u;
  return [
    A * a[0] + B * b[0] + C * c[0] + D * d[0],
    A * a[1] + B * b[1] + C * c[1] + D * d[1],
  ];
}
/** The first `u` of a curve, as a curve. */
export function upTo([a, b, c, d]: Cubic, u: number): Cubic {
  const ab = mix(a, b, u),
    bc = mix(b, c, u),
    cd = mix(c, d, u),
    abc = mix(ab, bc, u),
    bcd = mix(bc, cd, u);
  return [a, ab, abc, mix(abc, bcd, u)];
}
/** A thread: out of the parent's underside, out to the side, then straight down to where the child hangs. */
export function thread(from: Pt, to: Pt): Cubic {
  const dy = to[1] - from[1];
  return [
    from,
    [from[0] + (to[0] - from[0]) * 0.12, from[1] + dy * 0.62],
    [to[0], to[1] - dy * 0.72],
    to,
  ];
}
/** A message's path between two agents, rising or dipping by about `bow`. */
export function swing(from: Pt, to: Pt, bow: number): Cubic {
  const dx = to[0] - from[0];
  return [
    from,
    [from[0] + dx * 0.22, from[1] + bow * 1.3],
    [to[0] - dx * 0.22, to[1] + bow * 1.3],
    to,
  ];
}
/**
 * Each creature's own build, as shares of its size, measured from what the kit draws for its name: how
 * far below where it hangs its body ends, how far it reaches to a side, and where its light is.
 */
const BUILD: Record<string, [foot: number, half: number, light: number]> = {
  lead: [0.67, 0.1, 0.45],
  design: [0.7, 0.13, 0.55],
  search: [0.8, 0.13, 0.5],
  runner: [0.44, 0.31, 0.23],
  mods: [0.65, 0.16, 0.53],
  docs: [0.72, 0.16, 0.44],
  motion: [0.63, 0.11, 0.33],
  color: [0.71, 0.17, 0.52],
  editor: [0.41, 0.32, 0.27],
  themes: [0.78, 0.1, 0.42],
  forms: [0.43, 0.29, 0.32],
  index: [0.7, 0.21, 0.36],
  queries: [0.6, 0.11, 0.44],
  tokens: [0.64, 0.18, 0.52],
  queue: [0.63, 0.18, 0.52],
  sandbox: [0.4, 0.3, 0.26],
  images: [0.82, 0.11, 0.25],
  caches: [0.74, 0.15, 0.56],
  hooks: [0.71, 0.17, 0.44],
  sdk: [0.79, 0.19, 0.47],
  templates: [0.41, 0.28, 0.31],
  triggers: [0.62, 0.09, 0.45],
  guides: [0.45, 0.29, 0.23],
  api: [0.56, 0.09, 0.41],
  wiki: [0.74, 0.16, 0.32],
  changelog: [0.67, 0.16, 0.53],
};
export function build(id: string): {
  foot: number;
  half: number;
  light: number;
} {
  const b = BUILD[id];
  if (b === undefined) throw new Error(`fleet: ${id} has no build`);
  return { foot: b[0], half: b[1], light: b[2] };
}
/** Seconds finished work takes to fall from an agent to main. */
export const falling = (a: Agent, main: number): number =>
  Math.sqrt(main - a.y - a.size * build(a.id).foot) * 0.088;

/** A message's time in the air when its act doesn't say: longer for a longer way, but less than in proportion. */
export const flight = (dist: number): number =>
  Math.min(2.8, 1 + Math.sqrt(dist) * 0.065);

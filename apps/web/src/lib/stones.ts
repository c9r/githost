// Brand trial (stones, id-symbol): avatar stones, ported from program project/brand @ 380927c (tones: F3 @ 6627df6, in tokens.css),
// projects/brand/identity/symbol/src/stone.mjs and refine/src/avatars2.mjs. A person is a near-circle
// stone, an agent a standing slab; shape variations and one of six tones come from a hash of the name.

/** A point, and a cubic segment (two controls, then the end). */
type Pt = readonly [number, number];
type Seg = readonly [Pt, Pt, Pt];
/** One bulge per quarter: top right, bottom right, bottom left, top left. */
type Q = readonly [number, number, number, number];
type P = {
  x?: number;
  y?: number;
  rot?: number;
  t: number;
  b: number;
  l: number;
  r: number;
  q: Q;
  skew?: number;
};
function stone({
  x = 50,
  y = 50,
  rot = 0,
  t,
  b,
  l,
  r,
  q,
  skew = 0,
}: P): string {
  const a = (rot * Math.PI) / 180,
    c = Math.cos(a),
    s = Math.sin(a);
  const T = (px: number, py: number) =>
    [x + px * c - py * s, y + px * s + py * c]
      .map((v) => +v.toFixed(2))
      .join(",");
  const tp: Pt = [skew, -t],
    rp: Pt = [r, 0],
    bp: Pt = [-skew * 0.3, b],
    lp: Pt = [-l, 0];
  const curves: Seg[] = [
    [[tp[0] + q[0] * (r - tp[0]), tp[1]], [rp[0], rp[1] - q[0] * t], rp],
    [[rp[0], rp[1] + q[1] * b], [bp[0] + q[1] * (r - bp[0]), bp[1]], bp],
    [[bp[0] - q[2] * (l + bp[0]), bp[1]], [lp[0], lp[1] + q[2] * b], lp],
    [[lp[0], lp[1] - q[3] * t], [tp[0] - q[3] * (l + tp[0]), tp[1]], tp],
  ];
  let d = `M${T(tp[0], tp[1])}`;
  for (const [c1, c2, p] of curves)
    d += `C${T(c1[0], c1[1])} ${T(c2[0], c2[1])} ${T(p[0], p[1])}`;
  return d + "Z";
}
function h32(str: string): number {
  let h = 2166136261;
  for (const ch of str) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return h >>> 0;
}
function rng(seed: number) {
  let s = seed || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}
/** The stone for a name: its path (viewBox 0 0 100 100) and its tone, 1–6. */
export function avatarStone(
  name: string,
  agent: boolean,
): { d: string; tone: number } {
  const v = rng(h32(name));
  for (let i = 0; i < 3; i++) v();
  let p: P;
  if (agent) {
    const w = 40 + v() * 3,
      hh = 43 + v() * 3;
    p = {
      rot: (v() - 0.5) * 4,
      t: hh,
      b: hh,
      l: w,
      r: w,
      q: [0.9 + v() * 0.03, 0.93, 0.93, 0.9 + v() * 0.03],
      skew: (v() - 0.5) * 2,
    };
  } else {
    const R = 44 + v() * 2,
      a = (v() - 0.5) * 2;
    p = {
      rot: (v() - 0.5) * 10,
      t: R + a,
      b: R - a,
      l: R + (v() - 0.5) * 2,
      r: R + (v() - 0.5) * 2,
      q: [
        0.55 + v() * 0.03,
        0.55 + v() * 0.03,
        0.55 + v() * 0.03,
        0.55 + v() * 0.03,
      ],
      skew: (v() - 0.5) * 1.5,
    };
  }
  return { d: stone(p), tone: 1 + Math.floor(v() * 6) };
}

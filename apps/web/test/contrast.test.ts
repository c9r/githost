// Contrast of the design tokens in src/styles/global.css, in both themes. jsdom can't lay out
// pages, so this is where WCAG 1.4.3 (text, 4.5:1) and 1.4.11 (UI components, 3:1) are held.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Tokens live in tokens.css; aliases (`--text: var(--fg-default)`) resolve to their target.
const css = readFileSync(
  new URL("../src/styles/tokens.css", import.meta.url),
  "utf8",
);
const tokens: Record<"light" | "dark", Record<string, string>> = {
  light: {},
  dark: {},
};
for (const m of css.matchAll(
  /--([\w-]+):\s*light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)/gi,
)) {
  tokens.light[m[1]] = m[2];
  tokens.dark[m[1]] = m[3];
}
for (const m of css.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\s*;/gi)) {
  tokens.light[m[1]] = m[2];
  tokens.dark[m[1]] = m[2];
}
for (let changed = true; changed;) {
  changed = false;
  for (const m of css.matchAll(/--([\w-]+):\s*var\(--([\w-]+)\)\s*;/g)) {
    if (tokens.light[m[1]] || !tokens.light[m[2]]) continue;
    for (const th of ["light", "dark"] as const)
      tokens[th][m[1]] = tokens[th][m[2]];
    changed = true;
  }
}

type Rgb = number[];
const hex = (h: string): Rgb =>
  [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const lin = (c: number) =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const unlin = (c: number) =>
  c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
const lum = (rgb: Rgb) => {
  const [r, g, b] = rgb.map(lin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: Rgb, b: Rgb) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
function toOklab(rgb: Rgb): Rgb {
  const [r, g, b] = rgb.map(lin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
function fromOklab([L, A, B]: Rgb): Rgb {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => Math.min(1, Math.max(0, unlin(c))));
}
/** color-mix(in oklab, a p, b) */
const mix = (a: Rgb, p: number, b: Rgb) => {
  const x = toOklab(a),
    y = toOklab(b);
  return fromOklab(x.map((v, i) => v * p + y[i] * (1 - p)));
};

for (const theme of ["light", "dark"] as const) {
  const t = Object.fromEntries(
    Object.entries(tokens[theme]).map(([k, v]) => [k, hex(v)]),
  );
  test(`token contrast (${theme})`, () => {
    const bad: string[] = [];
    const need = (fg: Rgb, bg: Rgb, min: number, what: string) => {
      const r = ratio(fg, bg);
      if (r < min) bad.push(`${what}: ${r.toFixed(2)} < ${min}`);
    };
    for (const bg of ["bg", "surface", "surface-2"]) {
      for (const fg of [
        "text",
        "muted",
        "accent",
        "ok",
        "bad",
        "merged",
        "warn",
      ])
        need(t[fg], t[bg], 4.5, `${fg} on ${bg}`);
      need(t["focus"], t[bg], 3, `focus ring on ${bg}`);
      need(t["border-strong"], t[bg], 3, `control border on ${bg}`);
      for (const k of Object.keys(t).filter((k) => k.startsWith("syntax-")))
        need(t[k], t[bg], 4.5, `${k} on ${bg}`);
    }
    // Code sits on --bg-inset (docs/UI.md): its text and every highlighting color hold there too.
    for (const fg of ["fg-default", "fg-muted"])
      need(t[fg], t["bg-inset"], 4.5, `${fg} on bg-inset`);
    for (const k of Object.keys(t).filter((k) => k.startsWith("syntax-")))
      need(t[k], t["bg-inset"], 4.5, `${k} on bg-inset`);
    for (const bg of ["add-bg", "del-bg"]) {
      for (const fg of ["text", "muted"])
        need(t[fg], t[bg], 4.5, `${fg} on ${bg}`);
      for (const k of Object.keys(t).filter((k) => k.startsWith("syntax-")))
        need(t[k], t[bg], 4.5, `${k} on ${bg}`);
    }
    // Solid buttons and labels: fg-on-emphasis on every *-emphasis fill, at rest and on hover.
    for (const k of Object.keys(t).filter((k) =>
      /^bg-[\w-]+-emphasis(-hover)?$/.test(k),
    ))
      need(t["fg-on-emphasis"], t[k], 4.5, `button text on ${k}`);
    for (const c of ["accent", "ok", "bad", "merged", "warn", "muted"]) {
      need(t[c], mix(t[c], 0.1, t.surface), 4.5, `${c} badge`);
      need(t.text, mix(t[c], 0.07, t.surface), 4.5, `text on ${c} notice`);
      need(t[c], mix(t[c], 0.07, t.surface), 4.5, `${c} notice heading`);
    }
    need(t.text, mix(t.accent, 0.14, t.surface), 4.5, "text on fresh event");
    // Stone avatars: the initial reads on every tone, and the stone holds against every ground it sits on.
    for (const k of Object.keys(t).filter((k) => /^stone-[1-6]$/.test(k))) {
      need(t["stone-initial"], t[k], 4.5, `avatar initial on ${k}`);
      for (const bg of ["bg", "surface", "surface-2", "bg-page"])
        need(t[k], t[bg], 3, `${k} on ${bg}`);
    }
    assert.deepEqual(bad, []);
  });
}

test("identity marks (white on hsl(h 45% 33%)) are legible for every hue", () => {
  const hsl = (h: number, s: number, l: number) => {
    const a = s * Math.min(l, 1 - l);
    const f = (n: number) => {
      const k = (n + h / 30) % 12;
      return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    };
    return [f(0), f(8), f(4)];
  };
  const worst = Math.min(
    ...Array.from({ length: 360 }, (_, h) =>
      ratio([1, 1, 1], hsl(h, 0.45, 0.33)),
    ),
  );
  assert.ok(worst >= 4.5, `worst hue contrast ${worst.toFixed(2)}`);
});

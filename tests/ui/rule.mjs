// The state rule, checked in the page from computed styles (tests/ui/run.mjs evaluates it).
//
// One indicator per state: a selected, current or pressed item (and any interactive item while
// hovered, focused or pressed) shows a fill or a bar, never both; and a bar sits only on a straight
// edge, never on an element with border-radius, and has square ends (no radius of its own). Borders and outlines all round a rounded button,
// field or card are not state indicators and are allowed (docs/UI.md "Checking your page").
//
// - fill: the item's background differs from the backdrop behind it (the nearest ancestor with a
//   background), or a gradient, or a ::before/::after covering most of it with a background.
// - bar: a border side at least 2px that is thicker than the opposite side; a one-sided box-shadow
//   (no blur or spread, offset ≥ 2px, inset or not); or a ::before/::after at most 4px thick and at
//   least 8px (and 30% of the item) long, with a background or border. An item that is its parent's
//   only element child also owns its parent's pseudo-element bars (a bar drawn on the <li>).
//
// `stateRule({ state, scope })` returns [{ selector, state, current, indicators, problem }].
// state "rest" checks current items only; "hover" | "focus" | "active" (forced by the runner
// through CDP) checks every interactive item too. Self-contained: it is serialised into the page.

export function stateRule({ state, scope }) {
  const root = scope ? document.querySelector(scope) : document;
  const CURRENT = '[aria-current]:not([aria-current="false"]), [aria-selected="true"], [aria-pressed="true"]';
  const INTERACTIVE = 'a[href], button, summary, [role="tab"], [role="menuitem"], [role="option"], [role="button"], [role="link"]';
  const rgba = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const visibleColor = (c) => { const x = rgba(c); return !!x && x.a > 0.02; };
  const same = (a, b) => !!a && !!b && Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b) <= 3 && Math.abs(a.a - b.a) < 0.05;
  const px = (v) => parseFloat(v) || 0;
  const backdrop = (el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const c = rgba(getComputedStyle(p).backgroundColor);
      if (c && c.a > 0.02) return c;
    }
    return rgba(getComputedStyle(document.documentElement).backgroundColor) ?? { r: 255, g: 255, b: 255, a: 1 };
  };
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && px(s.opacity) > 0.01;
  };
  const describe = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      let s = e.tagName.toLowerCase();
      if (e.id) { parts.unshift(`${s}#${e.id}`); break; }
      const cls = [...e.classList].slice(0, 2).map((c) => `.${c}`).join("");
      s += cls;
      if (e === el) {
        for (const a of ["aria-current", "aria-selected", "aria-pressed"]) if (e.hasAttribute(a)) s += `[${a}="${e.getAttribute(a)}"]`;
        const href = e.getAttribute("href");
        if (href && !cls) s += `[href="${href.length > 40 ? href.slice(0, 40) + "…" : href}"]`;
      }
      parts.unshift(s);
    }
    return parts.join(" > ");
  };
  // Box-shadow list: "rgb(…) 0px -2px 0px 0px inset, …" (computed style always puts the colour first).
  const shadows = (v) => {
    if (!v || v === "none") return [];
    const out = [];
    let depth = 0, cur = "";
    for (const ch of v) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out.map((s) => {
      const color = (s.match(/rgba?\([^)]*\)/) ?? ["rgba(0,0,0,0)"])[0];
      const nums = s.replace(color, "").replace("inset", "").trim().split(/\s+/).map(px);
      return { color, x: nums[0] ?? 0, y: nums[1] ?? 0, blur: nums[2] ?? 0, spread: nums[3] ?? 0, inset: /\binset\b/.test(s) };
    });
  };
  const pseudoIndicators = (el, rect, who) => {
    const out = { fill: [], bar: [], rounded: [] };
    for (const which of ["::before", "::after"]) {
      const s = getComputedStyle(el, which);
      if (s.content === "none" || s.content === "normal" || s.display === "none" || s.visibility === "hidden" || px(s.opacity) <= 0.01) continue;
      let w = px(s.width), h = px(s.height);
      if (s.width === "auto" || !w) w = Math.max(0, rect.width - px(s.left) - px(s.right));
      if (s.height === "auto" || !h) h = Math.max(0, rect.height - px(s.top) - px(s.bottom));
      const bt = px(s.borderTopWidth), bb = px(s.borderBottomWidth), bl = px(s.borderLeftWidth), br = px(s.borderRightWidth);
      const W = w + (s.boxSizing === "border-box" ? 0 : bl + br), H = h + (s.boxSizing === "border-box" ? 0 : bt + bb);
      const painted = visibleColor(s.backgroundColor) || /gradient/.test(s.backgroundImage) ||
        [["Top", bt], ["Bottom", bb], ["Left", bl], ["Right", br]].some(([side, n]) => n > 0 && s[`border${side}Style`] !== "none" && visibleColor(s[`border${side}Color`]));
      if (!painted || W < 1 || H < 1) continue;
      const thin = Math.min(W, H), long = Math.max(W, H), along = W >= H ? rect.width : rect.height;
      if (thin <= 4 && long >= 8 && long >= 0.3 * along) {
        const bar = `${who}${which} ${Math.round(thin)}px ${W >= H ? "horizontal" : "vertical"} bar`;
        out.bar.push(bar);
        const r = Math.max(...["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map((c) => px(s[`border${c}Radius`])));
        if (r > 0) out.rounded.push(`${bar} with border-radius ${r}px`);
      }
      else if (W >= 0.6 * rect.width && H >= 0.6 * rect.height) out.fill.push(`${who}${which} fill ${s.backgroundColor}`);
    }
    return out;
  };
  const indicators = (el) => {
    const s = getComputedStyle(el), rect = el.getBoundingClientRect();
    const fill = [], bar = [], rounded = [];
    const bg = rgba(s.backgroundColor), back = backdrop(el);
    if (bg && bg.a > 0.02 && !same(bg, back)) fill.push(`background ${s.backgroundColor} on ${`rgb(${back.r}, ${back.g}, ${back.b})`}`);
    if (/gradient/.test(s.backgroundImage)) fill.push("background gradient");
    const sides = { top: "bottom", bottom: "top", left: "right", right: "left" };
    const B = (side) => {
      const S = side[0].toUpperCase() + side.slice(1);
      const w = px(s[`border${S}Width`]);
      const c = rgba(s[`border${S}Color`]);
      return s[`border${S}Style`] === "none" || !c || c.a <= 0.02 || same(c, back) ? 0 : w;
    };
    for (const [side, opp] of Object.entries(sides)) if (B(side) >= 2 && B(side) > B(opp)) bar.push(`border-${side} ${B(side)}px`);
    for (const sh of shadows(s.boxShadow)) {
      if (!visibleColor(sh.color) || sh.blur > 0 || sh.spread !== 0) continue;
      const off = Math.max(Math.abs(sh.x), Math.abs(sh.y));
      if (off >= 2 && (sh.x === 0 || sh.y === 0)) bar.push(`box-shadow ${sh.inset ? "inset " : ""}${sh.x}px ${sh.y}px bar`);
    }
    const own = pseudoIndicators(el, rect, "");
    fill.push(...own.fill);
    bar.push(...own.bar);
    rounded.push(...own.rounded);
    const parent = el.parentElement;
    if (parent && parent.children.length === 1 && parent !== document.body) {
      const p = pseudoIndicators(parent, parent.getBoundingClientRect(), "parent");
      bar.push(...p.bar);
      rounded.push(...p.rounded);
    }
    const radius = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map((c) => px(s[`border${c}Radius`]));
    return { fill, bar, rounded, radius: Math.max(...radius) };
  };
  const isCurrent = (el) => el.matches(CURRENT);
  const items = new Set(root.querySelectorAll(CURRENT));
  if (state !== "rest") for (const el of root.querySelectorAll(INTERACTIVE)) items.add(el);
  const out = [];
  for (const el of items) {
    if (!shown(el)) continue;
    const ind = indicators(el);
    const base = { selector: describe(el), state, current: isCurrent(el) };
    if (ind.fill.length && ind.bar.length)
      out.push({ ...base, problem: "fill and bar", indicators: [...ind.fill, ...ind.bar] });
    if (ind.bar.length && ind.radius > 0)
      out.push({ ...base, problem: "bar on a rounded element", indicators: [...ind.bar, `border-radius ${ind.radius}px`] });
    if (ind.rounded.length)
      out.push({ ...base, problem: "bar with rounded ends", indicators: ind.rounded });
  }
  return out;
}

/** Selectors of the items the runner forces into hover/focus/active (the same set stateRule reads). */
export const FORCE_SELECTOR = 'a[href], button, summary, [role="tab"], [role="menuitem"], [role="option"], [role="button"], [role="link"], [aria-current]:not([aria-current="false"]), [aria-selected="true"], [aria-pressed="true"]';

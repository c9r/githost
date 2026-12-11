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
// through CDP) checks every interactive item too. Self-contained: it is serialized into the page.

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
  // Box-shadow list: "rgb(…) 0px -2px 0px 0px inset, …" (computed style always puts the color first).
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

// The baseline rule (the owner's): an inline component in running text (a name, a ref, an oid, a
// chip, a state label: any atomic inline, inline-block/-flex/-grid, with text of its own) sits with
// its text on the baseline of the line around it, within `tolerance` px. Read-only, from Range
// rects: a text fragment's client rect starts at its font's ascent above the baseline, so
// baseline = rect.top + ascent, the ascent read from canvas metrics for the computed font (rounded,
// as layout rounds it). A mark (the identity square or circle) is centered on its own by the same
// rule and is skipped. Multi-line components are skipped (their baseline is their last line's).
//
// It also checks the other half of the rule: a mark beside a name (`.who > .mark`), a count
// beside text (`.counter`, `.count`) and an icon in a line of text (an `svg` up to 24px) is a box
// centered on that text's cap height, within `markTolerance` px.
//
// `baselineRule({ scope, tolerance, markTolerance })` returns [{ selector, text, offset, mark? }],
// offset in px (positive: lower than it should be). Self-contained: serialized into the page.
export function baselineRule({ scope, tolerance = 0.5, markTolerance = 1, debug = false } = {}) {
  const root = scope ? document.querySelector(scope) : document.body;
  const g = document.createElement("canvas").getContext("2d");
  const ascents = new Map();
  const ascent = (el) => {
    const s = getComputedStyle(el);
    const font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    if (!ascents.has(font)) { g.font = font; ascents.set(font, Math.round(g.measureText("x").fontBoundingBoxAscent)); }
    return ascents.get(font);
  };
  const ATOMIC = /^inline-(block|flex|grid|table)$/;
  const SKIP = ".mark, .sr-only, svg, script, style, template, [hidden], [aria-hidden='true']";
  // Boxes beside text (counts): checked as marks, centered on the text's cap height, below.
  const BOXES = ".counter, .count";
  const describe = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      if (e.id) { parts.unshift(`${e.tagName.toLowerCase()}#${e.id}`); break; }
      parts.unshift(e.tagName.toLowerCase() + [...e.classList].slice(0, 2).map((c) => `.${c}`).join(""));
    }
    return parts.join(" > ");
  };
  // A text node's first fragment: its rect and its baseline.
  const fragment = (t) => {
    const r = document.createRange();
    r.selectNodeContents(t);
    const rect = [...r.getClientRects()].find((q) => q.width > 0 && q.height > 0);
    return rect ? { rect, baseline: rect.top + ascent(t.parentElement) } : null;
  };
  // Every fragment of a text node (one per line it runs over).
  const fragments = (t) => {
    const r = document.createRange();
    r.selectNodeContents(t);
    const a = ascent(t.parentElement);
    return [...r.getClientRects()].filter((q) => q.width > 0 && q.height > 0).map((rect) => ({ rect, baseline: rect.top + a, el: t.parentElement, text: t.nodeValue.trim() }));
  };
  const texts = (el, filter) => {
    const out = [];
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (t) => (t.nodeValue.trim() && !t.parentElement.closest(SKIP) && filter(t) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
    for (let t = w.nextNode(); t; t = w.nextNode()) out.push(t);
    return out;
  };
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
  const blockOf = (el) => { let e = el.parentElement; while (e && /^(inline|contents)$/.test(getComputedStyle(e).display)) e = e.parentElement; return e; };
  // The atomic inline a text node belongs to, below `block` (null: the block's own line text).
  const atomicOf = (t, block) => { for (let e = t.parentElement; e && e !== block; e = e.parentElement) if (ATOMIC.test(getComputedStyle(e).display)) return e; return null; };
  const lineTexts = new Map();
  // The line around a component: the nearest fragment of its block's own text overlapping its middle.
  const lineAround = (el, box) => {
    const block = blockOf(el);
    if (!block) return null;
    if (!lineTexts.has(block)) lineTexts.set(block, texts(block, (t) => atomicOf(t, block) === null).flatMap(fragments));
    const mid = (box.top + box.bottom) / 2;
    return lineTexts.get(block).filter((f) => f.rect.top <= mid && f.rect.bottom >= mid)
      .sort((a, b) => Math.min(Math.abs(a.rect.left - box.right), Math.abs(a.rect.right - box.left)) - Math.min(Math.abs(b.rect.left - box.right), Math.abs(b.rect.right - box.left)))[0] ?? null;
  };
  const out = [];
  for (const el of root.querySelectorAll("*")) {
    if (!ATOMIC.test(getComputedStyle(el).display) || el.closest(SKIP) || el.matches(BOXES) || !shown(el)) continue;
    const own = texts(el, () => true).map(fragment).find(Boolean);
    if (!own) continue;
    const box = el.getBoundingClientRect();
    const lh = parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.5;
    if (box.height > 1.8 * lh + 8) continue; // wraps: more than one line
    const line = lineAround(el, box);
    if (!line) continue;
    const offset = Math.round((own.baseline - line.baseline) * 100) / 100;
    if (debug || Math.abs(offset) > tolerance)
      out.push({ selector: describe(el), text: el.textContent.trim().replace(/\s+/g, " ").slice(0, 40), offset, ok: Math.abs(offset) <= tolerance });
  }
  // A mark beside a name is centered on the name's cap height: its middle within `markTolerance`
  // px of half the cap height above the name's baseline (cap height from canvas metrics, "H").
  const caps = new Map();
  const capHeight = (el) => {
    const s = getComputedStyle(el);
    const font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    if (!caps.has(font)) { g.font = font; caps.set(font, g.measureText("H").actualBoundingBoxAscent); }
    return caps.get(font);
  };
  for (const mark of root.querySelectorAll(".who > .mark")) {
    if (!shown(mark)) continue;
    const name = [...mark.parentElement.children].find((c) => c !== mark && !c.matches(SKIP) && c.textContent.trim());
    const t = name && texts(name, () => true)[0];
    const fs = t ? fragments(t) : [];
    const f = fs[0];
    // A name that wraps: the mark goes with the whole block, not one line of it.
    if (!f || fs.some((q) => Math.abs(q.rect.top - f.rect.top) > 1)) continue;
    const m = mark.getBoundingClientRect();
    const offset = Math.round(((m.top + m.bottom) / 2 - (f.baseline - capHeight(t.parentElement) / 2)) * 100) / 100;
    if (debug || Math.abs(offset) > markTolerance)
      out.push({ selector: describe(mark), text: `mark beside "${t.nodeValue.trim().slice(0, 30)}"`, offset, mark: true, ok: Math.abs(offset) <= markTolerance });
  }
  // A count beside text (a heading's, a tab's) is a box like a mark, and so is an icon in a line of
  // text (an svg beside its label, decorative or not): centered on the cap height of the text
  // beside it. An icon with no text in its line (an icon-only button) has nothing to center on.
  const icons = [...root.querySelectorAll("svg")].filter((svg) => !svg.parentElement.closest("svg, .mark, .sr-only, [hidden]") && svg.getBoundingClientRect().height <= 24);
  for (const box of [...root.querySelectorAll(BOXES), ...icons]) {
    if (box.matches(BOXES) && box.closest(SKIP)) continue;
    if (!shown(box)) continue;
    const b = box.getBoundingClientRect();
    const line = lineAround(box, b);
    if (!line) continue;
    const offset = Math.round(((b.top + b.bottom) / 2 - (line.baseline - capHeight(line.el) / 2)) * 100) / 100;
    if (debug || Math.abs(offset) > markTolerance)
      out.push({ selector: describe(box), text: box.matches("svg") ? `icon beside "${line.text.slice(0, 20)}"` : `count "${box.textContent.trim().slice(0, 20)}"`, offset, mark: true, ok: Math.abs(offset) <= markTolerance });
  }
  return out;
}

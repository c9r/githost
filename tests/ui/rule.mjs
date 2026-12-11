// Checks the UI gate makes in the DOM (tests/ui/run.mjs evaluates them in the page). Each one
// measures a defect, something a reader of the page would call broken whatever the design is; none
// prescribes a look (which shapes, how state is shown, which colors or weights), which is the
// designer's call and is held by the screenshot baselines once committed. Self-contained: every
// function here is serialized into the page.

// Horizontal overflow: the page is wider than its viewport, so a phone scrolls sideways (WCAG
// 1.4.10 Reflow at 390px). `overflowRule()` returns null when the page fits, else
// { width, scrollWidth, culprits }: up to five of the deepest elements whose right edge passes the
// viewport, to say where to look.
export function overflowRule() {
  const width = document.documentElement.clientWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  if (scrollWidth <= width) return null;
  const describe = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      if (e.id) { parts.unshift(`${e.tagName.toLowerCase()}#${e.id}`); break; }
      parts.unshift(e.tagName.toLowerCase() + [...e.classList].slice(0, 2).map((c) => `.${c}`).join(""));
    }
    return parts.join(" > ");
  };
  const over = [...document.body.querySelectorAll("*")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.right + window.scrollX > width + 0.5;
  });
  // The deepest: those with no overflowing descendant.
  const culprits = over.filter((el) => !over.some((o) => o !== el && el.contains(o))).slice(0, 5)
    .map((el) => `${describe(el)} (right edge ${Math.round(el.getBoundingClientRect().right + window.scrollX)}px)`);
  return { width, scrollWidth, culprits };
}

// The baseline rule (the owner's): an inline component in running text (a name, a ref, an oid, a
// chip, a state label: any atomic inline, inline-block/-flex/-grid, with text of its own) sits with
// its text on the baseline of the line around it, within `tolerance` px. Read-only, from Range
// rects: a text fragment's client rect starts at its font's ascent above the baseline, so
// baseline = rect.top + ascent, the ascent read from canvas metrics for the computed font (rounded,
// as layout rounds it). A mark (the identity square or circle) is centered on its own by the same
// rule and is skipped. Multi-line components are skipped (their baseline is their last line's).
//
// It also checks that a box in a line sits on that line: a mark beside a name (`.who > .mark`), a
// count beside text (`.counter`, `.count`) and an icon in a line of text (an `svg` up to 24px) has
// its middle within `markTolerance` px of the middle of the text's cap height. The tolerance is a
// defect's, not a prescription: 2px lets a box center on the cap height, the x-height or between
// (about 1.3px apart at 14px), and still catches an icon or count that has visibly dropped off its
// line (the self-test plants 3px).
//
// `baselineRule({ scope, tolerance, markTolerance })` returns [{ selector, text, offset, mark? }],
// offset in px (positive: lower than it should be). Self-contained: serialized into the page.
export function baselineRule({ scope, tolerance = 0.5, markTolerance = 2, debug = false } = {}) {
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

// Checks the UI gate makes in the DOM (tests/ui/run.ts evaluates them in the page). Each one
// measures a defect, something a reader of the page would call broken whatever the design is; none
// prescribes a look (which shapes, how state is shown, which colors or weights), which is the
// designer's call and is held by the screenshot baselines once committed. Self-contained: every
// function here is serialized into the page.
//
// The types below are erased; the functions use nothing else from this module, not even each other.

/** What overflowRule() reports when the page is wider than its viewport. */
export interface Overflow { width: number; scrollWidth: number; culprits: string[] }

/** One component off its line (or, with `debug`, every one measured: `ok` says which). */
export interface Violation { selector: string; text: string; offset: number; ok: boolean; mark?: boolean; row?: boolean }

export interface BaselineOptions { scope?: string; tolerance?: number; markTolerance?: number; debug?: boolean }

/** A child's outer margin beside its parent's gap (marginsRule). */
export interface Margin { selector: string; parent: string; margin: number; gap: number }

// Horizontal overflow: the page is wider than its viewport, so a phone scrolls sideways (WCAG
// 1.4.10 Reflow at 390px). `overflowRule()` returns null when the page fits, else
// { width, scrollWidth, culprits }: up to five of the deepest elements whose right edge passes the
// viewport, to say where to look.
export function overflowRule(): Overflow | null {
  const width = document.documentElement.clientWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  if (scrollWidth <= width) return null;
  const describe = (el: Element): string => {
    const parts: string[] = [];
    for (let e: Element | null = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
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
// And the texts of a row share a baseline: in a flex row every child is a flex item, so a label
// centered on a chip or avatar beside it (Blame's "Pushed by", the owner's second note) is no inline
// in a line, and the first check never sees it; the row pass compares the items' texts directly.
//
// `baselineRule({ scope, tolerance, markTolerance })` returns [{ selector, text, offset, mark?, row? }],
// offset in px (positive: lower than it should be). Self-contained: serialized into the page.
export function baselineRule({ scope, tolerance = 0.5, markTolerance = 2, debug = false }: BaselineOptions = {}): Violation[] {
  const root = scope !== undefined && scope !== "" ? document.querySelector(scope) : document.body;
  if (!root) throw new Error(`baselineRule: no ${scope}`);
  const g = document.createElement("canvas").getContext("2d");
  if (!g) throw new Error("baselineRule: no 2d canvas");
  const ascents = new Map<string, number>();
  const ascent = (el: Element): number => {
    const s = getComputedStyle(el);
    const font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    let a = ascents.get(font);
    if (a === undefined) { g.font = font; a = Math.round(g.measureText("x").fontBoundingBoxAscent); ascents.set(font, a); }
    return a;
  };
  const ATOMIC = /^inline-(block|flex|grid|table)$/;
  const SKIP = ".mark, .sr-only, svg, script, style, template, [hidden], [aria-hidden='true']";
  // Boxes beside text with no text of their own, checked against the cap height below: icons only.
  // A count is text in the line (its figures on the baseline), checked as every inline component.
  const BOXES = ":not(*)";
  const describe = (el: Element): string => {
    const parts: string[] = [];
    for (let e: Element | null = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      if (e.id) { parts.unshift(`${e.tagName.toLowerCase()}#${e.id}`); break; }
      parts.unshift(e.tagName.toLowerCase() + [...e.classList].slice(0, 2).map((c) => `.${c}`).join(""));
    }
    return parts.join(" > ");
  };
  // A text fragment: its rect, its baseline, the element it is in and its text.
  interface Fragment { rect: DOMRect; baseline: number; el: Element; text: string }
  // A text node's first fragment: its rect and its baseline.
  const fragment = (t: Text): { rect: DOMRect; baseline: number } | null => {
    const r = document.createRange();
    r.selectNodeContents(t);
    const rect = [...r.getClientRects()].find((q) => q.width > 0 && q.height > 0);
    const el = t.parentElement;
    return rect && el ? { rect, baseline: rect.top + ascent(el) } : null;
  };
  // Every fragment of a text node (one per line it runs over).
  const fragments = (t: Text): Fragment[] => {
    const r = document.createRange();
    r.selectNodeContents(t);
    const el = t.parentElement;
    if (!el) return [];
    const a = ascent(el);
    return [...r.getClientRects()].filter((q) => q.width > 0 && q.height > 0).map((rect) => ({ rect, baseline: rect.top + a, el, text: t.data.trim() }));
  };
  const texts = (el: Element, filter: (t: Text) => boolean): Text[] => {
    const out: Text[] = [];
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (n) => {
      const t = n as Text;
      return t.data.trim() !== "" && !t.parentElement?.closest(SKIP) && filter(t) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    } });
    for (let t = w.nextNode(); t; t = w.nextNode()) out.push(t as Text);
    return out;
  };
  const shown = (el: Element): boolean => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
  const blockOf = (el: Element): Element | null => { let e = el.parentElement; while (e && /^(inline|contents)$/.test(getComputedStyle(e).display)) e = e.parentElement; return e; };
  // The atomic inline a text node belongs to, below `block` (null: the block's own line text).
  const atomicOf = (t: Text, block: Element): Element | null => { for (let e = t.parentElement; e && e !== block; e = e.parentElement) if (ATOMIC.test(getComputedStyle(e).display)) return e; return null; };
  const lineTexts = new Map<Element, Fragment[]>();
  // The line around a component: the nearest fragment of its block's own text overlapping its middle.
  const lineAround = (el: Element, box: DOMRect): Fragment | null => {
    const block = blockOf(el);
    if (!block) return null;
    let line = lineTexts.get(block);
    if (!line) { line = texts(block, (t) => atomicOf(t, block) === null).flatMap(fragments); lineTexts.set(block, line); }
    const mid = (box.top + box.bottom) / 2;
    return line.filter((f) => f.rect.top <= mid && f.rect.bottom >= mid)
      .sort((a, b) => Math.min(Math.abs(a.rect.left - box.right), Math.abs(a.rect.right - box.left)) - Math.min(Math.abs(b.rect.left - box.right), Math.abs(b.rect.right - box.left)))[0] ?? null;
  };
  const out: Violation[] = [];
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
      out.push({ selector: describe(el), text: (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40), offset, ok: Math.abs(offset) <= tolerance });
  }
  // Rows (the owner's second note): in a flex row every child is a flex item, so the check above,
  // which compares an inline component with its line's own text, never sees "Pushed by" centered on
  // a chip beside it. Here the texts of a row's items share a baseline: in each flex container laid
  // out as a row, items on the same line (their boxes overlap vertically) whose own text is one line
  // are compared with the line's first such item. Boxes (marks, discs, counts, icons) are centered by
  // the check below, not here; controls (buttons, fields) center on their own box, as GitHub's do.
  const CONTROL = "button, .btn, input, select, textarea, [role='button'], summary";
  for (const row of root.querySelectorAll("*")) {
    const s = getComputedStyle(row);
    if (!/^(inline-)?flex$/.test(s.display) || !s.flexDirection.startsWith("row") || row.closest(SKIP) || !shown(row)) continue;
    const items: { rect: DOMRect; baseline: number; text: string; el: Element }[] = [];
    // Items: element children, and the row's own text runs (anonymous flex items).
    for (const c of row.childNodes) {
      if (c.nodeType === 3) {
        const t = c as Text;
        if (!t.data.trim()) continue;
        const f = fragments(t);
        if (f.length === 1) items.push({ rect: f[0].rect, baseline: f[0].baseline, text: f[0].text, el: row });
        continue;
      }
      // A superscript or subscript (a footnote's number) is off the baseline by design.
      if (c.nodeType !== 1) continue;
      const n = c as Element;
      if (n.matches(SKIP) || n.matches(BOXES) || n.matches(CONTROL) || n.matches("sup, sub") || n.querySelector(CONTROL) || !shown(n)) continue;
      const own = texts(n, () => true);
      if (!own.length) continue;
      const fs = own.flatMap(fragments);
      const box = n.getBoundingClientRect();
      const lh = parseFloat(getComputedStyle(n).lineHeight) || parseFloat(getComputedStyle(n).fontSize) * 1.5;
      if (!fs.length || box.height > 1.8 * lh + 8 || fs.some((q) => Math.abs(q.baseline - fs[0].baseline) > 1)) continue; // more than one line
      items.push({ rect: box, baseline: fs[0].baseline, text: fs[0].text, el: n });
    }
    if (items.length < 2) continue;
    const lines: (typeof items)[] = [];
    for (const it of items) {
      const line = lines.find((l) => l[0].rect.top < it.rect.bottom && it.rect.top < l[0].rect.bottom);
      if (line) line.push(it); else lines.push([it]);
    }
    for (const line of lines) for (const it of line.slice(1)) {
      const offset = Math.round((it.baseline - line[0].baseline) * 100) / 100;
      if (debug || Math.abs(offset) > tolerance)
        out.push({ selector: describe(it.el === row ? row : it.el), text: `"${it.text.slice(0, 24)}" beside "${line[0].text.slice(0, 24)}" in a row`, offset, row: true, ok: Math.abs(offset) <= tolerance });
    }
  }
  // A mark beside a name is centered on the name's cap height: its middle within `markTolerance`
  // px of half the cap height above the name's baseline (cap height from canvas metrics, "H").
  const caps = new Map<string, number>();
  const capHeight = (el: Element): number => {
    const s = getComputedStyle(el);
    const font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    let c = caps.get(font);
    if (c === undefined) { g.font = font; c = g.measureText("H").actualBoundingBoxAscent; caps.set(font, c); }
    return c;
  };
  for (const mark of root.querySelectorAll(".who > .mark")) {
    if (!shown(mark)) continue;
    const name = [...(mark.parentElement?.children ?? [])].find((c) => c !== mark && !c.matches(SKIP) && (c.textContent ?? "").trim() !== "");
    const t: Text | undefined = name ? texts(name, () => true)[0] : undefined;
    const fs = t ? fragments(t) : [];
    const f = fs.at(0);
    // A name that wraps: the mark goes with the whole block, not one line of it.
    if (!f || fs.some((q) => Math.abs(q.rect.top - f.rect.top) > 1)) continue;
    const m = mark.getBoundingClientRect();
    const offset = Math.round(((m.top + m.bottom) / 2 - (f.baseline - capHeight(f.el) / 2)) * 100) / 100;
    if (debug || Math.abs(offset) > markTolerance)
      out.push({ selector: describe(mark), text: `mark beside "${f.text.slice(0, 30)}"`, offset, mark: true, ok: Math.abs(offset) <= markTolerance });
  }
  // A count beside text (a heading's, a tab's) is a box like a mark, and so is an icon in a line of
  // text (an svg beside its label, decorative or not): centered on the cap height of the text
  // beside it. An icon with no text in its line (an icon-only button) has nothing to center on.
  const icons = [...root.querySelectorAll("svg")].filter((svg) => !svg.parentElement?.closest("svg, .mark, .sr-only, [hidden]") && svg.getBoundingClientRect().height <= 24);
  for (const box of [...root.querySelectorAll(BOXES), ...icons]) {
    if (box.matches(BOXES) && box.closest(SKIP)) continue;
    if (!shown(box)) continue;
    const b = box.getBoundingClientRect();
    const line = lineAround(box, b);
    if (!line) continue;
    const offset = Math.round(((b.top + b.bottom) / 2 - (line.baseline - capHeight(line.el) / 2)) * 100) / 100;
    if (debug || Math.abs(offset) > markTolerance)
      out.push({ selector: describe(box), text: box.matches("svg") ? `icon beside "${line.text.slice(0, 20)}"` : `count "${(box.textContent ?? "").trim().slice(0, 20)}"`, offset, mark: true, ok: Math.abs(offset) <= markTolerance });
  }
  return out;
}

// Doubled spacing (a probe, `--rule margins`, not a gate check): a child with its own outer margin
// inside a flex or grid parent that spaces its children with a gap. Margins don't collapse with a
// gap, so the two add (components own no outer margin: design-director, 2026-12-12). Returns
// [{ selector, parent, margin, gap }] for margins along the parent's spacing axis between siblings.
export function marginsRule(): Margin[] {
  const describe = (el: Element): string => {
    const parts: string[] = [];
    for (let e: Element | null = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      if (e.id) { parts.unshift(`${e.tagName.toLowerCase()}#${e.id}`); break; }
      parts.unshift(e.tagName.toLowerCase() + [...e.classList].slice(0, 2).map((c) => `.${c}`).join(""));
    }
    return parts.join(" > ");
  };
  const out: Margin[] = [];
  for (const parent of document.body.querySelectorAll("*")) {
    const s = getComputedStyle(parent);
    const flex = /flex$/.test(s.display), grid = /grid$/.test(s.display);
    if (!flex && !grid) continue;
    const column = grid || s.flexDirection.startsWith("column");
    const gap = parseFloat(column ? s.rowGap : s.columnGap) || 0;
    if (!gap) continue;
    const kids = [...parent.children].filter((k) => { const c = getComputedStyle(k); return c.display !== "none" && c.position !== "absolute" && c.position !== "fixed"; });
    kids.forEach((k, i) => {
      const c = getComputedStyle(k);
      const before = i > 0 ? parseFloat(column ? c.marginTop : c.marginLeft) || 0 : 0;
      const after = i < kids.length - 1 ? parseFloat(column ? c.marginBottom : c.marginRight) || 0 : 0;
      const m = Math.max(before, after);
      if (m > 0) out.push({ selector: describe(k), parent: describe(parent), margin: m, gap });
    });
  }
  return out;
}

// Checks the UI gate makes in the DOM (tests/ui/run.ts evaluates them in the page). Each one
// measures a defect, something a reader of the page would call broken whatever the design is; none
// prescribes a look (which shapes, how state is shown, which colors or weights), which is the
// designer's call and is held by the screenshot baselines once committed. Self-contained: every
// function here is serialized into the page.
//
// The types below are erased; the functions use nothing else from this module, not even each other.

/** What overflowRule() reports when the page is wider than its viewport. */
export interface Overflow {
  width: number;
  scrollWidth: number;
  culprits: string[];
}

/** One component off its line (or, with `debug`, every one measured: `ok` says which). */
export interface Violation {
  selector: string;
  text: string;
  offset: number;
  ok: boolean;
  mark?: boolean;
  row?: boolean;
}

export interface BaselineOptions {
  scope?: string;
  tolerance?: number;
  markTolerance?: number;
  debug?: boolean;
}

/** A child's outer margin beside its parent's gap (marginsRule). */
export interface Margin {
  selector: string;
  parent: string;
  margin: number;
  gap: number;
}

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
    for (
      let e: Element | null = el;
      e !== null && e !== document.body && parts.length < 4;
      e = e.parentElement
    ) {
      if (e.id !== "") {
        parts.unshift(`${e.tagName.toLowerCase()}#${e.id}`);
        break;
      }
      parts.unshift(
        e.tagName.toLowerCase() +
          [...e.classList]
            .slice(0, 2)
            .map((c) => `.${c}`)
            .join(""),
      );
    }
    return parts.join(" > ");
  };
  const over = [...document.body.querySelectorAll("*")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.right + window.scrollX > width + 0.5;
  });
  // The deepest: those with no overflowing descendant.
  const culprits = over
    .filter((el) => !over.some((o) => o !== el && el.contains(o)))
    .slice(0, 5)
    .map(
      (el) =>
        `${describe(el)} (right edge ${Math.round(el.getBoundingClientRect().right + window.scrollX)}px)`,
    );
  return { width, scrollWidth, culprits };
}

// The baseline rule (the owner's): an inline component in running text (a name, a ref, an oid, a
// chip, a state label: any atomic inline, inline-block/-flex/-grid, with text of its own) sits with
// its text on the baseline of the line around it, within `tolerance` px. Baselines are measured,
// the same way in every engine: a zero-size inline-block put before a text sits on that text's
// baseline, so each text node's ascent is that marker's bottom less its first fragment's top, and a
// fragment's baseline is its top plus that ascent. (Reading the ascent from canvas metrics instead
// was right in Chromium and up to a pixel off in WebKit, which rounds a fragment's rect differently
// at small sizes.) The markers go in all at once, are read in one layout and come out again; a text
// that is a flex or grid item of its own is wrapped in a span for the reading, as its anonymous item
// would be. A mark (the identity square or circle) is centered on its own by the same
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
export function baselineRule({
  scope,
  tolerance = 0.5,
  markTolerance = 2,
  debug = false,
}: BaselineOptions = {}): Violation[] {
  const root =
    scope !== undefined && scope !== ""
      ? document.querySelector(scope)
      : document.body;
  if (root === null) throw new Error(`baselineRule: no ${scope}`);
  const g = document.createElement("canvas").getContext("2d");
  if (g === null) throw new Error("baselineRule: no 2d canvas");
  const ascents = new Map<string, number>();
  const ascent = (el: Element): number => {
    const s = getComputedStyle(el);
    const font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    let a = ascents.get(font);
    if (a === undefined) {
      g.font = font;
      a = Math.round(g.measureText("x").fontBoundingBoxAscent);
      ascents.set(font, a);
    }
    return a;
  };
  const ATOMIC = /^inline-(block|flex|grid|table)$/;
  const SKIP =
    ".mark, .sr-only, [data-ui-hidden], svg, script, style, template, [hidden], [aria-hidden='true']";
  // Measured ascents, by text node (see above).
  const measured = new Map<Text, number>();
  {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (t) =>
        (t.nodeValue ?? "").trim() !== "" &&
        t.parentElement !== null &&
        t.parentElement.checkVisibility() &&
        t.parentElement.closest("script, style, template, svg") === null
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT,
    });
    const probes: { t: Text; p: HTMLElement }[] = [];
    for (let t = w.nextNode(); t !== null; t = w.nextNode())
      if (t instanceof Text && t.parentElement !== null)
        probes.push({ t, p: t.parentElement });
    const placed = probes.map(({ t, p }) => {
      let wrap: HTMLSpanElement | null = null;
      if (/(^|-)(flex|grid)$/.test(getComputedStyle(p).display)) {
        wrap = document.createElement("span");
        p.insertBefore(wrap, t);
        wrap.append(t);
      }
      const m = document.createElement("i");
      m.style.cssText =
        "display:inline-block;width:0;height:0;margin:0;padding:0;border:0;vertical-align:baseline;position:static;float:none";
      (wrap ?? p).insertBefore(m, t);
      return { t, m, wrap };
    });
    for (const { t, m } of placed) {
      const r = document.createRange();
      r.selectNodeContents(t);
      const q = [...r.getClientRects()].find(
        (q) => q.width > 0 && q.height > 0,
      );
      // A marker can stay at the end of the line before while its text wraps to the next: then it
      // isn't on the text's first line, and the canvas ascent stands in.
      const b = m.getBoundingClientRect().bottom;
      if (q !== undefined && b > q.top && b <= q.bottom)
        measured.set(t, b - q.top);
    }
    for (const { t, m, wrap } of placed) {
      m.remove();
      if (wrap !== null) wrap.replaceWith(t);
    }
  }
  const ascentOf = (t: Text): number =>
    measured.get(t) ?? (t.parentElement !== null ? ascent(t.parentElement) : 0);
  // Boxes beside text with no text of their own, checked against the cap height below: icons only.
  // A count is text in the line (its figures on the baseline), checked as every inline component.
  const BOXES = ":not(*)";
  const describe = (el: Element): string => {
    const parts: string[] = [];
    for (
      let e: Element | null = el;
      e !== null && e !== document.body && parts.length < 4;
      e = e.parentElement
    ) {
      if (e.id !== "") {
        parts.unshift(`${e.tagName.toLowerCase()}#${e.id}`);
        break;
      }
      parts.unshift(
        e.tagName.toLowerCase() +
          [...e.classList]
            .slice(0, 2)
            .map((c) => `.${c}`)
            .join(""),
      );
    }
    return parts.join(" > ");
  };
  // A text fragment: its rect, its baseline, the element it is in and its text.
  interface Fragment {
    rect: DOMRect;
    baseline: number;
    el: Element;
    text: string;
  }
  // A text node's first fragment: its rect and its baseline.
  const fragment = (t: Text): { rect: DOMRect; baseline: number } | null => {
    const r = document.createRange();
    r.selectNodeContents(t);
    const rect = [...r.getClientRects()].find(
      (q) => q.width > 0 && q.height > 0,
    );
    return rect !== undefined
      ? { rect, baseline: rect.top + ascentOf(t) }
      : null;
  };
  // Every fragment of a text node (one per line it runs over).
  const fragments = (t: Text): Fragment[] => {
    const r = document.createRange();
    r.selectNodeContents(t);
    const el = t.parentElement;
    if (el === null) return [];
    const a = ascentOf(t);
    return [...r.getClientRects()]
      .filter((q) => q.width > 0 && q.height > 0)
      .map((rect) => ({
        rect,
        baseline: rect.top + a,
        el,
        text: t.data.trim(),
      }));
  };
  const texts = (el: Element, filter: (t: Text) => boolean): Text[] => {
    const out: Text[] = [];
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const t = n as Text;
        return t.data.trim() !== "" &&
          (t.parentElement === null ||
            t.parentElement.closest(SKIP) === null) &&
          filter(t)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT;
      },
    });
    for (let t = w.nextNode(); t !== null; t = w.nextNode())
      out.push(t as Text);
    return out;
  };
  // A computed line-height in px, or 1.5 times the font size where it isn't a number ("normal") or is 0.
  const lineHeight = (el: Element): number => {
    const s = getComputedStyle(el);
    const lh = parseFloat(s.lineHeight);
    return Number.isNaN(lh) || lh === 0 ? parseFloat(s.fontSize) * 1.5 : lh;
  };
  const shown = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    return (
      r.width > 0 &&
      r.height > 0 &&
      getComputedStyle(el).visibility === "visible"
    );
  };
  const blockOf = (el: Element): Element | null => {
    let e = el.parentElement;
    while (
      e !== null &&
      /^(inline|contents)$/.test(getComputedStyle(e).display)
    )
      e = e.parentElement;
    return e;
  };
  // The atomic inline a text node belongs to, below `block` (null: the block's own line text).
  const atomicOf = (t: Text, block: Element): Element | null => {
    for (
      let e = t.parentElement;
      e !== null && e !== block;
      e = e.parentElement
    )
      if (ATOMIC.test(getComputedStyle(e).display)) return e;
    return null;
  };
  const lineTexts = new Map<Element, Fragment[]>();
  // The line around a component: the nearest fragment of its block's own text overlapping its middle.
  const lineAround = (el: Element, box: DOMRect): Fragment | null => {
    const block = blockOf(el);
    if (block === null) return null;
    let line = lineTexts.get(block);
    if (line === undefined) {
      line = texts(block, (t) => atomicOf(t, block) === null).flatMap(
        fragments,
      );
      lineTexts.set(block, line);
    }
    const mid = (box.top + box.bottom) / 2;
    return (
      line
        .filter((f) => f.rect.top <= mid && f.rect.bottom >= mid)
        .sort(
          (a, b) =>
            Math.min(
              Math.abs(a.rect.left - box.right),
              Math.abs(a.rect.right - box.left),
            ) -
            Math.min(
              Math.abs(b.rect.left - box.right),
              Math.abs(b.rect.right - box.left),
            ),
        )[0] ?? null
    );
  };
  const out: Violation[] = [];
  for (const el of root.querySelectorAll("*")) {
    if (
      !ATOMIC.test(getComputedStyle(el).display) ||
      el.closest(SKIP) !== null ||
      el.matches(BOXES) ||
      !shown(el)
    )
      continue;
    const own = texts(el, () => true)
      .map(fragment)
      .find((f) => f !== null);
    if (own === undefined) continue;
    const box = el.getBoundingClientRect();
    const lh = lineHeight(el);
    if (box.height > 1.8 * lh + 8) continue; // wraps: more than one line
    const line = lineAround(el, box);
    if (line === null) continue;
    const offset = Math.round((own.baseline - line.baseline) * 100) / 100;
    if (debug || Math.abs(offset) > tolerance)
      out.push({
        selector: describe(el),
        text: el.textContent.trim().replace(/\s+/g, " ").slice(0, 40),
        offset,
        ok: Math.abs(offset) <= tolerance,
      });
  }
  // Rows (the owner's second note): in a flex row every child is a flex item, so the check above,
  // which compares an inline component with its line's own text, never sees "Pushed by" centered on
  // a chip beside it. Here the texts of a row's items share a baseline: in each flex container laid
  // out as a row, items on the same line (their boxes overlap vertically) whose own text is one line
  // are compared with the line's first such item. Boxes (marks, discs, counts, icons) are centered by
  // the check below, not here; controls (buttons, fields) center on their own box, as GitHub's do.
  const CONTROL =
    "button, .btn, input, select, textarea, [role='button'], summary";
  for (const row of root.querySelectorAll("*")) {
    const s = getComputedStyle(row);
    if (
      !/^(inline-)?flex$/.test(s.display) ||
      !s.flexDirection.startsWith("row") ||
      row.closest(SKIP) !== null ||
      !shown(row)
    )
      continue;
    const items: {
      rect: DOMRect;
      baseline: number;
      text: string;
      el: Element;
    }[] = [];
    // Items: element children, and the row's own text runs (anonymous flex items).
    for (const c of row.childNodes) {
      if (c.nodeType === 3) {
        const t = c as Text;
        if (t.data.trim() === "") continue;
        const [only, ...more] = fragments(t);
        if (only !== undefined && more.length === 0)
          items.push({
            rect: only.rect,
            baseline: only.baseline,
            text: only.text,
            el: row,
          });
        continue;
      }
      // A superscript or subscript (a footnote's number) is off the baseline by design.
      if (c.nodeType !== 1) continue;
      const n = c as Element;
      if (
        n.matches(SKIP) ||
        n.matches(BOXES) ||
        n.matches(CONTROL) ||
        n.matches("sup, sub") ||
        n.querySelector(CONTROL) !== null ||
        !shown(n)
      )
        continue;
      const own = texts(n, () => true);
      if (own.length === 0) continue;
      const fs = own.flatMap(fragments);
      const first = fs[0];
      const box = n.getBoundingClientRect();
      const lh = lineHeight(n);
      if (
        first === undefined ||
        box.height > 1.8 * lh + 8 ||
        fs.some((q) => Math.abs(q.baseline - first.baseline) > 1)
      )
        continue; // more than one line
      items.push({
        rect: box,
        baseline: first.baseline,
        text: first.text,
        el: n,
      });
    }
    if (items.length < 2) continue;
    const lines: (typeof items)[] = [];
    for (const it of items) {
      const line = lines.find((l) => {
        const head = l[0];
        return (
          head !== undefined &&
          head.rect.top < it.rect.bottom &&
          it.rect.top < head.rect.bottom
        );
      });
      if (line !== undefined) line.push(it);
      else lines.push([it]);
    }
    for (const [head, ...rest] of lines) {
      if (head === undefined) continue;
      for (const it of rest) {
        const offset = Math.round((it.baseline - head.baseline) * 100) / 100;
        if (debug || Math.abs(offset) > tolerance)
          out.push({
            selector: describe(it.el === row ? row : it.el),
            text: `"${it.text.slice(0, 24)}" beside "${head.text.slice(0, 24)}" in a row`,
            offset,
            row: true,
            ok: Math.abs(offset) <= tolerance,
          });
      }
    }
  }
  // A mark beside a name is centered on the name's cap height: its middle within `markTolerance`
  // px of half the cap height above the name's baseline (cap height from canvas metrics, "H").
  const caps = new Map<string, number>();
  const capHeight = (el: Element): number => {
    const s = getComputedStyle(el);
    const font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    let c = caps.get(font);
    if (c === undefined) {
      g.font = font;
      c = g.measureText("H").actualBoundingBoxAscent;
      caps.set(font, c);
    }
    return c;
  };
  for (const mark of root.querySelectorAll(".who > .mark")) {
    if (!shown(mark)) continue;
    const name = [...(mark.parentElement?.children ?? [])].find(
      (c) => c !== mark && !c.matches(SKIP) && c.textContent.trim() !== "",
    );
    const t: Text | undefined =
      name !== undefined ? texts(name, () => true)[0] : undefined;
    const fs = t !== undefined ? fragments(t) : [];
    const f = fs.at(0);
    // A name that wraps: the mark goes with the whole block, not one line of it.
    if (
      f === undefined ||
      fs.some((q) => Math.abs(q.rect.top - f.rect.top) > 1)
    )
      continue;
    // A mark with a letter sits by its letter: the letter on the name's baseline (docs/contributing/ui.md
    // "Baselines"), within `tolerance`. A mark without one (a picture) centers on the cap height.
    const letter =
      mark.childNodes.length > 0
        ? (() => {
            const w = document.createTreeWalker(mark, NodeFilter.SHOW_TEXT);
            for (let x = w.nextNode(); x !== null; x = w.nextNode())
              if (x instanceof Text && x.data.trim() !== "") return x;
            return null;
          })()
        : null;
    const lf =
      letter !== null && measured.has(letter) ? fragment(letter) : null;
    if (lf !== null) {
      const offset = Math.round((lf.baseline - f.baseline) * 100) / 100;
      if (debug || Math.abs(offset) > tolerance)
        out.push({
          selector: describe(mark),
          text: `mark's letter beside "${f.text.slice(0, 30)}"`,
          offset,
          ok: Math.abs(offset) <= tolerance,
        });
      continue;
    }
    const m = mark.getBoundingClientRect();
    const offset =
      Math.round(
        ((m.top + m.bottom) / 2 - (f.baseline - capHeight(f.el) / 2)) * 100,
      ) / 100;
    if (debug || Math.abs(offset) > markTolerance)
      out.push({
        selector: describe(mark),
        text: `mark beside "${f.text.slice(0, 30)}"`,
        offset,
        mark: true,
        ok: Math.abs(offset) <= markTolerance,
      });
  }
  // A count beside text (a heading's, a tab's) is a box like a mark, and so is an icon in a line of
  // text (an svg beside its label, decorative or not): centered on the cap height of the text
  // beside it. An icon with no text in its line (an icon-only button) has nothing to center on.
  const icons = [...root.querySelectorAll("svg")].filter(
    (svg) =>
      (svg.parentElement === null ||
        svg.parentElement.closest(
          "svg, .mark, .sr-only, [data-ui-hidden], [hidden]",
        ) === null) &&
      svg.getBoundingClientRect().height <= 24,
  );
  for (const box of [...root.querySelectorAll(BOXES), ...icons]) {
    if (box.matches(BOXES) && box.closest(SKIP) !== null) continue;
    if (!shown(box)) continue;
    const b = box.getBoundingClientRect();
    const line = lineAround(box, b);
    if (line === null) continue;
    const offset =
      Math.round(
        ((b.top + b.bottom) / 2 - (line.baseline - capHeight(line.el) / 2)) *
          100,
      ) / 100;
    if (debug || Math.abs(offset) > markTolerance)
      out.push({
        selector: describe(box),
        text: box.matches("svg")
          ? `icon beside "${line.text.slice(0, 20)}"`
          : `count "${box.textContent.trim().slice(0, 20)}"`,
        offset,
        mark: true,
        ok: Math.abs(offset) <= markTolerance,
      });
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
    for (
      let e: Element | null = el;
      e !== null && e !== document.body && parts.length < 4;
      e = e.parentElement
    ) {
      if (e.id !== "") {
        parts.unshift(`${e.tagName.toLowerCase()}#${e.id}`);
        break;
      }
      parts.unshift(
        e.tagName.toLowerCase() +
          [...e.classList]
            .slice(0, 2)
            .map((c) => `.${c}`)
            .join(""),
      );
    }
    return parts.join(" > ");
  };
  // A computed length in px, 0 where it isn't a number ("normal", "auto").
  const px = (v: string): number => {
    const n = parseFloat(v);
    return Number.isNaN(n) ? 0 : n;
  };
  const out: Margin[] = [];
  for (const parent of document.body.querySelectorAll("*")) {
    const s = getComputedStyle(parent);
    const flex = /flex$/.test(s.display),
      grid = /grid$/.test(s.display);
    if (!flex && !grid) continue;
    const column = grid || s.flexDirection.startsWith("column");
    const gap = px(column ? s.rowGap : s.columnGap);
    if (gap === 0) continue;
    const kids = [...parent.children].filter((k) => {
      const c = getComputedStyle(k);
      return (
        c.display !== "none" &&
        c.position !== "absolute" &&
        c.position !== "fixed"
      );
    });
    kids.forEach((k, i) => {
      const c = getComputedStyle(k);
      const before = i > 0 ? px(column ? c.marginTop : c.marginLeft) : 0;
      const after =
        i < kids.length - 1 ? px(column ? c.marginBottom : c.marginRight) : 0;
      const m = Math.max(before, after);
      if (m > 0)
        out.push({
          selector: describe(k),
          parent: describe(parent),
          margin: m,
          gap,
        });
    });
  }
  return out;
}

// The inset rule (the owner's, 2026-12-12): a head over a sheet starts where the sheet's content
// starts, and inside a sheet its body starts where its head row does (a first child ruled off
// below it: a box header, a file's name): a row's first mark, icon or critter included, as no row
// hangs its icon in a gutter (the director, 2026-12-12). A sheet is a box with the container radius on the canvas; its heads are the SectionHead,
// description, h2 or h3 run right before it. Each side's start is its first content: a lead box (an
// icon, a mark, a control) if one comes before the first words, else the words. `tolerance` px.
export interface Inset {
  selector: string;
  text: string;
  offset: number;
}
export function insetRule({ tolerance = 0.5 } = {}): Inset[] {
  // The inset is the app shell's (Layout's `main > .page`, --head-inset): a page that composes its
  // own document outside it, as the editorial front page does with heads flush on their text (the
  // design lead, 2026-12-14), sets its own measure, so the rule has nothing to hold it to.
  if (document.querySelector("main > .page") === null) return [];
  // Controls (a choice button, a field) are things you touch, never a sheet.
  const CONTROLS = "input, select, textarea, button, summary, a, .btn";
  const out: Inset[] = [];
  const probe = document.createElement("div");
  probe.style.background = "var(--bg-canvas)";
  document.body.append(probe);
  const canvas = getComputedStyle(probe).backgroundColor;
  probe.remove();
  const HEADS =
    ".sec-head, .section-head, .set-head, .sec-sub, .set-sub, .lede, .ct-h, h2, h3";
  // A list's state (ListState) counts by its box, chosen (a filled pill) or not: the first state
  // starts on the inset either way, so choosing one never moves the row.
  const LEADS =
    ".dot, .rf-choice, .set-icon, .mark, svg, img, input, select, button, .disc, .avatar, .lstate a";
  // A mark is seen by its outermost painted box inside the row: a disc behind an icon, a pill
  // around a label, a callout around its text. A box as wide as the body (a band) is not a mark.
  const painted = (
    e: Element,
    root: Element,
    first: { left: number; text: string },
  ): { left: number; text: string } => {
    const edge = root.getBoundingClientRect().left + 1;
    let out = first;
    for (
      let n: Element | null = e;
      n !== null && n !== root && root.contains(n);
      n = n.parentElement
    ) {
      const s = getComputedStyle(n);
      const q = n.getBoundingClientRect();
      const paint =
        s.backgroundColor !== "rgba(0, 0, 0, 0)" ||
        parseFloat(s.borderLeftWidth) > 0;
      if (paint && q.left > edge && q.left < out.left - 0.5)
        out = {
          left: q.left,
          text: `${first.text} (its ${n.tagName.toLowerCase()}.${[...n.classList][0] ?? ""})`,
        };
    }
    return out;
  };
  const describe = (e: Element): string => {
    const parts: string[] = [];
    for (
      let n: Element | null = e;
      n !== null && n !== document.body && parts.length < 3;
      n = n.parentElement
    ) {
      const cls = [...n.classList].slice(0, 2).join(".");
      parts.unshift(n.tagName.toLowerCase() + (cls !== "" ? `.${cls}` : ""));
    }
    return parts.join(" > ");
  };
  const start = (root: Element): { left: number; text: string } | undefined => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (t) =>
        (t.nodeValue ?? "").trim() !== "" &&
        t.parentElement !== null &&
        t.parentElement.closest(
          ".sr-only, [data-ui-hidden], svg, .mark, [aria-hidden='true'], .swatch",
        ) === null
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT,
    });
    let first: { left: number; text: string } | undefined;
    let from: Element | null = null;
    for (
      let t = w.nextNode();
      t !== null && first === undefined;
      t = w.nextNode()
    ) {
      const r = document.createRange();
      r.selectNodeContents(t);
      const q = [...r.getClientRects()].find(
        (x) => x.width > 0 && x.height > 0,
      );
      if (q !== undefined) {
        first = { left: q.left, text: (t.nodeValue ?? "").trim() };
        from = t.parentElement;
      }
    }
    if (first === undefined) return undefined;
    for (const b of root.querySelectorAll(LEADS)) {
      const q = b.getBoundingClientRect();
      // A closed menu's panel keeps its boxes (content-visibility), so ask what renders.
      if (
        q.width > 0 &&
        q.height > 0 &&
        q.left < first.left &&
        b.checkVisibility()
      ) {
        first = {
          left: q.left,
          text: `${first.text} (its ${b.tagName.toLowerCase()})`,
        };
        from = b;
        break;
      }
    }
    return from === null ? first : painted(from, root, first);
  };
  // A sheet: a surface on the canvas with an edge or a lift (whatever its class or corners). Not an
  // overlay (a menu, a picker), an empty state (centered), a diff or a job log (their line-number
  // gutters) or a file tree (its indents): those have geometry of their own.
  const sheets = [...document.querySelectorAll("main *")].filter((e) => {
    const s = getComputedStyle(e);
    return (
      s.display !== "inline" &&
      s.backgroundColor === canvas &&
      (parseFloat(s.borderTopWidth) > 0 || s.boxShadow !== "none") &&
      !["absolute", "fixed"].includes(s.position) &&
      e.getBoundingClientRect().width > 120 &&
      !e.matches(
        ".blankslate, .menu-panel, .file, .ftree, .ftree *, .file *, .job-log *, " +
          CONTROLS,
      )
    );
  });
  for (const s of sheets) {
    if (sheets.some((o) => o !== s && o.contains(s))) continue;
    const inner = start(s);
    if (inner === undefined) continue;
    // The head row and the body are the first two children that show: a caption kept for screen
    // readers (the list sheet's) or an empty slot comes before them in the markup.
    const [head, body] = [...s.children].filter((c) => {
      const q = c.getBoundingClientRect();
      return q.width > 1 && q.height > 1;
    });
    // A sheet's title goes above it, as its head; a band at its top is a head row (tabs, filters,
    // a file's name and actions), never the bare heading (the director, 2026-12-13).
    if (
      head instanceof HTMLElement &&
      head.matches("h2, h3") &&
      !["rgba(0, 0, 0, 0)", canvas].includes(
        getComputedStyle(head).backgroundColor,
      )
    ) {
      out.push({
        selector: describe(head),
        text: `"${head.textContent.trim().slice(0, 24)}" in a band inside its sheet`,
        offset: 0,
      });
    }
    if (
      head instanceof HTMLElement &&
      body instanceof HTMLElement &&
      parseFloat(getComputedStyle(head).borderBottomWidth) > 0 &&
      getComputedStyle(body).textAlign !== "center" &&
      body.querySelector(".blankslate") === null &&
      getComputedStyle(body).alignItems !== "center"
    ) {
      const h = start(head),
        bd = start(body);
      if (h !== undefined && bd !== undefined) {
        const offset = Math.round((bd.left - h.left) * 100) / 100;
        if (Math.abs(offset) > tolerance)
          out.push({
            selector: `${describe(body)} under ${describe(head)}`,
            text: `"${bd.text.slice(0, 24)}" under "${h.text.slice(0, 24)}"`,
            offset,
          });
      }
    }
  }
  // Heads above a sheet stand on its inset: the sheet's edge, its border, then --sheet-inset. The
  // sheet may follow the head directly or open what follows it: a stack or grid of sheets, a day's
  // head and its list, an empty state, a diff. A head is a heading or a row holding one (a title
  // with its links). Heads inside a sheet are its head row's business, above.
  const isSheet = (e: Element): boolean => {
    const s = getComputedStyle(e);
    return (
      s.backgroundColor === canvas &&
      (parseFloat(s.borderTopWidth) > 0 || s.boxShadow !== "none") &&
      !["absolute", "fixed"].includes(s.position) &&
      e.getBoundingClientRect().width > 120 &&
      !e.matches(CONTROLS)
    );
  };
  const shows = (e: Element): boolean => {
    const q = e.getBoundingClientRect();
    return q.width > 1 && q.height > 1 && e.checkVisibility();
  };
  // A row holding a heading is a head; a section holding a heading and its sheet is not, nor a nav.
  const isHead = (e: Element): boolean =>
    e.matches(HEADS) ||
    (!e.matches("nav") &&
      e.querySelector(":scope > :is(h2, h3)") !== null &&
      ![...e.querySelectorAll("*")].some(isSheet));
  const inSheet = (e: Element): boolean => {
    for (
      let n = e.parentElement;
      n !== null && n !== document.body;
      n = n.parentElement
    )
      if (isSheet(n)) return true;
    return false;
  };
  const boxless = (e: Element): boolean =>
    getComputedStyle(e).display === "contents";
  const opens = (h: Element): Element | undefined => {
    const left = h.getBoundingClientRect().left;
    let n: Element | null = h.nextElementSibling;
    // Beside the head (its siblings, through box-less wrappers) rather than inside what follows it.
    let beside = true;
    const PROSE = "p, pre, blockquote";
    for (let depth = 0; depth < 6; depth++) {
      // Past heads, and past a bar or note that holds no sheet (a log's status line), to the sheet.
      // Inside what follows the head, a bar is passed (a job log's status line, a div) but prose
      // isn't: prose before a sheet means the head titles the prose, not the sheet (the front
      // page's claims and their examples).
      while (
        n !== null &&
        ((!shows(n) && !boxless(n)) ||
          isHead(n) ||
          (!isSheet(n) &&
            ![...n.querySelectorAll("*")].some(isSheet) &&
            (beside || !n.matches(PROSE))))
      )
        n = n.nextElementSibling;
      if (n === null) return undefined;
      // A box-less wrapper (an island's display: contents) stands for its content.
      if (boxless(n)) {
        n = n.firstElementChild;
        continue;
      }
      if (Math.abs(n.getBoundingClientRect().left - left) > 1) return undefined;
      if (isSheet(n)) return n;
      n = n.firstElementChild;
      beside = false;
    }
    return undefined;
  };
  const insetOf = (s: Element): number => {
    const p = document.createElement("div");
    p.style.cssText =
      "position: absolute; visibility: hidden; width: var(--sheet-inset)";
    s.append(p);
    const w = p.getBoundingClientRect().width;
    p.remove();
    return w;
  };
  for (const h of document.querySelectorAll(
    `main :is(${HEADS}), main :has(> :is(h2, h3)), main table > caption`,
  )) {
    // A table's caption stands outside the table's box, so a table that is the sheet has its
    // caption for a head.
    const table = h.matches("caption") ? h.parentElement : null;
    if (!shows(h)) continue;
    if (table === null && (!isHead(h) || inSheet(h))) continue;
    const s = table !== null && isSheet(table) ? table : opens(h);
    if (s === undefined) continue;
    const at = start(h);
    if (at === undefined) continue;
    const expect =
      s.getBoundingClientRect().left +
      parseFloat(getComputedStyle(s).borderLeftWidth) +
      insetOf(s);
    const offset = Math.round((at.left - expect) * 100) / 100;
    if (Math.abs(offset) > tolerance)
      out.push({
        selector: `${describe(h)} over ${describe(s)}`,
        text: `"${at.text.slice(0, 24)}" over the sheet's inset`,
        offset,
      });
  }
  return out;
}

// A sheet on the page's ground takes the container radius: square marks the ground, a radius an
// object (tokens.css "Radius"). A sheet joined to a touching sheet (a stack of steps) and a
// full-bleed bar are parts of a whole; a control keeps its own, smaller radius.
export function squareRule(): Inset[] {
  // The radii are the app shell's system, as the inset is (insetRule): the editorial front page
  // draws its own objects (a speech bubble's tail corner, a board in miniature), so it's left out.
  if (document.querySelector("main > .page") === null) return [];
  const probe = document.createElement("div");
  probe.style.background = "var(--bg-canvas)";
  probe.style.borderRadius = "var(--radius-container)";
  document.body.append(probe);
  const canvas = getComputedStyle(probe).backgroundColor;
  const radius = parseFloat(getComputedStyle(probe).borderTopLeftRadius);
  probe.remove();
  const isSheet = (e: Element): boolean => {
    const s = getComputedStyle(e);
    return (
      s.display !== "inline" &&
      s.display !== "contents" &&
      s.backgroundColor === canvas &&
      (parseFloat(s.borderTopWidth) > 0 || s.boxShadow !== "none") &&
      !["absolute", "fixed"].includes(s.position) &&
      e.getBoundingClientRect().width > 120 &&
      e.checkVisibility() &&
      !e.matches(
        "input, select, textarea, button, summary, a, .btn, .specimen-pane .radius",
      )
    );
  };
  const sheets = [...document.querySelectorAll("main *")].filter(isSheet);
  const out: Inset[] = [];
  const describe = (e: Element): string => {
    const parts: string[] = [];
    for (
      let n: Element | null = e;
      n !== null && n !== document.body && parts.length < 3;
      n = n.parentElement
    ) {
      const cls = [...n.classList].slice(0, 2).join(".");
      parts.unshift(n.tagName.toLowerCase() + (cls !== "" ? `.${cls}` : ""));
    }
    return parts.join(" > ");
  };
  const touches = (a: Element, b: Element | null): boolean => {
    if (b === null || !isSheet(b)) return false;
    const p = a.getBoundingClientRect(),
      q = b.getBoundingClientRect();
    return Math.abs(p.bottom - q.top) <= 1 || Math.abs(q.bottom - p.top) <= 1;
  };
  for (const s of sheets) {
    if (sheets.some((o) => o !== s && o.contains(s))) continue;
    if (
      touches(s, s.previousElementSibling) ||
      touches(s, s.nextElementSibling)
    )
      continue;
    if (
      s.getBoundingClientRect().width >=
      document.documentElement.clientWidth - 2
    )
      continue;
    const r = parseFloat(getComputedStyle(s).borderTopLeftRadius);
    if (r < radius - 0.5)
      out.push({
        selector: describe(s),
        text: `radius ${r}px, not ${radius}px`,
        offset: r - radius,
      });
  }
  return out;
}

// A control's words sit in its middle: the middle of their cap height is the middle of the box
// inside its border, so the box's space is shared evenly above the caps and below the baseline.
// Centering the line box isn't enough (a font's ascent and descent differ), and a fixed height
// over a short line rides the words to the top (Notifications' chips at 390 once sat 4.9px high).
// Painted controls only (a border, or a fill of their own), one line each. Layout is in CSS px, so
// a page measured at 1x reads the same at 2x and 3x. The font's own metrics come from a canvas.
// Visually hidden words (a control's name kept for screen readers, clipped to nothing: clip-path
// inset(50%), or the old clip rect at 1px) aren't on the page for the eye, so no rule measures them,
// as none measures .sr-only. A control left with only an icon is then judged as an icon button.
// Tags them data-ui-hidden, which every rule skips beside .sr-only; run after details are opened.
export function tagHidden(): void {
  for (const e of document.querySelectorAll("body *")) {
    const s = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    const clipped =
      s.clipPath.replaceAll(" ", "") === "inset(50%)" ||
      (s.clip.startsWith("rect(") && r.width <= 1 && r.height <= 1);
    if (clipped || (r.width <= 1 && r.height <= 1 && s.overflow === "hidden"))
      e.setAttribute("data-ui-hidden", "");
  }
}

export function centerRule({ tolerance = 1.5 } = {}): Inset[] {
  const c = document.createElement("canvas").getContext("2d");
  if (c === null) return [];
  const metrics = new Map<string, { ascent: number; cap: number }>();
  const fontOf = (e: Element): { ascent: number; cap: number } => {
    const s = getComputedStyle(e);
    const font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const known = metrics.get(font);
    if (known !== undefined) return known;
    c.font = font;
    const m = c.measureText("H");
    const got = {
      ascent: m.fontBoundingBoxAscent,
      cap: m.actualBoundingBoxAscent,
    };
    metrics.set(font, got);
    return got;
  };
  const painted = (e: Element): boolean => {
    const s = getComputedStyle(e);
    if (parseFloat(s.borderTopWidth) > 0 && parseFloat(s.borderBottomWidth) > 0)
      return true;
    const p = e.parentElement;
    return (
      p !== null &&
      s.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      s.backgroundColor !== getComputedStyle(p).backgroundColor
    );
  };
  const out: Inset[] = [];
  for (const e of document.querySelectorAll(
    "main :is(button, summary, .btn, nav a, [role='tab'])",
  )) {
    if (
      !e.checkVisibility() ||
      e.closest(".sr-only, [data-ui-hidden]") !== null
    )
      continue;
    const r = e.getBoundingClientRect();
    if (r.height < 20 || r.height > 56 || !painted(e)) continue;
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        (n.textContent ?? "").trim() !== "" &&
        n.parentElement !== null &&
        n.parentElement.closest(".sr-only, [data-ui-hidden], svg") === null &&
        n.parentElement.checkVisibility()
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP,
    });
    const t = walk.nextNode();
    if (t === null || t.parentElement === null) continue;
    const range = document.createRange();
    range.selectNodeContents(t);
    const lines = range.getClientRects();
    const first = lines[0];
    // Wrapped words aren't a control's one line: overflow and the baseline rule have them.
    if (first === undefined || lines.length > 1) continue;
    const f = fontOf(t.parentElement);
    const capMiddle = first.top + f.ascent - f.cap / 2;
    const s = getComputedStyle(e);
    const middle =
      (r.top +
        parseFloat(s.borderTopWidth) +
        r.bottom -
        parseFloat(s.borderBottomWidth)) /
      2;
    const offset = Math.round((capMiddle - middle) * 100) / 100;
    if (Math.abs(offset) > tolerance) {
      const cls = [...e.classList].slice(0, 2).join(".");
      out.push({
        selector: `${e.tagName.toLowerCase()}${cls !== "" ? `.${cls}` : ""}`,
        text: `"${(t.textContent ?? "").trim().slice(0, 24)}"`,
        offset,
      });
    }
  }
  return out;
}

// One h1 per page, its subject: the pull request, the issue, the file, the decision, or the
// repository itself on its front page. A screen reader's "next heading" starts there, and the
// page's outline starts with what you're looking at, not where you are. A heading counts at the
// level assistive technology reads (an h1 a README brings takes aria-level 2: lib/nest.ts). One
// hidden from everyone (display: none, a closed <details>, aria-hidden like /-/ui's night panes)
// doesn't count; one that's only visually hidden does.
export function h1Rule(): Inset[] {
  const h1s = [
    ...document.querySelectorAll("h1, [role='heading'][aria-level='1']"),
  ].filter(
    (h) =>
      h.checkVisibility() &&
      h.closest("[aria-hidden='true']") === null &&
      (h.getAttribute("aria-level") ?? "1") === "1",
  );
  if (h1s.length === 1) return [];
  return [
    {
      selector: h1s.length === 0 ? "no h1" : `${h1s.length} h1s`,
      text: h1s.map((h) => `"${h.textContent.trim().slice(0, 32)}"`).join(", "),
      offset: h1s.length - 1,
    },
  ];
}

// A table's rows (lead, 2026-12-13): every body row is one band, whatever its cells hold. A cell
// stays a table cell (a th or td made a flex box leaves the table: the row's height and background
// stop at it), paints no background of its own (the row's color would change partway across), and
// every row whose cells each hold one line is as tall as the table's other one-line rows (a name
// in a th and a size in a td once set two heights, by font). Tables laid out as cards (at 390) are
// skipped: their rows are blocks on purpose. Only data tables (table.data): code (a diff, blame)
// paints its gutters and lines.
export function rowRule({ tolerance = 1 } = {}): Inset[] {
  const out: Inset[] = [];
  const name = (el: Element) =>
    `${el.closest("table")?.querySelector("caption")?.textContent.trim().slice(0, 32) ?? "table"}: ${el.tagName.toLowerCase()}`;
  for (const table of document.querySelectorAll("table.data")) {
    if (!table.checkVisibility()) continue;
    const rows = [...table.querySelectorAll(":scope > tbody > tr")].filter(
      (tr) => getComputedStyle(tr).display === "table-row",
    );
    const oneLine: { tr: Element; h: number }[] = [];
    for (const tr of rows) {
      let single = true;
      for (const cell of tr.children) {
        const cs = getComputedStyle(cell);
        if (cs.display !== "table-cell") {
          out.push({
            selector: `${name(cell)} is display: ${cs.display}, not a table cell`,
            text: cell.textContent.trim().slice(0, 40),
            offset: 0,
          });
          continue;
        }
        const bg = cs.backgroundColor;
        if (
          bg !== "rgba(0, 0, 0, 0)" &&
          bg !== "transparent" &&
          bg !== getComputedStyle(tr).backgroundColor
        )
          out.push({
            selector: `${name(cell)} paints its own background (${bg}) across part of its row`,
            text: cell.textContent.trim().slice(0, 40),
            offset: 0,
          });
        const range = document.createRange();
        range.selectNodeContents(cell);
        const tops = new Set(
          [...range.getClientRects()]
            .filter((r) => r.height > 0 && r.width > 0)
            .map((r) => Math.round(r.bottom)),
        );
        const lh = parseFloat(cs.lineHeight);
        const line = Number.isNaN(lh) ? parseFloat(cs.fontSize) * 1.25 : lh;
        if (range.getBoundingClientRect().height > line * 1.5 || tops.size > 3)
          single = false;
      }
      if (single) oneLine.push({ tr, h: tr.getBoundingClientRect().height });
    }
    const hs = oneLine.map((r) => r.h).sort((a, b) => a - b);
    const mid = hs[Math.floor(hs.length / 2)];
    if (oneLine.length < 2 || mid === undefined) continue;
    for (const r of oneLine)
      if (Math.abs(r.h - mid) > tolerance)
        out.push({
          selector: `${name(r.tr)} a one-line row ${r.h.toFixed(1)}px tall where the others are ${mid.toFixed(1)}px`,
          text: r.tr.textContent.trim().replace(/\s+/g, " ").slice(0, 40),
          offset: Math.round((r.h - mid) * 10) / 10,
        });
  }
  return out;
}

// Widths (design-head, 2026-12-13): a box takes its column's width; the reading measure belongs to
// the text inside it. A sheet whose row stops well short of the page column's right edge leaves an
// empty strip under the bars and headers that span the column, and reads as broken on a wide
// window. A row is the sheet and whatever sits beside it (a sidebar, an outline, the next lane of
// a board); a card at 760px with its outline beside it and nothing past the outline still fails.
// Not flagged: a narrow page (.page.narrow), a dialog or menu, a control, a sheet inside a sheet,
// a card centered on its own (an error page), and one that fills a column centered on its own (an
// agent's one-column page, its cards set in by the stream's rail). A narrow card that fills a narrow column of its
// own (the sign-in sheet in .auth) takes its column and passes as it is. `slack` px.
export function widthRule({ slack = 96 } = {}): Inset[] {
  const out: Inset[] = [];
  const page = document.querySelector("main .page:not(.narrow)");
  if (page === null) return out;
  const probe = document.createElement("div");
  probe.style.background = "var(--bg-canvas)";
  document.body.append(probe);
  const canvas = getComputedStyle(probe).backgroundColor;
  probe.remove();
  const isSheet = (el: Element): boolean => {
    const s = getComputedStyle(el);
    return (
      s.backgroundColor === canvas &&
      parseFloat(s.borderTopWidth) > 0 &&
      parseFloat(s.borderTopLeftRadius) > 0
    );
  };
  const name = (el: Element): string =>
    [el.tagName.toLowerCase(), ...el.classList].join(".");
  for (const el of page.querySelectorAll("*")) {
    if (!isSheet(el) || !el.checkVisibility()) continue;
    // A control (a button, a link styled as one, a field) is as wide as its words, not a box.
    // /-/ui's specimens show each piece alone, at its own width.
    if (el.matches("a, button, input, select, textarea, summary")) continue;
    if (el.closest("dialog, [popover], .menu, .specimen-pane") !== null)
      continue;
    const parent = el.parentElement;
    if (parent === null) continue;
    // A sheet inside a sheet answers to its outer sheet, not to the column.
    let inner = false;
    for (
      let up: Element | null = parent;
      up !== null && up !== page;
      up = up.parentElement
    ) {
      if (isSheet(up)) inner = true;
    }
    if (inner) continue;
    // Measured against the page's column, not the parent: a wrapper capped at a width (an
    // article at 44rem) is the same fault one level up.
    const pr = page.getBoundingClientRect();
    const pgs = getComputedStyle(page);
    const r = el.getBoundingClientRect();
    const edge = pr.right - parseFloat(pgs.paddingRight);
    if (edge - r.right <= slack) continue;
    // A card centered on its own (an error, a sign-in) stands alone on purpose.
    const left = r.left - (pr.left + parseFloat(pgs.paddingLeft));
    if (Math.abs(left - (edge - r.right)) < 2) continue;
    // So does a sheet that fills a column centered on its own (an agent's one-column page): set in
    // from the column's left by a rail of marks, it still reaches the column's right edge. A column
    // capped and left at the start (an article at 44rem) isn't centered, and still fails.
    let centered = false;
    for (
      let up: Element | null = parent;
      up !== null && up !== page;
      up = up.parentElement
    ) {
      const c = up.getBoundingClientRect();
      const cl = c.left - (pr.left + parseFloat(pgs.paddingLeft));
      if (edge - c.right > slack && Math.abs(cl - (edge - c.right)) < 2) {
        centered = c.right - r.right <= 1;
        break;
      }
    }
    if (centered) continue;
    // What sits beside it, at any level up to the page (a sidebar, an outline, the next lane of a
    // board), carries the row on toward the edge; the row must reach it. A card at 760px with its
    // outline beside it and nothing past the outline still leaves the strip empty.
    let reach = r.right;
    for (
      let at: Element = el;
      at !== page && at.parentElement !== null;
      at = at.parentElement
    ) {
      // Beside the ancestor's whole height: a short sidebar still owns its track beside a long
      // main column.
      const self = at;
      const box = at.getBoundingClientRect();
      for (const c of at.parentElement.children) {
        if (c === self || !c.checkVisibility()) continue;
        const q = c.getBoundingClientRect();
        if (
          q.left >= r.right - 1 &&
          q.top < box.bottom &&
          q.bottom > box.top &&
          q.width > 0
        )
          reach = Math.max(reach, q.right);
      }
    }
    const gap = edge - reach;
    if (gap <= slack) continue;
    out.push({
      selector: `${name(parent)} > ${name(el)}`,
      text: el.textContent.trim().replace(/\s+/g, " ").slice(0, 40),
      offset: Math.round(gap),
    });
  }
  return out;
}

// A pill seated in its line (the owner, 2026-12-14). A label or state beside larger words (a
// page's h1 with its status) shares their baseline (baselineRule), and its box stays inside their
// line: no higher than their cap height and no lower than their descenders, each within
// `tolerance`. Its words can be on the h1's baseline while its box hangs below it: a 32px state
// beside a 24px h1 reached 11px under the baseline and 4px over the caps, and read as sitting low.
// The larger words are the nearest text node ending at most 48px before the pill, on its baseline
// (within 1px), at least 1.25 times its font size, in a heading. Beside a list row's 16px name a
// 20px label can't fit inside the line and stay legible: centered on its words (equal padding),
// 2.5px over the name's caps and 1.7px under its descenders, it reads as seated, as GitHub's labels
// do, and baselineRule already holds its words to the line. Metrics come from a canvas: cap height from
// "H", descenders from "gjpqy". The tolerance is 3px. A 20px "Private" beside a search result's
// heading sits 2.5px over its caps, and WebKit's metrics put the 24px state 2.19px under an h1's
// descenders where Chrome's put it under 2. Neither reads as off, while the owner's case, the old
// 32px state, fails by 5px over and 7px under.
export function seatRule({ tolerance = 3 } = {}): Inset[] {
  const c = document.createElement("canvas").getContext("2d");
  if (c === null) return [];
  const fontOf = (
    e: Element,
  ): { size: number; ascent: number; cap: number; desc: number } => {
    const s = getComputedStyle(e);
    c.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const h = c.measureText("H");
    return {
      size: parseFloat(s.fontSize),
      ascent: h.fontBoundingBoxAscent,
      cap: h.actualBoundingBoxAscent,
      desc: c.measureText("gjpqy").actualBoundingBoxDescent,
    };
  };
  const textOf = (root: Node): Text | null => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        (n.textContent ?? "").trim() !== "" &&
        n.parentElement !== null &&
        n.parentElement.closest(".sr-only, [data-ui-hidden], svg") === null &&
        n.parentElement.checkVisibility()
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP,
    });
    return w.nextNode() as Text | null;
  };
  const out: Inset[] = [];
  const all = [...document.querySelectorAll("main *")].flatMap((e) =>
    [...e.childNodes].filter(
      (n): n is Text =>
        n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "",
    ),
  );
  for (const p of document.querySelectorAll("main :is(.label, .state)")) {
    if (
      !p.checkVisibility() ||
      p.closest(".sr-only, [data-ui-hidden]") !== null
    )
      continue;
    const t = textOf(p);
    if (t === null || t.parentElement === null) continue;
    const r = document.createRange();
    r.selectNodeContents(t);
    const own = r.getClientRects()[0];
    if (own === undefined) continue;
    const pf = fontOf(t.parentElement);
    const base = own.top + pf.ascent;
    const box = p.getBoundingClientRect();
    let best: { gap: number; top: number; el: Element } | null = null;
    for (const n of all) {
      if (p.contains(n) || n.parentElement === null) continue;
      const nr = document.createRange();
      nr.selectNodeContents(n);
      const rects = [...nr.getClientRects()];
      const last = rects[rects.length - 1];
      if (last === undefined) continue;
      const gap = box.left - last.right;
      if (gap < -0.5 || gap > 48) continue;
      if (best !== null && gap >= best.gap) continue;
      best = { gap, top: last.top, el: n.parentElement };
    }
    if (best === null || best.el.closest("h1, h2, h3, h4, h5, h6") === null)
      continue;
    const nf = fontOf(best.el);
    if (nf.size < pf.size * 1.25) continue;
    const nbase = best.top + nf.ascent;
    if (Math.abs(nbase - base) > 1) continue;
    const over = Math.round((nbase - nf.cap - box.top) * 100) / 100;
    const under = Math.round((box.bottom - (nbase + nf.desc)) * 100) / 100;
    const text = `"${t.textContent.trim().slice(0, 24)}" beside "${best.el.textContent.trim().slice(0, 24)}"`;
    const cls = [...p.classList].slice(0, 2).join(".");
    if (over > tolerance)
      out.push({
        selector: `${p.tagName.toLowerCase()}.${cls}`,
        text: `${text}: ${over}px over its cap height`,
        offset: over,
      });
    if (under > tolerance)
      out.push({
        selector: `${p.tagName.toLowerCase()}.${cls}`,
        text: `${text}: ${under}px under its descenders`,
        offset: under,
      });
  }
  return out;
}

// The trailing edge (the owner's catch, 2026-12-14): a head row over its content (a column's, a
// sheet's, a section's) ends where it starts; over a list of bordered cards, on the cards' edge. Its last control or count stands as far in from the
// content's right edge as its first words (or lead mark) stand from the left: on a sheet's inset
// both sides for a head above a sheet or inside one, on --head-inset both sides for a board
// column. A control hidden in the row holds no room: a reserved, undrawn slot leaves the visible
// one further in on the right than the title is on the left, which is what this sees.
//
// A head row: a flex or grid row holding a heading, whose last visible control or count is pushed
// away from what's before it (more than 24px; one beside the title, "Doing 3", trails nothing). A row: one heading, at most
// 80px tall, no box of its own. Its content: the next thing that shows, in the same column (both
// edges within 2px of the row's).
export function trailRule({ tolerance = 1.5 } = {}): Inset[] {
  if (document.querySelector("main > .page") === null) return [];
  const out: Inset[] = [];
  const CONTROLS =
    "button, a.btn, .btn, input:not([type='hidden']), select, textarea, [role='button']";
  const COUNTS = ".count, .counter, .Counter";
  const LEADS = "svg, img, .avatar, .mark, .dot, input, select, button, .btn";
  const shows = (e: Element): boolean => {
    const q = e.getBoundingClientRect();
    return (
      q.width > 1 &&
      q.height > 1 &&
      e.checkVisibility({ visibilityProperty: true })
    );
  };
  const describe = (e: Element): string => {
    const parts: string[] = [];
    for (
      let n: Element | null = e;
      n !== null && n !== document.body && parts.length < 3;
      n = n.parentElement
    ) {
      const cls = [...n.classList].slice(0, 2).join(".");
      parts.unshift(n.tagName.toLowerCase() + (cls !== "" ? `.${cls}` : ""));
    }
    return parts.join(" > ");
  };
  // Where the row's content starts: its leftmost words or lead box that show.
  const start = (h: Element): number | undefined => {
    let left: number | undefined;
    const w = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t !== null; t = w.nextNode()) {
      if (
        (t.nodeValue ?? "").trim() === "" ||
        t.parentElement === null ||
        t.parentElement.closest(".sr-only, [data-ui-hidden]") !== null
      )
        continue;
      if (!shows(t.parentElement)) continue;
      const r = document.createRange();
      r.selectNodeContents(t);
      for (const q of r.getClientRects())
        if (q.width > 0 && (left === undefined || q.left < left)) left = q.left;
    }
    for (const b of h.querySelectorAll(LEADS)) {
      if (!shows(b)) continue;
      const q = b.getBoundingClientRect();
      if (left === undefined || q.left < left) left = q.left;
    }
    return left;
  };
  const next = (h: Element): Element | undefined => {
    let n = h.nextElementSibling;
    while (n !== null) {
      if (getComputedStyle(n).display === "contents") {
        const kid = [...n.children].find(shows);
        if (kid !== undefined) return kid;
      } else if (shows(n)) return n;
      n = n.nextElementSibling;
    }
    return undefined;
  };
  const heads = [...document.querySelectorAll("main *")].filter((e) => {
    const s = getComputedStyle(e);
    return (
      (s.display.endsWith("flex") || s.display.endsWith("grid")) &&
      !s.flexDirection.startsWith("column") &&
      (e.matches("h1, h2, h3, h4, h5, h6") ||
        e.querySelector(
          ":scope > :is(h1, h2, h3, h4, h5, h6), :scope > * > :is(h1, h2, h3, h4, h5, h6)",
        ) !== null) &&
      e.closest("dialog, [popover], .menu-panel, .job-log") === null &&
      shows(e) &&
      // A row, not a block that holds rows: one heading, a line or two tall, and no box of its
      // own (a sheet with an edge on both sides or a lift is content, not a head over it).
      (e.matches("h1, h2, h3, h4, h5, h6")
        ? 1
        : e.querySelectorAll("h1, h2, h3, h4, h5, h6").length) === 1 &&
      e.getBoundingClientRect().height <= 80 &&
      !(
        parseFloat(s.borderLeftWidth) > 0 && parseFloat(s.borderRightWidth) > 0
      ) &&
      s.boxShadow === "none"
    );
  });
  for (const h of heads) {
    // An inner row of a head checked as a whole (a title row inside a page header).
    if (heads.some((o) => o !== h && o.contains(h) && next(o) !== undefined))
      continue;
    const box = h.getBoundingClientRect();
    const items = [...h.querySelectorAll(`${CONTROLS}, ${COUNTS}`)].filter(
      (i) => shows(i) && (i.parentElement?.closest(CONTROLS) ?? null) === null,
    );
    if (items.length === 0) continue;
    const last = items.reduce((a, b) =>
      b.getBoundingClientRect().right > a.getBoundingClientRect().right ? b : a,
    );
    const lr = last.getBoundingClientRect();
    // Trailing: pushed away from what's before it on its line (more than a gap's room), not set
    // beside the title as a count is ("Doing 3"), however far right a long title carries it.
    let before: number | undefined;
    const w = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t !== null; t = w.nextNode()) {
      if (
        (t.nodeValue ?? "").trim() === "" ||
        last.contains(t) ||
        t.parentElement === null ||
        !shows(t.parentElement)
      )
        continue;
      const r = document.createRange();
      r.selectNodeContents(t);
      for (const q of r.getClientRects())
        if (
          q.width > 0 &&
          q.right <= lr.left + 0.5 &&
          q.bottom > lr.top &&
          q.top < lr.bottom &&
          (before === undefined || q.right > before)
        )
          before = q.right;
    }
    for (const b of h.querySelectorAll(`${LEADS}, ${COUNTS}`)) {
      if (b === last || last.contains(b) || b.contains(last) || !shows(b))
        continue;
      const q = b.getBoundingClientRect();
      if (
        q.right <= lr.left + 0.5 &&
        q.bottom > lr.top &&
        q.top < lr.bottom &&
        (before === undefined || q.right > before)
      )
        before = q.right;
    }
    if (before === undefined || lr.left - before < 24) continue;
    const c = next(h);
    if (c === undefined) continue;
    const cb = c.getBoundingClientRect();
    if (Math.abs(cb.left - box.left) > 2 || Math.abs(cb.right - box.right) > 2)
      continue;
    const from = start(h);
    if (from === undefined || from >= lr.left) continue;
    // The control by its words, else its label, else its tag.
    const said = (e: Element): string => {
      const words = e.textContent.trim().slice(0, 24);
      if (words !== "") return words;
      return e.getAttribute("aria-label") ?? e.tagName.toLowerCase();
    };
    // Over a list of bordered boxes (a board column's cards, a card grid), the boxes draw the
    // column's edge, so the control's box ends on their outer edge; its own padding insets the
    // glyph about as far as the title's words sit in (design-head, 2026-12-15, the owner's
    // alignment on the board). Over words or a sheet, the inset mirrors the title's.
    const cards = [...c.children].filter(shows);
    // An empty list (a lane's column with no cards yet, held open by a min-height) draws no edge
    // of its own to end on: nothing to hold the head to.
    if (cards.length === 0 && c.matches("ol, ul")) continue;
    // Nor does a muted note standing in for the list (an empty column's "No issues here"), with no
    // list after it or an empty one: the head ends where its neighbors' do, where cards would be
    // (projects-ux, 2026-12-16). Over real words, a section's text, the inset still mirrors.
    if (
      c.matches("p.muted") &&
      [...(c.parentElement?.children ?? [])]
        .slice([...(c.parentElement?.children ?? [])].indexOf(c) + 1)
        .filter(shows)
        .every(
          (k) =>
            k.matches("ol, ul") && [...k.children].filter(shows).length === 0,
        )
    )
      continue;
    const boxed =
      cards.length > 0 &&
      cards.every((k) => {
        const ks = getComputedStyle(k);
        return (
          (parseFloat(ks.borderLeftWidth) > 0 &&
            parseFloat(ks.borderRightWidth) > 0) ||
          ks.boxShadow !== "none"
        );
      });
    const lead = boxed ? 0 : from - cb.left;
    const trail =
      (boxed
        ? Math.max(...cards.map((k) => k.getBoundingClientRect().right))
        : cb.right) - lr.right;
    const offset = Math.round((lead - trail) * 100) / 100;
    if (Math.abs(offset) > tolerance)
      out.push({
        selector: `${describe(last)} in ${describe(h)} over ${describe(c)}`,
        text: boxed
          ? `"${said(last)}" ends ${Math.round(trail * 100) / 100}px in from its cards' outer edge`
          : `"${said(last)}" ends ${Math.round(trail * 100) / 100}px in from the right, the head starts ${Math.round(lead * 100) / 100}px in from the left`,
        offset,
      });
  }
  return out;
}

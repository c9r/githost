// Two renderings of one page, read as what changed between them (design w5): a paragraph, heading,
// list item or other block that went is struck, one that came is marked, and one with a few words
// changed shows them in place. What stayed is folded, but for the block beside a change. Both sides
// are the engine's sanitized, well-formed HTML; nothing here makes markup from text.

interface Unit {
  html: string;
  /** A list item's list, as `<ul>` is opened, and which list of the page it's in. */
  list: { open: string; tag: string; at: number } | undefined;
}

const TAG = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const VOID = new Set(
  "area base br col embed hr img input link meta source track wbr".split(" "),
);

/** The top-level pieces of `html`, in order: elements, and any text between them. */
function pieces(html: string): { tag: string; html: string; open: string }[] {
  const out: { tag: string; html: string; open: string }[] = [];
  let depth = 0;
  let start = 0;
  let open = "";
  let tag = "";
  const text = (to: number) => {
    const t = html.slice(start, to);
    if (t.trim() !== "") out.push({ tag: "", html: t, open: "" });
  };
  for (const m of html.matchAll(TAG)) {
    const name = (m[2] ?? "").toLowerCase();
    const end = m.index + m[0].length;
    const single = VOID.has(name) || (m[3] ?? "").endsWith("/");
    if (m[1] === "/") {
      if (depth === 0) continue;
      depth--;
      if (depth === 0) {
        out.push({ tag, html: html.slice(start, end), open });
        start = end;
      }
    } else {
      if (depth === 0) {
        text(m.index);
        start = m.index;
        open = m[0];
        tag = name;
      }
      if (!single) depth++;
      else if (depth === 0) {
        out.push({ tag, html: html.slice(start, end), open });
        start = end;
      }
    }
  }
  text(html.length);
  return out;
}

const inside = (p: { html: string; open: string; tag: string }) =>
  p.html.slice(p.open.length, p.html.length - `</${p.tag}>`.length);

function unitsOf(html: string): Unit[] {
  return pieces(html).flatMap((p, at): Unit[] =>
    p.tag === "ul" || p.tag === "ol"
      ? pieces(inside(p)).map((li) => ({
          html: li.tag === "li" ? inside(li) : li.html,
          list: { open: p.open, tag: p.tag, at },
        }))
      : [{ html: p.html, list: undefined }],
  );
}

type Op<T> = { kind: "same" | "del" | "ins"; a?: T; b?: T };
/** Past this many comparisons the middle is shown as replaced whole, so the work stays bounded. */
const MOST = 2_000_000;

/** The longest common run of `a` and `b`, as what to keep, take out and put in. */
export function diffOf<T>(a: T[], b: T[], key: (x: T) => string): Op<T>[] {
  const A = a.map(key);
  const B = b.map(key);
  let head = 0;
  while (head < A.length && head < B.length && A[head] === B[head]) head++;
  let tail = 0;
  while (
    tail < A.length - head &&
    tail < B.length - head &&
    A[A.length - 1 - tail] === B[B.length - 1 - tail]
  )
    tail++;
  const n = A.length - head - tail;
  const m = B.length - head - tail;
  const ops: Op<T>[] = [];
  const same = (i: number, j: number) =>
    ops.push({ kind: "same", a: a[i] as T, b: b[j] as T });
  const del = (i: number) => ops.push({ kind: "del", a: a[i] as T });
  const ins = (j: number) => ops.push({ kind: "ins", b: b[j] as T });
  for (let i = 0; i < head; i++) same(i, i);
  if (n * m > MOST) {
    for (let i = 0; i < n; i++) del(head + i);
    for (let j = 0; j < m; j++) ins(head + j);
  } else {
    const w = m + 1;
    const L = new Uint32Array((n + 1) * w);
    const at = (i: number, j: number) => L[i * w + j] ?? 0;
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        L[i * w + j] =
          A[head + i] === B[head + j]
            ? at(i + 1, j + 1) + 1
            : Math.max(at(i + 1, j), at(i, j + 1));
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[head + i] === B[head + j])
        same(head + i++, head + j++);
      else if (i < n && (j === m || at(i + 1, j) >= at(i, j + 1)))
        del(head + i++);
      else ins(head + j++);
    }
  }
  for (let k = tail; k > 0; k--) same(A.length - k, B.length - k);
  return ops;
}

/**
 * A block with a few words changed, the changes marked in place; undefined when its markup changed
 * too or most of it did, which reads better as the old one struck and the new one whole.
 */
function inPlace(a: string, b: string): string | undefined {
  const cut = (s: string) => ({
    text: s.split(new RegExp(TAG.source)).filter((_, i) => i % 4 === 0),
    tags: s.match(TAG) ?? [],
  });
  const x = cut(a);
  const y = cut(b);
  if (x.tags.join() !== y.tags.join()) return undefined;
  let kept = 0;
  let all = 0;
  const texts = y.text.map((t, i) => {
    const words = (s: string) => s.split(/(\s+)/).filter((w) => w !== "");
    let out = "";
    let gone = "";
    let come = "";
    const flush = () => {
      if (gone !== "") out += `<del>${gone}</del>`;
      if (come !== "") out += `<ins>${come}</ins>`;
      gone = come = "";
    };
    for (const op of diffOf(words(x.text[i] ?? ""), words(t), (w) => w)) {
      const w = op.b ?? op.a ?? "";
      const counts = w.trim() !== "";
      if (op.kind !== "del" && counts) all++;
      if (op.kind === "same") {
        if (counts) kept++;
        flush();
        out += w;
      } else if (op.kind === "del") gone += w;
      else come += w;
    }
    flush();
    return out;
  });
  if (all === 0 || kept / all < 0.5) return undefined;
  return texts.map((t, i) => t + (y.tags[i] ?? "")).join("");
}

type Row = { unit: Unit; class: "" | "wk-was" | "wk-now" | "wk-changed" };

/** Rows as markup, a run of one list's items inside that list again. */
function markup(rows: Row[]): string {
  let out = "";
  let list: Unit["list"];
  for (const { unit, class: cls } of rows) {
    if (unit.list?.open !== list?.open || unit.list?.tag !== list?.tag) {
      if (list !== undefined) out += `</${list.tag}>`;
      if (unit.list !== undefined) out += unit.list.open;
      list = unit.list;
    }
    const said =
      cls === "wk-was"
        ? `<del><span class="sr-only">Removed: </span>${unit.html.replace(TAG, (t) => t.replace(/ id="[^"]*"/, ""))}</del>`
        : cls === "wk-now"
          ? `<ins><span class="sr-only">Added: </span>${unit.html}</ins>`
          : unit.html;
    const c = cls === "" ? "" : ` class="${cls}"`;
    out +=
      unit.list !== undefined
        ? `<li${c}>${said}</li>`
        : cls === ""
          ? said
          : `<div${c}>${said}</div>`;
  }
  return list === undefined ? out : `${out}</${list.tag}>`;
}

/** What changed from `before` to `after`, as HTML; undefined when they read the same. */
export function proseDiff(before: string, after: string): string | undefined {
  const rows: Row[] = [];
  let was: Unit[] = [];
  let now: Unit[] = [];
  const flush = () => {
    // One block for one block, in order: a few words changed are marked where they are.
    if (was.length === now.length)
      was.forEach((a, i) => {
        const b = now[i] as Unit;
        const html =
          (a.list === undefined) === (b.list === undefined)
            ? inPlace(a.html, b.html)
            : undefined;
        if (html !== undefined)
          rows.push({ unit: { ...b, html }, class: "wk-changed" });
        else
          rows.push({ unit: a, class: "wk-was" }, { unit: b, class: "wk-now" });
      });
    else
      rows.push(
        ...was.map((unit): Row => ({ unit, class: "wk-was" })),
        ...now.map((unit): Row => ({ unit, class: "wk-now" })),
      );
    was = [];
    now = [];
  };
  const key = (u: Unit) => `${u.list?.tag ?? ""}|${u.html.trim()}`;
  for (const op of diffOf(unitsOf(before), unitsOf(after), key)) {
    if (op.kind === "del") was.push(op.a as Unit);
    else if (op.kind === "ins") now.push(op.b as Unit);
    else {
      flush();
      rows.push({ unit: op.b as Unit, class: "" });
    }
  }
  flush();
  if (rows.every((r) => r.class === "")) return undefined;
  const near = (i: number) =>
    [rows[i - 1], rows[i], rows[i + 1]].some(
      (r) => r !== undefined && r.class !== "",
    );
  // One block alone takes as much room folded as read, so it's left open.
  const folds = rows.map(
    (_, i) =>
      !near(i) &&
      ((i > 0 && !near(i - 1)) || (i + 1 < rows.length && !near(i + 1))),
  );
  let out = "";
  for (let i = 0; i < rows.length;) {
    let j = i;
    while (j < rows.length && folds[j] === folds[i]) j++;
    const run = markup(rows.slice(i, j));
    out +=
      folds[i] === true
        ? `<details class="wk-fold-ctx"><summary>${String(j - i)} blocks unchanged</summary>${run}</details>`
        : run;
    i = j;
  }
  return out;
}

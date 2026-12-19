// In the browser: a page that moves while it's open, by asking for itself again and writing what
// changed into the parts marked `data-live-part` (an Actions run's page: its state, its jobs). The
// page stays the one place that says how it's drawn; there's no second shape of it to keep.
//
// Only what differs is touched, so what the reader holds stays theirs: focus, a selection, where
// a list was scrolled to. A control is never turned into another one: an element whose
// `data-live-key` differs is replaced whole, so a click on "Cancel run" can't land on a "Re-run"
// that took its place.

/** How often an open page asks for itself, and how long after it was refused or unreachable. */
export const LIVE_MS = 5_000;
export const REFUSED_MS = 30_000;

const key = (n: Node): string | null =>
  n.nodeType === 1 ? (n as Element).getAttribute("data-live-key") : null;

/** Whether `now` can become `next` in place: the same kind of node, and the same control. */
const alike = (now: Node, next: Node): boolean =>
  now.nodeType === next.nodeType &&
  now.nodeName === next.nodeName &&
  key(now) === key(next);

/** `now` made the same as `next`, keeping every node that can stay. */
export function become(now: Node, next: Node): void {
  if (now.nodeType !== 1) {
    if (now.nodeValue !== next.nodeValue) now.nodeValue = next.nodeValue;
    return;
  }
  const a = now as Element;
  const b = next as Element;
  for (const { name } of [...a.attributes])
    if (!b.hasAttribute(name)) a.removeAttribute(name);
  for (const { name, value } of b.attributes)
    if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  const olds = [...a.childNodes];
  const news = [...b.childNodes];
  news.forEach((n, i) => {
    const o = olds[i];
    if (o === undefined) a.append(a.ownerDocument.importNode(n, true));
    else if (alike(o, n)) become(o, n);
    else o.replaceWith(a.ownerDocument.importNode(n, true));
  });
  for (const o of olds.slice(news.length)) o.remove();
}

/**
 * The page as just read, written into the one shown. A part only one of them has is left for the
 * next load. Returns whether the page is still moving (`data-live` on it), or null when what came
 * back isn't this page (signed out meanwhile, gone): nothing is written then.
 */
export function update(shown: Document, read: Document): boolean | null {
  const from = read.querySelector("[data-live-page]");
  if (from === null) return null;
  for (const part of shown.querySelectorAll("[data-live-part]")) {
    const name = part.getAttribute("data-live-part") ?? "";
    const next = [...from.querySelectorAll("[data-live-part]")].find(
      (p) => p.getAttribute("data-live-part") === name,
    );
    if (next !== undefined) become(part, next);
  }
  return from.hasAttribute("data-live");
}

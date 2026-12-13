// The as-you-type results under the docs search box (components/docs/DocsSearch.astro): built
// with DOM methods from /docs/search.json's hits, so no markup from the answer is trusted.
import type { Hit } from "./search.ts";
export type { Hit };

export function renderResults(
  list: HTMLUListElement,
  hits: Hit[],
  _q: string,
): void {
  list.replaceChildren(
    ...hits.map((h) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = h.href;
      const where = document.createElement("span");
      where.className = "docs-hit-where";
      where.textContent = [h.section, h.page]
        .filter((s) => s !== "")
        .join(" › ");
      const title = document.createElement("span");
      title.className = "docs-hit-title";
      title.textContent = h.heading === "" ? h.page : h.heading;
      const snip = document.createElement("span");
      snip.className = "docs-hit-snippet";
      for (const [text, marked] of h.snippet) {
        if (marked) {
          const m = document.createElement("mark");
          m.textContent = text;
          snip.appendChild(m);
        } else snip.appendChild(document.createTextNode(text));
      }
      for (const part of [title, where, snip]) a.appendChild(part);
      li.appendChild(a);
      return li;
    }),
  );
}

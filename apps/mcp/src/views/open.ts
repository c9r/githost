// The show_open view: what's open that names the person, three rows at a time, each linking to its
// page. "More" asks show_open for the next page. build.ts bundles it with views.css and open.css.
import { connect, type Bridge, type ToolResult } from "./bridge.ts";
import { el, isRecord, link, said, say, text } from "./view-kit.ts";

const root = document.getElementById("app");

const LABEL: Record<string, string> = {
  review: "Review requested",
  assigned: "Assigned",
  mention: "Mentioned",
  goal_done: "Goal closed",
};

function show(host: Bridge, r: ToolResult): void {
  if (root === null) return;
  const s = r.structuredContent;
  if (r.isError === true || s === undefined || !Array.isArray(s.items)) {
    say(
      root,
      r.isError === true
        ? said(r, "githost couldn't read what's open.")
        : "Nothing to show.",
    );
    return;
  }
  const list = el("ul", "fy-list");
  for (const item of s.items) {
    if (!isRecord(item)) continue;
    const row = el("li", "fy-row");
    const head = el("p", "fy-head");
    head.append(
      el("span", "tag", LABEL[text(item.kind)] ?? "Open"),
      " ",
      link(host, text(item.title), text(item.page)),
    );
    const by = text(item.author);
    row.append(
      head,
      el(
        "p",
        "meta small",
        by !== "" ? `${text(item.repo)} · ${by}` : text(item.repo),
      ),
    );
    list.append(row);
  }
  const parts: HTMLElement[] = [];
  if (list.childElementCount === 0)
    parts.push(el("p", "muted", "Nothing open names you."));
  else parts.push(list);
  if (s.more === true) {
    const page = typeof s.page === "number" ? s.page : 1;
    const more = el("button", "btn more", "More");
    more.type = "button";
    more.addEventListener("click", () => {
      more.disabled = true;
      void host
        .callTool("show_open", { page: page + 1 })
        .then((n) => show(host, n));
    });
    parts.push(more);
  }
  root.replaceChildren(...parts);
}

say(root, "Loading what's open…");
void connect("githost-open", "1.0.0").then((host) => {
  host.onToolResult = (r) => show(host, r);
});

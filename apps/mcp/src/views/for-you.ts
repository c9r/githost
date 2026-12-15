// The show_for_you view: what needs the person, three rows at a time. A decision row answers in
// place through view_decide with its own binding; every other row links to its page. "More" asks
// show_for_you for the next page. build.ts bundles it with decision.css and for-you.css.
import { connect, type Bridge, type ToolResult } from "./bridge.ts";
import { el, isRecord, link, said, say, text, type Json } from "./view-kit.ts";

const root = document.getElementById("app");
let rows = 0;

const LABEL: Record<string, string> = {
  decision: "Decide",
  review: "Review",
  goal_done: "Confirm done",
};

function decisionRow(host: Bridge, row: HTMLElement, item: Json): void {
  const binding = text(item.binding);
  const options = Array.isArray(item.options)
    ? item.options.filter((o): o is string => typeof o === "string")
    : [];
  if (binding === "" || options.length === 0) return;
  const choices = el("div", "fy-choices");
  const status = el("p", "muted small");
  status.setAttribute("role", "status");
  const recId = `fy-rec-${++rows}`;
  for (const option of options) {
    const b = el("button", "btn", option);
    b.type = "button";
    if (option === text(item.recommend))
      b.setAttribute("aria-describedby", recId);
    b.addEventListener("click", () => {
      for (const x of choices.querySelectorAll("button")) x.disabled = true;
      status.textContent = "Deciding…";
      void host.callTool("view_decide", { binding, option }).then((r) => {
        if (r.isError === true || r.structuredContent?.decided === undefined) {
          status.textContent = said(r, "It wasn't decided.");
          for (const x of choices.querySelectorAll("button"))
            x.disabled = false;
          return;
        }
        choices.replaceChildren();
        status.textContent = `Decided: ${option}.`;
      });
    });
    choices.append(b);
  }
  if (text(item.recommend) !== "") {
    const rec = el("span", "sr-only", "Recommended");
    rec.id = recId;
    row.append(rec);
  }
  row.append(choices, status);
}

function show(host: Bridge, r: ToolResult): void {
  if (root === null) return;
  const s = r.structuredContent;
  if (r.isError === true || s === undefined || !Array.isArray(s.items)) {
    say(
      root,
      r.isError === true
        ? said(r, "githost couldn't read what needs you.")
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
    const by =
      text(item.asked_by) !== "" ? text(item.asked_by) : text(item.author);
    row.append(
      head,
      el(
        "p",
        "meta small",
        by !== "" ? `${text(item.repo)} · ${by}` : text(item.repo),
      ),
    );
    if (item.kind === "decision") decisionRow(host, row, item);
    list.append(row);
  }
  const parts: HTMLElement[] = [];
  if (list.childElementCount === 0)
    parts.push(el("p", "muted", "Nothing needs you right now."));
  else parts.push(list);
  if (s.more === true) {
    const page = typeof s.page === "number" ? s.page : 1;
    const more = el("button", "btn more", "More");
    more.type = "button";
    more.addEventListener("click", () => {
      more.disabled = true;
      void host
        .callTool("show_for_you", { page: page + 1 })
        .then((n) => show(host, n));
    });
    parts.push(more);
  }
  root.replaceChildren(...parts);
}

say(root, "Loading what needs you…");
void connect("githost-for-you", "1.0.0").then((host) => {
  host.onToolResult = (r) => show(host, r);
});

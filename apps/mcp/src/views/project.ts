// The show_project view: where a project stands, read-only. Its status's opening, its plan's
// outline, the board's counts and who's on Doing, and what changed since the person last looked.
// "Mark seen" is the person's own tap (view_mark_seen); drawing the view marks nothing.
import { connect, type Bridge, type ToolResult } from "./bridge.ts";
import { el, isRecord, link, said, say, text } from "./view-kit.ts";

const root = document.getElementById("app");

function show(host: Bridge, r: ToolResult): void {
  if (root === null) return;
  const s = r.structuredContent;
  if (r.isError === true || s === undefined || typeof s.project !== "string") {
    say(
      root,
      r.isError === true
        ? said(r, "githost couldn't read this project.")
        : "Nothing to show.",
    );
    return;
  }
  const parts: HTMLElement[] = [];
  const h = el("h1", "pj-title");
  h.append(link(host, s.project, text(s.page)));
  parts.push(h, el("p", "meta small", text(s.repo)));
  const status = isRecord(s.status) ? text(s.status.opening) : "";
  if (status !== "") parts.push(el("p", "pj-opening", status));
  const outline =
    isRecord(s.plan) && Array.isArray(s.plan.outline)
      ? s.plan.outline.filter((x): x is string => typeof x === "string")
      : [];
  if (outline.length > 0) {
    const ol = el("ol", "pj-outline small");
    for (const o of outline) ol.append(el("li", "", o));
    parts.push(el("h2", "pj-h", "Plan"), ol);
  }
  if (isRecord(s.board) && Array.isArray(s.board.columns)) {
    const counts = s.board.columns
      .filter(isRecord)
      .map(
        (c) =>
          `${text(c.value) !== "" ? text(c.value) : "No column"} ${typeof c.count === "number" ? c.count : 0}`,
      )
      .join(" · ");
    const board = el("p", "small");
    board.append(link(host, "Board", text(s.board_page)), `: ${counts}`);
    parts.push(board);
    const doing = Array.isArray(s.board.doing)
      ? s.board.doing.filter(isRecord)
      : [];
    if (doing.length > 0) {
      const ul = el("ul", "pj-doing small");
      for (const d of doing) {
        const li = el("li");
        const who = Array.isArray(d.assignees)
          ? d.assignees.filter((x) => typeof x === "string").join(", ")
          : "";
        li.append(
          link(host, text(d.title), text(d.page)),
          who !== "" ? ` · ${who}` : "",
        );
        ul.append(li);
      }
      parts.push(ul);
    }
  }
  const changed = Array.isArray(s.changed) ? s.changed.filter(isRecord) : [];
  const since = text(s.seen_at);
  parts.push(
    el(
      "h2",
      "pj-h",
      changed.length === 0
        ? "Nothing new since you last looked"
        : since === ""
          ? `${changed.length} recent changes`
          : `${changed.length} new since you last looked`,
    ),
  );
  if (changed.length > 0) {
    const ul = el("ul", "pj-changed small");
    for (const c of changed.slice(0, 3))
      ul.append(
        el(
          "li",
          "",
          `${text(c.subject)}${text(c.author) !== "" ? ` · ${text(c.author)}` : ""}`,
        ),
      );
    parts.push(ul);
  }
  const mark = s.mark_seen;
  if (isRecord(mark) && changed.length > 0) {
    const b = el("button", "btn", "Mark seen");
    b.type = "button";
    const done = el("p", "muted small");
    done.setAttribute("role", "status");
    b.addEventListener("click", () => {
      b.disabled = true;
      void host
        .callTool("view_mark_seen", { thing: mark.thing, at: mark.at })
        .then((m) => {
          if (m.isError === true) {
            b.disabled = false;
            done.textContent = said(m, "It wasn't marked seen.");
          } else done.textContent = "Marked seen.";
        });
    });
    parts.push(b, done);
  }
  root.replaceChildren(...parts);
}

say(root, "Loading the project…");
void connect("githost-project", "1.0.0").then((host) => {
  host.onToolResult = (r) => show(host, r);
});

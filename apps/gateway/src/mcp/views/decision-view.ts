// The show_decision view's page, drawn from one decision (the `decision` tool's answer plus the
// repository, its web page and a binding for view_decide). Pure DOM, no host: decision.ts wires it
// to the host through ext-apps; a preview can call it with a fixture.
//
// Laid out for a chat column about 200px tall: the first page is the question and every option as
// a button (two to four; past four the recommended one and "Other options…"), each saying what it
// means; the reasons page sideways after it, one section at a time. Feedback and handing it on
// happen on the full page in githost. The buttons are the web's DecisionChoice: same classes, same
// marks (an amber edge and "Recommended"), so a decision looks the same wherever it's decided.
import {
  consequence,
  decisionParts,
  decisionText,
} from "../../repo/decision-text.ts";

/** Who asked, or who left feedback: a commit's author (docs/api/record.md "Decisions"). */
export interface ViewAsker {
  login: string | null;
  name: string;
  at: string;
  pushed_by: string | null;
}

/** The view's data: `decision`'s answer, plus where it lives and how to decide it from here. */
export interface ViewDecision {
  path: string;
  title: string;
  options: string[];
  recommend: string | null;
  for: string[];
  decided: string | null;
  body: string;
  body_truncated: boolean;
  asked_by: ViewAsker | null;
  viewer: { can_decide: boolean; reason: "not_asked" | "no_write" | null };
  repo: string;
  page: string;
  binding: string;
}

/** What deciding from the view came back with: the answer committed, or what went wrong, as is. */
export type Decided =
  | { ok: true; decided: string; commit: string | undefined }
  | { ok: false; error: string };

/** What the page asks of its host. */
export interface ViewHost {
  decide(option: string): Promise<Decided>;
  open(url: string): void;
}

const isRecord = (v: unknown): v is { [key: string]: unknown } =>
  typeof v === "object" && v !== null;
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");
const strOrNull = (v: unknown): v is string | null =>
  v === null || typeof v === "string";

/** structuredContent as the view's data, or undefined if it isn't a decision. */
export function viewDecision(v: unknown): ViewDecision | undefined {
  if (!isRecord(v)) return undefined;
  const viewer = v.viewer;
  const asker = v.asked_by;
  if (
    typeof v.path !== "string" ||
    typeof v.title !== "string" ||
    !isStrings(v.options) ||
    !strOrNull(v.recommend) ||
    !isStrings(v.for) ||
    !strOrNull(v.decided) ||
    typeof v.body !== "string" ||
    typeof v.repo !== "string" ||
    typeof v.page !== "string" ||
    typeof v.binding !== "string" ||
    !isRecord(viewer) ||
    typeof viewer.can_decide !== "boolean"
  )
    return undefined;
  const reason =
    viewer.reason === "not_asked" || viewer.reason === "no_write"
      ? viewer.reason
      : null;
  const asked_by: ViewAsker | null =
    isRecord(asker) && typeof asker.name === "string"
      ? {
          login: typeof asker.login === "string" ? asker.login : null,
          name: asker.name,
          at: typeof asker.at === "string" ? asker.at : "",
          pushed_by:
            typeof asker.pushed_by === "string" ? asker.pushed_by : null,
        }
      : null;
  return {
    path: v.path,
    title: v.title,
    options: v.options,
    recommend: v.recommend,
    for: v.for,
    decided: v.decided,
    body: v.body,
    body_truncated: v.body_truncated === true,
    asked_by,
    viewer: { can_decide: viewer.can_decide, reason },
    repo: v.repo,
    page: v.page,
    binding: v.binding,
  };
}

type Kid = Node | string | false | undefined;
function el(
  tag: string,
  attrs: { [key: string]: string } = {},
  ...kids: Kid[]
): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const k of kids) if (k !== false && k !== undefined) e.append(k);
  return e;
}

const CHECK =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" class="icon"><path fill="currentColor" d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.75.75 0 0 1 1.06-1.06L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></svg>';

const list = (names: string[]): string =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Draw the decision into `root`, and keep it current as the viewer decides. */
export function render(
  root: HTMLElement,
  d: ViewDecision,
  host: ViewHost,
): void {
  let decided = d.decided;
  let note: { ok: boolean; text: string } | undefined;
  let busy: string | undefined;
  let at = 0;
  let unfolded = false;
  const text = decisionText(d.body);
  const parts = decisionParts(d.body);

  const choice = (o: string): HTMLElement => {
    const open = decided === null;
    const rec = o === d.recommend;
    const detail = consequence(text, o);
    if (o === decided) {
      const t = el("span", { class: "dc-choice-t" });
      t.innerHTML = CHECK;
      t.append(` ${o}`);
      return el(
        "p",
        { class: "dc-choice chosen" },
        t,
        el("span", { class: "dc-choice-rec small" }, "chosen"),
        detail !== undefined &&
          el("span", { class: "dc-choice-d small" }, detail),
      );
    }
    const b = el(
      "button",
      { type: "button", class: `dc-choice btn${rec ? " rec" : ""}` },
      el("span", { class: "dc-choice-t" }, open ? o : `Choose ${o} instead`),
      rec && el("span", { class: "dc-choice-rec small" }, "Recommended"),
      detail !== undefined &&
        el("span", { class: "dc-choice-d small" }, detail),
    );
    if (busy !== undefined) b.setAttribute("disabled", "");
    if (busy === o) b.setAttribute("aria-busy", "true");
    b.addEventListener("click", () => void decide(o));
    return b;
  };

  const decide = async (o: string): Promise<void> => {
    busy = o;
    note = undefined;
    draw();
    const r = await host.decide(o).catch((e: unknown): Decided => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    }));
    busy = undefined;
    if (r.ok) {
      decided = r.decided;
      note = {
        ok: true,
        text: `Decided: ${r.decided}. Committed as you${r.commit !== undefined ? ` in ${r.commit.slice(0, 7)}` : ""}.`,
      };
    } else note = { ok: false, text: r.error };
    at = 0;
    draw();
  };

  const link = (label: string, cls = "link"): HTMLElement => {
    const a = el("a", { href: d.page, class: cls }, label);
    a.addEventListener("click", (e) => {
      e.preventDefault();
      host.open(d.page);
    });
    return a;
  };

  // Page one: the question, then the options; for someone not deciding, the options as a list.
  const first = (): HTMLElement => {
    const who =
      d.for.length > 0 ? list(d.for) : "the repository's administrators";
    const from =
      d.asked_by !== null ? (d.asked_by.login ?? d.asked_by.name) : undefined;
    const meta = el(
      "p",
      { class: "meta small" },
      el(
        "span",
        { class: `state ${decided === null ? "open" : "done"}` },
        decided === null ? "Open" : "Decided",
      ),
      ` For ${who}${from !== undefined ? ` · from ${from}` : ""}`,
    );
    const page = el(
      "section",
      { class: "page", "aria-label": "Decide" },
      meta,
      el("h1", {}, d.title),
    );
    if (note !== undefined)
      page.append(
        el(
          "p",
          {
            class: `note ${note.ok ? "ok" : "bad"}`,
            role: note.ok ? "status" : "alert",
          },
          note.text,
        ),
      );
    if (d.viewer.can_decide && d.options.length > 0) {
      const shown =
        d.options.length <= 4 || unfolded
          ? d.options
          : d.options.filter((o) => o === d.recommend || o === decided);
      const more = d.options.length - shown.length;
      const box = el("div", { class: "dc-choices" }, ...shown.map(choice));
      if (more > 0) {
        const b = el(
          "button",
          { type: "button", class: "more small" },
          `Other options… (${more})`,
        );
        b.addEventListener("click", () => {
          unfolded = true;
          draw();
        });
        box.append(b);
      }
      page.append(box);
      page.append(
        el(
          "p",
          { class: "acts small" },
          link("Send feedback"),
          link("Hand to…"),
        ),
      );
    } else if (d.viewer.can_decide) {
      page.append(
        el(
          "p",
          { class: "small" },
          "No options are set: ",
          link("answer it in githost"),
          ".",
        ),
      );
    } else {
      page.append(
        el(
          "ul",
          { class: "dc-list" },
          ...d.options.map((o) =>
            el(
              "li",
              o === decided ? { class: "chosen" } : {},
              o,
              o === d.recommend
                ? el("span", { class: "muted" }, " · Recommended")
                : undefined,
            ),
          ),
        ),
      );
      page.append(
        el(
          "p",
          { class: "small muted" },
          d.viewer.reason === "no_write"
            ? "It's for you, but you can't write to this repository. Ask an admin for write access."
            : "This one isn't for you to decide.",
        ),
      );
    }
    return page;
  };

  // The reasons, one page each: why it's asked, then what each option means.
  const reasons = (): HTMLElement[] => {
    const pages: HTMLElement[] = [];
    if (parts.intro.length > 0)
      pages.push(
        el(
          "section",
          { class: "page", "aria-label": "Why" },
          el("h2", {}, "Why"),
          ...parts.intro.map((p) => el("p", {}, p)),
        ),
      );
    for (const s of parts.sections) {
      if (s.paragraphs.length === 0) continue;
      pages.push(
        el(
          "section",
          { class: "page", "aria-label": s.head },
          el(
            "h2",
            {},
            s.head,
            s.head === d.recommend
              ? el("span", { class: "tag small" }, "Recommended")
              : undefined,
          ),
          ...s.paragraphs.map((p) => el("p", {}, p)),
        ),
      );
    }
    return pages;
  };

  const draw = (): void => {
    const pages = [first(), ...reasons()];
    at = Math.min(at, pages.length - 1);
    const page = pages[at] ?? first();
    const nav = el("nav", { class: "pager small", "aria-label": "Pages" });
    if (pages.length > 1) {
      const prev = el(
        "button",
        { type: "button", class: "btn sm" },
        "‹ Previous",
      );
      const next = el(
        "button",
        { type: "button", class: "btn sm" },
        at === 0 ? "Why ›" : "Next ›",
      );
      if (at === 0) prev.setAttribute("disabled", "");
      if (at === pages.length - 1) next.setAttribute("disabled", "");
      prev.addEventListener("click", () => {
        at = Math.max(0, at - 1);
        draw();
      });
      next.addEventListener("click", () => {
        at = Math.min(pages.length - 1, at + 1);
        draw();
      });
      nav.append(
        prev,
        el(
          "span",
          { class: "count muted", "aria-live": "polite" },
          `${at + 1} of ${pages.length}`,
        ),
        next,
      );
    }
    nav.append(link("Open in githost", "open"));
    root.replaceChildren(page, nav);
  };
  draw();
}

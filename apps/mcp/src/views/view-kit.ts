// What the For you and project views share: building the DOM, reading a tool's answer, and the
// host's tools. The decision view has its own (decision-view.ts), from before these.
import type { Bridge, ToolResult } from "./bridge.ts";

export type Json = { [key: string]: unknown };
export const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null;
export const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** An element with a class and text. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  content = "",
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  if (content !== "") e.textContent = content;
  return e;
}

/** A link that opens githost through the host (a view's iframe can't navigate itself). */
export function link(
  host: Bridge,
  label: string,
  url: string,
  cls = "link",
): HTMLAnchorElement {
  const a = el("a", cls, label);
  a.href = url;
  a.addEventListener("click", (e) => {
    e.preventDefault();
    void host.openLink(url);
  });
  return a;
}

/** A tool's answer as a sentence for the reader: its text, without the tool's own name. */
export function said(r: ToolResult, fallback: string): string {
  const t = (r.content ?? [])
    .flatMap((c) => (c.type === "text" && c.text !== undefined ? [c.text] : []))
    .join("\n")
    .trim()
    .replace(/^[a-z][a-z0-9_]*:\s*/, "");
  return t !== "" ? t : fallback;
}

/** A muted line in place of the view: loading, or what went wrong. */
export function say(root: HTMLElement | null, message: string): void {
  root?.replaceChildren(el("p", "muted small", message));
}

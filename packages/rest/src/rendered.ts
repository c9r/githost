// GitHub's `body_html`, asked with `Accept: application/vnd.github.html+json` (or `full+json`): a
// read's Markdown bodies rendered as every front renders them (bodies.ts), at most
// BODIES.bodiesHtml calls for a whole page, and none when every body is empty.

import type { CodeActions } from "@githost/engine/contract";
import { codeClient } from "@githost/repo/code-client";
import { linkFacts } from "@githost/repo/issues-client";
import { BOUNDS as BODIES, bodiesHtml } from "./bodies.ts";
import { answered } from "./code.ts";
import type { Deps } from "./deps.ts";

/** The calls rendering a page's bodies makes at most. */
export const RENDER_CALLS = BODIES.bodiesHtml;

/** The repository the bodies are written in. */
export interface BodyRepo {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

/** `bodies`, each rendered as HTML, in order; undefined where rendering left one out. */
export async function renderedIn(
  deps: Deps,
  d: BodyRepo,
  bodies: readonly (string | null | undefined)[],
): Promise<(string | undefined)[]> {
  return await bodiesHtml(
    {
      directory: deps.directory,
      linkFacts: (numbers) => linkFacts(deps.collab, d.id, numbers),
      markdown: async (params) =>
        answered<CodeActions["markdown"]["answer"]>(
          await codeClient.read(await deps.code(), {
            repo: { owner: d.owner, name: d.name },
            action: "markdown",
            params,
          }),
        ),
    },
    { full: d.owner + "/" + d.name },
    bodies,
  );
}

/**
 * Which of a body's forms GitHub's `Accept` asks for: `raw` (`body`, the default), `text`
 * (`body_text` alone), `html` (`body_html` alone) or `full` (all three).
 */
export type BodyMedia = "raw" | "text" | "html" | "full";

/**
 * A shape with its body in the forms asked for: `body`, `body_text`, `body_html`. `body` is absent
 * only when `text` or `html` alone was asked and rendering gave it.
 */
export type Rendered<T> = Omit<T, "body"> &
  Partial<Pick<T, "body" & keyof T>> & {
    readonly body_text?: string | undefined;
    readonly body_html?: string | undefined;
  };

/** `items` with each body in the forms `media` asks for (≤RENDER_CALLS calls, none for `raw`). */
export async function withBodies<T extends { readonly body?: unknown }>(
  deps: Deps,
  d: BodyRepo,
  items: readonly T[],
  bodies: readonly (string | null | undefined)[],
  media: BodyMedia,
): Promise<Rendered<T>[]> {
  if (media === "raw") return [...items];
  const rendered = await renderedIn(deps, d, bodies);
  return items.map((item, i) => inForms(item, rendered[i], media));
}

/** `item` with its body in the forms `media` asks for. */
export async function withOneBody<T extends { readonly body?: unknown }>(
  deps: Deps,
  d: BodyRepo,
  item: T,
  body: string | null | undefined,
  media: BodyMedia,
): Promise<Rendered<T>> {
  if (media === "raw") return item;
  const [rendered] = await renderedIn(deps, d, [body]);
  return inForms(item, rendered, media);
}

/**
 * `item` as `media` shows it, given its body rendered (undefined: rendering left it out, so the
 * body stays as written, which is all there is to show).
 */
function inForms<T extends { readonly body?: unknown }>(
  item: T,
  html: string | undefined,
  media: Exclude<BodyMedia, "raw">,
): Rendered<T> {
  if (html === undefined) return item;
  const forms = {
    ...(media === "text" || media === "full"
      ? { body_text: textOf(html) }
      : {}),
    ...(media === "html" || media === "full" ? { body_html: html } : {}),
  };
  if (media === "full") return { ...item, ...forms };
  // `text` or `html` alone: the body as written goes, as GitHub's does. What's left is T but its
  // body, which Rendered<T> allows; the checker can't follow Omit over a type parameter.
  const { body: _written, ...rest } = item;
  return { ...rest, ...forms } as Rendered<T>;
}

/** A character reference's character; U+FFFD for one no string can hold (past U+10FFFF, a surrogate). */
function charOf(code: number): string {
  return code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
    ? "\ufffd"
    : String.fromCodePoint(code);
}

/** Rendered HTML as the text it shows, as GitHub's `body_text`: tags dropped, entities read. */
export function textOf(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|pre|blockquote|tr)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&#(\d+);/g, (_m, n: string) => charOf(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => charOf(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

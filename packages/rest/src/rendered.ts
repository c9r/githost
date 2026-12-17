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

/** A shape that may carry its body rendered, GitHub's `body_html`. */
export type Rendered<T> = T & { readonly body_html?: string | undefined };

/** `items` with `body_html` beside each body, when `html` asks for it. */
export async function withBodyHtml<T extends object>(
  deps: Deps,
  d: BodyRepo,
  items: readonly T[],
  bodies: readonly (string | null | undefined)[],
  html: boolean,
): Promise<Rendered<T>[]> {
  if (!html) return [...items];
  const rendered = await renderedIn(deps, d, bodies);
  return items.map((item, i) => {
    const body_html = rendered[i];
    return body_html === undefined ? item : { ...item, body_html };
  });
}

/** `item` with `body_html` beside its body, when `html` asks for it. */
export async function withOneBodyHtml<T extends object>(
  deps: Deps,
  d: BodyRepo,
  item: T,
  body: string | null | undefined,
  html: boolean,
): Promise<Rendered<T>> {
  if (!html) return item;
  const [rendered] = await renderedIn(deps, d, [body]);
  return rendered === undefined ? item : { ...item, body_html: rendered };
}

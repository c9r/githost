// A Project's item panel (GitHub's side panel, `?pane=issue&itemId=<id>` on the view's own address):
// the item read beside the view, and its writes. A draft is opened, edited (title and body) and
// converted to an issue in a repository (convertProjectV2DraftIssueItemToIssue) from here; an issue
// or pull request shows what the Project knows of it, and links to it.
//
// The panel's forms post to the item's own route (`…/projects/:n/items/:id`), one op each, and
// redirect (303) back to the view they came from with the panel open, so a reload never posts again.
//
// Bounds, in subrequests: the panel's read, beside the view's, is the item (1) and, for an issue or
// pull request, what it says now (1: the Project keeps no copy of its text) and that as HTML (3 at
// most); a view with the panel open drops a Load more's cell (its page). A write: the
// directory's number (1), then one PATCH (1); a convert also names the repository in the directory
// (1), then the convert (1).

import { HttpError } from "@githost/lib/http-error";
import { repoByName } from "@githost/directory/read";
import * as ProjectsClient from "@githost/repo/projects-client";
import {
  contentFacts,
  type FramedItem,
  type GridRow,
} from "@githost/repo/projects";
import { bodies } from "../repo/collab";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";
import type { ViewHref } from "./view-href";

const ID = /^[1-9]\d{0,15}$/;

/** The item the address opens in the panel, or undefined for none. */
export function paneItem(url: URL): number | undefined {
  if (url.searchParams.get("pane") !== "issue") return undefined;
  const raw = url.searchParams.get("itemId") ?? "";
  return ID.test(raw) ? Number(raw) : undefined;
}

/** The view's address with item `itemId` open in the panel (its overrides kept, a Load more's cell not). */
export function paneHref(href: ViewHref, itemId: number): string {
  const at = href.with({});
  return `${at}${at.includes("?") ? "&" : "?"}pane=issue&itemId=${String(itemId)}`;
}

/** The address with the panel's parameters and a Load more's cell dropped: what a view draws beside the panel. */
export function withoutPane(url: URL): URL {
  const u = new URL(url);
  for (const k of ["pane", "itemId", "more"]) u.searchParams.delete(k);
  return u;
}

/** What the panel shows. */
export interface Pane extends FramedItem {
  /** What its issue or pull request says now; undefined for a draft, or when it can't be read. */
  readonly text: string | undefined;
  /** That as HTML; undefined when there's none, or it couldn't be rendered (the text is shown). */
  readonly html: string | undefined;
}

/**
 * An issue's text as its own page shows it, its references read as its repository's. The panel
 * opens without it: someone may read a repository's issues and not its code, which renders them.
 */
async function rendered(
  s: Services,
  at: {
    readonly repoId: number;
    readonly owner: string;
    readonly repo: string;
  },
  text: string | undefined,
): Promise<string | undefined> {
  if (text === undefined || text.trim() === "") return undefined;
  try {
    const full = `${at.owner}/${at.repo}`;
    return (await bodies(s, { repoId: at.repoId, full }, [text]))[0];
  } catch {
    return undefined;
  }
}

/** The panel's read: the item with the Project's fields; undefined when it isn't there. */
export async function readPane(
  s: Services,
  projectId: number,
  itemId: number,
): Promise<Pane | undefined> {
  try {
    const got = await onProject(s, "project item", (a) =>
      ProjectsClient.item(a, projectId, itemId),
    );
    const facts = contentFacts(got.item.content);
    if (facts === undefined)
      return { ...got, text: undefined, html: undefined };
    const texts = await onProject(s, "project item text", (a) =>
      ProjectsClient.texts(a, projectId, [got.item]),
    );
    const text = texts.get(itemId);
    return { ...got, text, html: await rendered(s, facts, text) };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/** The repositories the view's items come from, as `owner/name`, for the convert's suggestions. */
export function reposOf(rows: readonly GridRow[]): string[] {
  const seen = new Set<string>();
  for (const r of rows)
    if (r.repo !== null) seen.add(`${r.repo.owner}/${r.repo.name}`);
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/** The item route's path, which the panel's forms post to. */
export const itemAction = (base: string, itemId: number): string =>
  `${base}/items/${String(itemId)}`;

const MAX_TITLE = 256;
const MAX_BODY = 65536;

/** Where a write goes back to: the view it came from (`back`), only ever one of this Project's. */
function backTo(base: string, raw: string, itemId: number | undefined): URL {
  const fallback = new URL(base, "https://githost.invalid");
  let u: URL;
  try {
    u = new URL(raw, "https://githost.invalid");
  } catch {
    u = fallback;
  }
  if (u.origin !== fallback.origin || !u.pathname.startsWith(`${base}/views/`))
    u = fallback;
  for (const k of ["done", "failed"]) u.searchParams.delete(k);
  if (itemId === undefined) {
    u.searchParams.delete("pane");
    u.searchParams.delete("itemId");
  } else {
    u.searchParams.set("pane", "issue");
    u.searchParams.set("itemId", String(itemId));
  }
  return u;
}

const said = (u: URL, kind: "done" | "failed", text: string): string => {
  u.searchParams.set(kind, text);
  return u.pathname + u.search;
};

/**
 * A panel form's write, then the view it came from with the panel open and what happened. Undefined
 * when the route names no Project the viewer sees, or no item of it.
 */
export async function paneWrite(
  s: Services,
  route: ProjectRoute,
  rawItem: string,
  request: Request,
): Promise<string | undefined> {
  if (!ID.test(rawItem)) return undefined;
  const itemId = Number(rawItem);
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  const form = await request.formData();
  const get = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v.replace(/\r\n?/g, "\n") : "";
  };
  const back = backTo(base, get("back"), itemId);
  const op = get("op");
  try {
    if (op === "draft") {
      const title = get("title").trim();
      if (title === "")
        return said(
          back,
          "failed",
          "A draft needs a title. Nothing was changed.",
        );
      if (title.length > MAX_TITLE)
        return said(
          back,
          "failed",
          `A title is at most ${String(MAX_TITLE)} characters. Nothing was changed.`,
        );
      const body = get("body");
      if (body.length > MAX_BODY)
        return said(
          back,
          "failed",
          "That body is too long. Nothing was changed.",
        );
      await onProject(s, "project draft", (a) =>
        ProjectsClient.patchItem(a, found.id, itemId, {
          values: [],
          named: [],
          archived: null,
          draft: { title, body },
          position: null,
          expect: null,
        }),
      );
      return said(back, "done", "Saved.");
    }
    if (op === "convert") {
      const name = get("repo")
        .trim()
        .replace(/^\/+|\/+$/g, "");
      const [owner, repo, ...rest] = name.split("/");
      if (
        owner === undefined ||
        repo === undefined ||
        owner === "" ||
        repo === "" ||
        rest.length > 0
      )
        return said(
          back,
          "failed",
          "Name the repository as owner/name. Nothing was changed.",
        );
      s.budget.spend("directory repository by name");
      const target = await repoByName(await s.directory(), owner, repo);
      if (target === undefined)
        return said(
          back,
          "failed",
          `There's no repository ${name} you can read. Nothing was changed.`,
        );
      const done = await onProject(s, "project draft convert", (a) =>
        ProjectsClient.convertDraft(a, found.id, itemId, {
          repoId: target.id,
          owner: target.owner,
          repo: target.name,
        }),
      );
      const c = done.item.content;
      const n =
        c.type === "Issue" || c.type === "PullRequest"
          ? ` as ${target.owner}/${target.name}#${String(c.facts.number)}`
          : "";
      return said(back, "done", `Converted to an issue${n}.`);
    }
    return said(back, "failed", "Nothing was changed.");
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404 && op !== "convert") return undefined;
    const why =
      e.status === 403
        ? op === "convert"
          ? "You can't open issues in that repository. Nothing was changed."
          : "Only the Project's writers can change its items."
        : e.status === 404
          ? "That repository isn't one you can open issues in. Nothing was changed."
          : `That didn't work: ${e.message}.`;
    return said(back, "failed", why);
  }
}

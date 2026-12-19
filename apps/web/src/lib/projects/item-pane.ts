// A Project's item panel (GitHub's side panel, `?pane=issue&itemId=<id>` on the view's own address):
// the item read beside the view, and its writes. A draft is opened, edited (title and body) and
// converted to an issue in a repository (convertProjectV2DraftIssueItemToIssue) from here; an issue
// or pull request shows what the Project knows of it, and links to it.
//
// The panel's form posts to the item's own route (`…/projects/:n/items/:id`), one op each, and
// redirects (303) back to the view it came from with the panel open, so a reload never posts again.
// A write that's refused is answered with that view instead, the panel holding what was typed: a
// redirect would draw the stored draft over it. A draft someone else changed meanwhile is a refusal
// too, with theirs shown beside it; saving again replaces theirs.
//
// Bounds, in subrequests: the panel's read, beside the view's, is the item (1) and, for an issue or
// pull request, what it says now (1: the Project keeps no copy of its text) and that as HTML (3 at
// most); a view with the panel open drops a Load more's cell (its page). A write: the
// directory's number (1), then one PATCH (1), and one more when only something else about the item
// changed meanwhile; a convert also names the repository in the directory (1), then the convert (1).
// Refused, the view with its panel is read after it (3, and the text's 4 when the draft has become
// an issue meanwhile).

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

/** What the draft's form held when its write was refused. */
export interface Typed {
  readonly title: string;
  readonly body: string;
  readonly repo: string;
}

/** A write that changed nothing, or not everything: the view drawn again with what was typed. */
export interface PaneRefused {
  readonly status: number;
  /** The view's number, and its address with the panel open (no outcome in it). */
  readonly view: string;
  readonly back: URL;
  readonly itemId: number;
  readonly typed: Typed;
  readonly why: string;
  /** Someone else changed the draft's title or body: the panel shows theirs beside what was typed. */
  readonly conflict: boolean;
}

/** Where a write goes next, or the view to draw again with what was typed. */
export type PaneOutcome =
  | { readonly to: string }
  | { readonly refused: PaneRefused };

/**
 * A draft's text as the form was drawn with it, short enough to post back: so a save can tell
 * someone else's edit of the text from any other change to the item (its Status, its place).
 */
export async function draftMark(d: {
  readonly title: string;
  readonly body: string;
}): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([d.title, d.body])),
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Saves the draft's text. "theirs": someone else changed that text since the form was drawn;
 * "issue": they converted it, and it's a draft no longer. Neither writes anything.
 */
async function saveDraft(
  s: Services,
  projectId: number,
  itemId: number,
  typed: Typed,
  was: string,
  expect: number | null,
): Promise<"saved" | "theirs" | "issue"> {
  const patch = (at: number | null) =>
    onProject(s, "project draft", (a) =>
      ProjectsClient.patchItem(a, projectId, itemId, {
        values: [],
        named: [],
        archived: null,
        draft: { title: typed.title, body: typed.body },
        position: null,
        expect: at,
      }),
    );
  const first = await patch(expect);
  if ("changed" in first) return "saved";
  const now = first.conflict.item;
  if (now.content.type !== "DraftIssue") return "issue";
  const mark = await draftMark(now.content.draft);
  // Someone saved the very same words: there's nothing of theirs to lose.
  if (mark === (await draftMark(typed))) return "saved";
  if (mark !== was) return "theirs";
  // Only something else about the item changed: the text is still what the form was drawn with.
  return "changed" in (await patch(now.updatedAt)) ? "saved" : "theirs";
}

/**
 * The panel form's write: where it goes next, the view it came from with the panel open and what
 * happened, or, refused, that view to draw with what was typed. Undefined when the route names no
 * Project the viewer sees, or no item of it.
 */
export async function paneWrite(
  s: Services,
  route: ProjectRoute,
  rawItem: string,
  request: Request,
): Promise<PaneOutcome | undefined> {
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
  const typed: Typed = {
    title: get("title").trim(),
    body: get("body"),
    repo: get("repo").trim(),
  };
  const was = get("was");
  const expect = ID.test(get("expect")) ? Number(get("expect")) : null;
  // A `back` that named no view leads to the Project, which opens its first: the first made, here.
  const view = /\/views\/([1-9]\d{0,9})$/.exec(back.pathname)?.[1] ?? "1";
  const refused = (
    status: number,
    why: string,
    conflict = false,
  ): PaneOutcome => ({
    refused: { status, view, back, itemId, typed, why, conflict },
  });
  const op = get("op");
  let saved = false;
  // Said of a convert whose draft was saved first.
  const kept = () =>
    saved ? "Your draft is saved, but not converted." : "Nothing was changed.";
  try {
    if (op !== "draft" && op !== "convert")
      return refused(422, "Nothing was changed.");
    if (typed.title === "")
      return refused(422, "A draft needs a title. Nothing was changed.");
    if (typed.title.length > MAX_TITLE)
      return refused(
        422,
        `A title is at most ${String(MAX_TITLE)} characters. Nothing was changed.`,
      );
    if (typed.body.length > MAX_BODY)
      return refused(
        422,
        `A body is at most ${MAX_BODY.toLocaleString("en-US")} characters, and this is ${typed.body.length.toLocaleString("en-US")}. Nothing was changed.`,
      );
    // Converting saves what's typed above it first, so the issue opens with it.
    if (op === "draft" || (await draftMark(typed)) !== was) {
      const how = await saveDraft(s, found.id, itemId, typed, was, expect);
      if (how === "issue")
        return refused(
          409,
          "Someone else converted this draft to an issue while you were typing. What you typed isn't saved: it's below, to copy.",
        );
      if (how === "theirs")
        return refused(
          409,
          "Someone else changed this draft while you were typing. Theirs is below what you typed; saving again replaces it with yours.",
          true,
        );
      saved = true;
    }
    if (op === "draft") return { to: said(back, "done", "Saved.") };
    const name = typed.repo.replace(/^\/+|\/+$/g, "");
    const [owner, repo, ...rest] = name.split("/");
    if (
      owner === undefined ||
      repo === undefined ||
      owner === "" ||
      repo === "" ||
      rest.length > 0
    )
      return refused(422, `Name the repository as owner/name. ${kept()}`);
    s.budget.spend("directory repository by name");
    const target = await repoByName(await s.directory(), owner, repo);
    if (target === undefined)
      return refused(
        422,
        `There's no repository ${name} you can read. ${kept()}`,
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
    return { to: said(back, "done", `Converted to an issue${n}.`) };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    const converting = op === "convert" && (saved || typed.repo !== "");
    if (e.status === 404 && !converting) return undefined;
    const why =
      e.status === 403
        ? saved || (converting && (await draftMark(typed)) === was)
          ? `You can't open issues in that repository. ${kept()}`
          : "Only the Project's writers can change its items. What you typed isn't saved: copy it to keep it."
        : e.status === 404
          ? `That repository isn't one you can open issues in. ${kept()}`
          : `That didn't work: ${e.message}. ${kept()}`;
    return refused(e.status, why);
  }
}

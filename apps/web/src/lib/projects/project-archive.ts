// A Project's archived items (GitHub's Archive), read and written for
// /orgs|/users/:x/projects/:n/archive: the latest archived first, 30 to a page, searched by their
// titles' words. Anyone who reads the Project sees them, each item of a repository they can't read
// hidden as it is in a view; a writer brings them back, one or several in one write, where they were.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then the page of items (1).
// A write: the directory's number (1), then one POST (1) whatever the count, or the item read (1) and
// deleted (1), then a redirect.

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import type { FramedArchive, ItemVal } from "@githost/repo/projects";
import { cursorAt, withCursor, type CursorAt } from "../cursor-trail";
import { issuePath, pullPath } from "../format";
import type { Services } from "../services/request";
import { archiveFormOf, writeFormOf } from "./moves";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";
import { archivedNone, archivedSaid, deleteFromProject } from "./project-write";
import type { StateOf } from "./rows";

/** The archived items a page holds, as the lists of Projects do. */
const LISTED = 30;
/** The longest search it reads; longer is cut. */
export const QUERY_MAX = 200;

export interface ArchivePage {
  readonly read: FramedArchive;
  /** The Project's path. */
  readonly base: string;
  /** This page's path, without its search. */
  readonly path: string;
  readonly query: string;
  readonly at: CursorAt;
}

const queryOf = (url: URL): string =>
  (url.searchParams.get("query") ?? "").trim().slice(0, QUERY_MAX);

/** The archive's address for a search, at its first page. */
export const archiveHref = (path: string, query: string): string =>
  query === "" ? path : `${path}?${new URLSearchParams({ query }).toString()}`;

/** The page's read; undefined when the route names no Project the viewer can see. */
export async function archivePage(
  s: Services,
  route: ProjectRoute,
  url: URL,
): Promise<ArchivePage | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const query = queryOf(url);
  const at = cursorAt(url);
  try {
    const read = await onProject(s, "project archive", (a) =>
      ProjectsClient.archive(a, found.id, {
        query,
        first: LISTED,
        after: at.cursor,
      }),
    );
    const base = projectBase(route, read.project.number);
    return { read, base, path: `${base}/archive`, query, at };
  } catch (e) {
    // No Project for this viewer, or a cursor this list never gave.
    if (e instanceof HttpError && (e.status === 404 || e.status === 422))
      return undefined;
    throw e;
  }
}

/**
 * Items brought back: the one whose own button was pressed (`only`), else the checked ones; or one
 * deleted (`op=delete`). Then the same page of the same search again, with what happened.
 */
export async function archiveWrite(
  s: Services,
  route: ProjectRoute,
  url: URL,
  request: Request,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const at = cursorAt(url);
  const here = withCursor(
    archiveHref(`${projectBase(route, found.number)}/archive`, queryOf(url)),
    at.cursor,
    at.trail,
  );
  const back = (kind: "done" | "failed", text: string): string =>
    `${here}${here.includes("?") ? "&" : "?"}${new URLSearchParams({ [kind]: text }).toString()}`;
  /** A write, or the same page saying why not. */
  const attempt = async (write: () => Promise<string>): Promise<string> => {
    try {
      return await write();
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      return back(
        "failed",
        e.status === 403
          ? "You can read this Project but not change it."
          : e.status === 404
            ? "Nothing changed: that item isn’t in this project now."
            : `Nothing changed: ${e.message.replace(/\.$/, "")}.`,
      );
    }
  };
  const form = await request.formData().catch(() => new FormData());
  if (form.get("op") === "delete") {
    const asked = writeFormOf(form);
    if ("bad" in asked || asked.op !== "delete")
      return back("failed", "Nothing changed: the form names no item.");
    return attempt(async () =>
      back("done", await deleteFromProject(s, found.id, asked.item)),
    );
  }
  const named = form.has("only") ? form.getAll("only") : form.getAll("item");
  const f = archiveFormOf(
    "restore",
    named.filter((v): v is string => typeof v === "string"),
  );
  if ("bad" in f) return back("failed", `Nothing changed: ${f.bad}.`);
  return attempt(async () => {
    const { items } = await onProject(s, "project restore", (a) =>
      ProjectsClient.setArchived(a, found.id, {
        items: f.items,
        archived: false,
      }),
    );
    return items.length === 0
      ? back("failed", archivedNone(f))
      : back("done", archivedSaid("restore", items));
  });
}

/** An archived item as its row shows it: its state, its page, and where it's from. */
export interface ArchivedRow {
  readonly state: StateOf;
  readonly href: string | undefined;
  /** `owner/repo#12`; undefined for a draft, and for one the viewer can't read. */
  readonly ref: string | undefined;
  /** `owner/repo`, when `ref` is there. */
  readonly from: string | undefined;
}

export function archivedRow(item: ItemVal): ArchivedRow {
  const c = item.content;
  if (c.type === "DraftIssue" || c.type === "Redacted")
    return {
      state: {
        type: c.type,
        state: null,
        stateReason: null,
        merged: false,
        draft: false,
      },
      href: undefined,
      ref: undefined,
      from: undefined,
    };
  const f = c.facts;
  const repo = `${f.owner}/${f.repo}`;
  return {
    state: {
      type: c.type,
      state: f.state,
      stateReason: f.stateReason,
      merged: f.merged,
      draft: f.draft === true,
    },
    href: (f.isPull ? pullPath : issuePath)(repo, f.number),
    ref: `${repo}#${f.number}`,
    from: repo,
  };
}

// Writing a wiki page from the browser (design w7, w8; program#395): the form's fields read and
// checked, and the save made through plat-wiki's client, making the wiki on its first page. Every
// save is one commit by the person (or agent) signed in; a page someone else saved meanwhile is
// merged when the two edits touch different lines, and answered with the passages when they don't.
import * as CommitsClient from "@githost/repo/commits-client";
import * as WikiClient from "@githost/repo/wiki-client";
import type * as Wiki from "@githost/repo/wiki";
import type { Services } from "./services/request.ts";
import { onRepo } from "./repo/collab.ts";
import {
  FOOTER,
  HOME,
  nameOfFile,
  fits,
  nameOfTitle,
  SIDEBAR,
  titleOf,
} from "./wiki.ts";

/** What the editor posts. `base` is the blob it read; empty for a new page. */
export interface WikiForm {
  /** "preview" shows the page as it'll read, "write" goes back to its source; "save" saves it. */
  action: "write" | "preview" | "save";
  /** A new page's name as typed (the title, spaces and all); the page's own for an edit. */
  name: string;
  content: string;
  base: string;
  message: string;
}

export function readWikiForm(form: FormData, fallbackName: string): WikiForm {
  const text = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  return {
    action:
      text("action") === "preview"
        ? "preview"
        : text("action") === "write"
          ? "write"
          : "save",
    name: text("name") !== "" ? text("name") : fallbackName,
    // A browser posts a textarea's lines with CRLF: the page keeps git's LF.
    content: text("content").replace(/\r\n?/g, "\n"),
    base: text("base"),
    message: text("message").trim(),
  };
}

/** Why a new page's name can't be used, or undefined when it can (GitHub's rule: no slash in a title). */
export function nameProblem(title: string): string | undefined {
  const t = title.trim();
  if (t === "") return "Give the page a title.";
  if (t.includes("/"))
    return "A page's title can't have a slash. Pages are organized in the sidebar.";
  if (t.startsWith("_"))
    return "A title starting with _ is the wiki's own (_Sidebar, _Footer).";
  if (!fits(nameOfTitle(t))) return "That title is too long.";
  return undefined;
}

/** What a page is called: its title, or which of the wiki's own two it is. */
export const pageTitle = (name: string): string =>
  name === SIDEBAR
    ? "the sidebar"
    : name === FOOTER
      ? "the footer"
      : titleOf(name === "" ? HOME : name);

/** The message an edit is saved with when the writer leaves it as it was offered. */
export const defaultMessage = (name: string, isNew: boolean): string =>
  `${isNew ? "Create" : "Update"} ${pageTitle(name)}`;

/** Whether an edit's form gives the page another name: its title typed differently. */
export const renames = (from: string, typed: string): boolean =>
  nameOfTitle(typed) !== nameOfTitle(titleOf(from));

/** A renamed page's file: beside the one it was, so a page in a folder stays there. */
export const renamedFile = (file: string, name: string): string =>
  [...file.split("/").slice(0, -1), `${name}.md`].join("/");

/** The file a deleted page was in, as its record's address says, when it's one of that page's name; else where a page is made. */
export function goneFile(name: string, asked: string | null): string {
  const base = asked?.split("/").at(-1) ?? "";
  return asked !== null && (nameOfFile(asked) === name || base === `${name}.md`)
    ? asked
    : `${name}.md`;
}

/** A sidebar to start from: every page, Home first, as the wiki lists them without one. */
export const sidebarDraft = (names: readonly string[]): string =>
  [...names]
    .sort((a, b) =>
      a === HOME ? -1 : b === HOME ? 1 : a.localeCompare(b, "en"),
    )
    .map((n) => `- [[${titleOf(n)}]]\n`)
    .join("");

/**
 * Save a page: the wiki's id (made now, on the parent, if `wikiId` is undefined: its first page),
 * then the save. 1 call for an existing wiki, 2 for its first page.
 */
export async function savePage(
  s: Services,
  o: { parentId: number; wikiId: number | undefined; save: Wiki.Save },
): Promise<Wiki.Saved> {
  const wikiId =
    o.wikiId ??
    (await onRepo(s, "wiki make", (a) => WikiClient.make(a, o.parentId)))
      .wikiId;
  return onRepo(s, "wiki save", (a) => WikiClient.savePage(a, wikiId, o.save));
}

/**
 * A page's file moved to `to`, or deleted, as one commit, when it's still `base`: 409 when someone
 * changed it since. 1 call.
 */
export async function movePage(
  s: Services,
  o: {
    wikiId: number;
    file: string;
    base: string;
    to?: { file: string; content: string };
    /** Files whose links to it change with it, each at the blob it was read at. */
    with?: readonly { path: string; content: string; base: string | null }[];
    message: string;
  },
): Promise<void> {
  await onRepo(s, "wiki move", (a) =>
    CommitsClient.commitFiles(a, o.wikiId, {
      message: `${o.message}\n`,
      edits: [
        { path: o.file, content: null, base: o.base },
        ...(o.to === undefined
          ? []
          : [{ path: o.to.file, content: o.to.content, base: null }]),
        ...(o.with ?? []),
      ],
    }),
  );
}

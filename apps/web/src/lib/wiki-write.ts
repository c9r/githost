// Writing a wiki page from the browser (design w7, w8; program#395): the form's fields read and
// checked, and the save made through plat-wiki's client, making the wiki on its first page. Every
// save is one commit by the person (or agent) signed in; a page someone else saved meanwhile is
// merged when the two edits touch different lines, and answered with the passages when they don't.
import * as WikiClient from "@githost/repo/wiki-client";
import type * as Wiki from "@githost/repo/wiki";
import type { Services } from "./services/request.ts";
import { onRepo } from "./repo/collab.ts";
import { HOME, nameOfTitle, titleOf } from "./wiki.ts";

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
  if (t === "") return "Give the page a name.";
  if (t.includes("/"))
    return "A page's name can't contain a slash. Folders are for files; the sidebar organizes pages.";
  if (t.startsWith("_"))
    return "A name starting with _ is the wiki's own (_Sidebar, _Footer).";
  if (nameOfTitle(t).length > 200) return "That name is too long.";
  return undefined;
}

/** The message an edit is saved with when the writer leaves it as it was offered. */
export const defaultMessage = (name: string, isNew: boolean): string =>
  `${isNew ? "Create" : "Update"} ${titleOf(name === "" ? HOME : name)}`;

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

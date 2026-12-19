// The wiki aspect's types (program#395; program projects/platform/notebooks/wiki.md). A repository's
// wiki is a repository of its own, `<name>.wiki`, linked to it: its own id, packs, engine and refs,
// with who may read and write it decided as for its parent (repo/can.ts). Its pages are Markdown
// files on its default branch, each addressed by its name, as on GitHub: the file's name without `.md`,
// whatever its folder (wiki-links.ts).
import type * as Repo from "../repo/repo.ts";

/** A page's file: its path in the wiki's repository, `.md` included (`product/Status.md`). */
type WikiPath = string;

/** A page is at most this many bytes, so a save's merge is fixed work in the object. */
const MAX_PAGE_BYTES = 1 << 20;

/** The files one read of a wiki lists (one engine call, `tree` recursive): its pages' index. */
const MAX_WIKI_FILES = 10_000;

/** `POST /wiki` in the parent: its wiki, made now if it has none. */
interface WikiMade {
  /** The wiki's own repository id. */
  readonly wikiId: number;
  /** Its name, the parent's with `.wiki`: what git's URL and the directory call it. */
  readonly name: string;
  /** Made by this call (false: it was there already). */
  readonly created: boolean;
}

/** `POST /wiki/pages` in the wiki: one page saved as one commit by the caller. */
interface WikiSave {
  /**
   * The page: its name (`Product-Status`), found wherever its file is (wiki-links.ts; a new one is
   * `<Name>.md` at the root), or its file's path, ending `.md`, to say exactly which file.
   */
  readonly page: string;
  /** The page's new Markdown, UTF-8, at most MAX_PAGE_BYTES. */
  readonly content: string;
  /**
   * The blob the editor read (null: a new page). When the page moved since, the save merges its
   * edit with the other three ways, as git does, and lands when they touch different lines.
   */
  readonly base: Repo.Oid | null;
  /** The edit's message; absent: "Update <page>" (or "Create <page>"). */
  readonly message?: string | undefined;
}

/** A passage both edits changed: the lines as the base had them, as the other saver left them, and as this save has them. */
interface WikiPassage {
  /** Its first line in the page as it is now (1-based). */
  readonly line: number;
  /** Its first line in the draft (1-based), and how many lines it has there (this save's). */
  readonly draftLine: number;
  readonly draftLines: number;
  readonly base: string;
  readonly theirs: string;
  readonly ours: string;
}

/** What a save did: landed (merged when the page had moved), or refused with what overlaps. */
type WikiSaved =
  | {
      readonly saved: true;
      /** The file the page is in. */
      readonly path: WikiPath;
      /** The save's commit; when it changed nothing, the one the page was read at. */
      readonly commit: Repo.Oid;
      /** The page's blob now: the next save's base. */
      readonly blob: Repo.Oid;
      /** Another edit landed since `base`, and this one was merged with it. */
      readonly merged: boolean;
      /** The page already said this, so nothing was committed. */
      readonly unchanged: boolean;
    }
  | {
      readonly saved: false;
      /** The file the page is in. */
      readonly path: WikiPath;
      /** The page as it is now (null: deleted since), for the editor to show beside the edit. */
      readonly current: {
        readonly blob: Repo.Oid;
        readonly content: string;
      } | null;
      /**
       * The page merged as far as it goes: the other edit's changes that don't overlap, this one's
       * everywhere else, each passage as this save has it. No conflict markers: an editor reopens
       * on it with `base` = current.blob and offers each passage's `theirs` beside it.
       */
      readonly draft: string;
      readonly passages: readonly WikiPassage[];
    };

/** One page of the wiki, as `GET /wiki/pages` lists it. */
interface WikiPage {
  /** Its name, what its URL says (`Product-Status`). */
  readonly name: string;
  /** Its file (`product/Product-Status.md`). */
  readonly path: WikiPath;
  /** The file's blob now: a save's `base`. */
  readonly blob: Repo.Oid;
  readonly size: number;
}

/** `GET /wiki/pages` in the wiki: every page by name, and the wiki's own files, at one commit. */
interface WikiPages {
  /** The default branch's tip these were read at; null in a wiki with no commit yet. */
  readonly commit: Repo.Oid | null;
  /** By name, as wiki-links.ts's WikiIndex reads the files: one per name, the one nearer the root. */
  readonly pages: readonly WikiPage[];
  /** `_Sidebar.md` and `_Footer.md`, wherever they are (the root's first), or null. */
  readonly sidebar: WikiPath | null;
  readonly footer: WikiPath | null;
  /** More files than one read lists (MAX_WIKI_FILES): the pages past it are missing. */
  readonly truncated: boolean;
}

/** A search of a wiki's pages (`GET /wiki/search`). */
interface WikiSearch {
  /** Words, each in any of its forms; "a phrase"; NOT; OR; `sta*` (wiki-query.ts). */
  readonly q: string;
  /** From 1. */
  readonly page?: number | undefined;
  /** 30 unless given, at most 50. */
  readonly perPage?: number | undefined;
}

/** Where a match is in a text: from, and up to (UTF-16 units, as JavaScript slices). */
type WikiRange = readonly [from: number, to: number];

/** A line of a page that says what was searched for. */
interface WikiFoundLine {
  /** Its number in the page's file (1-based). */
  readonly line: number;
  /** Its Markdown; of a long line, the part around its first match. */
  readonly text: string;
  /** The matches in `text`: whole words, in whatever form the page has them. */
  readonly ranges: readonly WikiRange[];
  /** The line goes on before `text`, and after it. */
  readonly before: boolean;
  readonly after: boolean;
}

interface WikiFoundPage {
  readonly name: string;
  readonly path: WikiPath;
  readonly blob: Repo.Oid;
  readonly title: string;
  readonly titleRanges: readonly WikiRange[];
  /** At most 5, in the page's order; none when only the title matched. */
  readonly lines: readonly WikiFoundLine[];
  /** Higher is a better match, among this search's. */
  readonly score: number;
}

interface WikiFound {
  /**
   * What the answer knows of the wiki. `current`: every page as it is now. `behind`: some changed
   * pages aren't read yet. `new`: its pages are being read for the first time, so finding nothing
   * means nothing yet. The last two are being read as this is answered.
   */
  readonly state: "current" | "behind" | "new";
  /** The wiki has more files than one read lists (MAX_WIKI_FILES): pages past it aren't searched. */
  readonly truncated: boolean;
  /** Every page that matches, of which `pages` is one page of results, best first. */
  readonly total: number;
  readonly pages: readonly WikiFoundPage[];
}

/** `POST /wiki/sync` in the wiki, from its parent: what the wiki follows of the parent's row. */
interface WikiSync {
  readonly parentId: number;
  /** The parent's row version this reflects: an older sync is ignored. */
  readonly version: number;
  readonly name: string;
  readonly ownerId: Repo.AccountId;
  readonly tenantId: Repo.AccountId;
  readonly visibility: Repo.Visibility;
  readonly state: Repo.State;
  /** The parent's `settings.archived`: an archived repository's wiki is read-only too (can()). */
  readonly archived: boolean;
  /**
   * The parent's `has_wiki`: off, its wiki is gone from view as on GitHub (can() answers not found
   * to every reader and writer), and back, with its pages, when it's turned on again.
   */
  readonly hasWiki: boolean;
}

/** One page a wiki hands its repository: as it stands now, or null for gone (wiki-index-ops.ts share). */
interface WikiSharedPage {
  readonly path: string;
  readonly page: {
    readonly title: string;
    /** At most Ingest.SEARCH_TEXT characters of its words. */
    readonly text: string;
    readonly updatedAt: number | null;
    readonly updatedBy: number | null;
  } | null;
}

/** `POST /wiki/shared`'s body: from wiki `wikiId`, at most MAX_SHARED pages. */
interface WikiShared {
  readonly wikiId: number;
  readonly pages: readonly WikiSharedPage[];
}

/** At most this many pages a call: 16,000 characters each stays well under a request's size. */
const MAX_SHARED = 20;

/** What the wiki aspect calls in other repositories' objects (wiki-port.ts has the Worker's). Here, with
 * the types alone, so repo.ts names it without reaching wiki-port.ts's imports. */
interface WikiPort {
  /** Construct wiki `wikiId`'s object with `body` (repo-messages parseConstruct reads it). */
  construct(wikiId: number, body: Record<string, unknown>): Promise<void>;
  /** `POST /wiki/sync` in wiki `wikiId`: what it follows of its parent's row. */
  sync(wikiId: number, sync: WikiSync): Promise<void>;
  /** `GET /wiki/state` in repository `parentId`: what its wiki follows, as it is now; null when it's gone. */
  state(parentId: number): Promise<WikiSync | null>;
  /** `POST /wiki/purge` in wiki `wikiId`: repository `parentId` is being purged. Done if it's gone already. */
  purge(wikiId: number, parentId: number): Promise<void>;
  /** `POST /wiki/shared` in repository `parentId`: pages its wiki changed, for its stream (WikiShared). */
  share(parentId: number, shared: WikiShared): Promise<void>;
}

/** The name a repository's wiki takes. */
const wikiName = (parentName: string): string => parentName + ".wiki";

export type {
  WikiMade as Made,
  WikiPassage as Passage,
  WikiPath as Path,
  WikiFound as Found,
  WikiFoundLine as FoundLine,
  WikiFoundPage as FoundPage,
  WikiRange as Range,
  WikiSave as Save,
  WikiSearch as Search,
  WikiSaved as Saved,
  WikiSync as Sync,
  WikiShared as Shared,
  WikiSharedPage as SharedPage,
  WikiPage as Page,
  WikiPages as Pages,
  WikiPort as Port,
};
export { MAX_PAGE_BYTES, MAX_SHARED, MAX_WIKI_FILES, wikiName };

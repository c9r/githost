// The merged reads (program design/tenant.md, "Service scope"; notebooks/org-views-design.md): a
// reader's repositories, reviews, events and search, as their home Tenant answers them merged with
// the org Tenants membership reaches. They run in repo's service scope, not in a Domain: the root
// reads the home and, with two or more sources, one `sources` child on the same Worker, which reads
// ≤ 4 sources or splits into ≤ 4 grandchildren. The cursor is compound (one position per source)
// and opaque to the reader; one outside the window answers 410 `cursor-gone`.

import type * as DirectoryRead from "@githost/directory/read";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Directory from "../tenant/directory/directory.ts";
import type * as Feed from "../tenant/feed/feed.ts";
import type * as Reviews from "../tenant/reviews/reviews.ts";

/** What a front needs to call the merged reads: repo's service binding, and its service claims `on` the reader's seal. */
interface ReadsAccess {
  /** The `RepoService` binding, as far as the client uses it. */
  readonly RepoService: DomainStub;
  readonly token: string | undefined;
}

/** Most sources one `sources` child reads itself; past it, it splits into this many grandchildren. */
const MAX_CHILD_SOURCES = 4;

/** Longest an events read waits for something new (s), probing now and then every PROBE_EVERY_S. */
const MAX_WAIT_S = 25;
const PROBE_EVERY_S = 8;

interface ReposQuery {
  /**
   * By name (absent: the default); by last update, newest first (a reader's recent repositories);
   * or by last push, newest first, one never pushed last.
   */
  readonly sort?: "name" | "updated" | "pushed";
  readonly cursor: string | null;
  /** 1–100. */
  readonly limit: number;
  /** Repositories to pass over first, at most MAX_MERGED_SKIP; 0 when absent. */
  readonly skip?: number | undefined;
}

interface ReposAnswer {
  readonly repos: readonly Directory.RepoEntry[];
  readonly cursor: string | null;
  /**
   * Sources the read left out: past its 16 (the reader's home first), their items aren't here.
   * Absent when every source was read.
   */
  readonly omitted?: number;
}

interface ReviewsQuery {
  readonly filter: Reviews.Query["filter"];
  readonly state: Reviews.Query["state"];
  /** Issues or pull requests only; null: both. */
  readonly kind: Reviews.Query["kind"];
  /** Words every title must hold (issue and pull request search); null: no search. */
  readonly q?: string | null;
  /** One repository's; null: every source's. */
  readonly repoId: number | null;
  /** Newest update first (absent: the default), or open pull requests the longest waiting first. */
  readonly sort?: "updated" | "waiting";
  /** A search's qualifiers; absent: none. */
  readonly narrow?: Reviews.Narrow | undefined;
  readonly cursor: string | null;
  readonly limit: number;
}

interface ReviewsAnswer {
  readonly reviews: readonly Reviews.Listed[];
  readonly cursor: string | null;
  /**
   * The matches across the sources read, when the narrowing asked to count and this was a first
   * page; `capped` when a source stopped counting at MAX_COUNT or didn't answer, so it's at least.
   */
  readonly total?: Reviews.Total | undefined;
  /**
   * The permissions the reader's token or grant lacks, by GitHub's names: issues or pull requests
   * aren't here without them, but for a public repository's. Absent when it lacks none.
   */
  readonly withheld?: readonly string[];
  /**
   * Sources the read left out: past its 16 (the reader's home first), their items aren't here.
   * Absent when every source was read.
   */
  readonly omitted?: number;
}

/**
 * Newest first a page at a time (`cursor`), or the tail (`after`, from an answer's `tail`): what
 * arrived since, oldest first, waiting up to `wait` seconds for something when nothing has.
 */
interface EventsQuery {
  readonly cursor: string | null;
  readonly limit: number;
  /** The tail's position; when set, `cursor` is unused. */
  readonly after: string | null;
  /** The tail only: seconds to wait when nothing's new (0 to MAX_WAIT_S). */
  readonly wait: number;
  /** One repository's events, one actor's, or both; null: all. Keep them across a cursor's pages. */
  readonly repoId: number | null;
  readonly actorId: number | null;
}

/** An event in the merge, with the Tenant whose feed it's from (the merge orders by at, tenant, seq). */
interface MergedEvent extends Feed.Item {
  readonly tenantId: number;
}

interface EventsAnswer {
  readonly events: readonly MergedEvent[];
  /** The next page, older; null once every source is done, and always for the tail. */
  readonly cursor: string | null;
  /**
   * Where the tail resumes (`after=`): from a first page, every source's newest; from the tail,
   * past what it answered. Null when a source didn't answer, so the reader asks again.
   */
  readonly tail: string | null;
  /**
   * Sources the read left out: past its 16 (the reader's home first), their items aren't here.
   * Absent when every source was read.
   */
  readonly omitted?: number;
  /**
   * The tail only: Tenants this read started following, at their newest event, because `after` had
   * no position in them (the reader gained one since, or the repository moved to it). What they
   * held before isn't here; a first page has it. Absent when there were none.
   */
  readonly joined?: readonly number[];
  /**
   * The permissions the reader's token or grant lacks, by GitHub's names: events that ask for them
   * aren't here, but for a public repository's. Absent when it lacks none.
   */
  readonly withheld?: readonly string[];
}

interface SearchQuery {
  /** The words, without qualifiers (empty for none). */
  readonly q: string;
  /** The qualifiers, and whether to count. */
  readonly narrow?: Directory.SearchNarrow | undefined;
  readonly cursor: string | null;
  readonly limit: number;
  /**
   * "bm25": every public repository and the reader's own, by relevance over the public corpus
   * (notebooks/search-ranking.md), paged by offset. Absent: the tier order, by cursor.
   */
  readonly rank?: "bm25" | undefined;
  /** With rank=bm25: "updated", the most recently pushed first, in place of relevance. */
  readonly sort?: "updated" | undefined;
}

/**
 * Matches in the search's order: with rank=bm25, relevance over every public repository and the
 * reader's own; else the tiers (directory-narrow.ts), by how the name meets the words, then pushed
 * newest first.
 */
interface SearchAnswer {
  readonly repos: readonly Directory.RepoEntry[];
  readonly cursor: string | null;
  /**
   * A first page asked to count: the sources' counts summed, `capped` when one stopped at its
   * MAX_SEARCH_COUNT or didn't answer.
   */
  readonly total?: Directory.SearchTotal | undefined;
  /**
   * Sources the read left out: past its 16 (the reader's home first), their items aren't here.
   * Absent when every source was read.
   */
  readonly omitted?: number;
}

/** At most this many names and ids in one readable read (the directory's lookup). */
const MAX_READABLE = 100;

/**
 * `POST /reads/readable`: which of these `owner/name`s and repository ids the reader reads. At most
 * MAX_READABLE names and ids in all.
 */
interface ReadableBody {
  readonly names: readonly { readonly owner: string; readonly name: string }[];
  /** Repositories by id: a page naming others it holds only the ids of (cross-references). */
  readonly ids?: readonly number[] | undefined;
}

/**
 * The names the reader reads, each with the repository as its Tenant lists it (its id, its current
 * owner and name) and whether its default branch passes. A missing name and one the reader can't see
 * are both absent: alike.
 */
interface ReadableAnswer {
  /** When it was read, ms since the epoch. */
  readonly asOf: number;
  /**
   * An owner's repositories couldn't be read, so nothing is known of these, as asked: they may be
   * there or not. Empty when every owner answered.
   */
  readonly unread: {
    readonly names: readonly string[];
    readonly ids: readonly number[];
  };
  readonly found: readonly {
    /** The name as asked, `owner/name`; for an id, the repository's current `owner/name`. */
    readonly asked: string;
    readonly repo: Directory.NamedEntry;
  }[];
}

/** An issue, pull request or issue file as words name it: its repository by name, and its number or path. */
type NamedRef = { readonly owner: string; readonly name: string } & (
  | { readonly number: number }
  | { readonly path: string }
);

/** At most this many references in one named read, as many as one repository answers (Said.MAX_ISSUES). */
const MAX_NAMED = 100;
/** The repositories one named read asks: those named first. */
const MAX_NAMED_REPOS = 8;

/** `POST /reads/named`: what these references point to, for the reader. At most MAX_NAMED, the ones that matter most first. */
interface NamedBody {
  readonly refs: readonly NamedRef[];
}

/**
 * What each reference points to, by its place in `refs`. One the reader can't see and one that isn't
 * there are both absent from both lists: alike.
 */
interface NamedAnswer {
  readonly found: readonly {
    readonly ref: number;
    /** The repository's `owner/name` now, whatever name was asked. */
    readonly repo: string;
    readonly title: string;
    readonly isPull: boolean;
    readonly state: "open" | "closed" | "merged";
  }[];
  /** In a repository the reader reads, and not looked up: past MAX_NAMED_REPOS, or it didn't answer. */
  readonly unread: readonly { readonly ref: number; readonly repo: string }[];
}

/** `POST /reads/readable/part` (the readable read's child): names by Tenant, ≤ MAX_READABLE in all. */
interface ReadablePartBody {
  readonly groups: readonly {
    readonly tenantId: number;
    /** Current names, as the Tenant lists them. */
    readonly names: readonly string[];
  }[];
}

interface ReadablePartAnswer {
  readonly repos: readonly Directory.NamedEntry[];
  /** Whether a Tenant couldn't be read, so its names are missing from `repos`. */
  readonly failed: boolean;
}

/** `GET /reads/assignable`: a repository's assignee picker, by login prefix. */
interface AssignableQuery {
  readonly owner: string;
  readonly name: string;
  /** A login prefix, any case; "" for everyone. */
  readonly q: string;
  /** 1–100. */
  readonly limit: number;
}

interface AssignableAnswer {
  /** By login: people as their login, owned agents as `owner/name`. */
  readonly assignees: readonly DirectoryRead.Assignable[];
  /** The repository's Tenant stopped at its bound (500 candidates): some may be missing. */
  readonly more: boolean;
}

/** One source as the root hands it to a child: the org's Tenant and the (sig, epoch) the home holds for the reader. */
interface SourceRef {
  readonly tenantId: number;
  readonly sig: string | null;
  readonly epoch: number;
  /** This source's position in the compound cursor. */
  readonly cursor: string | null;
}

/**
 * `POST /reads/sources`: the root's child (repo `sources`, through ctx.exports). `page` reads one
 * page from each source (head cache, page cache by (tenant, sig, kind, head), else the source's
 * `feed/pull`); `probe` reads each source's head and pulls only from those that moved.
 */
interface SourcesBody {
  readonly mode: "page" | "probe";
  readonly kind: Feed.PullKind;
  readonly limit: number;
  /** Reviews only (null otherwise): whose, and which state. */
  readonly filter: Reviews.Query["filter"] | null;
  readonly state: Reviews.Query["state"] | null;
  /** Search: the words a repository's name contains; reviews: the words every title holds; null otherwise. */
  readonly q: string | null;
  /** Reviews only (null otherwise, and then both): issues or pull requests. */
  readonly reviewKind: Reviews.Query["kind"];
  /** Events and reviews (null otherwise, and then all): one repository's. Events only: one actor's. */
  readonly repoId: number | null;
  readonly actorId: number | null;
  /**
   * Reviews and search (null otherwise): a search's qualifiers, as query parameters
   * (reviews-narrow.ts, or directory-narrow.ts for search).
   */
  readonly narrow: string | null;
  /** ≤ 16; past MAX_CHILD_SOURCES the child splits. */
  readonly sources: readonly SourceRef[];
}

/** Each source's page, and its (sig, epoch) where it was ranked live, for the root to write home. */
interface SourcesAnswer {
  readonly pages: readonly {
    readonly tenantId: number;
    readonly page: Feed.PullAnswer | null;
    readonly ranked: { readonly sig: string; readonly epoch: number } | null;
  }[];
}

export type {
  ReadsAccess as Access,
  ReposQuery,
  ReposAnswer,
  ReviewsQuery,
  ReviewsAnswer,
  EventsQuery,
  MergedEvent,
  EventsAnswer,
  SearchQuery,
  SearchAnswer,
  AssignableQuery,
  AssignableAnswer,
  NamedAnswer,
  NamedBody,
  NamedRef,
  ReadableBody,
  ReadableAnswer,
  ReadablePartBody,
  ReadablePartAnswer,
  SourceRef,
  SourcesBody,
  SourcesAnswer,
};
export {
  MAX_CHILD_SOURCES,
  MAX_NAMED,
  MAX_NAMED_REPOS,
  MAX_READABLE,
  MAX_WAIT_S,
  PROBE_EVERY_S,
};

// The merged reads in repo's service scope (org-views-design.md, pull reads; design/tenant.md,
// "Service scope"). A front calls with its service claim `on` the reader's seal. The root reads the
// reader's home for the sources it holds, then asks one `sources` child on this same Worker for a
// page from each, and merges them. Every Tenant ranks the page for the principal the seal names, so
// the merge never decides who sees what.
//
// Bounds: the root makes 2 calls (the home's sources, the child). The child reads at most
// MAX_CHILD_SOURCES sources itself, one call each, or splits into at most that many grandchildren.
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
  type IssuerName,
  type OpenedClaims,
} from "@githost/lib/claims";
import type { DomainStub } from "@githost/lib/domain-fetch";
import { query, reads } from "@githost/directory/d1";
import * as DirectoryRead from "@githost/directory/read";
import {
  MAX_RESULTS,
  rank,
  termsOf,
  type RankCandidate,
  type RankNarrow,
  type RankQuery,
  type RankSort,
} from "@githost/directory/rank";
import { HttpError } from "@githost/lib/http-error";
import {
  MAX_MERGED_SKIP,
  pastCounting,
  skipParam,
} from "@githost/lib/page-skip";
import { FRONTS } from "@githost/lib/route-table";
import { nextPathSegment, type Routing } from "@githost/lib/routing";
import { whileStopped } from "../while-stopped.ts";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Directory from "../tenant/directory/directory.ts";
import * as Feed from "../tenant/feed/feed.ts";
import type * as Reviews from "../tenant/reviews/reviews.ts";
import * as DirectoryCursor from "../tenant/directory/directory-cursor.ts";
import * as DirectoryNarrow from "../tenant/directory/directory-narrow.ts";
import * as ReviewsNarrow from "../tenant/reviews/reviews-narrow.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as SaidClient from "../said/said-client.ts";
import * as RankClient from "../rank/rank-client.ts";
import type { FactStores } from "../fact-stores.ts";
import * as ReadsClient from "./reads-client.ts";
import * as Merge from "./reads-merge.ts";
import type * as Reads from "./reads.ts";
import {
  MAX_CHILD_SOURCES,
  MAX_NAMED,
  MAX_NAMED_REPOS,
  MAX_READABLE,
  MAX_WAIT_S,
  PROBE_EVERY_S,
} from "./reads.ts";

/** The most sources one read merges: the home and its sources, through one child's four grandchildren. */
const MAX_SOURCES = MAX_CHILD_SOURCES * MAX_CHILD_SOURCES;
const PAGE_LIMIT = 100;
/** The longest search a reader may ask. */
const MAX_QUERY = 256;
/** The tail asks its child at most this many times, however long it waits (with the home's read: 4 calls). */
const MAX_PROBES = 3;
const FILTERS: readonly [
  Reviews.Query["filter"],
  ...Reviews.Query["filter"][],
] = ["all", "involved", "authored"];
const STATES: readonly [Reviews.Query["state"], ...Reviews.Query["state"][]] = [
  "open",
  "closed",
  "all",
];

/** What the reads call beyond env: this Worker's own entrypoint, for the child, and the fact stores. */
interface ReadsPorts {
  readonly self: DomainStub;
  readonly stores: FactStores;
}

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * The reader the claims act on: its principal and its seal, verbatim. A connector reads as its
 * person, whose id it carries; each Tenant ranks the seal itself, so it reaches no further there.
 */
interface Reader {
  readonly id: number;
  /** An agent's home is its owner's Tenant; a person's or a connector's, the person's own. */
  readonly home: number;
  readonly seal: string;
}

function readerOf(
  opened: OpenedClaims | undefined,
  iss: readonly IssuerName[],
  purpose: string,
): Reader {
  const claims = requireService(opened, { iss, purpose });
  const acting = claims.acting;
  if (
    acting.kind !== "on" ||
    (acting.claims.kind !== "user" &&
      acting.claims.kind !== "agent" &&
      acting.claims.kind !== "connector")
  )
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message:
        "The merged reads are a reader's: on a person's, an agent's or a connector's seal",
    });
  const p = acting.claims;
  return {
    id: p.id,
    home: p.kind === "agent" && p.owner !== null ? p.owner : p.id,
    seal: acting.seal,
  };
}

/**
 * The reader of a read a stranger may make too: the reader, or null for one a Tenant ranks as public:
 * a front's claim on no seal (a stranger), or on a CI job's, whose token is no account's and whose own
 * repository its own object answers for.
 */
function readerOrStranger(
  opened: OpenedClaims | undefined,
  iss: readonly IssuerName[],
  purpose: string,
): Reader | null {
  const claims = requireService(opened, { iss, purpose });
  const { acting } = claims;
  return acting.kind === "anonymous" ||
    (acting.kind === "on" && acting.claims.kind === "job")
    ? null
    : readerOf(opened, iss, purpose);
}

/** Repo's claim on the reader's seal, or on no seal for a stranger, for one call. */
async function sealFor(
  env: Env,
  reader: Reader | null,
  purpose: string,
): Promise<string> {
  return reader === null
    ? mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose, anonymous: true },
        rid: crypto.randomUUID(),
      })
    : onSeal(env, reader, purpose);
}

/** Repo's claim `on` the reader's seal, for one call. */
async function onSeal(
  env: Env,
  reader: Reader,
  purpose: string,
): Promise<string> {
  return mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose, on: reader.seal },
    rid: crypto.randomUUID(),
  });
}

function limitOf(url: URL, most = PAGE_LIMIT): number {
  const v = url.searchParams.get("limit");
  if (v === null || v === "") return 30;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 && n <= most
    ? n
    : contract("limit must be 1 to " + String(most));
}

/** A search's words (`q`, at most MAX_QUERY characters); null when absent or blank. */
function optionalSearch(url: URL): string | null {
  const q = url.searchParams.get("q");
  if (q === null || q.trim() === "") return null;
  return q.length <= MAX_QUERY
    ? q
    : contract("q is at most " + String(MAX_QUERY) + " characters");
}

/** `sort`: name (the default), or updated or pushed, newest first. */
function optionalSort(url: URL): "name" | "updated" | "pushed" {
  const v = url.searchParams.get("sort");
  if (v === null || v === "" || v === "name") return "name";
  return v === "updated" || v === "pushed"
    ? v
    : contract("sort must be name, updated or pushed");
}

function optionalReviewKind(url: URL): Reviews.Query["kind"] {
  const v = url.searchParams.get("kind");
  if (v === null || v === "") return null;
  return v === "issue" || v === "pull"
    ? v
    : contract("kind must be issue or pull");
}

/** An optional id filter in the query (repoId, actorId); null when absent. */
function optionalId(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0
    ? n
    : contract(name + " must be an id");
}

/** An optional id filter in a sources body; null when absent. */
function optionalBodyId(v: object, name: string): number | null {
  const id: unknown = Reflect.get(v, name);
  if (id === undefined || id === null) return null;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0
    ? id
    : contract(name + " must be an id or null");
}

function waitOf(url: URL): number {
  const v = url.searchParams.get("wait");
  if (v === null || v === "") return 0;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_WAIT_S
    ? n
    : contract("wait must be 0 to " + String(MAX_WAIT_S) + " seconds");
}

function oneOf<T extends string>(
  url: URL,
  name: string,
  values: readonly [T, ...T[]],
): T {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return values[0];
  return (
    values.find((x) => x === v) ??
    contract(name + " must be one of " + values.join(", "))
  );
}

// ---- the root ----

/**
 * One merged page of `kind` for the reader: the home's sources (1 call), then the child's pages
 * (1 call), merged. Sources that are done aren't read again.
 */
/** How one kind merges: its items in a source's pull, the merge, and a source's own cursor from its position. */
interface Kind<T, R> {
  readonly pick: (p: Feed.PullAnswer) => readonly T[] | undefined;
  readonly merge: (
    pages: readonly Merge.SourcePage<T>[],
    before: Merge.Positions,
    limit: number,
  ) => { readonly items: R[]; readonly positions: Map<number, Merge.Position> };
  readonly sourceCursor: (position: Merge.Position) => string | null;
  /** A repository list's order, whose sources may stop on a hidden row with a sealed cursor; null for another kind. */
  readonly list: {
    readonly sort: Directory.RepoSort;
    readonly direction: Directory.Direction;
  } | null;
}

const REPOS_KIND: Kind<Directory.RepoEntry, Directory.RepoEntry> = {
  pick: (p) => p.repos,
  merge: (pages, before, limit) =>
    Merge.mergePages(Merge.REPOS, pages, before, limit),
  sourceCursor: (p) => p,
  list: { sort: "name", direction: "asc" },
};

const RECENT_KIND: Kind<Directory.RepoEntry, Directory.RepoEntry> = {
  pick: (p) => p.repos,
  merge: (pages, before, limit) =>
    Merge.mergePages(Merge.RECENT, pages, before, limit),
  sourceCursor: (p) => p,
  list: { sort: "updated", direction: "desc" },
};

const REVIEWS_KIND: Kind<Reviews.Listed, Reviews.Listed> = {
  pick: (p) => p.reviews,
  merge: (pages, before, limit) =>
    Merge.mergePages(Merge.REVIEWS, pages, before, limit),
  sourceCursor: (p) => p,
  list: null,
};

const WAITING_KIND: Kind<Reviews.Listed, Reviews.Listed> = {
  pick: (p) => p.reviews,
  merge: (pages, before, limit) =>
    Merge.mergePages(Merge.WAITING, pages, before, limit),
  sourceCursor: (p) => p,
  list: null,
};

const PUSHED_KIND: Kind<Directory.RepoEntry, Directory.RepoEntry> = {
  pick: (p) => p.repos,
  merge: (pages, before, limit) =>
    Merge.mergePages(Merge.PUSHED, pages, before, limit),
  sourceCursor: (p) => p,
  list: { sort: "pushed", direction: "desc" },
};

const searchKind = (
  q: string,
): Kind<Directory.RepoEntry, Directory.RepoEntry> => ({
  pick: (p) => p.repos,
  merge: (pages, before, limit) =>
    Merge.mergePages(Merge.searchOrder(q), pages, before, limit),
  sourceCursor: (p) => p,
  list: null,
});

const EVENTS_KIND: Kind<Feed.Item, Reads.MergedEvent> = {
  pick: (p) => p.events,
  merge: Merge.mergeEvents,
  sourceCursor: Merge.eventsCursor,
  list: null,
};

/** The sources' totals summed: capped when one capped, or didn't answer with one. */
function totalOf(pages: Reads.SourcesAnswer["pages"]): Reviews.Total {
  let count = 0;
  let capped = false;
  for (const p of pages) {
    const t = p.page?.total;
    if (t === undefined) capped = true;
    else {
      count += t.count;
      capped ||= t.capped;
    }
  }
  return { count, capped };
}

async function mergedPage<T, R>(
  env: Env,
  ports: ReadsPorts,
  reader: Reader,
  q: {
    readonly kind: Feed.PullKind;
    readonly cursor: string | null;
    readonly limit: number;
    readonly filter: Reviews.Query["filter"] | null;
    readonly state: Reviews.Query["state"] | null;
    readonly q: string | null;
    readonly reviewKind: Reviews.Query["kind"];
    readonly repoId: number | null;
    readonly actorId: number | null;
    /** Reviews only: a search's qualifiers. */
    readonly narrow: Reviews.Narrow | null;
    /** Search only: its qualifiers. */
    readonly search?: Directory.SearchNarrow | undefined;
  },
  kind: Kind<T, R>,
): Promise<{
  readonly items: R[];
  readonly cursor: string | null;
  /** Reviews or repositories counted on a first page: the sources' totals summed. */
  readonly total: Reviews.Total | undefined;
  /** Each source's head, when this was a first page and every source answered with one. */
  readonly tail: string | null;
  /** Sources past MAX_SOURCES, not read. */
  readonly omitted: number;
  /** Whether a source didn't answer, so its items aren't here. */
  readonly missed: boolean;
  /** withheldOf over the sources that answered. */
  readonly withheld: Withheld;
}> {
  const before = Merge.decodeCursor(q.cursor);
  const { ids, omitted, sigs } = await sourcesOf(env, reader);
  const sources: Reads.SourceRef[] = ids
    .filter((id) => before.get(id) !== Merge.END)
    .map((tenantId) => ({
      tenantId,
      sig: sigs.get(tenantId)?.sig ?? null,
      epoch: sigs.get(tenantId)?.epoch ?? 0,
      cursor: kind.sourceCursor(before.get(tenantId) ?? null),
    }));
  const counting =
    (q.narrow?.count === true || q.search?.count === true) && q.cursor === null;
  if (sources.length === 0)
    return {
      items: [],
      cursor: null,
      total: counting ? { count: 0, capped: false } : undefined,
      tail: null,
      omitted,
      missed: false,
      withheld: {},
    };
  const answer = await ReadsClient.sources(
    { RepoService: ports.self, token: await onSeal(env, reader, "sources") },
    {
      mode: "page",
      kind: q.kind,
      limit: q.limit,
      filter: q.filter,
      state: q.state,
      q: q.q,
      reviewKind: q.reviewKind,
      repoId: q.repoId,
      actorId: q.actorId,
      narrow:
        q.narrow !== null
          ? ReviewsNarrow.narrowText(q.narrow)
          : q.search !== undefined
            ? DirectoryNarrow.searchText(q.search)
            : null,
      sources,
    },
  );
  const pages: Merge.SourcePage<T>[] = [];
  const heads = new Map<number, Merge.Position>();
  // A source's sealed cursor (directory-cursor.ts), opened only to compare positions, by tenant:
  // the merged cursor carries it as the source sealed it.
  const sealed = new Map<
    number,
    { readonly open: string; readonly sealed: string }
  >();
  for (const p of answer.pages)
    if (p.page !== null) {
      let cursor = p.page.cursor;
      if (
        cursor !== null &&
        kind.list !== null &&
        DirectoryCursor.isSealed(cursor)
      ) {
        const open = await DirectoryCursor.openCursor(
          env.DATA_KEYS,
          {
            tenantId: p.tenantId,
            ownerId: null,
            ...kind.list,
            reader: reader.id,
          },
          cursor,
        );
        sealed.set(p.tenantId, { open, sealed: cursor });
        cursor = open;
      }
      pages.push({
        tenantId: p.tenantId,
        items: Merge.itemsOf(p.page, kind.pick),
        cursor,
      });
      if (p.page.head !== undefined) heads.set(p.tenantId, String(p.page.head));
    }
  // Only the sources the reader has now, each with its position: one it left drops out of the
  // cursor, and one that failed this time keeps its place.
  const kept = new Map(ids.map((id) => [id, before.get(id) ?? null]));
  const merged = kind.merge(pages, kept, q.limit);
  for (const [tenantId, s] of sealed)
    if (merged.positions.get(tenantId) === s.open)
      merged.positions.set(tenantId, s.sealed);
  return {
    items: merged.items,
    cursor: Merge.encodeCursor(merged.positions),
    total: counting ? totalOf(answer.pages) : undefined,
    tail:
      q.cursor === null && heads.size === ids.length
        ? Merge.encodeCursor(heads)
        : null,
    omitted,
    missed: answer.pages.some((p) => p.page === null),
    withheld: withheldOf(answer.pages.map((p) => p.page)),
  };
}

/** The Tenant repository `repoId` lives in (the directory's repo_tenants row, 1 call); null: none. */
async function repoTenantOf(env: Env, repoId: number): Promise<number | null> {
  const [row] = await query(
    reads(env.directory),
    DirectoryRead.repoTenantQuery(repoId),
  );
  return row?.tenant ?? null;
}

/**
 * One repository's reviews or events: from its own Tenant (the directory's repo_tenants row, 1
 * call; then the Tenant, 1), not the reader's sources, so a reader who reaches it only because it's
 * public or by a grant their home hasn't heard of, and a stranger, read what the Tenant ranks for
 * them. The cursor is the merged reads' own, of one source. Null past its end, or with no such
 * repository.
 */
async function repoPage<T, R>(
  env: Env,
  reader: Reader | null,
  q: {
    readonly kind: "reviews" | "waiting" | "events";
    readonly cursor: string | null;
    readonly limit: number;
    readonly filter: Reviews.Query["filter"] | null;
    readonly state: Reviews.Query["state"] | null;
    readonly q: string | null;
    readonly reviewKind: Reviews.Query["kind"];
    readonly repoId: number;
    readonly actorId: number | null;
    readonly narrow: Reviews.Narrow | null;
  },
  kind: Kind<T, R>,
): Promise<{
  readonly items: R[];
  readonly cursor: string | null;
  readonly total: Reviews.Total;
  /** The Tenant's head, on a first page it answered with one. */
  readonly tail: string | null;
  readonly withheld: Withheld;
} | null> {
  const before = Merge.decodeCursor(q.cursor);
  const tenantId = await repoTenantOf(env, q.repoId);
  if (tenantId === null) return null;
  const at = before.get(tenantId) ?? null;
  if (at === Merge.END) return null;
  const page = await TenantClient.pull(
    {
      TenantDomain: env.TenantDomain,
      token: await sealFor(env, reader, "reads"),
    },
    { tenantId },
    {
      kind: q.kind,
      cursor: kind.sourceCursor(at),
      limit: q.limit,
      filter: q.filter,
      state: q.state,
      after: null,
      q: q.q,
      reviewKind: q.reviewKind,
      repoId: q.repoId,
      actorId: q.actorId,
      narrow: q.narrow,
    },
  );
  const merged = kind.merge(
    [
      {
        tenantId,
        items: Merge.itemsOf(page, kind.pick),
        cursor: page.cursor,
      },
    ],
    new Map([[tenantId, at]]),
    q.limit,
  );
  return {
    items: merged.items,
    cursor: Merge.encodeCursor(merged.positions),
    total: totalOf([{ tenantId, page, ranked: null }]),
    tail:
      q.cursor === null && page.head !== undefined
        ? Merge.encodeCursor(new Map([[tenantId, String(page.head)]]))
        : null,
    withheld: withheldOf([page]),
  };
}

/** One repository's reviews (repoPage); on a first page asked to count, with the total. */
async function repoReviewsPage(
  env: Env,
  reader: Reader | null,
  q: Omit<Parameters<typeof repoPage>[2], "kind" | "actorId"> & {
    readonly kind: "reviews" | "waiting";
  },
  kind: Kind<Reviews.Listed, Reviews.Listed>,
): Promise<Reads.ReviewsAnswer> {
  const counting = q.narrow?.count === true && q.cursor === null;
  const page = await repoPage(env, reader, { ...q, actorId: null }, kind);
  return {
    reviews: page?.items ?? [],
    cursor: page?.cursor ?? null,
    ...(counting ? { total: page?.total ?? { count: 0, capped: false } } : {}),
    ...page?.withheld,
  };
}

/** One repository's events (repoPage), newest first. */
async function repoEventsPage(
  env: Env,
  reader: Reader | null,
  q: {
    readonly cursor: string | null;
    readonly limit: number;
    readonly repoId: number;
    readonly actorId: number | null;
  },
): Promise<Reads.EventsAnswer> {
  const page = await repoPage(
    env,
    reader,
    {
      ...q,
      kind: "events",
      filter: null,
      state: null,
      q: null,
      reviewKind: null,
      narrow: null,
    },
    EVENTS_KIND,
  );
  return {
    events: page?.items ?? [],
    cursor: page?.cursor ?? null,
    tail: page?.tail ?? null,
    ...page?.withheld,
  };
}

/** The reader's home and the sources it holds (1 call), and what it signed for each. */
async function sourcesOf(
  env: Env,
  reader: Reader,
): Promise<{
  readonly ids: readonly number[];
  /** Sources past MAX_SOURCES, not read. */
  readonly omitted: number;
  readonly sigs: ReadonlyMap<
    number,
    { readonly sig: string | null; readonly epoch: number }
  >;
}> {
  const held = await TenantClient.viewSources(
    {
      TenantDomain: env.TenantDomain,
      token: await onSeal(env, reader, "reads"),
    },
    { tenantId: reader.home },
  );
  const all = [
    reader.home,
    ...held.sources.map((s) => s.sourceId).filter((id) => id !== reader.home),
  ];
  // The home holds the first 16 by id and counts them all: what neither it nor this read reaches
  // is left out, and the answer says how many.
  const others =
    held.total - (held.sources.some((s) => s.sourceId === reader.home) ? 1 : 0);
  return {
    ids: all.slice(0, MAX_SOURCES),
    omitted: Math.max(0, 1 + others - MAX_SOURCES),
    sigs: new Map(held.sources.map((s) => [s.sourceId, s])),
  };
}

/** `withheld` for an answer, as it's spread in. */
type Withheld = Pick<Reads.EventsAnswer, "withheld">;

/** Every permission a source said its events were left out for, each once; absent for none. */
function withheldOf(pages: readonly (Feed.PullAnswer | null)[]): Withheld {
  const all = new Set(pages.flatMap((p) => p?.withheld ?? []));
  return all.size === 0 ? {} : { withheld: [...all].sort() };
}

/** `omitted` for an answer: present only when sources were left out. */
const omittedOf = (n: number): { readonly omitted?: number } =>
  n > 0 ? { omitted: n } : {};

/** What a tail asks of each source. */
interface TailAsk {
  readonly after: string;
  readonly limit: number;
  readonly wait: number;
  readonly repoId: number | null;
  readonly actorId: number | null;
}

/**
 * The tail: what each source added after its position, oldest first. With nothing new and `wait`,
 * it probes again (at most MAX_PROBES in all, every min(PROBE_EVERY_S, wait / 2) s): a fixed number
 * of calls however long it waits. A source with no position in `after` (the reader gained it since)
 * is followed from its newest event and named in `joined`: what it held before isn't in the tail,
 * and the reader is told so. One the reader lost drops out.
 */
async function tailRead(
  env: Env,
  ports: ReadsPorts,
  reader: Reader,
  q: TailAsk & { readonly repoId: null },
): Promise<Reads.EventsAnswer> {
  const { ids, omitted, sigs } = await sourcesOf(env, reader);
  const answer = await follow(q, ids, async (positions) => {
    const { pages } = await ReadsClient.sources(
      { RepoService: ports.self, token: await onSeal(env, reader, "sources") },
      {
        mode: "probe",
        kind: "events",
        limit: q.limit,
        filter: null,
        state: null,
        q: null,
        reviewKind: null,
        repoId: null,
        actorId: q.actorId,
        narrow: null,
        sources: ids.map((tenantId) => ({
          tenantId,
          sig: sigs.get(tenantId)?.sig ?? null,
          epoch: sigs.get(tenantId)?.epoch ?? 0,
          cursor: tailAfter(positions, tenantId),
        })),
      },
    );
    return pages;
  });
  return { ...answer, ...omittedOf(omitted) };
}

/**
 * One repository's tail, from its own Tenant as its first page was (repoPage), for whoever reads it,
 * a stranger too: the directory's repo_tenants row (1 call), then the Tenant (1 a probe).
 */
async function repoTailRead(
  env: Env,
  reader: Reader | null,
  q: TailAsk & { readonly repoId: number },
): Promise<Reads.EventsAnswer> {
  const tenantId = await repoTenantOf(env, q.repoId);
  if (tenantId === null) return { events: [], cursor: null, tail: q.after };
  return follow(q, [tenantId], async (positions) => [
    {
      tenantId,
      page: await TenantClient.pull(
        {
          TenantDomain: env.TenantDomain,
          token: await sealFor(env, reader, "reads"),
        },
        { tenantId },
        probeQuery(q, tailAfter(positions, tenantId)),
      ),
    },
  ]);
}

/** A source's tail position, as a probe carries it; null: none, so the probe asks only its newest. */
const tailAfter = (positions: Merge.Positions, id: number): string | null =>
  positions.has(id) ? String(Merge.tailSeq(positions.get(id))) : null;

/** The Tenant's pull a probe makes: what came after `after`, or with none, its newest event's page. */
const probeQuery = (
  q: Pick<TailAsk, "limit" | "repoId" | "actorId">,
  after: string | null,
): Feed.PullQuery => ({
  kind: "events",
  cursor: null,
  limit: after === null ? 1 : q.limit,
  filter: null,
  state: null,
  after: after === null ? null : Number(after),
  q: null,
  reviewKind: null,
  repoId: q.repoId,
  actorId: q.actorId,
  narrow: null,
});

/** tailRead's and repoTailRead's loop over `ids`: `probe` asks each source once from its position. */
async function follow(
  q: TailAsk,
  ids: readonly number[],
  probe: (positions: Merge.Positions) => Promise<
    readonly {
      readonly tenantId: number;
      readonly page: Feed.PullAnswer | null;
    }[]
  >,
): Promise<Reads.EventsAnswer> {
  const before = Merge.decodeCursor(q.after);
  let positions: Merge.Positions = new Map(
    ids.flatMap((id): [number, Merge.Position][] => {
      const p = before.get(id);
      return p === undefined ? [] : [[id, p]];
    }),
  );
  const joined: number[] = [];
  const step = Math.min(PROBE_EVERY_S, q.wait / 2) * 1000;
  for (let n = 1; ; n++) {
    const pages: (Merge.SourcePage<Feed.Item> & { head: number })[] = [];
    const answered = await probe(positions);
    for (const { tenantId, page } of answered) {
      // One that failed keeps its position, or is joined by the next read.
      if (page === null) continue;
      const joins = !positions.has(tenantId);
      if (joins) joined.push(tenantId);
      pages.push({
        tenantId,
        items: joins ? [] : (page.events ?? []),
        cursor: joins ? null : page.cursor,
        head: page.head ?? (joins ? 0 : Merge.tailSeq(positions.get(tenantId))),
      });
    }
    const merged = Merge.mergeTail(pages, positions, q.limit);
    positions = merged.positions;
    if (merged.items.length > 0 || step <= 0 || n >= MAX_PROBES)
      return {
        events: merged.items,
        cursor: null,
        tail: Merge.encodeCursor(positions) ?? q.after,
        ...(joined.length === 0 ? {} : { joined }),
        ...withheldOf(answered.map((a) => a.page)),
      };
    await scheduler.wait(step);
  }
}

// ---- the assignee picker ----

/**
 * `GET /reads/assignable`: the repository by name from the directory, its Tenant's assignable ids
 * on the reader's seal (the Tenant refuses a reader who can't see it, as 404), then the directory's
 * names for them by login prefix. An agent's repository lives in its person's Tenant.
 */
async function assignablePage(
  env: Env,
  reader: Reader,
  q: Reads.AssignableQuery,
): Promise<Reads.AssignableAnswer> {
  const directory = reads(env.directory);
  const repo =
    (await DirectoryRead.repoByName(directory, q.owner, q.name)) ?? notFound();
  const tenantId = DirectoryRead.isAgentId(repo.ownerId)
    ? ((await DirectoryRead.namedByIds(directory, [repo.ownerId])).agents.get(
        repo.ownerId,
      )?.ownerId ?? notFound())
    : repo.ownerId;
  const { ids, more } = await TenantClient.assignable(
    {
      TenantDomain: env.TenantDomain,
      token: await onSeal(env, reader, "reads"),
    },
    { tenantId },
    repo.id,
  );
  return {
    assignees: await DirectoryRead.assignable(directory, ids, q.q, q.limit),
    more,
  };
}

// ---- which names the reader reads ----

/**
 * The repositories each group's Tenant lists for the reader (null, a stranger), by name, on the reader's seal: each
 * Tenant's by-name read (≤ MAX_CHILD_SOURCES calls), or past that the groups split among at most
 * MAX_CHILD_SOURCES parts, each doing the same. A Tenant that fails lists nothing, and `failed` says
 * so: its names read as unknown, never as readable.
 */
async function readableParts(
  env: Env,
  ports: ReadsPorts,
  reader: Reader | null,
  body: Reads.ReadablePartBody,
): Promise<Reads.ReadablePartAnswer> {
  if (body.groups.length > MAX_CHILD_SOURCES) {
    const per = Math.ceil(body.groups.length / MAX_CHILD_SOURCES);
    const parts: Reads.ReadablePartBody["groups"][] = [];
    for (let i = 0; i < body.groups.length; i += per)
      parts.push(body.groups.slice(i, i + per));
    const answers = await Promise.all(
      parts.map(async (groups) =>
        ReadsClient.readablePart(
          {
            RepoService: ports.self,
            token: await sealFor(env, reader, "readable"),
          },
          { groups },
        ),
      ),
    );
    return {
      repos: answers.flatMap((a) => a.repos),
      failed: answers.some((a) => a.failed),
    };
  }
  const token = await sealFor(env, reader, "resolve");
  const answers = await Promise.all(
    body.groups.map(async (g) => {
      try {
        return (
          await TenantClient.reposByName(
            { TenantDomain: env.TenantDomain, token },
            { tenantId: g.tenantId },
            { names: g.names },
          )
        ).repos;
      } catch (error) {
        console.error("reads: t" + String(g.tenantId) + " failed", error);
        return null;
      }
    }),
  );
  return {
    repos: answers.flatMap((a) => a ?? []),
    failed: answers.includes(null),
  };
}

/**
 * `POST /reads/readable`: which of the names and ids the reader reads, a stranger or a CI job the
 * public ones (a public pull request's page reads here too). The directory finds each (an
 * old name too, an id by its current name) in one batch; an agent's repository lives in its person's Tenant (one more batch);
 * then each owner's Tenant ranks its names for the reader. A repository the reader can't see is
 * left out exactly as a missing one is.
 */
async function readable(
  env: Env,
  ports: ReadsPorts,
  reader: Reader | null,
  body: Reads.ReadableBody,
): Promise<Reads.ReadableAnswer> {
  const ids = [...new Set(body.ids ?? [])];
  if (body.names.length + ids.length > MAX_READABLE)
    contract("At most " + String(MAX_READABLE) + " names and ids");
  const asOf = Date.now();
  if (body.names.length === 0 && ids.length === 0)
    return { asOf, found: [], unread: { names: [], ids: [] } };
  const directory = reads(env.directory);
  const { byName, byId } = await DirectoryRead.reposByNamesAndIds(
    directory,
    body.names,
    ids,
  );
  const rows = [...byName, ...byId.values()];
  const agentOwners = [
    ...new Set(
      rows.flatMap((r) =>
        r !== undefined && DirectoryRead.isAgentId(r.ownerId)
          ? [r.ownerId]
          : [],
      ),
    ),
  ];
  const persons =
    agentOwners.length === 0
      ? new Map<number, number>()
      : new Map(
          [
            ...(await DirectoryRead.namedByIds(directory, agentOwners)).agents,
          ].map(([id, a]) => [id, a.ownerId]),
        );
  const tenantOf = (ownerId: number): number | undefined =>
    DirectoryRead.isAgentId(ownerId) ? persons.get(ownerId) : ownerId;
  const groups = new Map<number, Set<string>>();
  for (const r of rows) {
    if (r === undefined) continue;
    const tenantId = tenantOf(r.ownerId);
    if (tenantId === undefined) continue;
    const names = groups.get(tenantId) ?? new Set<string>();
    names.add(r.name);
    groups.set(tenantId, names);
  }
  const { repos, failed } = await readableParts(env, ports, reader, {
    groups: [...groups].map(([tenantId, names]) => ({
      tenantId,
      names: [...names],
    })),
  });
  const readableById = new Map(repos.map((r) => [r.repoId, r]));
  const found: { asked: string; repo: Directory.NamedEntry }[] = [];
  // Everything not found once an owner failed, a missing name too: which of them exist isn't told.
  const unread: { names: string[]; ids: number[] } = { names: [], ids: [] };
  body.names.forEach((n, i) => {
    const row = byName[i];
    const repo = row === undefined ? undefined : readableById.get(row.id);
    const asked = n.owner + "/" + n.name;
    if (repo !== undefined) found.push({ asked, repo });
    else if (failed) unread.names.push(asked);
  });
  for (const id of ids) {
    const repo = byId.has(id) ? readableById.get(id) : undefined;
    if (repo !== undefined)
      found.push({ asked: repo.ownerLogin + "/" + repo.name, repo });
    else if (failed) unread.ids.push(id);
  }
  return { asOf, found, unread };
}

/**
 * `POST /reads/named`: the issues and pull requests the references point to, as they stand. Which
 * repositories the reader reads is the readable read's to say; each of the first MAX_NAMED_REPOS then
 * answers for its own on the reader's seal (1 call each). A stranger reads public ones. A repository that refuses the reader, one
 * they can't see and an issue that isn't there all leave the reference out, alike.
 */
async function named(
  env: Env,
  ports: ReadsPorts,
  reader: Reader | null,
  { refs }: Reads.NamedBody,
): Promise<Reads.NamedAnswer> {
  const keyOf = (r: { readonly owner: string; readonly name: string }) =>
    (r.owner + "/" + r.name).toLowerCase();
  const names = new Map(
    refs.map((r) => [keyOf(r), { owner: r.owner, name: r.name }]),
  );
  const { found } = await readable(env, ports, reader, {
    names: [...names.values()],
  });
  const repos = new Map(found.map((f) => [f.asked.toLowerCase(), f.repo]));
  // By id, since two names may be one repository's: its old one and its new one.
  const asks = new Map<
    number,
    { readonly repo: string; readonly refs: number[] }
  >();
  refs.forEach((r, i) => {
    const repo = repos.get(keyOf(r));
    if (repo === undefined) return;
    const ask = asks.get(repo.repoId);
    if (ask === undefined)
      asks.set(repo.repoId, {
        repo: repo.ownerLogin + "/" + repo.name,
        refs: [i],
      });
    else ask.refs.push(i);
  });
  const token = asks.size === 0 ? "" : await sealFor(env, reader, "named");
  const issueOf = (i: number) => {
    const r = refs[i];
    return r === undefined
      ? []
      : ["number" in r ? { number: r.number } : { path: r.path }];
  };
  const keyOfIssue = (
    x: { readonly number: number } | { readonly path: string },
  ) => ("number" in x ? "#" + String(x.number) : x.path);
  const answers = await Promise.all(
    [...asks].map(async ([repoId, ask], n): Promise<Reads.NamedAnswer> => {
      const unread = ask.refs.map((ref) => ({ ref, repo: ask.repo }));
      if (n >= MAX_NAMED_REPOS) return { found: [], unread };
      try {
        const now = new Map(
          (
            await SaidClient.issues(
              { RepoDomain: env.RepoDomain, token },
              repoId,
              ask.refs.flatMap(issueOf),
            )
          ).map((x) => [keyOfIssue(x.issue), x]),
        );
        return {
          found: ask.refs.flatMap((ref) =>
            issueOf(ref).flatMap((issue) => {
              const x = now.get(keyOfIssue(issue));
              return x === undefined
                ? []
                : [
                    {
                      ref,
                      repo: ask.repo,
                      title: x.title,
                      isPull: x.isPull,
                      state: x.state,
                    },
                  ];
            }),
          ),
          unread: [],
        };
      } catch (error) {
        if (
          error instanceof HttpError &&
          error.status >= 400 &&
          error.status < 500
        )
          return { found: [], unread: [] };
        console.error("reads: r" + String(repoId) + " failed", error);
        return { found: [], unread };
      }
    }),
  );
  return {
    found: answers.flatMap((a) => a.found),
    unread: answers.flatMap((a) => a.unread),
  };
}

function namedBodyOf(v: unknown): Reads.NamedBody {
  const refs: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "refs") : undefined;
  if (!Array.isArray(refs) || refs.length < 1 || refs.length > MAX_NAMED)
    return contract("refs must be a list of 1 to " + String(MAX_NAMED));
  return {
    refs: refs.map((r: unknown): Reads.NamedRef => {
      const get = (k: string): unknown =>
        typeof r === "object" && r !== null ? Reflect.get(r, k) : undefined;
      const owner = get("owner");
      const name = get("name");
      const number = get("number");
      const path = get("path");
      if (
        typeof owner !== "string" ||
        typeof name !== "string" ||
        owner === "" ||
        name === ""
      )
        return contract("each reference is {owner, name, number or path}");
      if (typeof path === "string" && path !== "") return { owner, name, path };
      return typeof number === "number" &&
        Number.isSafeInteger(number) &&
        number > 0
        ? { owner, name, number }
        : contract("each reference is {owner, name, number or path}");
    }),
  };
}

function readableBodyOf(v: unknown): Reads.ReadableBody {
  const names: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "names") : undefined;
  const ids: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "ids") : undefined;
  if (!Array.isArray(names))
    return contract("names must be a list of {owner, name}");
  if (ids !== undefined && !Array.isArray(ids))
    return contract("ids must be a list of repository ids");
  return {
    ...(ids === undefined
      ? {}
      : {
          ids: ids.map((id: unknown) =>
            typeof id === "number" && Number.isSafeInteger(id) && id > 0
              ? id
              : contract("each id is a repository id"),
          ),
        }),
    names: names.map((n: unknown) => {
      const owner: unknown =
        typeof n === "object" && n !== null
          ? Reflect.get(n, "owner")
          : undefined;
      const name: unknown =
        typeof n === "object" && n !== null
          ? Reflect.get(n, "name")
          : undefined;
      return typeof owner === "string" &&
        typeof name === "string" &&
        owner !== "" &&
        name !== ""
        ? { owner, name }
        : contract("each name is {owner, name}");
    }),
  };
}

function readablePartBodyOf(v: unknown): Reads.ReadablePartBody {
  const groups: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "groups") : undefined;
  if (!Array.isArray(groups) || groups.length > MAX_READABLE)
    return contract("groups must be a list");
  let total = 0;
  const out = groups.map((g: unknown) => {
    const tenantId: unknown =
      typeof g === "object" && g !== null
        ? Reflect.get(g, "tenantId")
        : undefined;
    const names: unknown =
      typeof g === "object" && g !== null ? Reflect.get(g, "names") : undefined;
    if (
      typeof tenantId !== "number" ||
      !Number.isSafeInteger(tenantId) ||
      !Array.isArray(names) ||
      !names.every((n: unknown) => typeof n === "string")
    )
      return contract("each group is {tenantId, names}");
    total += names.length;
    const strs: string[] = names.filter(
      (n: unknown): n is string => typeof n === "string",
    );
    return { tenantId, names: strs };
  });
  if (total > MAX_READABLE)
    return contract("At most " + String(MAX_READABLE) + " names");
  return { groups: out };
}

// ---- the child ----

/**
 * `POST /reads/sources`: a page from each source, pulled on the reader's seal (≤ MAX_CHILD_SOURCES
 * calls), or past that, the sources split among at most MAX_CHILD_SOURCES grandchildren. A source
 * that fails answers page null: the merge keeps its position, and the next read asks it again.
 */
async function childPages(
  env: Env,
  ports: ReadsPorts,
  reader: Reader,
  body: Reads.SourcesBody,
): Promise<Reads.SourcesAnswer> {
  if (body.sources.length > MAX_SOURCES)
    contract("At most " + String(MAX_SOURCES) + " sources");
  if (body.sources.length > MAX_CHILD_SOURCES) {
    const per = Math.ceil(body.sources.length / MAX_CHILD_SOURCES);
    const parts: Reads.SourceRef[][] = [];
    for (let i = 0; i < body.sources.length; i += per)
      parts.push(body.sources.slice(i, i + per));
    const answers = await Promise.all(
      parts.map(async (sources) =>
        ReadsClient.sources(
          {
            RepoService: ports.self,
            token: await onSeal(env, reader, "sources"),
          },
          { ...body, sources },
        ),
      ),
    );
    return { pages: answers.flatMap((a) => a.pages) };
  }
  const token = await onSeal(env, reader, "reads");
  const pages = await Promise.all(
    body.sources.map(async (s) => {
      try {
        const page = await TenantClient.pull(
          { TenantDomain: env.TenantDomain, token },
          { tenantId: s.tenantId },
          body.mode === "probe"
            ? probeQuery(body, s.cursor)
            : {
                kind: body.kind,
                cursor: s.cursor,
                limit: body.limit,
                filter: body.filter,
                state: body.state,
                after: null,
                q: body.q,
                reviewKind: body.reviewKind,
                repoId: body.repoId,
                actorId: body.actorId,
                narrow:
                  body.narrow === null || body.kind === "search"
                    ? null
                    : ReviewsNarrow.narrowOf(new URLSearchParams(body.narrow)),
                ...(body.narrow !== null && body.kind === "search"
                  ? {
                      search: DirectoryNarrow.searchNarrowOf(
                        new URLSearchParams(body.narrow),
                      ),
                    }
                  : {}),
              },
        );
        const ranked =
          page.sig !== s.sig || page.epoch !== s.epoch
            ? { sig: page.sig, epoch: page.epoch }
            : null;
        return { tenantId: s.tenantId, page, ranked };
      } catch (error) {
        // A position outside a source's window is the reader's to restart from, not a failure.
        if (error instanceof HttpError && error.status === 410) throw error;
        console.error("reads: t" + String(s.tenantId) + " failed", error);
        return { tenantId: s.tenantId, page: null, ranked: null };
      }
    }),
  );
  return { pages };
}

function sourcesBodyOf(v: unknown): Reads.SourcesBody {
  if (typeof v !== "object" || v === null) return contract("a sources body");
  const mode: unknown = Reflect.get(v, "mode");
  const kind: unknown = Reflect.get(v, "kind");
  const limit: unknown = Reflect.get(v, "limit");
  const filter: unknown = Reflect.get(v, "filter");
  const state: unknown = Reflect.get(v, "state");
  const sources: unknown = Reflect.get(v, "sources");
  if (mode !== "page" && mode !== "probe")
    return contract("mode must be page or probe");
  if (
    kind !== "repos" &&
    kind !== "recent" &&
    kind !== "pushed" &&
    kind !== "reviews" &&
    kind !== "waiting" &&
    kind !== "events" &&
    kind !== "search"
  )
    return contract(
      "kind must be repos, recent, pushed, reviews, waiting, events or search",
    );
  const q: unknown = Reflect.get(v, "q");
  if (!(q === null || (typeof q === "string" && q.length <= MAX_QUERY)))
    return contract(
      "q must be a string of at most " + String(MAX_QUERY) + " or null",
    );
  // A numbered page of repositories reads what it passes over as well (numberedRepos).
  const most =
    kind === "repos" || kind === "recent" || kind === "pushed"
      ? PAGE_LIMIT + MAX_MERGED_SKIP
      : kind === "events" && mode === "page"
        ? Feed.EVENTS_PAGE_DEEP
        : PAGE_LIMIT;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > most
  )
    return contract("limit must be 1 to " + String(most));
  if (!(
    filter === null ||
    filter === "all" ||
    filter === "involved" ||
    filter === "authored"
  ))
    return contract("filter must be all, involved, authored or null");
  if (!(
    state === null ||
    state === "open" ||
    state === "closed" ||
    state === "all"
  ))
    return contract("state must be open, closed, all or null");
  if (!Array.isArray(sources)) return contract("sources must be a list");
  const refs = sources.map((s: unknown): Reads.SourceRef => {
    if (typeof s !== "object" || s === null) return contract("a source");
    const tenantId: unknown = Reflect.get(s, "tenantId");
    const sig: unknown = Reflect.get(s, "sig");
    const epoch: unknown = Reflect.get(s, "epoch");
    const cursor: unknown = Reflect.get(s, "cursor");
    if (
      typeof tenantId !== "number" ||
      !(sig === null || typeof sig === "string") ||
      typeof epoch !== "number" ||
      !(cursor === null || typeof cursor === "string")
    )
      return contract("a source is {tenantId, sig, epoch, cursor}");
    return { tenantId, sig, epoch, cursor };
  });
  if (
    mode === "probe" &&
    (kind !== "events" ||
      refs.some(
        (r) =>
          r.cursor !== null &&
          (!Number.isSafeInteger(Number(r.cursor)) || Number(r.cursor) < 0),
      ))
  )
    return contract(
      "a probe reads events, after each source's seq, or null for its newest",
    );
  const reviewKind: unknown = Reflect.get(v, "reviewKind");
  if (!(reviewKind === null || reviewKind === "issue" || reviewKind === "pull"))
    return contract("reviewKind must be issue, pull or null");
  const repoId = optionalBodyId(v, "repoId");
  const actorId = optionalBodyId(v, "actorId");
  if (kind !== "events" && actorId !== null)
    return contract("actorId filters events only");
  if (kind !== "events" && kind !== "reviews" && repoId !== null)
    return contract("repoId filters events and reviews only");
  // Absent from a caller that never narrows.
  const narrow: unknown = Reflect.get(v, "narrow") ?? null;
  if (!(narrow === null || typeof narrow === "string"))
    return contract("narrow must be a string of query parameters or null");
  if (
    narrow !== null &&
    kind !== "reviews" &&
    kind !== "waiting" &&
    kind !== "search"
  )
    return contract("narrow narrows reviews and search only");
  return {
    mode,
    kind,
    limit,
    filter,
    state,
    q,
    reviewKind,
    repoId,
    actorId,
    narrow,
    sources: refs,
  };
}

/** The reader's own matches a ranked search rescores: one page of their Tenants' tier order. */
const RANKED_PRIVATE = 100;

/** A ranked search's position: `r<offset>`; 0 for the first page. */
function rankedOffsetOf(cursor: string | null): number {
  if (cursor === null) return 0;
  const m = /^r(\d{1,4})$/.exec(cursor);
  const n = m === null ? NaN : Number(m[1]);
  return Number.isSafeInteger(n) && n < MAX_RESULTS
    ? n
    : contract("cursor isn't this search's");
}

/** The reader's entry as a candidate, scored like any other from its own text (local: its push, for sort=updated). */
const candidateOf = (r: Directory.RepoEntry): RankCandidate => ({
  id: r.repoId,
  tenant: 0,
  fullName: r.ownerLogin + "/" + r.name,
  name: r.name,
  description: r.description,
  defaultBranch: r.defaultBranch,
  pushedAt: r.pushedAt,
  createdAt: r.createdAt,
  entry: {
    ownerId: r.ownerId,
    parentId: r.parentId,
    updatedAt: r.updatedAt,
    lastPush: r.lastPush,
    refs: r.refs,
    openPulls: r.openPulls,
  },
  local: r.pushedAt ?? 0,
});

/** A fact store's public candidate as a search result; null for a row stored before its entry was. */
function entryOf(c: RankCandidate): Directory.RepoEntry | null {
  if (c.entry === null) return null;
  return {
    repoId: c.id,
    name: c.name,
    ownerId: c.entry.ownerId,
    ownerLogin: c.fullName.slice(0, c.fullName.indexOf("/")),
    visibility: "public",
    createdAt: c.createdAt,
    description: c.description,
    defaultBranch: c.defaultBranch,
    parentId: c.entry.parentId,
    updatedAt: c.entry.updatedAt,
    pushedAt: c.pushedAt,
    lastPush: c.entry.lastPush,
    refs: c.entry.refs,
    openPulls: c.entry.openPulls,
    role: null,
  };
}

/**
 * `GET /reads/search?rank=bm25` (notebooks/search-ranking.md, "Reads"): every public repository
 * from the fact stores' tree (one call), and the reader's own matches from their Tenants (one page
 * of RANKED_PRIVATE, as the tier search reads them), scored together by BM25 over the public
 * corpus's statistics, the exact name first; or with sort=updated, the most recently pushed first. A repository on both sides is the reader's entry, with
 * their role. Paged by offset to GitHub's 1,000. `capped` when a store's walk stopped short, a
 * store failed, or the reader has more matches than the page read.
 */
async function rankedSearch(
  env: Env,
  ports: ReadsPorts,
  reader: Reader,
  q: string,
  narrow: Directory.SearchNarrow,
  cursor: string | null,
  limit: number,
  sort: RankSort,
): Promise<Reads.SearchAnswer> {
  const offset = rankedOffsetOf(cursor);
  const query: RankQuery = {
    q,
    narrow: rankNarrowOf(narrow),
    k: Math.min(offset + limit, MAX_RESULTS),
    sort,
  };
  const [facts, mine] = await Promise.all([
    RankClient.search(
      {
        RepoService: ports.self,
        token: await mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "rank", anonymous: true },
          rid: crypto.randomUUID(),
        }),
      },
      { query, from: 0, to: ports.stores.count },
    ),
    mergedPage(
      env,
      ports,
      reader,
      {
        kind: "search",
        cursor: null,
        limit: RANKED_PRIVATE,
        filter: null,
        state: null,
        q,
        reviewKind: null,
        repoId: null,
        actorId: null,
        narrow: null,
        search: rankNarrowOf(narrow),
      },
      searchKind(q),
    ),
  ]);
  const own = new Map(mine.items.map((r) => [r.repoId, r]));
  const candidates = [
    ...facts.candidates.filter((c) => !own.has(c.id)),
    ...mine.items.map(candidateOf),
  ];
  const page = rank(query, { ...facts, candidates }, offset, limit);
  const repos: Directory.RepoEntry[] = [];
  let unwritten = false;
  for (const c of page) {
    // A row stored before the stores kept entries has none until its Tenant's backfill rewrites it
    // (tenant-facts 0002, queued at the Tenant's next wake): left out meanwhile, and said (capped).
    const r = own.get(c.id) ?? entryOf(c);
    if (r === null) unwritten = true;
    else repos.push(r);
  }
  const end = offset + limit;
  const more =
    end < MAX_RESULTS &&
    (end < candidates.length || facts.candidates.length >= query.k);
  const unread = mine.cursor !== null || facts.incomplete || unwritten;
  const counted =
    facts.count + mine.items.filter((r) => r.visibility !== "public").length;
  return {
    repos,
    cursor: more ? "r" + String(end) : null,
    ...(narrow.count === true && offset === 0
      ? {
          total: {
            count: Math.min(counted, MAX_RESULTS),
            capped: unread || counted > MAX_RESULTS,
          },
        }
      : {}),
    ...omittedOf(mine.omitted),
  };
}

/** How many terms `q` has as the stores index them; 400 contract past their limit. */
function rankTerms(q: string): number {
  try {
    return termsOf(q).length;
  } catch (error) {
    if (error instanceof RangeError) return contract(error.message);
    throw error;
  }
}

/** The tier search's narrowing, as the fact stores take it. */
function rankNarrowOf(n: Directory.SearchNarrow): RankNarrow {
  return {
    ...(n.in === undefined ? {} : { in: n.in }),
    ...(n.owner === undefined ? {} : { owner: n.owner }),
    ...(n.pushed === undefined ? {} : { pushed: n.pushed }),
  };
}

/** `/reads/*` in repo's service scope. */
async function routeReadsService(
  routing: Routing<Env>,
  ports: ReadsPorts,
): Promise<Response> {
  const { env, request, url } = routing;
  const [segment] = nextPathSegment(routing.path);
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, {
    keys,
    self: "repo",
    whileStopped,
  });
  const method = request.method;
  if (segment === "readable" && method === "POST") {
    const [part] = nextPathSegment(nextPathSegment(routing.path)[1]);
    const body: unknown = await request.json();
    if (part === "part") {
      const reader = readerOrStranger(opened, ["repo"], "readable");
      return json(
        await readableParts(env, ports, reader, readablePartBodyOf(body)),
      );
    }
    const reader = readerOrStranger(opened, FRONTS, "reads");
    return json(await readable(env, ports, reader, readableBodyOf(body)));
  }
  if (segment === "named" && method === "POST") {
    const reader = readerOrStranger(opened, FRONTS, "reads");
    const body: unknown = await request.json();
    return json(await named(env, ports, reader, namedBodyOf(body)));
  }
  if (segment === "sources" && method === "POST") {
    const reader = readerOf(opened, ["repo"], "sources");
    const body: unknown = await request.json();
    return json(await childPages(env, ports, reader, sourcesBodyOf(body)));
  }
  if (method !== "GET") return notFound();
  switch (segment) {
    case "repos": {
      const reader = readerOf(opened, FRONTS, "reads");
      const sort = optionalSort(url);
      const skip = skipParam(url);
      if (skip > MAX_MERGED_SKIP)
        return contract("skip must be 0 to " + String(MAX_MERGED_SKIP));
      const limit = limitOf(url);
      // A numbered page reads the pages before it too, and leaves them out: which source each of
      // their items came from is known only once they're merged.
      const page = await mergedPage(
        env,
        ports,
        reader,
        {
          kind:
            sort === "updated"
              ? "recent"
              : sort === "pushed"
                ? "pushed"
                : "repos",
          cursor: url.searchParams.get("cursor"),
          limit: skip + limit,
          filter: null,
          state: null,
          q: null,
          reviewKind: null,
          repoId: null,
          actorId: null,
          narrow: null,
        },
        sort === "updated"
          ? RECENT_KIND
          : sort === "pushed"
            ? PUSHED_KIND
            : REPOS_KIND,
      );
      if (skip > 0 && page.missed)
        throw new HttpError({
          status: 503,
          type: "unavailable",
          message: "not every repository could be counted just now: try again",
        });
      if (skip > 0 && page.cursor !== null && page.items.length < skip + limit)
        throw pastCounting();
      const answer: Reads.ReposAnswer = {
        repos: page.items.slice(skip),
        cursor: page.cursor,
        ...omittedOf(page.omitted),
      };
      return json(answer);
    }
    case "reviews": {
      const waiting = oneOf(url, "sort", ["updated", "waiting"]) === "waiting";
      const repoId = optionalId(url, "repoId");
      // One repository's: read where it lives, for whoever reads it (a stranger too).
      if (repoId !== null)
        return json(
          await repoReviewsPage(
            env,
            readerOrStranger(opened, FRONTS, "reads"),
            {
              kind: waiting ? "waiting" : "reviews",
              cursor: url.searchParams.get("cursor"),
              limit: limitOf(url),
              filter: oneOf(url, "filter", FILTERS),
              state: oneOf(url, "state", STATES),
              q: optionalSearch(url),
              reviewKind: optionalReviewKind(url),
              repoId,
              narrow: ReviewsNarrow.narrowOf(url.searchParams),
            },
            waiting ? WAITING_KIND : REVIEWS_KIND,
          ),
        );
      const reader = readerOf(opened, FRONTS, "reads");
      const page = await mergedPage(
        env,
        ports,
        reader,
        {
          kind: waiting ? "waiting" : "reviews",
          cursor: url.searchParams.get("cursor"),
          limit: limitOf(url),
          filter: oneOf(url, "filter", FILTERS),
          state: oneOf(url, "state", STATES),
          q: optionalSearch(url),
          reviewKind: optionalReviewKind(url),
          repoId: null,
          actorId: null,
          narrow: ReviewsNarrow.narrowOf(url.searchParams),
        },
        waiting ? WAITING_KIND : REVIEWS_KIND,
      );
      const answer: Reads.ReviewsAnswer = {
        reviews: page.items,
        cursor: page.cursor,
        ...(page.total === undefined ? {} : { total: page.total }),
        ...page.withheld,
        ...omittedOf(page.omitted),
      };
      return json(answer);
    }
    case "search": {
      const reader = readerOf(opened, FRONTS, "reads");
      const q = url.searchParams.get("q") ?? "";
      if (q.length > MAX_QUERY)
        return contract("q is at most " + String(MAX_QUERY) + " characters");
      const ranked = url.searchParams.get("rank");
      if (!(ranked === null || ranked === "bm25"))
        return contract("rank must be bm25");
      const sort = url.searchParams.get("sort");
      if (!(sort === null || (ranked === "bm25" && sort === "updated")))
        return contract("sort=updated goes with rank=bm25");
      // Ranked by relevance when asked and the words are there; else in the tier order.
      if (ranked === "bm25" && rankTerms(q) > 0)
        return json(
          await rankedSearch(
            env,
            ports,
            reader,
            q,
            DirectoryNarrow.searchNarrowOf(url.searchParams),
            url.searchParams.get("cursor"),
            limitOf(url),
            sort === "updated" ? "updated" : "best",
          ),
        );
      const page = await mergedPage(
        env,
        ports,
        reader,
        {
          kind: "search",
          cursor: url.searchParams.get("cursor"),
          limit: limitOf(url),
          filter: null,
          state: null,
          q,
          reviewKind: null,
          repoId: null,
          actorId: null,
          narrow: null,
          search: DirectoryNarrow.searchNarrowOf(url.searchParams),
        },
        searchKind(q),
      );
      const answer: Reads.SearchAnswer = {
        repos: page.items,
        cursor: page.cursor,
        ...(page.total === undefined ? {} : { total: page.total }),
        ...omittedOf(page.omitted),
      };
      return json(answer);
    }
    case "assignable": {
      const reader = readerOf(opened, FRONTS, "reads");
      const owner = url.searchParams.get("owner") ?? "";
      const name = url.searchParams.get("name") ?? "";
      if (owner === "" || name === "")
        return contract("owner and name are required");
      return json(
        await assignablePage(env, reader, {
          owner,
          name,
          q: url.searchParams.get("q") ?? "",
          limit: limitOf(url),
        }),
      );
    }
    case "events": {
      const after = url.searchParams.get("after");
      const inRepo = optionalId(url, "repoId");
      // One repository's: read where it lives, for whoever reads it (a stranger too).
      if (inRepo !== null && after !== null && after !== "")
        return json(
          await repoTailRead(env, readerOrStranger(opened, FRONTS, "reads"), {
            after,
            limit: limitOf(url),
            wait: waitOf(url),
            repoId: inRepo,
            actorId: optionalId(url, "actorId"),
          }),
        );
      if (inRepo !== null)
        return json(
          await repoEventsPage(env, readerOrStranger(opened, FRONTS, "reads"), {
            cursor: url.searchParams.get("cursor"),
            limit: limitOf(url),
            repoId: inRepo,
            actorId: optionalId(url, "actorId"),
          }),
        );
      const reader = readerOf(opened, FRONTS, "reads");
      if (after !== null && after !== "")
        return json(
          await tailRead(env, ports, reader, {
            after,
            limit: limitOf(url),
            wait: waitOf(url),
            repoId: null,
            actorId: optionalId(url, "actorId"),
          }),
        );
      const page = await mergedPage(
        env,
        ports,
        reader,
        {
          kind: "events",
          cursor: url.searchParams.get("cursor"),
          // A merged page reads deeper than others: Home's way back to its marker (EVENTS_PAGE_DEEP).
          limit: limitOf(url, Feed.EVENTS_PAGE_DEEP),
          filter: null,
          state: null,
          q: null,
          reviewKind: null,
          repoId: null,
          actorId: optionalId(url, "actorId"),
          narrow: null,
        },
        EVENTS_KIND,
      );
      const answer: Reads.EventsAnswer = {
        events: page.items,
        cursor: page.cursor,
        tail: page.tail,
        ...omittedOf(page.omitted),
        ...page.withheld,
      };
      return json(answer);
    }
    default:
      return notFound();
  }
}

export type { ReadsPorts };
export { MAX_SOURCES, routeReadsService };

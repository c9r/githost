// The merged reads' typed client, for the fronts (api, mcp, web) over repo's service binding, and
// for the root's `sources` child over ctx.exports. One function per route in reads-routes.ts.

import { queryString as query, skipOf } from "../client-url.ts";
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import * as DirectoryNarrow from "../tenant/directory/directory-narrow.ts";
import * as ReviewsNarrow from "../tenant/reviews/reviews-narrow.ts";
import type * as Reads from "./reads.ts";

async function callReads(
  access: Reads.Access,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const response = await fetchDomain(
    access.RepoService,
    "https://repo.local" + path,
    {
      method,
      headers: {
        ...formatAuthorization(access.token),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** `GET /reads/repos` (a front's `reads`). */
async function readRepos(
  access: Reads.Access,
  q: Reads.ReposQuery,
): Promise<Reads.ReposAnswer> {
  return (
    await callReads(
      access,
      "GET",
      "/reads/repos" +
        query({
          sort: q.sort === "updated" || q.sort === "pushed" ? q.sort : null,
          cursor: q.cursor,
          limit: q.limit,
          skip: skipOf(q),
        }),
    )
  ).json<Reads.ReposAnswer>();
}

/** `GET /reads/reviews` (a front's `reads`). */
async function readReviews(
  access: Reads.Access,
  q: Reads.ReviewsQuery,
): Promise<Reads.ReviewsAnswer> {
  return (
    await callReads(
      access,
      "GET",
      "/reads/reviews" +
        query({
          filter: q.filter,
          state: q.state,
          kind: q.kind,
          q: q.q ?? null,
          repoId: q.repoId,
          sort: q.sort ?? null,
          ...(q.narrow === undefined
            ? {}
            : ReviewsNarrow.narrowParams(q.narrow)),
          cursor: q.cursor,
          limit: q.limit,
        }),
    )
  ).json<Reads.ReviewsAnswer>();
}

/** `GET /reads/events` (a front's `reads`). 410 `cursor-gone` outside the window. */
async function readEvents(
  access: Reads.Access,
  q: Reads.EventsQuery,
): Promise<Reads.EventsAnswer> {
  return (
    await callReads(
      access,
      "GET",
      "/reads/events" +
        query({
          cursor: q.cursor,
          limit: q.limit,
          after: q.after,
          wait: q.wait === 0 ? null : q.wait,
          repoId: q.repoId,
          actorId: q.actorId,
        }),
    )
  ).json<Reads.EventsAnswer>();
}

/** `GET /reads/search` (a front's `reads`). */
async function readSearch(
  access: Reads.Access,
  q: Reads.SearchQuery,
): Promise<Reads.SearchAnswer> {
  return (
    await callReads(
      access,
      "GET",
      "/reads/search" +
        query({
          q: q.q,
          ...(q.narrow === undefined
            ? {}
            : DirectoryNarrow.searchParams(q.narrow)),
          cursor: q.cursor,
          limit: q.limit,
          rank: q.rank ?? null,
          sort: q.sort ?? null,
        }),
    )
  ).json<Reads.SearchAnswer>();
}

/** `GET /reads/assignable` (a front's `reads`): 404 when the reader can't see the repository. */
async function readAssignable(
  access: Reads.Access,
  q: Reads.AssignableQuery,
): Promise<Reads.AssignableAnswer> {
  return (
    await callReads(
      access,
      "GET",
      "/reads/assignable" +
        query({ owner: q.owner, name: q.name, q: q.q, limit: q.limit }),
    )
  ).json<Reads.AssignableAnswer>();
}

/**
 * `POST /reads/readable` (a front's `reads`): which of ≤ 100 `owner/name`s the reader reads, a
 * hidden repository answered exactly as a missing one.
 */
async function readReadable(
  access: Reads.Access,
  body: Reads.ReadableBody,
): Promise<Reads.ReadableAnswer> {
  return (
    await callReads(access, "POST", "/reads/readable", body)
  ).json<Reads.ReadableAnswer>();
}

/** `POST /reads/named` (a front's `reads`): what ≤ 100 references point to, one the reader can't see answered as a missing one. */
async function readNamed(
  access: Reads.Access,
  body: Reads.NamedBody,
): Promise<Reads.NamedAnswer> {
  return (
    await callReads(access, "POST", "/reads/named", body)
  ).json<Reads.NamedAnswer>();
}

/** `POST /reads/readable/part` (repo `readable`): the readable read's child. */
async function readReadablePart(
  access: Reads.Access,
  body: Reads.ReadablePartBody,
): Promise<Reads.ReadablePartAnswer> {
  return (
    await callReads(access, "POST", "/reads/readable/part", body)
  ).json<Reads.ReadablePartAnswer>();
}

/** `POST /reads/sources` (repo `sources`): the merge's child. */
async function readSources(
  access: Reads.Access,
  body: Reads.SourcesBody,
): Promise<Reads.SourcesAnswer> {
  return (
    await callReads(access, "POST", "/reads/sources", body)
  ).json<Reads.SourcesAnswer>();
}

export {
  readAssignable as assignable,
  readEvents as events,
  readNamed as named,
  readReadable as readable,
  readReadablePart as readablePart,
  readRepos as repos,
  readReviews as reviews,
  readSearch as search,
  readSources as sources,
};

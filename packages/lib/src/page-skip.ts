// A page asked by its number. GitHub's scripts count pages (`page=2`), and a count has to walk past
// every item before it, so a list takes one only as a `skip` its own object walks in one query, and
// only to MAX_SKIP. A cursor, which every page's Link header gives, costs the same at any depth.
import { HttpError } from "./http-error.ts";

/** The most items a numbered page passes over: page 101 of 100, page 334 of 30. */
const MAX_SKIP = 10_000;

/**
 * The most a merged list passes over (the repositories of a reader's several Tenants): each source
 * answers its own first items, the skipped ones too, so this bounds what one read carries.
 */
const MAX_MERGED_SKIP = 1_000;

/**
 * A numbered page a list can't count to: it looks through so many rows for what the reader may see,
 * and they ended before the page filled. Refused, because a short answer would read as the end.
 */
function pastCounting(): HttpError {
  return new HttpError({
    status: 422,
    type: "validation",
    message:
      "that page number is further than this list counts: follow the Link header's next",
  });
}

/** A list route's `skip`: 0 when absent, 400 for one no front would send. */
function skipParam(url: Pick<URL, "searchParams">): number {
  const raw = url.searchParams.get("skip");
  if (raw === null) return 0;
  const skip = Number(raw);
  if (!/^\d{1,9}$/.test(raw) || skip > MAX_SKIP)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "skip must be 0 to " + String(MAX_SKIP),
    });
  return skip;
}

export { MAX_MERGED_SKIP, MAX_SKIP, pastCounting, skipParam };

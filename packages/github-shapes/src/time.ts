// GitHub's wire conventions for times and texts.

/** ISO 8601 without milliseconds, as GitHub writes times; null for none. */
export const iso = (ms: number | null | undefined): string | null =>
  ms === null || ms === undefined
    ? null
    : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A text (a name, a bio, a description) on GitHub's wire: an empty one is null. */
export const textOrNull = (s: string | null | undefined): string | null =>
  s === null || s === undefined || s === "" ? null : s;

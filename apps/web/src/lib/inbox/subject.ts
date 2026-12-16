// What a thread's subject is, from its type and URL alone, so the notifications page and its links
// agree, and a test can run it without the rest of the inbox.

/** A thread's subject, as GitHub's shape gives it. */
export interface SubjectFacts {
  readonly type: string;
  readonly url: string | null;
}

/**
 * A decision's path, when the subject is one: a record file with no number (an issue file's URL is
 * the issue's, …/issues/7), its path in the URL (…/record/file?path=…). Null for anything else.
 */
export function decisionPathOf(s: SubjectFacts): string | null {
  if (
    s.type !== "File" ||
    s.url === null ||
    /\/(?:pulls|issues)\/\d+$/.test(s.url)
  )
    return null;
  try {
    const path = new URL(s.url, "https://githost.invalid").searchParams.get(
      "path",
    );
    return path === null || path === "" ? null : path;
  } catch {
    return null;
  }
}

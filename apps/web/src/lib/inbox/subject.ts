// What a thread's subject is, from its type and URL alone, so the notifications page and its links
// agree, and a test can run it without the rest of the inbox.

/** A thread's subject, as GitHub's shape gives it. */
export interface SubjectFacts {
  readonly type: string;
  readonly url: string | null;
}

/**
 * A record file's path, when the subject is one with no number of its own (an issue file's URL is
 * the issue's, …/issues/7): its path in the URL (…/record/file?path=…). Null for anything else.
 */
export function filePathOf(s: SubjectFacts): string | null {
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

/**
 * The act a notice about an agent asks, named by the page it opens: githost says it in the link it
 * gives (apps/auth session-ops `failure`), so the line can offer it as a button (program#393). A
 * Claude login to sign in again, an agent to start again or to fund; undefined for anything else,
 * and for anything in a repository, whose title says what it asks.
 */
export function askOf(subject: {
  readonly type: string;
  readonly html_url: string;
}): string | undefined {
  if (subject.type !== "AccountNotice" && subject.type !== "Incident")
    return undefined;
  const url = new URL(subject.html_url, "https://githost.invalid");
  // Work a retired agent left, now the reader's (apps/auth tree-ops OPEN_WORK).
  if (url.pathname === "/search") return "See your open work";
  if (/\/settings\/runners\/?$/.test(url.pathname) && url.hash === "#claude")
    return "Sign it in again";
  if (!url.pathname.startsWith("/agents/")) return undefined;
  if (url.searchParams.has("fund")) return "Fund";
  if (url.searchParams.has("start")) return "Start it again";
  return undefined;
}

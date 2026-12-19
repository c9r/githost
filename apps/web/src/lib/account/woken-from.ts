// What woke a session, on its page: "from a comment on ‹title›", for a viewer who reads where it was
// written. Apart from sessions.ts so its tests need none of the page's reads.
import type * as Session from "@githost/auth/session";
import { issuePath, pullPath } from "../format.ts";
import type { WokenFrom } from "../sessions.ts";

type From = NonNullable<Session.Detail["wokenFrom"]>;

/** The issue or pull request it was written on, as the viewer reads it. */
export interface WrittenOn {
  readonly title: string;
  readonly isPull: boolean;
}

const WROTE = {
  comment: { what: "comment", anchor: "issuecomment-" },
  review: { what: "review", anchor: "pullrequestreview-" },
  review_comment: { what: "line comment", anchor: "discussion_r" },
} as const;

/**
 * Where `from` was written, by `read`, the viewer's own read of it. Null when nothing written woke the
 * agent, when that was its own, and whenever the read fails: the viewer may not see it, or its
 * repository is away, and the page is worth more than this line.
 */
export async function wokenOn(
  from: From | null,
  agentId: number,
  read: (from: From) => Promise<WrittenOn>,
): Promise<WrittenOn | null> {
  if (from === null || from.by === agentId) return null;
  return read(from).catch(() => null);
}

/** What woke it, said and linked: null unless the viewer read it (wokenOn) and its repository is there. */
export function wokenFromOf(
  from: From | null,
  on: WrittenOn | null,
  repo: { readonly owner: string; readonly name: string } | undefined,
): WokenFrom | null {
  if (from === null || on === null || repo === undefined) return null;
  const { what, anchor } = WROTE[from.what];
  const at = on.isPull ? pullPath : issuePath;
  return {
    what,
    title: on.title,
    href: `${at(`${repo.owner}/${repo.name}`, from.number)}#${anchor}${String(from.id)}`,
  };
}

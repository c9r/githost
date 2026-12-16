// Talk: a conversation with one agent at its page plus "talk" (pages/agents/[...name]/talk.astro).
// Both sides are `send`'s messages, as the agent's home keeps them in its timeline (back-status's
// supervisors' timeline), read narrowed to the viewer: the viewer reads their own conversation
// with any agent they may message, and nothing else of its timeline here.
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { DirectoryAgent } from "@githost/directory/read";
import type { Services } from "../services/request";
import { message } from "../inbox/read";
import { agentNamed } from "./sessions";

/** How many messages a page of the conversation holds. */
export const TALK_PAGE = 30;

/** One message, as the conversation shows it: the viewer's, or the agent's. */
export interface TalkLine {
  readonly id: string;
  readonly at: number;
  /** The viewer wrote it; otherwise the agent did. */
  readonly mine: boolean;
  readonly text: string;
}

export interface Talk {
  readonly agent: DirectoryAgent;
  /** Oldest first, as a conversation reads; the newest TALK_PAGE, or those before `before`. */
  readonly lines: readonly TalkLine[];
  /** The cursor for the messages before these; null at the start. */
  readonly older: string | null;
}

/**
 * The viewer's conversation with agent `login`, the page before `before` (null: the newest).
 * 404 (HttpError) for no such agent. A cursor its home refuses reads the newest page.
 *
 * Bounds, in subrequests: the directory 1, then the timeline at its home 1 (again from the newest
 * for a refused cursor 1): 3 at most. Both ends are known (the viewer and the agent), so no names
 * are read.
 */
export async function talkRead(
  s: Services,
  login: string,
  before: string | null,
): Promise<Talk> {
  const viewer = s.viewerId;
  if (viewer === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const agent = await agentNamed(s, login);
  const ask = (cursor: string | null) =>
    s.withSeal(async (on) => {
      s.budget.spend("tenant agent timeline");
      return Tenant.agentTimeline(
        { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
        { tenantId: agent.ownerId },
        {
          accountId: agent.id,
          with: viewer,
          kinds: ["message"],
          before: cursor,
          limit: TALK_PAGE,
        },
      );
    });
  // Its home answers 404 to someone who has never exchanged a message with the agent (supervisors
  // read it all): for the page that's the start of a conversation, an empty one, and the box
  // decides whether they may send (the Inbox does). The agent itself was found above.
  const none = { events: [], next: null };
  const answer = await ask(before).catch((e: unknown) => {
    if (before !== null && e instanceof HttpError && e.status === 400)
      return ask(null);
    if (e instanceof HttpError && e.status === 404) return none;
    throw e;
  });
  return {
    agent,
    // Asked for messages only (kinds), so every event is one.
    lines: answer.events
      .map((e) => ({
        id: e.id,
        at: e.at,
        mine: e.fromId === viewer,
        text: unmarked(e.text),
      }))
      .reverse(),
    older: answer.next,
  };
}

/**
 * A message without Markdown's emphasis marks (`**Next**:` reads "Next:"): the page shows messages
 * as text, since githost's one Markdown renderer works in a repository and a message is in none.
 * Code spans keep theirs. A renderer for text outside a repository would show it as comments do.
 */
export function unmarked(text: string): string {
  return text
    .split(/(`[^`\n]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, "$2")
            .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1$2")
            .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, "$1$2"),
    )
    .join("");
}

/**
 * Send `text` to agent `login` from the viewer, as `send` does (the Inbox decides who may).
 * Bounds, in subrequests: 2 (inbox/read.ts message).
 */
export async function talkSend(
  s: Services,
  login: string,
  text: string,
): Promise<void> {
  await message(s, { login }, text);
}

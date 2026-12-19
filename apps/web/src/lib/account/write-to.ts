// Writing to an agent (components/agents/WriteBox.astro): a message, to it directly, which only the
// two ends and the chain above it read; or a comment that @-mentions it, which delivery carries into
// its session, on the issue or pull request where its work is; or, with nowhere named, a new issue
// assigned to it, which is giving it work. Neither is preferred. The Inbox decides who may message
// it; Repo decides who may write where.

import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { openIssue, repoIssueWrites } from "../repo/collab-writes";
import { goalRepo } from "./transcript-view";
import * as Inbox from "../inbox/read";

/**
 * Where words to an agent go: the thread its work is on (its newest status's issue or pull request,
 * or a session's goal), or, naming none, a new issue for it in one of the repositories offered.
 * `public` says anyone can read what's written there; null where the page doesn't know, and the box
 * says who can by the repository instead.
 */
export type WriteTo =
  | {
      readonly kind: "thread";
      readonly repo: string;
      readonly number: number;
      readonly public: boolean | null;
    }
  | {
      readonly kind: "open";
      /** Newest worked in first; none when the viewer reads none of them. */
      readonly repos: readonly {
        readonly name: string;
        readonly public: boolean | null;
      }[];
    };

/** What came of a write: a flash for the page's `done` or `failed`. It says what was done: when the agent reads it is OnCard's to say, from its state. */
export type Written = { readonly done: string } | { readonly failed: string };

/** Whether `text` already @-mentions `login` (`owner/name`), as a whole name. */
export function mentions(text: string, login: string): boolean {
  const escaped = login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w@/])@${escaped}(?![\\w/-])`, "i").test(text);
}

/**
 * Write to the agent `login` from the box's form: `action` message (`text`: 2 calls), comment (`repo`, `number`, `text`) or
 * open-issue (`repo`, `title`, `text`). It hears what mentions it, so a text that doesn't is
 * prefixed with `@login`. 3 calls: the repository by name, the mentioned's and assignee's ids, the
 * write. Null for another action. A refusal is a `failed`; a server's failure throws.
 */
export async function writeToAgent(
  s: Services,
  login: string,
  form: FormData,
): Promise<Written | null> {
  const field = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const action = field("action");
  if (action !== "message" && action !== "comment" && action !== "open-issue")
    return null;
  const short = login.slice(login.indexOf("/") + 1);
  const text = field("text");
  if (text === "") return { failed: "Write something first." };
  if (action === "message")
    try {
      await Inbox.message(s, { login }, text);
      return { done: `Sent to ${short}.` };
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      return {
        failed:
          e.status === 404
            ? `${short} can't be reached by you.`
            : `Not sent: ${e.message}.`,
      };
    }
  const body = mentions(text, login) ? text : `@${login} ${text}`;
  const repo = await goalRepo(s, field("repo") === "" ? null : field("repo"));
  if (repo === null) return { failed: "That repository isn't there." };
  try {
    if (action === "comment") {
      const n = Number(field("number"));
      if (!Number.isSafeInteger(n) || n < 1)
        return { failed: "That issue isn't there." };
      await repoIssueWrites(s, repo, n).comment(body);
      return {
        done: `Commented on ${repo.full}#${String(n)}.`,
      };
    }
    const title = field("title");
    if (title === "") return { failed: "Give the issue a title." };
    const n = await openIssue(s, repo, {
      title,
      body,
      assignees: [login],
      labels: [],
      milestone: undefined,
    });
    return { done: `Opened ${repo.full}#${String(n)}, assigned to ${short}.` };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return {
      failed:
        e.status === 404
          ? `You can't write in ${repo.full}.`
          : `Not sent: ${e.message}.`,
    };
  }
}

// Secret scanning on every write path (program projects/platform/issues/secret-scanning.md, rev-auth's
// condition 4): githost's own tokens found in what a write would store refuse it whole, by their form alone,
// and each holder's Account ends them through auth's queue (githost-credential-leaked; repo never calls auth).
// A push is refused by the engine as it decodes the pack (git-receive.ts); a merge, a suggestion or an object
// made over the git database API by the engine's store (422 with `tokens`); a commit made here from files by
// the Repo itself, over the request's own bytes, before anything is reserved.

import type { TokensFound } from "@githost/engine/contract";
import { credentialHash } from "@githost/lib/claims-cache";
import { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import { findLeaks, MAX_LEAKS } from "@githost/lib/leaked";
import { subjectOf } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";

/** What a refusal found: at most MAX_LEAKS tokens (account, hash, where; never the text), and whether more. */
interface Found {
  readonly tokens: readonly TokensFound[];
  readonly more: boolean;
}

const HASH = /^[0-9a-f]{64}$/;

/** The engine's refusal's `tokens` and `tokensMore` (leaked.rs Found), when that's what it is; else null. */
function foundIn(
  detail: Readonly<Record<string, unknown>> | undefined,
): Found | null {
  const listed = detail?.["tokens"];
  if (!Array.isArray(listed)) return null;
  const tokens = listed.flatMap((f: unknown): TokensFound[] => {
    if (typeof f !== "object" || f === null) return [];
    const account: unknown = Reflect.get(f, "account");
    const hash: unknown = Reflect.get(f, "hash");
    const object: unknown = Reflect.get(f, "object");
    const commit: unknown = Reflect.get(f, "commit");
    const path: unknown = Reflect.get(f, "path");
    if (
      typeof account !== "number" ||
      !Number.isSafeInteger(account) ||
      account <= 0 ||
      typeof hash !== "string" ||
      !HASH.test(hash) ||
      typeof object !== "string"
    )
      return [];
    return [
      {
        account,
        hash,
        object,
        ...(typeof commit === "string" ? { commit } : {}),
        ...(typeof path === "string" ? { path } : {}),
      },
    ];
  });
  if (tokens.length === 0) return null;
  return { tokens, more: detail?.["tokensMore"] === true };
}

/**
 * The tokens in a commit's own bytes, before it's made (commits-ops.ts): its message and each file's new
 * content, at most MAX_LEAKS distinct in all. Each by its file's path; `object` names the file, since no
 * object exists yet.
 */
async function inFiles(
  message: string,
  files: readonly {
    readonly path: string;
    readonly content: Uint8Array | null;
  }[],
): Promise<Found | null> {
  const seen = new Map<string, TokensFound>();
  let more = false;
  const look = async (bytes: Uint8Array, path: string | null) => {
    const found = findLeaks(bytes, MAX_LEAKS);
    more ||= found.more;
    for (const l of found.leaks) {
      const hash = await credentialHash(l.token);
      if (seen.has(hash)) continue;
      if (seen.size === MAX_LEAKS) {
        more = true;
        return;
      }
      seen.set(hash, {
        account: l.accountId,
        hash,
        object: path ?? "message",
        ...(path === null ? {} : { path }),
      });
    }
  };
  await look(new TextEncoder().encode(message), null);
  for (const f of files) if (f.content !== null) await look(f.content, f.path);
  return seen.size === 0 ? null : { tokens: [...seen.values()], more };
}

/**
 * The tokens a refused write held, put on githost-credential-leaked for each holder's Account to end: one
 * message per holder with its hashes (≤ MAX_LEAKS in all), in one sendBatch, and the owner's login read for
 * the words (1 D1 query). A holder hears the repository's name only when it's public or the holder wrote;
 * anyone else, that it was a repository on githost (rev-auth). A holder whose own agent wrote hears which
 * one. `what`: "a push", "a commit", "a merge"; `refused`: nothing of it was kept, or it went through.
 * Whether they were sent.
 */
async function send(
  access: Repo.ContextAccess,
  tokens: readonly TokensFound[],
  what: string,
  refused: boolean,
): Promise<boolean> {
  const { context } = access;
  const repo = context.entity;
  const subject = subjectOf(access);
  const writer = subject.accountId;
  try {
    const owner = (await context.ports.directory.logins([repo.ownerId])).get(
      repo.ownerId,
    );
    const full = owner === undefined ? null : `${owner}/${repo.name}`;
    const byHolder = new Map<number, string[]>();
    for (const t of tokens)
      byHolder.set(t.account, [...(byHolder.get(t.account) ?? []), t.hash]);
    const messages = [...byHolder].map(([accountId, hashes]) => {
      const named =
        full !== null && (repo.visibility === "public" || accountId === writer);
      // Their own agent, by its own name: `sam/scout` is "scout" to sam.
      const by =
        subject.kind === "agent" && subject.ownerId === accountId
          ? (subject.login?.split("/").at(-1) ?? null)
          : null;
      const did = by === null ? what : `${what} by ${by}`;
      const the = what.replace(/^an? /, "the ");
      const body: Inbound.CredentialLeakedMessage = {
        kind: "credential-leaked",
        accountId,
        hashes,
        where: named
          ? `in ${did} to ${full}`
          : `in ${did} to a repository on githost`,
        note: refused
          ? `githost refused ${the}, so it wasn't published there${by === null ? "" : `, but ${by} had it`}.`
          : `${the.replace(/^t/, "T")} went through, so it's in that repository.`,
      };
      return { body };
    });
    await context.env.CredentialLeakedQueue.sendBatch(messages);
    return true;
  } catch (error) {
    console.error(
      `r${String(repo.repoId)}: githost tokens in ${what} not sent to be ended`,
      error,
    );
    return false;
  }
}

/** Where each token is: its commit and file, its file alone (not yet a commit), or its object; never whose. */
function places(tokens: readonly TokensFound[]): string[] {
  const at = (t: TokensFound): string =>
    t.commit === undefined
      ? t.path === undefined
        ? t.object === "message"
          ? "in its message"
          : `object ${t.object.slice(0, 12)}`
        : `in ${t.path}`
      : t.path === undefined
        ? `commit ${t.commit.slice(0, 12)}: in its message`
        : `commit ${t.commit.slice(0, 12)}: in ${t.path}`;
  return [...new Set(tokens.map(at))];
}

/**
 * What becomes of a token found, by its kind's letters: the write is told no more than its form, and this
 * object holds only its hash. The kinds auth's revokeLeaked ends, and the one a person ends themselves: a
 * computer's key goes on working until that computer leaves.
 */
const WHAT_ENDS: readonly string[] = [
  "If it's a live ghp_, gho_, ghu_, ghr_ or gha_ token, it's being revoked.",
  "If it's a computer's key (ghn_), it still works: end it by running `githostd leave` on that computer.",
];

/**
 * The refusal a write throws once its tokens are sent (or couldn't be): 422 credential-found, saying where
 * each is and never whose it is or whether it's live (rev-auth: refused by form alone, so a write is no
 * oracle for a live token).
 */
function refusedFor(found: Found, sent: boolean, what: string): HttpError {
  return new HttpError({
    status: 422,
    type: "credential-found",
    message:
      `Secret scanning refused ${what}: it holds ${found.tokens.length === 1 && !found.more ? "a githost credential" : "githost credentials"}, and none of it was kept (` +
      places(found.tokens).join("; ") +
      (found.more ? "; and more beyond these" : "") +
      "). " +
      (sent
        ? `${WHAT_ENDS.join(" ")} Remove it, then try again.`
        : "It couldn't be sent to be revoked just now: try again so it is, then remove it."),
  });
}

/** send, then refusedFor. */
async function refusal(
  access: Repo.ContextAccess,
  found: Found,
  what: string,
): Promise<HttpError> {
  return refusedFor(found, await send(access, found.tokens, what, true), what);
}

export { foundIn, inFiles, places, refusal, refusedFor, send, WHAT_ENDS };
export type { Found };

// Tokens as Settings → Tokens reads and writes them, the viewer's own (a full-access one too) or,
// with `?for=owner/name`, an agent's they own: auth's credential client at that Account, on the viewer's
// seal (auth decides who may: the account itself, its person owner, an administrator). A token
// reaches repositories by id; the directory names them for the list, and resolves the names the
// form takes. The rows are lib/tokens.ts's Token, so the page renders as it did on the gateway.
//
// Bounds, in subrequests: tokensOf 2 (the list, then the directory's names for its repositories)
// plus 1 for an agent's (its id by login); createToken 1, plus 1 for named repositories (repo's
// readable read, up to MAX_READABLE of them, as the viewer may see them), and 1 for an agent's;
// createFullToken 1;
// revokeToken 1, plus 1 for an agent's.

import * as CredentialClient from "@githost/auth/credential-client";
import type * as Credential from "@githost/auth/credential";
import {
  MAX_LOOKUP,
  agentsByLogins,
  batch,
  reposByIdsQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { MAX_READABLE } from "@githost/repo/reads";
import * as ReadsClient from "@githost/repo/reads";
import type { Services } from "../services/request";
import type { Access, Token, TokenPermission } from "../tokens";

/** Whose tokens: an account's id, the viewer's or an agent's. */
export interface TokenOwner {
  readonly accountId: number;
}

/** A new token as the form gives it: repositories by `owner/name`, its life in days. */
export interface TokenForm {
  readonly name: string;
  readonly permissions: Partial<Record<TokenPermission, Access>>;
  readonly repositories: "all" | readonly string[];
  readonly days: number;
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/**
 * Whose tokens the page shows: the viewer's, or the agent `agent` names (`owner/name`). 401 for a
 * stranger; 404 for an agent that isn't there (auth refuses one that isn't the viewer's).
 */
export async function tokenOwner(
  s: Services,
  agent: string | null,
): Promise<TokenOwner> {
  if (s.viewerId === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  if (agent === null) return { accountId: s.viewerId };
  s.budget.spend("directory agent by login");
  const found = (await agentsByLogins(await s.directory(), [agent])).get(
    agent.toLowerCase(),
  );
  if (found === undefined) throw notFound();
  return { accountId: found.id };
}

/** Most repository ids one read names: ten of the directory's queries in one batch. */
const TOKEN_REPOS_NAMED = 10 * MAX_LOOKUP;

/**
 * The owner's tokens, live ones first, then ended ones newest first (auth keeps those 90 days).
 * `cut`: there were more than auth lists on one page, and ended ones were left out.
 */
export async function tokensOf(
  s: Services,
  owner: TokenOwner,
): Promise<{ tokens: Token[]; cut: boolean }> {
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth tokens");
    return CredentialClient.listTokens(await accountAccess(s, on), owner);
  });
  const all = [
    ...new Set(
      list.tokens.flatMap((t) =>
        t.repositories === "all" ? [] : t.repositories,
      ),
    ),
  ];
  const ids = all.slice(0, TOKEN_REPOS_NAMED);
  const asked = new Set(ids);
  // The directory names a hundred repositories a query; up to TOKEN_REPOS_NAMED go in one batch.
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += MAX_LOOKUP)
    chunks.push(ids.slice(i, i + MAX_LOOKUP));
  const repos = new Map<number, string>();
  if (chunks.length > 0) {
    s.budget.spend("directory repos by id");
    const rows = await batch(await s.directory(), chunks.map(reposByIdsQuery));
    for (const r of rows.flat()) repos.set(r.id, `${r.owner}/${r.name}`);
  }
  // A repository the directory was asked for and doesn't name is deleted (only its owner's deleted
  // list shows those): null. One past what one read names is only counted: undefined.
  const named = (id: number): string | null | undefined =>
    asked.has(id) ? (repos.get(id) ?? null) : undefined;
  return {
    tokens: list.tokens.map((t) => row(t, named)),
    cut: list.more,
  };
}

function row(
  t: Credential.View,
  named: (id: number) => string | null | undefined,
): Token {
  const ids = t.repositories === "all" ? [] : t.repositories;
  return {
    id: t.tokenId,
    name: t.name,
    fullAccess: t.full,
    permissions: t.permissions,
    repositories:
      t.repositories === "all"
        ? "all"
        : ids.flatMap((id) => {
            const n = named(id);
            return n === null || n === undefined ? [] : [n];
          }),
    deleted: ids.filter((id) => named(id) === null).length,
    unread: ids.filter((id) => named(id) === undefined).length,
    refs: t.refs === null ? null : [...t.refs],
    expiresAt: t.expiresAt,
    lastUsedAt: t.lastUsedAt,
    revokedAt: t.revokedAt,
    createdAt: t.createdAt,
  };
}

/**
 * Makes a token: its name and secret, shown once, or the form's error (a repository that isn't
 * there, more than one read can name). auth's own refusals throw, for the page to show.
 */
export async function createToken(
  s: Services,
  owner: TokenOwner,
  form: TokenForm,
): Promise<{ name: string; secret: string } | { formError: string }> {
  let repositories: "all" | number[] = "all";
  if (form.repositories !== "all") {
    // Each repository once, as first written: the message names it as it was typed.
    const byKey = new Map<string, string>();
    for (const n of form.repositories)
      if (!byKey.has(n.toLowerCase())) byKey.set(n.toLowerCase(), n);
    const names = [...byKey.values()];
    if (names.length > MAX_READABLE)
      return {
        formError: `List at most ${String(MAX_READABLE)} repositories, or choose all of them.`,
      };
    const parts = names.map((n) => n.split("/"));
    const bad = parts.find((p) => p.length !== 2 || p[0] === "" || p[1] === "");
    if (bad !== undefined)
      return {
        formError: `${bad.join("/")} isn't a repository: write each as owner/name.`,
      };
    // Which of them the viewer reads, in one read: one they can't see reads exactly as one that
    // isn't there.
    const found = await s.withSeal(async (on) => {
      s.budget.spend("repo reads readable");
      const { reads } = await s.rest(on);
      return ReadsClient.readable(reads, {
        names: parts.map(([owner = "", name = ""]) => ({ owner, name })),
      });
    });
    const byAsked = new Map(
      found.found.map((f) => [f.asked.toLowerCase(), f.repo.repoId]),
    );
    const missing = names.filter((n) => !byAsked.has(n.toLowerCase()));
    if (missing.length > 0)
      return {
        formError: `No repository named ${missing.join(", ")}.`,
      };
    repositories = names.flatMap((n) => {
      const id = byAsked.get(n.toLowerCase());
      return id === undefined ? [] : [id];
    });
  }
  const made = await s.withSeal(async (on) => {
    s.budget.spend("auth create token");
    return CredentialClient.createToken(await accountAccess(s, on), owner, {
      name: form.name,
      full: false,
      permissions: form.permissions,
      repositories,
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "at", at: Date.now() + form.days * 86_400_000 },
    });
  });
  return { name: made.view.name, secret: made.token };
}

/**
 * Makes the viewer their own full-access token. It takes their session cookie's text, passed on
 * unread: auth makes one only for a session the person signed in to themselves, which a seal can't
 * show, and refuses any token and any session a token opened (403, its message for the page).
 */
export async function createFullToken(
  s: Services,
  session: string | null,
  form: Pick<TokenForm, "name" | "days">,
): Promise<{ name: string; secret: string }> {
  if (s.viewerId === null || session === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  s.budget.spend("auth create full token");
  const made = await CredentialClient.createFullToken(
    await accountAccess(s, session),
    { accountId: s.viewerId },
    {
      name: form.name,
      expires: { kind: "at", at: Date.now() + form.days * 86_400_000 },
    },
  );
  return { name: made.view.name, secret: made.token };
}

/** Revokes the owner's token `tokenId`. */
export async function revokeToken(
  s: Services,
  owner: TokenOwner,
  tokenId: string,
): Promise<void> {
  await s.withSeal(async (on) => {
    s.budget.spend("auth revoke token");
    return CredentialClient.revokeToken(
      await accountAccess(s, on),
      owner,
      tokenId,
    );
  });
}

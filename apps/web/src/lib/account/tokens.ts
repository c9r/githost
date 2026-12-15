// Fine-grained tokens as Settings → Tokens reads and writes them, the viewer's own or, with
// `?for=owner/name`, an agent's they own: auth's credential client at that Account, on the viewer's
// seal (auth decides who may: the account itself, its person owner, an administrator). A token
// reaches repositories by id; the directory names them for the list, and resolves the names the
// form takes. The rows are lib/tokens.ts's Token, so the page renders as it did on the gateway.
//
// Bounds, in subrequests: tokensOf 2 (the list, then the directory's names for its repositories)
// plus 1 for an agent's (its id by login); createToken 1, plus 1 for named repositories (one
// batched read) and 1 for an agent's; revokeToken 1, plus 1 for an agent's.

import * as CredentialClient from "@githost/auth/credential-client";
import type * as Credential from "@githost/auth/credential";
import {
  MAX_LOOKUP,
  agentsByLogins,
  batch,
  repoByNameQuery,
  reposByIds,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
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
  const ids = list.tokens.flatMap((t) =>
    t.repositories === "all" ? [] : t.repositories,
  );
  s.budget.spend("directory repos by id");
  const repos = await reposByIds(
    await s.directory(),
    [...new Set(ids)].slice(0, MAX_LOOKUP),
  );
  const named = (id: number): string => {
    const r = repos.get(id);
    return r === undefined ? `#${String(id)}` : `${r.owner}/${r.name}`;
  };
  return {
    tokens: list.tokens.map((t) => row(t, named)),
    cut: list.more,
  };
}

function row(t: Credential.View, named: (id: number) => string): Token {
  return {
    id: t.tokenId,
    name: t.name,
    fullAccess: t.full,
    permissions: t.permissions,
    repositories: t.repositories === "all" ? "all" : t.repositories.map(named),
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
    const names = [...new Set(form.repositories.map((n) => n.toLowerCase()))];
    if (names.length > MAX_LOOKUP)
      return {
        formError: `List at most ${String(MAX_LOOKUP)} repositories, or choose all of them.`,
      };
    const parts = names.map((n) => n.split("/"));
    const bad = parts.find((p) => p.length !== 2 || p[0] === "" || p[1] === "");
    if (bad !== undefined)
      return {
        formError: `${bad.join("/")} isn't a repository: write each as owner/name.`,
      };
    s.budget.spend("directory repos by name");
    const rows = await batch(
      await s.directory(),
      parts.map(([o = "", n = ""]) => repoByNameQuery(o, n)),
    );
    const missing = names.filter((_, i) => rows[i]?.[0] === undefined);
    if (missing.length > 0)
      return {
        formError: `No repository named ${missing.join(", ")}.`,
      };
    repositories = rows.flatMap((r) => (r[0] === undefined ? [] : [r[0].id]));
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
      expiresAt: Date.now() + form.days * 86_400_000,
    });
  });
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

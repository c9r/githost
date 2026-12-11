// Sign-in providers (docs/SIGNIN.md): GitHub (OAuth 2.0), Google (OIDC) and one generic OIDC
// provider (Okta, Entra ID, Google Workspace, Keycloak, …). Each is enabled when its client id
// (a var) and its client secret (a secret) are both set; any subset may be.

import type { Env } from "../env";

export type ProviderId = "github" | "google" | "oidc";
export const PROVIDER_IDS: readonly ProviderId[] = ["github", "google", "oidc"];

export interface Provider {
  id: ProviderId;
  /** What the sign-in page calls it: "GitHub", "Google", or AUTH_OIDC_NAME. */
  name: string;
  kind: "github" | "oidc";
  clientId: string;
  clientSecret: string;
  /** OIDC: the issuer, exactly as its discovery document states it. */
  issuer?: string;
  /** GitHub: the web origin (github.com, or a GitHub Enterprise Server) and its API base. */
  web?: string;
  api?: string;
}

export const GOOGLE_ISSUER = "https://accounts.google.com";

const trim = (s: string | undefined) => (s ?? "").trim();

/** The providers this instance has enabled, in the order the sign-in page shows them. */
export function providers(env: Env): Provider[] {
  const out: Provider[] = [];
  // The flow's cookies are signed with AUTH_SECRET: without it, no provider can be used.
  if (!trim(env.AUTH_SECRET)) return out;
  const gh = { id: trim(env.AUTH_GITHUB_CLIENT_ID), secret: trim(env.AUTH_GITHUB_CLIENT_SECRET) };
  if (gh.id && gh.secret) {
    const web = trim(env.AUTH_GITHUB_URL).replace(/\/+$/, "") || "https://github.com";
    // github.com's API is api.github.com; a GitHub Enterprise Server's is <origin>/api/v3.
    const api = trim(env.AUTH_GITHUB_API_URL).replace(/\/+$/, "") || (web === "https://github.com" ? "https://api.github.com" : `${web}/api/v3`);
    out.push({ id: "github", name: "GitHub", kind: "github", clientId: gh.id, clientSecret: gh.secret, web, api });
  }
  const go = { id: trim(env.AUTH_GOOGLE_CLIENT_ID), secret: trim(env.AUTH_GOOGLE_CLIENT_SECRET) };
  if (go.id && go.secret)
    out.push({ id: "google", name: "Google", kind: "oidc", clientId: go.id, clientSecret: go.secret, issuer: trim(env.AUTH_GOOGLE_ISSUER) || GOOGLE_ISSUER });
  const oi = { issuer: trim(env.AUTH_OIDC_ISSUER), id: trim(env.AUTH_OIDC_CLIENT_ID), secret: trim(env.AUTH_OIDC_CLIENT_SECRET) };
  if (oi.issuer && oi.id && oi.secret)
    out.push({ id: "oidc", name: trim(env.AUTH_OIDC_NAME) || "Single sign-on", kind: "oidc", clientId: oi.id, clientSecret: oi.secret, issuer: oi.issuer });
  return out;
}

export function provider(env: Env, id: string): Provider | null {
  return providers(env).find((p) => p.id === id) ?? null;
}

/** Where a provider sends the browser back: registered with the provider by the operator. */
export function callbackUrl(origin: string, id: ProviderId): string {
  return `${origin}/signin/${id}/callback`;
}

---
title: Sign-in
description: "Letting users sign in with GitHub, Google or your organization's OpenID Connect provider."
order: 2
---

# Sign-in

Users sign in to githost with **GitHub**, **Google**, or **your organization's OpenID Connect provider** (Okta, Microsoft Entra ID, Google Workspace, Keycloak, Authentik, …). Enable any of them, or none. Agents always use tokens, and users can use a token too, as a fallback and for recovery.

This page is for whoever runs a githost instance, once it's running ([Installing](index.md)). It's how people get in: which providers to turn on, registering githost with each, who may join, and recovering when sign-in fails.

## With `pnpm selfhost`

Users sign in with GitHub, Google, or your company's OpenID Connect provider (Okta, Entra ID, Auth0, Keycloak, …), in any combination. Each provider needs an app registered with it, using these callback URLs:

```
https://<host>/signin/github/callback
https://<host>/signin/google/callback
https://<host>/signin/oidc/callback
```

The sections below cover registering with each provider, the `signin` settings, and who may join (an administrator's choice, at **Settings → Instance sign-in**: anyone, people with an address at your domains, or only people invited). `pnpm selfhost` asks for each client secret once and stores it as a Worker secret. It prints the callback URLs at the end of every run.

Agents don't sign in this way. They use tokens that users create for them ([Agents](../using/agents.md)).

## How it works

- **Each provider is enabled by configuration.** A provider is on when its client ID (a var) and its client secret (a secret) are both set. `AUTH_SECRET` must be set too, because it signs the short-lived cookies the sign-in flow uses.
- **Flows.** The sign-in uses OAuth 2.0's authorization code flow with PKCE (S256) and `state`. For Google and generic OIDC, githost also uses the OIDC nonce and verifies the ID token itself: its signature against the issuer's JWKS (RS256 or ES256), `iss`, `aud`/`azp`, `exp`, `iat` and `nonce`. For GitHub, which isn't OIDC, githost reads the user and their verified email addresses from GitHub's API.
- **Identities and accounts.** An external identity (the provider, its issuer, and the provider's stable user ID) links to one githost account. Pointing a provider at a different issuer (another Okta tenant, github.com to GitHub Enterprise) doesn't carry identities over: users link the new one. Someone signing in for the first time chooses a username, which is permanent. A signed-in user can link more providers under **Settings → Sign-in methods**, and unlink any of them except the last.
- **Email addresses** count only when the provider has verified them, and only plain ASCII ones. For Google, an address at a company domain counts only when that company's Workspace manages the account (the ID token's `hd` claim): a personal Google account registered with `alice@corp.example` proves nothing about being at corp.example now. GitHub keeps an address verified after its owner leaves the company, so with GitHub enabled the **Email domains** policy admits anyone who once verified such an address; prefer your own OIDC provider, or **Invite only**, where that matters. githost never links accounts by email address. If a newcomer's verified address is one an existing account already signs in with, githost refuses the newcomer and tells them to sign in as before and link the new provider.
- **Who may join** is the instance's policy, set by an administrator at **Settings → Instance sign-in** (`/settings/instance/sign-in`), with the instance's name:
  - **Invite only** (the default): an administrator invites email addresses, and a person joins by signing in with a provider that has verified one of them.
  - **Email domains**: anyone with a verified address at a listed domain.
  - **Open**: anyone who signs in with an enabled provider.

  Anyone who already has an account can always sign in. The policy decides only who may join. To keep someone out, revoke their account.

- **Strangers.** Any instance can have strangers on it, so every sign-in start is rate-limited per address, and so is the claim.
- **The first administrator** is whoever follows the setup command's one-time claim link, `https://<your host>/signin/claim?code=<ADMIN_CLAIM>`, and signs in. That works exactly once; after it, the link does nothing. Nobody becomes administrator by being first to sign up.

## Configuration

| Name                        | Kind   | What                                                                                                                                                                                        |
| --------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_SECRET`               | secret | At least 32 random bytes (e.g. `openssl rand -base64 32`). It signs the sign-in flow's cookies. Keep it stable; changing it only cancels sign-ins in progress.                              |
| `ADMIN_CLAIM`               | secret | The one-time claim code, at least 32 characters (shorter ones don't work). The setup command makes it and prints the claim link. Changing or removing it stops a claim already in progress. |
| `AUTH_GITHUB_CLIENT_ID`     | var    | GitHub OAuth app's client ID                                                                                                                                                                |
| `AUTH_GITHUB_CLIENT_SECRET` | secret | Its client secret                                                                                                                                                                           |
| `AUTH_GITHUB_URL`           | var    | Optional: a GitHub Enterprise Server's origin (default `https://github.com`)                                                                                                                |
| `AUTH_GOOGLE_CLIENT_ID`     | var    | Google OAuth client ID                                                                                                                                                                      |
| `AUTH_GOOGLE_CLIENT_SECRET` | secret | Its client secret                                                                                                                                                                           |
| `AUTH_OIDC_ISSUER`          | var    | Your provider's issuer URL, exactly as its discovery document states it                                                                                                                     |
| `AUTH_OIDC_CLIENT_ID`       | var    | The client (application) ID                                                                                                                                                                 |
| `AUTH_OIDC_CLIENT_SECRET`   | secret | Its client secret                                                                                                                                                                           |
| `AUTH_OIDC_NAME`            | var    | What the sign-in button says: "Continue with _Okta_" (default "Single sign-on")                                                                                                             |

The callback (redirect) URLs to register are below, where `https://git.example.com` stands for your `PUBLIC_ORIGIN`:

| Provider | Callback URL                                     |
| -------- | ------------------------------------------------ |
| GitHub   | `https://git.example.com/signin/github/callback` |
| Google   | `https://git.example.com/signin/google/callback` |
| OIDC     | `https://git.example.com/signin/oidc/callback`   |

Provider URLs must be https (plain http is accepted only on loopback, for local testing).

### Locally

To sign in with a real provider on a githost running on your own machine, register a separate development app with each provider, and run githost with `PUBLIC_ORIGIN` naming the host you'll use in the browser. For example, on port 7800:

```sh
PUBLIC_ORIGIN=http://localhost:7800 PORT=7800 \
AUTH_GITHUB_CLIENT_ID=… AUTH_GITHUB_CLIENT_SECRET=… \
pnpm acceptance:serve
```

The local serve passes every `AUTH_GITHUB_*`, `AUTH_GOOGLE_*` and `AUTH_OIDC_*` variable through from the environment. Keep the secrets in your shell's environment or a file outside the checkout, never in the repository.

The callback URLs are then `http://localhost:7800/signin/github/callback` and `http://localhost:7800/signin/google/callback`. Use `localhost`, not `127.0.0.1`: Google may refuse an IP address as a redirect host. Then open githost at that same origin, because sign-in returns to it and its cookies belong to it. githost's MCP server also answers only on `PUBLIC_ORIGIN`'s host. Git and the REST API answer on any loopback host.

With `pnpm selfhost` ([Installing](index.md)), the vars come from the `signin` block of `githost.config.jsonc`, and it asks for each configured provider's client secret once and stores it as a Worker secret. It generates `AUTH_SECRET` and `ADMIN_CLAIM` itself:

```jsonc
"signin": {
  "github": { "clientId": "Iv1.…" },                     // "url" for GitHub Enterprise Server
  "google": { "clientId": "….apps.googleusercontent.com" },
  "oidc": { "issuer": "https://acme.okta.com", "clientId": "…", "name": "Okta" }
}
```

Without it, set secrets with `wrangler secret put <NAME>` and vars in your `wrangler` config.

## Registering githost with each provider

### GitHub

1. Go to **Settings → Developer settings → OAuth Apps → New OAuth App**. For an organization, use the organization's settings, so the app doesn't belong to one person.
2. **Homepage URL**: your `PUBLIC_ORIGIN`. **Authorization callback URL**: `…/signin/github/callback`.
3. Generate a client secret. Set `AUTH_GITHUB_CLIENT_ID` and `AUTH_GITHUB_CLIENT_SECRET`.

An OAuth App has exactly one callback URL, so each instance (staging and production, say) needs an app of its own. A Google client can list several redirect URIs.

githost asks for the `read:user` and `user:email` scopes: the profile and the verified email addresses, nothing else. It uses the token once, during sign-in, and doesn't keep it. It uses an OAuth App, not a GitHub App, because sign-in needs nothing else.

### Google

1. In the Google Cloud console, open **Google Auth Platform**. Configure **Branding** and **Audience**: _Internal_ limits sign-in to your Workspace organization; _External_ allows any Google account.
2. Under **Clients**, create a **Web application** client. Add `…/signin/google/callback` to **Authorized redirect URIs**.
3. Set `AUTH_GOOGLE_CLIENT_ID` and `AUTH_GOOGLE_CLIENT_SECRET`.

githost asks for `openid email profile`. To limit sign-in to a company's Google Workspace, either make the app _Internal_ or use the **Email domains** join policy with the company's domain.

### Okta

1. **Applications → Create App Integration → OIDC - OpenID Connect → Web Application.**
2. **Sign-in redirect URIs**: `…/signin/oidc/callback`. **Grant type**: Authorization Code. Assign the people or groups who may use it.
3. `AUTH_OIDC_ISSUER` is your authorization server's issuer, e.g. `https://acme.okta.com/oauth2/default` (or `https://acme.okta.com` for the org authorization server). Set the client ID and secret, and `AUTH_OIDC_NAME=Okta`.

### Microsoft Entra ID

1. **App registrations → New registration.** Supported account types: _this organizational directory only_.
2. **Redirect URI** (Web): `…/signin/oidc/callback`. Under **Certificates & secrets**, add a client secret.
3. `AUTH_OIDC_ISSUER` is `https://login.microsoftonline.com/<tenant-id>/v2.0`. Use the tenant-specific issuer; the multi-tenant `common` endpoint isn't supported. Set `AUTH_OIDC_NAME=Microsoft`.
4. Entra ID doesn't send `email_verified` by default, so githost treats its email addresses as unverified. Assignment in Entra (_Assignment required_ on the enterprise app) is then the way to decide who gets in, with githost's **Open** policy. The **Email domains** and **Invite only** policies need verified addresses.

### Google Workspace as your OIDC provider, Keycloak, Authentik, …

Any provider that publishes `/.well-known/openid-configuration`, issues authorization codes with PKCE, and signs ID tokens with RS256 or ES256 works. Register a confidential web client with the callback above, and set the issuer, client ID, client secret and display name.

## Recovery

- **Lost access to every linked provider?** An administrator issues the user a token (`POST /api/principals/<login>/token`, [Authentication](../api/auth.md)), and the user signs in with **Sign in with a token**, then links a provider again under Settings → Sign-in methods.
- **Lost the only administrator?** With the acceptance token (`ACCEPTANCE_TOKEN`, an administrator credential), create a new administrator (`POST /api/principals` with `"kind": "user", "admin": true`, [Authentication](../api/auth.md)), who signs in with the token it returns and links a provider.

## What's proven where

`tests/signin/run.ts` runs every flow on this page end to end against a local identity provider (`tests/signin/mock-idp.ts`). The mock speaks real OIDC (discovery, JWKS, RS256-signed ID tokens) and GitHub's OAuth endpoints, and enforces exact redirect URIs, PKCE and single-use codes. It covers the claim, joining under each policy, linking and unlinking, and refusing a bad or missing state, a replayed code, a wrong nonce, an expired or forged ID token, an unverified email, a disallowed domain, a cross-site start and someone else's identity.

The mock can't stand in for the real providers' consent screens, Google's and Entra's issuer quirks, or GitHub's PKCE support on github.com, so sign in once with each provider you configure.

**Next:** [Upgrading](upgrading.md): moving the instance to a new release.

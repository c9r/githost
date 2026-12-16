---
title: Sign-in
description: "Letting users sign in with GitHub, Google or your organization's OpenID Connect provider."
order: 2
---

# Sign-in

> [Installing your own githost isn't ready yet](index.md). How sign-in works is below. The parts about setting it up
> with `pnpm selfhost` describe the command before it was rebuilt, so don't rely on them.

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
- **A username held by an unfinished join.** Choosing a username claims it first. If joining stops after that (a crash, a lost connection), the next time the same person signs in with the same provider account and joins, they get that username back. If they don't come back within a day, githost frees the username for anyone. A sweep runs every minute and frees up to 100 such usernames each time (6,000 an hour), so a username is normally free within a minute of the day being up.
- **Email addresses** count only when the provider has verified them, and only plain ASCII ones. For Google, an address at a company domain counts only when that company's Workspace manages the account (the ID token's `hd` claim): a personal Google account registered with `alice@corp.example` proves nothing about being at corp.example now. GitHub keeps an address verified after its owner leaves the company, so with GitHub enabled the **Email domains** policy admits anyone who once verified such an address; prefer your own OIDC provider, or **Invite only**, where that matters. githost never links accounts by email address. If a newcomer's verified address is one an existing account already signs in with, githost refuses the newcomer and tells them to sign in as before and link the new provider.
- **Who may join** is the instance's policy, set by an administrator at **Settings → Instance sign-in** (`/settings/instance/sign-in`), with the instance's name:
  - **Invite only** (the default): an administrator invites email addresses, and a person joins by signing in with a provider that has verified one of them.
  - **Email domains**: anyone with a verified address at a listed domain.
  - **Open**: anyone who signs in with an enabled provider.

  An instance meant for the public (githost.ai is one) can start open instead: set the var `SIGNIN_JOIN` to `"open"` in `githost.config.jsonc` ([Optional settings](deploy.md#optional-settings)). It takes effect only once the claim link has made the first administrator, so open sign-up never races the claim. It also asks for a verified email address. Whatever an administrator later sets at **Settings → Instance sign-in** wins over it.

  Anyone who already has an account can always sign in. The policy decides only who may join. To keep someone out, revoke their account. Someone with an account but no linked provider (an account an administrator made, or one that signed in only with a token) is a stranger to the provider. The refusal page tells them how to get in: a sign-in link from an administrator ([Recovery](#recovery)), or their token, then connect the provider.

- **Strangers.** Any instance can have strangers on it, so every sign-in start is rate-limited per address, and so is the claim.
- **The first administrator** is whoever follows the setup command's one-time claim link, `https://<your host>/join/claim?code=<ADMIN_CLAIM>`, and signs in. That works exactly once; after it, the link does nothing. Nobody becomes administrator by being first to sign up.

## Configuration

| Name                        | Kind   | What                                                                                                                                                                                        |
| --------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_SECRET`               | secret | At least 32 random bytes (e.g. `openssl rand -base64 32`). It signs the sign-in flow's cookies. Keep it stable; changing it only cancels sign-ins in progress.                              |
| `ADMIN_CLAIM`               | secret | The one-time claim code, at least 32 characters (shorter ones don't work). The setup command makes it and prints the claim link. Changing or removing it stops a claim already in progress. |
| `AUTH_GITHUB_CLIENT_ID`     | secret | GitHub OAuth app's client ID                                                                                                                                                                |
| `AUTH_GITHUB_CLIENT_SECRET` | secret | Its client secret                                                                                                                                                                           |
| `AUTH_GITHUB_URL`           | var    | Optional: a GitHub Enterprise Server's origin (default `https://github.com`)                                                                                                                |
| `AUTH_GOOGLE_CLIENT_ID`     | secret | Google OAuth client ID                                                                                                                                                                      |
| `AUTH_GOOGLE_CLIENT_SECRET` | secret | Its client secret                                                                                                                                                                           |
| `AUTH_OIDC_ISSUER`          | var    | Your provider's issuer URL, exactly as its discovery document states it                                                                                                                     |
| `AUTH_OIDC_CLIENT_ID`       | secret | The client (application) ID                                                                                                                                                                 |
| `AUTH_OIDC_CLIENT_SECRET`   | secret | Its client secret                                                                                                                                                                           |
| `AUTH_OIDC_NAME`            | var    | What the sign-in button says: "Continue with _Okta_" (default "Single sign-on")                                                                                                             |

The callback (redirect) URLs to register are below, where `https://git.example.com` stands for your `PUBLIC_ORIGIN`:

| Provider | Callback URL                                     |
| -------- | ------------------------------------------------ |
| GitHub   | `https://git.example.com/signin/github/callback` |
| Google   | `https://git.example.com/signin/google/callback` |
| OIDC     | `https://git.example.com/signin/oidc/callback`   |

A provider's client ID and secret are both secrets: nothing about an OAuth client is committed, or kept in `githost.config.jsonc`.

Provider URLs must be https (plain http is accepted only on loopback, for local testing).

### Locally

To sign in with a real provider on a githost running on your own machine, register a separate development app with each provider, and run githost with `PUBLIC_ORIGIN` naming the host you'll use in the browser. For example, on port 7800:

```sh
PUBLIC_ORIGIN=http://localhost:7800 PORT=7800 \
AUTH_GITHUB_CLIENT_ID=… AUTH_GITHUB_CLIENT_SECRET=… \
pnpm serve:system
```

The local serve passes every `AUTH_GITHUB_*`, `AUTH_GOOGLE_*` and `AUTH_OIDC_*` variable through from the environment. Keep the development app's credentials in the secrets folder's `githost-auth.dev.env` (below), and pass them from there, never from a file in the checkout.

The callback URLs are then `http://localhost:7800/signin/github/callback` and `http://localhost:7800/signin/google/callback`. Use `localhost`, not `127.0.0.1`: Google may refuse an IP address as a redirect host. Then open githost at that same origin, because sign-in returns to it and its cookies belong to it. githost's MCP server also answers only on `PUBLIC_ORIGIN`'s host. Git and the REST API answer on any loopback host.

### With `pnpm selfhost`

[`pnpm selfhost`](index.md) reads each provider's credentials from the secrets folder, `~/.config/githost/secrets/` (mode 700, its files 600; `--secrets-dir` names another), in `githost-auth.prod.env`, one `NAME=value` per line:

```sh
GITHUB_CLIENT_ID=Iv1.…
GITHUB_CLIENT_SECRET=…
GOOGLE_CLIENT_ID=….apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=…
OIDC_CLIENT_ID=…
OIDC_CLIENT_SECRET=…
```

A provider is on when both of its keys are there, and off when neither is. One without the other stops the run before anything is created, naming the missing key and the file. Every run sets them as the gateway's `AUTH_<PROVIDER>_CLIENT_ID` and `AUTH_<PROVIDER>_CLIENT_SECRET` secrets, so a value changed in the file reaches the instance on the next run. `githost-auth.dev.env` holds the development apps' credentials, for local runs. The folder's README lists each file, what it is, and what reads it. `pnpm selfhost` writes the README, and never prints a value from the folder.

The settings that aren't credentials stay in `githost.config.jsonc`:

```jsonc
"signin": {
  "github": { "url": "https://github.acme.com" },        // GitHub Enterprise Server only
  "oidc": { "issuer": "https://acme.okta.com", "name": "Okta" }
}
```

OIDC needs its `issuer` as well as its credentials. `pnpm selfhost` generates `AUTH_SECRET` and `ADMIN_CLAIM` itself, and keeps them in `githost-gateway.prod.env`.

**A second instance** (staging, say) keeps its own keys with `--env staging`, in `githost-gateway.staging.env`, and reads `githost-auth.staging.env`. Its OAuth apps are its own, never another environment's: a Google client and a GitHub app registered with its own callbacks. The gateway file records the hostname its environment belongs to, and a run that would use one environment's files for another's host stops, naming the file it expected.

Without `pnpm selfhost`, set each secret with `wrangler secret put <NAME>`, and the vars in your `wrangler` config.

## Registering githost with each provider

### GitHub

1. Go to **Settings → Developer settings → OAuth Apps → New OAuth App**. For an organization, use the organization's settings, so the app doesn't belong to one person.
2. **Homepage URL**: your `PUBLIC_ORIGIN`. **Authorization callback URL**: `…/signin/github/callback`.
3. Generate a client secret. Put the client ID and secret in `githost-auth.prod.env` as `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

Each instance (staging and production, say) has apps of its own, for GitHub and Google alike: credentials are never shared across environments.

githost asks for the `read:user` and `user:email` scopes: the profile and the verified email addresses, nothing else. It uses the token once, during sign-in, and doesn't keep it. It uses an OAuth App, not a GitHub App, because sign-in needs nothing else.

### Google

1. In the Google Cloud console, open **Google Auth Platform**. Configure **Branding** and **Audience**: _Internal_ limits sign-in to your Workspace organization; _External_ allows any Google account.
2. Under **Clients**, create a **Web application** client. Add `…/signin/google/callback` to **Authorized redirect URIs**.
3. Put the client ID and secret in `githost-auth.prod.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Keep the downloaded client JSON beside it, as `google-oauth-prod.json` (nothing reads it).

githost asks for `openid email profile`. To limit sign-in to a company's Google Workspace, either make the app _Internal_ or use the **Email domains** join policy with the company's domain.

### Okta

1. **Applications → Create App Integration → OIDC - OpenID Connect → Web Application.**
2. **Sign-in redirect URIs**: `…/signin/oidc/callback`. **Grant type**: Authorization Code. Assign the people or groups who may use it.
3. `AUTH_OIDC_ISSUER` is your authorization server's issuer, e.g. `https://acme.okta.com/oauth2/default` (or `https://acme.okta.com` for the org authorization server). Put the client ID and secret in `githost-auth.prod.env` as `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`, and set `signin.oidc` to `{ \"issuer\": …, \"name\": \"Okta\" }`.

### Microsoft Entra ID

1. **App registrations → New registration.** Supported account types: _this organizational directory only_.
2. **Redirect URI** (Web): `…/signin/oidc/callback`. Under **Certificates & secrets**, add a client secret.
3. `AUTH_OIDC_ISSUER` is `https://login.microsoftonline.com/<tenant-id>/v2.0`. Use the tenant-specific issuer; the multi-tenant `common` endpoint isn't supported. Set `AUTH_OIDC_NAME=Microsoft`.
4. Entra ID doesn't send `email_verified` by default, so githost treats its email addresses as unverified. Assignment in Entra (_Assignment required_ on the enterprise app) is then the way to decide who gets in, with githost's **Open** policy. The **Email domains** and **Invite only** policies need verified addresses.

### Google Workspace as your OIDC provider, Keycloak, Authentik, …

Any provider that publishes `/.well-known/openid-configuration`, issues authorization codes with PKCE, and signs ID tokens with RS256 or ES256 works. Register a confidential web client with the callback above, and set the issuer, client ID, client secret and display name.

## Recovery

- **Lost access to every linked provider, or have an account with none linked yet?** An administrator issues the user a one-time sign-in link (`POST /api/admin/signin/links` with `{"login"}`, [Authentication](../api/auth.md)) and sends it to them. Making one takes a session the administrator signed in to: a link signs its bearer in as someone, so a token, which can leak, can't make one. The user opens it and continues with any enabled provider. That identity is connected to their account and they're signed in, whatever the join policy. The link works once, for 24 hours unless the administrator chose otherwise. This is also how an administrator lets in an account they made themselves, and how `pnpm selfhost`'s or the dogfood's first owner gets in without pasting a token.
- **Lost the only administrator?** Whoever runs the instance opens the first administrator's claim again, from the Cloudflare account:
  1. Delete the `ADMIN_CLAIM` line from `githost-system.<env>.env` in the secrets folder and run `pnpm selfhost`. It makes a new code and prints its claim link. Do this first, because the next step would also reopen the old link.
  2. In the sign-in D1 database (`githost-signin`, or your instance's own prefix in place of `githost`), run `DELETE FROM settings WHERE key = 'claimed'`.
  3. Open the new claim link and sign in. That person becomes an administrator, whatever the join policy, and the link is used up. The earlier administrator's account stays one: revoke it if it shouldn't be.
- **Signed in already?** There is nothing to sign in to: `/signin` says who you are and offers **Settings → Sign-in methods**, the only place a provider is connected to an account. Connecting one takes a session you signed in to with a provider. Someone signed in with a token can't: a leaked token could connect a stranger's identity, which would keep working after the token is revoked. With no provider linked yet, sign out and use an administrator's sign-in link. A sign-in that comes back from a provider to a browser already signed in (started in another tab, say) changes nothing.
- **"That sign-in started at another address for this instance."** githost builds its callbacks from its public address (`PUBLIC_ORIGIN`), and the browser keeps the sign-in's cookie per address, so a sign-in started at `http://127.0.0.1:7800` can't finish at `http://localhost:7800`. githost notices and sends the browser to its own address to start again. Bookmark that address.
- **"That sign-in didn't finish."** The sign-in took over ten minutes, started in another browser, or the Back button returned to a provider that had already answered. Start again.

## What's proven where

`tests/signin/run.ts` runs every flow on this page end to end against a local identity provider (`tests/signin/mock-idp.ts`). The mock speaks real OIDC (discovery, JWKS, RS256-signed ID tokens) and GitHub's OAuth endpoints, and enforces exact redirect URIs, PKCE and single-use codes. It covers the claim, sign-in links (followed, linked, refused when used, replaced, revoked or expired), joining under each policy, linking and unlinking (only from Settings), no second sign-in while signed in, Back after a refusal in Chromium and WebKit, and refusing a bad or missing state, a replayed code, a wrong nonce, an expired or forged ID token, an unverified email, a disallowed domain, a cross-site start and someone else's identity.

The mock can't stand in for the real providers' consent screens, Google's and Entra's issuer quirks, or GitHub's PKCE support on github.com, so sign in once with each provider you configure.

**Next:** [Upgrading](upgrading.md): moving the instance to a new release.

// Which sign-in providers are on: a provider is on exactly when both its client ID and secret are
// set, and off otherwise, half a pair included (selfhost refuses to deploy half a pair, and at least
// one provider must be complete; resources.ts declares the pairs). An off provider's
// /signin/<provider>/* answers 404, and GET /service/signin/info doesn't list it.

import type * as Service from "../service/service.ts";

/** The secrets a provider's pair is read from, as resources.ts names them. */
const PROVIDER_SECRETS: Readonly<
  Record<Service.Provider, { readonly id: string; readonly secret: string }>
> = {
  github: { id: "GITHUB_CLIENT_ID", secret: "GITHUB_CLIENT_SECRET" },
  google: { id: "GOOGLE_CLIENT_ID", secret: "GOOGLE_CLIENT_SECRET" },
  oidc: { id: "OIDC_CLIENT_ID", secret: "OIDC_CLIENT_SECRET" },
};

/** The order providers are listed in. */
const PROVIDERS: readonly Service.Provider[] = ["github", "google", "oidc"];

/** A provider's client, read from the Worker's secrets. */
interface ProviderClient {
  readonly provider: Service.Provider;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** The secrets as the Worker sees them: any may be unset. */
type ProviderSecrets = Readonly<Record<string, string | undefined>>;

const isSet = (value: string | undefined): value is string =>
  value !== undefined && value.trim() !== "";

/** The provider's client when its pair is complete; undefined when the provider is off. */
function providerClient(
  secrets: ProviderSecrets,
  provider: Service.Provider,
): ProviderClient | undefined {
  const names = PROVIDER_SECRETS[provider];
  const clientId = secrets[names.id];
  const clientSecret = secrets[names.secret];
  if (!isSet(clientId) || !isSet(clientSecret)) return undefined;
  return { provider, clientId, clientSecret };
}

/** The providers that are on, in listing order. */
function enabledProviders(secrets: ProviderSecrets): Service.Provider[] {
  return PROVIDERS.filter(
    (provider) => providerClient(secrets, provider) !== undefined,
  );
}

/** A path segment as a provider that is on, or undefined (the route answers 404). */
function providerOf(
  secrets: ProviderSecrets,
  segment: string,
): ProviderClient | undefined {
  const provider = PROVIDERS.find((p) => p === segment);
  return provider === undefined ? undefined : providerClient(secrets, provider);
}

/** Google's issuer, as its discovery document states it. */
const GOOGLE_ISSUER = "https://accounts.google.com";

/** What resolving a provider reads of the Worker's env: the pairs, and where each provider is. */
interface ProviderEnv {
  readonly GITHUB_CLIENT_ID?: string | undefined;
  readonly GITHUB_CLIENT_SECRET?: string | undefined;
  readonly GOOGLE_CLIENT_ID?: string | undefined;
  readonly GOOGLE_CLIENT_SECRET?: string | undefined;
  readonly OIDC_CLIENT_ID?: string | undefined;
  readonly OIDC_CLIENT_SECRET?: string | undefined;
  /** GitHub Enterprise Server's (or the local mock's) web and API origins; "" is github.com. */
  readonly AUTH_GITHUB_URL: string;
  readonly AUTH_GITHUB_API_URL: string;
  /** The generic OIDC provider's issuer and the name its button says; "" is unset. */
  readonly AUTH_OIDC_ISSUER: string;
  readonly AUTH_OIDC_NAME: string;
}

/** A provider that is on, with where it is. */
type Provider =
  | (ProviderClient & {
      readonly kind: "github";
      readonly name: string;
      /** The web origin (github.com, or a GitHub Enterprise Server): its subjects' issuer. */
      readonly web: string;
      readonly api: string;
    })
  | (ProviderClient & {
      readonly kind: "oidc";
      readonly name: string;
      /** The issuer, exactly as its discovery document states it. */
      readonly issuer: string;
    });

/** The provider pairs as the Worker holds them. */
function secretsOf(env: ProviderEnv): ProviderSecrets {
  return {
    GITHUB_CLIENT_ID: env.GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET: env.GITHUB_CLIENT_SECRET,
    GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET,
    OIDC_CLIENT_ID: env.OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET: env.OIDC_CLIENT_SECRET,
  };
}

/** https, or http only on loopback (the local mock IdP): never a provider over plain http. */
function trusted(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" ||
      (u.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
    );
  } catch {
    return false;
  }
}

const withoutSlash = (url: string): string => url.trim().replace(/\/+$/, "");

/** `value`, or `fallback` when it's "". */
const or = (value: string, fallback: string): string =>
  value !== "" ? value : fallback;

/**
 * The provider, when its pair is complete and it's somewhere trusted; undefined when it's off.
 * An OIDC provider without an issuer, or a provider configured over plain http, is off.
 */
function resolveProvider(
  env: ProviderEnv,
  id: Service.Provider,
): Provider | undefined {
  const pair = providerClient(secretsOf(env), id);
  if (pair === undefined) return undefined;
  if (id === "github") {
    const web = or(withoutSlash(env.AUTH_GITHUB_URL), "https://github.com");
    // github.com's API is api.github.com; a GitHub Enterprise Server's is <origin>/api/v3.
    const api = or(
      withoutSlash(env.AUTH_GITHUB_API_URL),
      web === "https://github.com" ? "https://api.github.com" : web + "/api/v3",
    );
    return trusted(web) && trusted(api)
      ? { ...pair, kind: "github", name: "GitHub", web, api }
      : undefined;
  }
  if (id === "google")
    return { ...pair, kind: "oidc", name: "Google", issuer: GOOGLE_ISSUER };
  const issuer = env.AUTH_OIDC_ISSUER.trim();
  return issuer !== "" && trusted(issuer)
    ? {
        ...pair,
        kind: "oidc",
        name: or(env.AUTH_OIDC_NAME.trim(), "Single sign-on"),
        issuer,
      }
    : undefined;
}

/** Every provider that is on, in listing order. */
function resolveProviders(env: ProviderEnv): Provider[] {
  return PROVIDERS.flatMap((id) => resolveProvider(env, id) ?? []);
}

/** A path segment as a provider that is on, or undefined (the route answers 404). */
function resolveSegment(
  env: ProviderEnv,
  segment: string,
): Provider | undefined {
  const id = PROVIDERS.find((p) => p === segment);
  return id === undefined ? undefined : resolveProvider(env, id);
}

/** Who vouches for a provider's subjects: the OIDC issuer, or GitHub's web origin. */
function issuerOf(provider: Provider): string {
  return provider.kind === "github" ? provider.web : provider.issuer;
}

/** Where a provider sends the browser back: registered with the provider by the operator. */
function callbackUrl(origin: string, id: Service.Provider): string {
  return origin + "/signin/" + id + "/callback";
}

export type {
  Provider,
  ProviderClient as Client,
  ProviderEnv as Env,
  ProviderSecrets as Secrets,
};
export {
  GOOGLE_ISSUER,
  PROVIDERS,
  PROVIDER_SECRETS,
  callbackUrl,
  enabledProviders as enabled,
  issuerOf,
  providerClient as client,
  providerOf,
  resolveProvider as resolve,
  resolveProviders as resolveAll,
  resolveSegment,
  secretsOf,
  trusted,
};

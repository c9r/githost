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

export type { ProviderClient as Client, ProviderSecrets as Secrets };
export {
  PROVIDERS,
  PROVIDER_SECRETS,
  enabledProviders as enabled,
  providerClient as client,
  providerOf,
};

// `GET /healthz/version` (routes.ts): which upload answers, web's own and, when asked, one Tenant's
// and one Repo's. A deploy's last check (scripts/selfhost/serving.ts) polls it until its busiest
// objects run the commit it uploaded: a Durable Object keeps answering on the earlier code for
// minutes after Cloudflare reports the new version serving. No credential: it tells only a commit
// prefix. At most two calls, one to each object, unsigned (the route accepts anyone).
import { codeVersionOf, type VersionMetadata } from "@githost/lib/code-version";
import type { DomainStub } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import * as RepoClient from "@githost/repo/repo-client";
import * as Tenant from "@githost/repo/tenant";

/** What the probe needs of web's bindings. */
export interface VersionEnv {
  readonly TenantDomain: { getByName(name: string): DomainStub };
  readonly RepoDomain: { getByName(name: string): DomainStub };
  /** Absent where nothing binds it (a test's env); web's tag is null then. */
  readonly VERSION?: VersionMetadata | undefined;
  /** The commit as a plain variable, for a version a secret's change left untagged (code-version.ts). */
  readonly GITHOST_COMMIT?: string | undefined;
}

/** The probe's answer: each tag, or null where there's none, or the object's code predates the route. */
export interface VersionProbe {
  readonly web: string | null;
  readonly tenant: string | null;
  readonly repo: string | null;
}

/** `?<name>=<id>`: absent, or one positive id; anything else is a 400. */
function idParam(url: URL, name: string): number | undefined {
  const all = url.searchParams.getAll(name);
  if (all.length === 0) return undefined;
  const raw = all[0] ?? "";
  const id = Number(raw);
  if (all.length > 1 || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: `${name} is one positive id, or left out`,
    });
  return id;
}

export async function probeVersion(
  url: URL,
  env: VersionEnv,
): Promise<VersionProbe> {
  const tenantId = idParam(url, "tenant");
  const repoId = idParam(url, "repo");
  const [tenant, repo] = await Promise.all([
    tenantId === undefined
      ? undefined
      : Tenant.version(
          { TenantDomain: env.TenantDomain, token: undefined },
          { tenantId },
        ),
    repoId === undefined
      ? undefined
      : RepoClient.version(
          { RepoDomain: env.RepoDomain, token: undefined },
          repoId,
        ),
  ]);
  return {
    web: codeVersionOf(env.VERSION, env.GITHOST_COMMIT).tag,
    tenant: tenant?.tag ?? null,
    repo: repo?.tag ?? null,
  };
}

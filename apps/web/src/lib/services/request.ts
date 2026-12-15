// What a page reaches auth and repo with, for one request (locals.services): the Worker's bindings,
// the viewer's seal (null for a stranger), the request's id, the page's subrequest budget, and web's
// service claims. Calls that more than one part of a page makes are memoized here, so the header
// and the page share one.

import * as ServiceClient from "@githost/auth/service-client";
import type * as Service from "@githost/auth/service";
import type { Env } from "../../cloudflare";
import type { Budget } from "../budget";
import { serviceClaim } from "./claims";
import { chargeAddress } from "./identity";
import { reads, type Reads } from "@githost/directory/read";
import * as RepoClient from "@githost/repo/repo-client";
import type * as Rest from "@githost/rest/deps";
import { codeClient } from "@githost/repo/code-client";
import type { CodeClient } from "@githost/repo/packs";
import { codeReads, type CodeReads } from "../code/reads";
import { commitPeople } from "../directory/people";
import { gap } from "../gaps";

/** The caller's address as the anonymous limit counts it, and this isolate's memory of those over. */
export interface Address {
  readonly key: string;
  readonly over: Map<string, number>;
}

export interface Services {
  /** The Worker's bindings, loaded on first use: prerendering in Node (/docs) has none. */
  env(): Promise<Env>;
  /** The viewer's principal seal from identify(); null for a stranger. */
  readonly seal: string | null;
  /** The request's id, carried in every claim (lib's `rid`). */
  readonly rid: string;
  readonly budget: Budget;
  /** web's service claim to `aud` for `purpose`, acting on the viewer's seal (or for a stranger). */
  claim(aud: "repo" | "auth", purpose: string): Promise<string>;
  /** What the sign-in pages and the header show: one call a request, shared. */
  signInInfo(): Promise<Service.SignInInfo>;
  /** Charge the caller's address one refusal on the AnonLimiter: whether it's still under. */
  chargeAddress(): Promise<boolean>;
  /** The directory's reads (names for ids, display only), from the browser's read-your-writes bookmark. */
  directory(): Promise<Reads>;
  /**
   * What @githost/rest's functions take, for this viewer: auth's and repo's objects with the
   * viewer's seal, repo's merged reads with web's "reads" claim, the directory and the origin.
   */
  rest(): Promise<Rest.Deps>;
  /** The code reads (lib/code/reads.ts) over repo's /code, with web's "code" claim. */
  code(): Promise<CodeReads>;
}

export function services(
  env: () => Promise<Env>,
  seal: string | null,
  /** The viewer's account id; null for a stranger. */
  viewerId: number | null,
  rid: string,
  budget: Budget,
  address: Address,
  bookmark: string | null,
): Services {
  let dir: Reads | undefined;
  let deps: Promise<Rest.Deps> | undefined;
  let info: Promise<Service.SignInInfo> | undefined;
  let code: Promise<CodeReads> | undefined;
  const claim = async (
    aud: "repo" | "auth",
    purpose: string,
  ): Promise<string> =>
    serviceClaim((await env()).SERVICE_KEYS, { aud, purpose, seal, rid });
  return {
    env,
    seal,
    rid,
    budget,
    claim,
    signInInfo() {
      info ??= (async () => {
        const e = await env();
        // The sign-in info is the same for everyone: a stranger's claim asks it.
        const token = await serviceClaim(e.SERVICE_KEYS, {
          aud: "auth",
          purpose: "sign-in",
          seal: null,
          rid,
        });
        budget.spend("auth sign-in info");
        return ServiceClient.getSignInInfo({
          AuthService: e.AuthService,
          token,
        });
      })();
      return info;
    },
    rest() {
      deps ??= (async () => {
        const e = await env();
        const token = seal ?? undefined;
        const repo = { RepoDomain: e.RepoDomain, token };
        return {
          origin: e.PUBLIC_ORIGIN,
          directory: await this.directory(),
          auth: { AccountDomain: e.AccountDomain, token },
          tenant: { TenantDomain: e.TenantDomain, token },
          reads: {
            RepoService: e.RepoService,
            token: await claim("repo", "reads"),
          },
          repo: { get: (ref) => RepoClient.get(repo, ref.repoId) },
          inbox: { InboxDomain: e.InboxDomain, token },
          viewer: viewerId === null ? undefined : { accountId: viewerId },
        };
      })();
      return deps;
    },
    code() {
      code ??= (async () => {
        const e = await env();
        // Each /code call is one subrequest, counted as it's made.
        const client: CodeClient = {
          read: (access, req) => {
            budget.spend(`repo code ${req.action}`);
            return codeClient.read(access, req);
          },
          stream: (access, req) => {
            budget.spend(`repo code ${req.action}`);
            return codeClient.stream(access, req);
          },
        };
        return codeReads({
          client,
          access: {
            RepoService: e.RepoService,
            claim: await claim("repo", "code"),
          },
          joins: {
            people: async (emails) => {
              budget.spend("directory people");
              budget.spend("directory agents");
              return commitPeople(
                await this.directory(),
                e.PUBLIC_ORIGIN,
                emails,
              );
            },
            pullsForHeads: () => Promise.resolve(gap("branch-pulls", [])),
            releasesForTags: () => Promise.resolve(gap("tag-releases", [])),
          },
          session: seal !== null,
        });
      })();
      return code;
    },
    async directory() {
      dir ??= reads((await env()).directory, bookmark ?? undefined);
      return dir;
    },
    async chargeAddress() {
      const e = await env();
      return chargeAddress(address.key, {
        AnonLimiter: e.AnonLimiter,
        spend: (what) => budget.spend(what),
        now: Date.now(),
        over: address.over,
      });
    },
  };
}

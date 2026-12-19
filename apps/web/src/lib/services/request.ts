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
import { GrantStale } from "../code/reads";
import { sealHolder } from "./seal";
import { HttpError } from "@githost/lib/http-error";
import * as PullsClient from "@githost/repo/pulls-client";
import * as ReleasesClient from "@githost/repo/releases-client";
import { repoByName } from "@githost/directory/read";

/** The caller's address as the anonymous limit counts it, and this isolate's memory of those over. */
export interface Address {
  readonly key: string;
  readonly over: Map<string, number>;
}

export interface Services {
  /** The Worker's bindings, loaded on first use: prerendering in Node (/docs) has none. */
  env(): Promise<Env>;
  /**
   * The viewer's principal seal: identify()'s, or the fresh one a grant refusal got (withSeal);
   * null for a stranger.
   */
  readonly seal: string | null;
  /** The viewer's account id (their Account object's ref); null for a stranger. */
  readonly viewerId: number | null;
  /**
   * `call` with the viewer's seal, re-made as a grant refusal allows (lib/grant.ts): `grant-pending`
   * waits and calls again, `grant-stale` asks auth for a fresh seal and calls again, once. Later
   * calls in the request carry the seal the last one did. A stranger's call is made once, with null.
   */
  withSeal<T>(call: (seal: string | null) => Promise<T>): Promise<T>;
  /** The request's id, carried in every claim (lib's `rid`). */
  readonly rid: string;
  readonly budget: Budget;
  /** web's service claim to `aud` for `purpose`, acting on the viewer's seal (or for a stranger). */
  claim(aud: "repo" | "auth", purpose: string): Promise<string>;
  /** The same, acting on seal `on`: inside withSeal, its callback's, which a grant retry renews. */
  claimOn(
    aud: "repo" | "auth",
    purpose: string,
    on: string | null,
  ): Promise<string>;
  /** What the sign-in pages and the header show: one call a request, shared. */
  signInInfo(): Promise<Service.SignInInfo>;
  /** Charge the caller's address one refusal on the AnonLimiter: whether it's still under. */
  chargeAddress(): Promise<boolean>;
  /** The directory's reads (names for ids, display only), from the browser's read-your-writes bookmark. */
  directory(): Promise<Reads>;
  /**
   * What @githost/rest's functions take, for this viewer, on the seal `on` (withSeal's, so a grant
   * refusal's retry builds them on the fresh one): auth's and repo's objects with that seal, repo's
   * merged reads with web's "reads" claim on it, the directory and the origin. One build per seal.
   */
  rest(on: string | null): Promise<Rest.Deps>;
  /** The code reads (lib/code/reads.ts) over repo's /code, with web's "code" claim. */
  code(): Promise<CodeReads>;
}

export interface ServicesInit {
  env: () => Promise<Env>;
  seal: string | null;
  /** The viewer's account id; null for a stranger. */
  viewerId: number | null;
  rid: string;
  budget: Budget;
  address: Address;
  bookmark: string | null;
  /** A fresh seal from auth for the request's session cookie; null when auth refuses it now. */
  reverify: () => Promise<string | null>;
}

/** A refused /code read, as withGrant reads a grant refusal: thrown, so it can call again. */
function grantRefusal(r: object): void {
  if (!("refused" in r)) return;
  if (r.refused === "grant-stale")
    throw new GrantStale("message" in r ? String(r.message) : "grant-stale");
  if (r.refused === "grant-pending")
    throw new HttpError({
      status: 503,
      type: "grant-pending",
      message: "message" in r ? String(r.message) : "grant-pending",
      retryAfter:
        "retryAfter" in r && typeof r.retryAfter === "number"
          ? r.retryAfter
          : undefined,
    });
}

export function services(init: ServicesInit): Services {
  const { env, viewerId, rid, budget, address, bookmark, reverify } = init;
  const held = sealHolder(init.seal, reverify, (why, calls) =>
    budget.retry(why, calls),
  );
  const withSeal = held.withSeal.bind(held);
  let dir: Reads | undefined;
  const deps = new Map<string | null, Promise<Rest.Deps>>();
  let info: Promise<Service.SignInInfo> | undefined;
  let code: Promise<CodeReads> | undefined;
  const claimOn = async (
    aud: "repo" | "auth",
    purpose: string,
    on: string | null,
  ): Promise<string> =>
    serviceClaim((await env()).SERVICE_KEYS, { aud, purpose, seal: on, rid });
  const claim = (aud: "repo" | "auth", purpose: string): Promise<string> =>
    claimOn(aud, purpose, held.seal);
  return {
    env,
    get seal() {
      return held.seal;
    },
    viewerId,
    withSeal,
    rid,
    budget,
    claim,
    claimOn,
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
    rest(on) {
      let built = deps.get(on);
      if (built !== undefined) return built;
      built = (async () => {
        const e = await env();
        const token = on ?? undefined;
        const repo = { RepoDomain: e.RepoDomain, token };
        return {
          origin: e.PUBLIC_ORIGIN,
          directory: await this.directory(),
          auth: { AccountDomain: e.AccountDomain, token },
          tenant: { TenantDomain: e.TenantDomain, token },
          reads: {
            RepoService: e.RepoService,
            token: await claimOn("repo", "reads", on),
          },
          repo: { get: (ref) => RepoClient.get(repo, ref.repoId) },
          collab: repo,
          code: async () => ({
            RepoService: e.RepoService,
            claim: await claimOn("repo", "code", on),
          }),
          inbox: { InboxDomain: e.InboxDomain, token },
          viewer: viewerId === null ? undefined : { accountId: viewerId },
        };
      })();
      deps.set(on, built);
      return built;
    },
    code() {
      code ??= (async () => {
        const e = await env();
        // Each /code call is one subrequest, counted as it's made.
        // A grant refusal calls again through withSeal, with a claim on the fresh seal.
        const client: CodeClient = {
          read: (access, req) =>
            withSeal(async (on) => {
              budget.spend(`repo code ${req.action}`);
              const r = await codeClient.read(
                { ...access, claim: await claimOn("repo", "code", on) },
                req,
              );
              grantRefusal(r);
              return r;
            }),
          stream: (access, req) =>
            withSeal(async (on) => {
              budget.spend(`repo code ${req.action}`);
              const r = await codeClient.stream(
                { ...access, claim: await claimOn("repo", "code", on) },
                req,
              );
              grantRefusal(r);
              return r;
            }),
        };
        return codeReads({
          client,
          viewer: viewerId === null ? undefined : { accountId: viewerId },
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
            pullsForHeads: async (repo, heads) => {
              // The repository's id from the directory, then its pulls from these branches.
              const slash = repo.indexOf("/");
              budget.spend("directory repo by name");
              const d = await repoByName(
                await this.directory(),
                slash < 0 ? "acceptance" : repo.slice(0, slash),
                repo.slice(slash + 1),
              );
              if (d === undefined) return [];
              const page = await withSeal((on) => {
                budget.spend("repo pulls by head");
                return PullsClient.pullsForHeads(
                  { RepoDomain: e.RepoDomain, token: on ?? undefined },
                  d.id,
                  heads,
                );
              });
              return page.items.map((p) => ({
                head: p.head.ref.replace(/^refs\/heads\//, ""),
                number: p.number,
                title: p.issue.title,
                state: p.issue.state,
                draft: p.draft,
              }));
            },
            releasesForTags: async (repo, tags) => {
              // The repository's id from the directory, then its tags' published releases: one
              // read for a page of tags (repo takes at most 100; a page holds no more).
              const slash = repo.indexOf("/");
              budget.spend("directory repo by name");
              const d = await repoByName(
                await this.directory(),
                slash < 0 ? "acceptance" : repo.slice(0, slash),
                repo.slice(slash + 1),
              );
              if (d === undefined) return [];
              const page = await withSeal((on) => {
                budget.spend("repo releases by tag");
                return ReleasesClient.releasesOfTags(
                  { RepoDomain: e.RepoDomain, token: on ?? undefined },
                  d.id,
                  tags.slice(0, 100),
                );
              });
              return page.items.map((x) => ({
                tag: x.tag,
                id: x.releaseId,
                name: x.name,
                prerelease: x.prerelease,
              }));
            },
          },
          session: init.seal !== null,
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
      return chargeAddress(
        address.key,
        { name: "AnonLimiter", binding: e.AnonLimiter },
        {
          spend: (what) => budget.spend(what),
          now: Date.now(),
          over: address.over,
        },
      );
    },
  };
}

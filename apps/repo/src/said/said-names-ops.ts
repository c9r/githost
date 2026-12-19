// Whether a status may be shown on this repository's pages, by what else its words name:
//
// - Whoever has a role here reads it while every other repository named is public. Naming one tells
//   them of nothing they can't already see.
// - Anyone else reads it only while each of those also shows everyone what agents say about it: one
//   repository's administrator choosing that says nothing about another's.
//
// What the words named is kept by id from when they were said: a repository can be renamed and its old
// name taken by another. How each stands is asked of its owner's Tenant at every read, never kept, so
// nothing has to arrive here for a change there to take the words down. Anything that can't be told is
// a no.
import * as DirectoryRead from "@githost/directory/read";
import type * as Repo from "../repo/repo.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Directory from "../tenant/directory/directory.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as SaidNamed from "./said-named.ts";

/** The most Tenants one read asks. A repository of any other owner counts as one that isn't public. */
const MAX_TENANTS = 4;

/** Who reads: someone with a role here, or someone without. */
type SaidReader = "inside" | "outside";

/** The other repositories that may be named to each kind of reader. */
type SaidOpen = Readonly<Record<SaidReader, ReadonlySet<number>>>;

/**
 * What `text` names besides this repository (said-named.ts, 1 call at most). `first` is the repository
 * of the issue it names first, when that's another: its words may name it only as `#12`.
 */
async function namesOf(
  context: Repo.Context,
  text: string,
  first: number | null,
): Promise<SaidNamed.Named> {
  const [named = "hidden"] = await SaidNamed.repos(
    DirectoryRead.reads(context.env.directory),
    [{ text, issueRepo: null }],
    context.env.PUBLIC_ORIGIN,
  );
  if (named === "hidden") return named;
  const others = new Set(first === null ? named : [first, ...named]);
  others.delete(context.entity.repoId);
  return [...others];
}

/**
 * Which of `ids` may be named to each reader now, as each owner's Tenant has it: the directory's read of
 * whose they are (1) and each Tenant (1, at most MAX_TENANTS). One that can't answer says none may.
 */
async function openAmong(
  context: Repo.Context,
  ids: readonly number[],
): Promise<SaidOpen> {
  const asked = [...new Set(ids)].slice(0, DirectoryRead.MAX_LOOKUP);
  const none = { public: [], shown: [] };
  const open = (answers: readonly Directory.ShownAnswer[]): SaidOpen => ({
    inside: new Set(answers.flatMap((a) => a.public)),
    outside: new Set(answers.flatMap((a) => a.shown)),
  });
  if (asked.length === 0) return open([]);
  const { env } = context;
  const { repos } = await DirectoryRead.tenantsOf(
    DirectoryRead.reads(env.directory),
    [],
    asked,
  );
  const of = new Map<number, number[]>();
  for (const id of asked) {
    const tenantId = repos.get(id);
    if (tenantId === undefined) continue;
    const held = of.get(tenantId);
    if (held !== undefined) held.push(id);
    else if (of.size < MAX_TENANTS) of.set(tenantId, [id]);
  }
  if (of.size === 0) return open([]);
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "shown", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const answers = await Promise.all(
    [...of].map(async ([tenantId, held]) => {
      try {
        return await TenantClient.shownRepos(
          { TenantDomain: env.TenantDomain, token },
          { tenantId },
          held,
        );
      } catch (error) {
        console.error("said: which are shown, t" + String(tenantId), error);
        return none;
      }
    }),
  );
  return open(answers);
}

type SaidNames = SaidNamed.Named;

export type { SaidNames as Names, SaidReader as Reader };
export { MAX_TENANTS, namesOf, openAmong };

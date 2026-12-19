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
import { MAX_NAMES, reposNamedIn } from "./said-names.ts";

/** The most Tenants one read asks. A repository of any other owner counts as one that isn't public. */
const MAX_TENANTS = 4;

/** Who reads: someone with a role here, or someone without. */
type SaidReader = "inside" | "outside";

/** The other repositories that may be named to each kind of reader. */
type SaidOpen = Readonly<Record<SaidReader, ReadonlySet<number>>>;

/** The other repositories a status names, by id; "hidden" for one that's never shown. */
type SaidNames = readonly number[] | "hidden";

const split = (
  name: string,
): { readonly owner: string; readonly name: string } => {
  const slash = name.indexOf("/");
  return { owner: name.slice(0, slash), name: name.slice(slash + 1) };
};

/**
 * What `text` names besides this repository (2 calls at most, none when it names nothing). A name that
 * leads to no repository hides the status when its owner has an account here: told apart from a private
 * one, it would say which exist. An agent's name (`owner/agent`) isn't a repository's, and an owner
 * githost doesn't have can have none here (`facebook/react`, `docs/api`).
 */
async function namesOf(
  context: Repo.Context,
  text: string,
): Promise<SaidNames> {
  const named = reposNamedIn(text, context.env.PUBLIC_ORIGIN);
  if (named.length === 0) return [];
  if (named.length > MAX_NAMES) return "hidden";
  const r = DirectoryRead.reads(context.env.directory);
  const found = await DirectoryRead.reposByNames(r, named.map(split));
  const lost = named.filter((_, i) => found[i] === undefined);
  if (lost.length > 0) {
    const [agents, owners] = await Promise.all([
      DirectoryRead.agentsByLogins(r, lost, "retired-too"),
      DirectoryRead.accountsByLogins(r, [
        ...new Set(lost.map((n) => split(n).owner)),
      ]),
    ]);
    if (lost.some((n) => !agents.has(n) && owners.has(split(n).owner)))
      return "hidden";
  }
  const ids = new Set(found.flatMap((x) => (x === undefined ? [] : [x.id])));
  ids.delete(context.entity.repoId);
  return [...ids];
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

export type { SaidNames as Names, SaidReader as Reader };
export { MAX_TENANTS, namesOf, openAmong };

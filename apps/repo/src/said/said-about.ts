// Which repositories a status is about, worked out by the front it's said to (REST or MCP) as the agent
// reads them: the first issue its words name, which indexes it, and the other repositories they name,
// each of which is given a copy (said-client.ts share). Each repository judges its own copy.
import type * as Reads from "../reads/reads.ts";
import * as Status from "../tenant/status/status.ts";
import type * as Said from "./said.ts";
import { MAX_NAMES, reposNamedIn } from "./said-names.ts";

/** Another repository a status names, and the first issue there that it names. */
interface SaidCopy {
  readonly repoId: number;
  readonly repo: string;
  readonly issue: Said.Issue | null;
}

interface SaidAbout {
  readonly issue: Status.Issue | null;
  /** At most Status.MAX_COPIES, in the order they're named. None where there's no issue. */
  readonly copies: readonly SaidCopy[];
}

type Name = Reads.ReadableBody["names"][number];

const split = (name: string): Name => {
  const slash = name.indexOf("/");
  return { owner: name.slice(0, slash), name: name.slice(slash + 1) };
};

const hereOf = (named: Status.Mention): Said.Issue =>
  "path" in named ? { path: named.path } : { number: named.number };

/**
 * What `text` is about. `goalRepo` is the repository a `#12` alone is in, asked only when the first
 * issue is one; `readable` is asked once, with every name, only when there's an issue. A status that
 * names no issue the agent reads is copied nowhere: it stays with those the agent answers to.
 */
async function about(
  text: string,
  origin: string,
  goalRepo: () => Promise<string | undefined>,
  readable: (names: readonly Name[]) => Promise<Reads.ReadableAnswer>,
): Promise<SaidAbout> {
  const none: SaidAbout = { issue: null, copies: [] };
  const mentions = Status.mentionsIn(text);
  const [first] = mentions;
  if (first === undefined) return none;
  const name = first.repo ?? (await goalRepo());
  if (name === undefined) return none;
  const key = name.toLowerCase();
  const others = reposNamedIn(text, origin).filter((n) => n !== key);
  // One that names more is shown on no repository's pages, so there's no copy to give.
  const asked = others.length > MAX_NAMES ? [] : others;
  const { found } = await readable([name, ...asked].map(split));
  const read = new Map(found.map((f) => [f.asked.toLowerCase(), f.repo]));
  const repo = read.get(key);
  if (repo === undefined) return none;
  const copies = new Map<number, SaidCopy>();
  for (const other of asked) {
    const r = read.get(other);
    if (r === undefined || r.repoId === repo.repoId || copies.has(r.repoId))
      continue;
    if (copies.size === Status.MAX_COPIES) break;
    const there = mentions.find((m) => m.repo?.toLowerCase() === other);
    copies.set(r.repoId, {
      repoId: r.repoId,
      repo: r.ownerLogin + "/" + r.name,
      issue: there === undefined ? null : hereOf(there),
    });
  }
  return {
    issue: { repo: name, repoId: repo.repoId, ...hereOf(first) },
    copies: [...copies.values()],
  };
}

export type { SaidAbout as About, SaidCopy as Copy };
export { about };

// What the statuses on a page point to: the title and state of each issue and pull request they name,
// in one read (repo's POST /reads/named), however many agents the page lists.
//
// Bounds, in subrequests: 1, or none with no reference or no one signed in. Whoever isn't signed in
// has the links by name alone.
import * as ReadsClient from "@githost/repo/reads";
import type { Services } from "./services/request";
import {
  refKey,
  statusRefs,
  type RefNow,
  type RefsNow,
  type SaidStatus,
  type StatusRef,
} from "./status-refs.ts";

/** What `said` point to, looked up in their order: the first MAX_NAMED, so put the newest first. */
export async function readStatusLinks(
  s: Services,
  said: readonly SaidStatus[],
): Promise<RefsNow> {
  const refs = [
    ...new Map(said.flatMap(statusRefs).map((r) => [refKey(r), r])).values(),
  ].slice(0, ReadsClient.MAX_NAMED);
  if (refs.length === 0 || s.viewerId === null) return new Map();
  const answer = await s
    .withSeal(async (on) => {
      s.budget.spend("repo reads named");
      const { reads } = await s.rest(on);
      return ReadsClient.named(reads, { refs: refs.map(asked) });
    })
    .catch((e: unknown) => {
      // The words stand without it, every reference linked by name alone.
      console.error("status links", e);
      return null;
    });
  if (answer === null) return new Map();
  const now = new Map<string, RefNow | null>(
    refs.map((r) => [refKey(r), null]),
  );
  for (const { ref, ...to } of answer.found) {
    const r = refs[ref];
    if (r !== undefined) now.set(refKey(r), to);
  }
  for (const { ref } of answer.unread) {
    const r = refs[ref];
    if (r !== undefined) now.delete(refKey(r));
  }
  return now;
}

function asked(r: StatusRef) {
  const slash = r.repo.indexOf("/");
  const at = { owner: r.repo.slice(0, slash), name: r.repo.slice(slash + 1) };
  return "number" in r
    ? { ...at, number: r.number }
    : { ...at, path: r.path };
}

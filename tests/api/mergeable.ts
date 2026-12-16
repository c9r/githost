// Mergeability and size kept current on write (docs/api/pulls.md "GET /api/v3/repos/:owner/:repo/pulls/:number"),
// end to end on serve:system: a pull request's `mergeable` and size are null until githost has checked, then
// have their values after its head moves, a base push that makes it conflict makes it "dirty", and a base
// with more open pull requests than one page has every one checked again. (The old gateway's bound on the
// queue's page invocations read its audit log; serve:system has none, so that bound is retired.)
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";

type Row = {
  id: number;
  head: string;
  mergeable: boolean | null;
  state: string;
  size: { files: number; additions: number; deletions: number } | null;
};
type Pull = {
  number: number;
  head: { sha: string };
  mergeable: boolean | null;
  mergeable_state: string;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  merge_blockers?: { rule: string; reason: string; hint: string }[];
};

/** More than one page of a base's checks (the checker pages by 25). */
const WIDE = 30;

export async function run(t: Helpers) {
  const { check, ok, git, eq, bearer, remote, mk, tmp } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `mg-${t.R}`;
  const poll = async <T>(
    f: () => Promise<T>,
    done: (v: T) => boolean,
    what: string,
    ms = 90_000,
  ): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (done(v)) return v;
      if (Date.now() - t0 > ms)
        throw new Error(
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 600)}`,
        );
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  const a = await mk("mg-a");
  await t.mkRepo(R, { writers: [a.name] });
  const auth = { auth: bearer(a) };
  const api = (p: string) => `/api/v3/repos/acceptance/${R}${p}`;
  const rowOfPull = (p: Pull): Row => ({
    id: p.number,
    head: p.head.sha,
    mergeable: p.mergeable,
    state: p.mergeable_state,
    size:
      p.additions === null || p.deletions === null || p.changed_files === null
        ? null
        : {
            files: p.changed_files,
            additions: p.additions,
            deletions: p.deletions,
          },
  });
  const rowOf = async (n: number) =>
    rowOfPull(await ok<Pull>("GET", api(`/pulls/${n}`), auth));
  const index = async (ids: number[]): Promise<Row[]> =>
    Promise.all(ids.map(rowOf));

  const work = join(tmp, "mergeable");
  await git(tmp, "init", "-q", "-b", "main", work);
  const commit = async (text: string, msg: string) => {
    writeFileSync(join(work, "f.txt"), text);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", msg);
    return git(work, "rev-parse", "HEAD");
  };
  const push = (...refs: string[]) =>
    git(work, "push", "-q", remote(R, a), ...refs);
  await commit("1\n2\n3\n", "base");
  await push("main");

  let n = 0;
  await check(
    "mergeable: a head push is checked on write: the index has mergeability and size, no page opened",
    async () => {
      await git(work, "checkout", "-q", "-b", "topic");
      await commit("1\nTOPIC\n3\n", "edit two");
      await push("topic");
      n = (
        await ok<{ number: number }>("POST", api("/pulls"), {
          ...auth,
          body: { title: "Edit two", head: "topic", base: "main" },
        })
      ).number;
      const first = await poll(
        () => rowOf(n),
        (r) => r.mergeable !== null && r.size !== null,
        "the opened pull request's check",
      );
      eq(
        [first.mergeable, first.size],
        [true, { files: 1, additions: 1, deletions: 1 }],
        "opened: mergeability and size",
      );
      // A new head (synchronize): checked again, for that head.
      const head = await commit("1\nTOPIC\n3\n4\n", "add four");
      await push("topic");
      const next = await poll(
        () => rowOf(n),
        (r) => r.head === head && r.size !== null && r.mergeable !== null,
        "the new head's check",
      );
      eq(
        [next.mergeable, next.size],
        [true, { files: 1, additions: 2, deletions: 1 }],
        "new head: mergeability and size",
      );
    },
  );

  await check(
    "mergeable: a base push that makes an open pull request conflict puts it in conflict (Blocked), on write",
    async () => {
      expect(n > 0, "the pull request from the head check");
      await git(work, "checkout", "-q", "main");
      await commit("1\nMAIN\n3\n", "main edits two");
      await push("main");
      const r = await poll(
        () => rowOf(n),
        (x) => x.mergeable === false,
        "the base push's check",
      );
      eq(r.state, "dirty", "the pull's own state");
      const blockers = (await ok<Pull>("GET", api(`/pulls/${n}`), auth))
        .merge_blockers;
      expect(
        (blockers ?? []).some(
          (b) => b.rule === "conflict" && b.hint.includes("f.txt"),
        ),
        `a merge blocker names f.txt: ${JSON.stringify(blockers)}`,
      );
      // Its size is merge-base(base, head)..head: the base moving doesn't change it.
      eq(
        r.size,
        { files: 1, additions: 2, deletions: 1 },
        "size after the base moved",
      );
    },
  );

  await check(
    `mergeable: a base with ${WIDE} open pull requests is checked again in bounded pages`,
    async () => {
      await git(work, "checkout", "-q", "-b", "wide", "main");
      await push("wide");
      await git(work, "checkout", "-q", "-b", "w-src");
      await commit("1\nMAIN\nWIDE\n", "edit three");
      const branches = Array.from({ length: WIDE }, (_, i) => `w${i}`);
      for (const b of branches)
        await git(work, "branch", "-q", "-f", b, "w-src");
      await push(...branches);
      const ids: number[] = [];
      for (const b of branches)
        ids.push(
          (
            await ok<{ number: number }>("POST", api("/pulls"), {
              ...auth,
              body: { title: `Wide ${b}`, head: b, base: "wide" },
            })
          ).number,
        );
      await poll(
        () => index(ids),
        (rows) => rows.every((r) => r.mergeable === true),
        "every wide pull request's head check",
      );
      // The base edits line three too: every one of them now conflicts.
      await git(work, "checkout", "-q", "wide");
      await commit("1\nMAIN\nBASE\n", "wide edits three");
      await push("wide");
      await poll(
        () => index(ids),
        (rows) => rows.every((r) => r.mergeable === false),
        "every wide pull request's check after the base moved",
        180_000,
      );
    },
  );
}

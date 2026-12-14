// Mergeability and size kept current on write (apps/gateway/src/pulls/mergeable.ts, pulls/consumer.ts
// headCheck; docs/api/pulls.md "GET /api/pulls"), end to end on a real serve: nobody opens a pull
// request's page here, yet the review index has its mergeability and size after its head moves,
// a base push that makes it conflict puts it in "conflict" (the Overview's "Has conflicts"), and a
// base with more open pull requests than one page (MERGEABLE_PAGE, 25) has every one checked again
// through pages of bounded queue invocations, each held to its ceiling from serve's audit log.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";

type Row = {
  id: number;
  repo: string;
  head: string;
  target: string;
  mergeable: "clean" | "fast-forward" | "conflict" | "unknown";
  conflicts: string[] | null;
  size: { files: number; additions: number; deletions: number } | null;
};

/** More than one page of a base's checks (pulls/mergeable.ts MERGEABLE_PAGE is 25). */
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
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [a.name], readers: [] },
  });
  const auth = { auth: bearer(a) };
  const api = (p: string) => `/api/repos/${R}${p}`;
  // The agent holds a role on this repository only: the index's rows are its.
  const index = async (): Promise<Row[]> =>
    (
      await ok<{ pulls: Row[] }>("GET", "/api/pulls?state=open&limit=100", auth)
    ).pulls.filter((r) => r.repo === R || r.repo.endsWith(`/${R}`));
  const rowOf = async (n: number) => (await index()).find((r) => r.id === n);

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
        (r) => r !== undefined && r.mergeable !== "unknown" && r.size !== null,
        "the opened pull request's check",
      );
      eq(
        [first?.mergeable, first?.size],
        ["fast-forward", { files: 1, additions: 1, deletions: 1 }],
        "opened: mergeability and size",
      );
      // A new head (synchronize): checked again, for that head.
      const head = await commit("1\nTOPIC\n3\n4\n", "add four");
      await push("topic");
      const next = await poll(
        () => rowOf(n),
        (r) => r?.head === head && r.size !== null && r.mergeable !== "unknown",
        "the new head's check",
      );
      eq(
        [next?.mergeable, next?.size],
        ["fast-forward", { files: 1, additions: 2, deletions: 1 }],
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
        (x) => x?.mergeable === "conflict",
        "the base push's check",
      );
      eq(r?.conflicts, ["f.txt"], "conflicting paths");
      // Its size is merge-base(base, head)..head: the base moving doesn't change it.
      eq(
        r?.size,
        { files: 1, additions: 2, deletions: 1 },
        "size after the base moved",
      );
      // The pull request's own page agrees (it computes live).
      const v3 = await ok<{
        mergeable: boolean | null;
        mergeable_state: string;
      }>("GET", `/api/v3/repos/acceptance/${R}/pulls/${n}`, auth);
      eq(
        [v3.mergeable, v3.mergeable_state],
        [false, "dirty"],
        "the pull's own answer",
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
        index,
        (rows) =>
          ids.every(
            (id) => rows.find((r) => r.id === id)?.mergeable === "fast-forward",
          ),
        "every wide pull request's head check",
      );
      // The base edits line three too: every one of them now conflicts.
      await git(work, "checkout", "-q", "wide");
      await commit("1\nMAIN\nBASE\n", "wide edits three");
      await push("wide");
      await poll(
        index,
        (rows) =>
          ids.every(
            (id) => rows.find((r) => r.id === id)?.mergeable === "conflict",
          ),
        "every wide pull request's check after the base moved",
        180_000,
      );
      const log = join(tmp, "serve.log");
      if (!existsSync(log)) return; // a host this run didn't start: its log isn't here
      const text = readFileSync(log, "utf8");
      const seen = (kind: string) =>
        [
          ...text.matchAll(
            /audit queue githost-collab(?:-\d+)?(?:-preview)? (\S+) (\d+)/g,
          ),
        ]
          .filter((m) => m[1] === kind)
          .map((m) => Number(m[2]));
      const pages = seen("collab.mergeable.page");
      const pulls = seen("collab.mergeable.pull");
      // Two base pushes with open pull requests (main, wide twice) and a continuation page.
      expect(
        pages.length >= 3,
        `page invocations: ${pages.length}, want a continuation`,
      );
      expect(
        pages.every((x) => x <= 1),
        `a page: ${Math.max(...pages)} subrequests, ceiling 1`,
      );
      expect(pulls.length > 0, "pull check invocations in the audit log");
      expect(
        pulls.every((x) => x <= 3),
        `a pull check: ${Math.max(...pulls)} subrequests, ceiling 3`,
      );
    },
  );
}

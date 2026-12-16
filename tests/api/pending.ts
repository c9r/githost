// Pending reviews end to end (docs/api/pulls.md "Pending reviews"; src/pulls/pending.ts): a
// reviewer gathers line comments only they can see, edits and deletes them, then submits them
// with a verdict as one review that keeps its id and its comments' ids. Nobody else sees a draft
// anywhere (lists, by id, counts, the timeline). A verdict is on the head the reviewer read.
// Run by tests/api/run.ts in the collab part, on a repository of its own.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";

interface Review {
  id: number;
  state: string;
  body: string;
  submitted_at?: string | null;
  commit_id?: string;
  user: { login: string };
}
interface Comment {
  id: number;
  body: string;
  path: string;
  line: number | null;
  pull_request_review_id: number | null;
}
interface TimelineEvent {
  event: string;
}

export async function pendingReviews(t: Helpers) {
  const { check, ok, call, git, eq, bearer, remote, mk, tmp } = t;
  const R = `${t.R}-pend`;
  const author = await mk("pnauthor");
  const rev = await mk("pnrev", "user");
  const other = await mk("pnother");
  const reader = await mk("pnreader");
  await t.mkRepo(R, {
    writers: [author.name, rev.name, other.name],
    readers: [reader.name],
  });
  const v3 = (p: string) => `/api/v3/repos/acceptance/${R}${p}`;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const work = join(tmp, "pend");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "one\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(R, author), "main");
  await git(work, "checkout", "-q", "-b", "change");
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  await git(work, "commit", "-qam", "more");
  await git(work, "push", "-q", remote(R, author), "change");
  const pr = (
    await ok<{ number: number }>("POST", v3("/pulls"), {
      ...as(author),
      body: { title: "more", head: "change", base: "main" },
    })
  ).number;
  const P = (p: string) => v3(`/pulls/${pr}${p}`);
  const line = (body: string, l = 2) => ({ path: "a.txt", line: l, body });

  let draft = 0;
  let kept = 0;
  await check(
    "pending review: started without an event, it is PENDING and only its author sees it or its comments",
    async () => {
      const r = await ok<Review>("POST", P("/reviews"), {
        ...as(rev),
        body: { body: "a first look", comments: [line("why two?")] },
      });
      draft = r.id;
      eq(
        [r.state, r.submitted_at, r.body],
        ["PENDING", undefined, "a first look"],
        "the draft",
      );
      const mine = await ok<Comment[]>(
        "GET",
        P(`/reviews/${draft}/comments`),
        as(rev),
      );
      eq(
        mine.map((c) => [c.body, c.line, c.pull_request_review_id]),
        [["why two?", 2, draft]],
        "its comment",
      );
      const listed = await ok<Review[]>("GET", P("/reviews"), as(rev));
      eq(
        listed.map((x) => [x.id, x.state]),
        [[draft, "PENDING"]],
        "listed for its author",
      );
      for (const who of [other, reader, author]) {
        eq(
          await ok<Review[]>("GET", P("/reviews"), as(who)),
          [],
          `${who.name}: no reviews`,
        );
        eq(
          (await call("GET", P(`/reviews/${draft}`), as(who))).status,
          404,
          `${who.name}: by id`,
        );
        eq(
          await ok<Comment[]>("GET", P("/comments"), as(who)),
          [],
          `${who.name}: no review comments`,
        );
        eq(
          (await ok<Comment[]>("GET", P(`/reviews/${draft}/comments`), as(who)))
            .length,
          0,
          `${who.name}: none under its id`,
        );
        const c = mine[0]!;
        eq(
          (await call("GET", v3(`/pulls/comments/${c.id}`), as(who))).status,
          404,
          `${who.name}: comment by id`,
        );
      }
      // Nobody else can change it either.
      const c = mine[0]!;
      eq(
        (
          await call("PATCH", v3(`/pulls/comments/${c.id}`), {
            ...as(other),
            body: { body: "x" },
          })
        ).status,
        404,
        "another writer can't edit it",
      );
      eq(
        (await call("DELETE", P(`/reviews/${draft}`), as(other))).status,
        404,
        "nor delete it",
      );
      eq(
        (
          await call("POST", P(`/reviews/${draft}/events`), {
            ...as(other),
            body: { event: "COMMENT", body: "x" },
          })
        ).status,
        404,
        "nor submit it",
      );
      const pull = await ok<{ review_comments: number }>(
        "GET",
        P(""),
        as(other),
      );
      eq(pull.review_comments, 0, "counts leave it out");
      const tl = await ok<TimelineEvent[]>(
        "GET",
        v3(`/issues/${pr}/timeline`),
        as(author),
      );
      eq(
        tl.filter((e) => e.event === "reviewed").length,
        0,
        "nothing in the timeline",
      );
      eq(
        (
          await call("POST", P("/reviews"), {
            ...as(rev),
            body: { body: "again" },
          })
        ).status,
        422,
        "one pending review per person",
      );
    },
  );

  await check(
    "pending review: a reader may start one with comments, as on GitHub, but can't approve; discarding is theirs",
    async () => {
      // A reader may review with comments, as on GitHub, but not approve.
      const rd = await ok<Review>("POST", P("/reviews"), {
        ...as(reader),
        body: {},
      });
      eq(
        (
          await call("POST", P(`/reviews/${rd.id}/events`), {
            ...as(reader),
            body: { event: "APPROVE" },
          })
        ).status,
        403,
        "a reader can't approve",
      );
      eq(
        (await call("DELETE", P(`/reviews/${rd.id}`), as(reader))).status,
        200,
        "the reader discards theirs",
      );
    },
  );

  await check(
    "pending review: its author adds, edits and deletes comments, then submits it as one review with the same ids",
    async () => {
      const added = await ok<Comment>("POST", P(`/reviews/${draft}/comments`), {
        ...as(rev),
        body: line("and three?", 3),
      });
      kept = added.id;
      await ok("PATCH", v3(`/pulls/comments/${kept}`), {
        ...as(rev),
        body: { body: "and three??" },
      });
      const first = (
        await ok<Comment[]>("GET", P(`/reviews/${draft}/comments`), as(rev))
      ).find((c) => c.body === "why two?")!;
      eq(
        (await call("DELETE", v3(`/pulls/comments/${first.id}`), as(rev)))
          .status,
        204,
        "delete one",
      );
      await ok("PUT", P(`/reviews/${draft}`), {
        ...as(rev),
        body: { body: "two notes" },
      });
      const done = await ok<Review>("POST", P(`/reviews/${draft}/events`), {
        ...as(rev),
        body: { event: "REQUEST_CHANGES" },
      });
      eq(
        [done.id, done.state, done.body, typeof done.submitted_at],
        [draft, "CHANGES_REQUESTED", "two notes", "string"],
        "submitted",
      );
      const seen = await ok<Comment[]>("GET", P("/comments"), as(author));
      eq(
        seen.map((c) => [c.id, c.body, c.line, c.pull_request_review_id]),
        [[kept, "and three??", 3, draft]],
        "the author sees its comment, same id",
      );
      const reviews = await ok<Review[]>("GET", P("/reviews"), as(other));
      eq(
        reviews.map((x) => [x.id, x.state]),
        [[draft, "CHANGES_REQUESTED"]],
        "everyone sees the review",
      );
      eq(
        (await call("DELETE", P(`/reviews/${draft}`), as(rev))).status,
        422,
        "a submitted review can't be deleted",
      );
    },
  );

  await check(
    "pending review: deleted, it is gone; approved after a new head, it is recorded on the head it was started on; the author can't approve their own",
    async () => {
      const d = await ok<Review>("POST", P("/reviews"), {
        ...as(rev),
        body: { body: "hmm" },
      });
      eq(
        (await call("DELETE", P(`/reviews/${d.id}`), as(rev))).status,
        200,
        "deleted",
      );
      eq(
        (await call("GET", P(`/reviews/${d.id}`), as(rev))).status,
        404,
        "gone",
      );

      const s = await ok<Review>("POST", P("/reviews"), {
        ...as(rev),
        body: { comments: [line("ok now?")] },
      });
      writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\nfour\n");
      await git(work, "commit", "-qam", "four");
      await git(work, "push", "-q", remote(R, author), "change");
      const head = (await ok<{ head: { sha: string } }>("GET", P(""), as(rev)))
        .head.sha;
      eq(s.commit_id === head, false, "the draft is on the older head");
      const a = await ok<Review>("POST", P(`/reviews/${s.id}/events`), {
        ...as(rev),
        body: { event: "APPROVE" },
      });
      eq(
        [a.id, a.state, a.commit_id],
        [s.id, "APPROVED", s.commit_id],
        "an approval of the head the reviewer read, as on GitHub",
      );

      const own = await ok<Review>("POST", P("/reviews"), {
        ...as(author),
        body: { body: "mine" },
      });
      eq(
        (
          await call("POST", P(`/reviews/${own.id}/events`), {
            ...as(author),
            body: { event: "APPROVE" },
          })
        ).status,
        422,
        "the author rule",
      );
      eq(
        (await call("DELETE", P(`/reviews/${own.id}`), as(author))).status,
        200,
        "the author deletes theirs",
      );
    },
  );
}

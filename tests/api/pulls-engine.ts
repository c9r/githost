// Pull requests through the engine (collab-engine): mergeability per method, review comments'
// diff_hunk, and applying ```suggestion blocks as a commit on the head. Run by tests/api/run.ts
// after collab.ts, on its repository (main protected; alice and walt write, rita reads).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, type CollabRepo, type Helpers, type Resp } from "./types.ts";

// The API shapes this file reads (only the fields it reads).
interface Account {
  name: string;
  token: string;
}
interface Mergeability {
  state: string;
}
interface Pull {
  number: number;
  title: string;
  head: { sha: string };
  revision: number;
  review_state: string;
  mergeable: boolean;
  rebaseable: boolean;
  mergeable_state: string;
  mergeability?: {
    merge: Mergeability;
    squash: Mergeability;
    rebase: Mergeability;
  };
  changed_files: number;
}
interface PullComment {
  id: number;
  diff_hunk: string;
  pull_request_review_id: number;
}
interface ApplyResult {
  sha: string;
  revision: number;
}
interface MergeResult {
  merge_method: string;
}
interface LogEntry {
  agent: string;
  ref: string;
  old: string;
  new: string;
}

export async function pullsEngine(t: Helpers, c: CollabRepo) {
  const { check, ok, call, git, eq, bearer, remote } = t;
  const expect: Helpers["expect"] = t.expect;
  const { R, alice, walt, rita, work, api } = c;
  const budget = (r: Resp, what: string) => {
    const n = Number(r.headers.get("x-githost-subrequests"));
    expect(n > 0 && n <= 16, `${what}: ${n} subrequests`);
  };
  const fence = "```";

  let pr: Pull;
  await check(
    "pulls: mergeability per method; mergeable_state blocked until approved",
    async () => {
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "sugg", "FETCH_HEAD");
      writeFileSync(join(work, "s.txt"), "one\ntwo\nthree\nfour\nfive\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "add s");
      await git(work, "push", "-q", remote(R, alice), "sugg");
      pr = await ok<Pull>("POST", api("/pulls"), {
        auth: bearer(alice),
        body: { title: "Add s", head: "sugg", base: "main" },
      });
      const r = await call<Pull>("GET", api(`/pulls/${pr.number}`), {
        auth: bearer(rita),
      });
      budget(r, "GET pull");
      const got = r.json;
      eq(
        [
          got.mergeable,
          got.rebaseable,
          got.mergeable_state,
          got.mergeability?.merge.state,
          got.mergeability?.squash.state,
          got.mergeability?.rebase.state,
        ],
        [true, true, "blocked", "fast-forward", "clean", "fast-forward"],
        "mergeability",
      );
      // Remembered for list views.
      const listed = must(
        (
          await ok<Pull[]>("GET", api("/pulls?head=sugg"), {
            auth: bearer(rita),
          })
        )[0],
        "the pull listed by head",
      );
      eq(
        listed.mergeability?.rebase.state,
        "fast-forward",
        "stored per-method check",
      );
    },
  );

  let one: PullComment, two: PullComment;
  await check(
    "pulls: review comments carry GitHub's diff_hunk; replies share it",
    async () => {
      const n = pr.number;
      const r = await call<PullComment>("POST", api(`/pulls/${n}/comments`), {
        auth: bearer(walt),
        body: {
          body: `caps\n${fence}suggestion\nTWO\n${fence}\n`,
          path: "s.txt",
          line: 2,
          side: "RIGHT",
          commit_id: pr.head.sha,
        },
      });
      budget(r, "POST comment");
      one = r.json;
      eq(one.diff_hunk, "@@ -0,0 +1,5 @@\n+one\n+two", "diff_hunk");
      const rv = await ok<{ id: number }>("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(rita),
        body: {
          event: "COMMENT",
          body: "",
          comments: [
            {
              path: "s.txt",
              start_line: 4,
              line: 5,
              side: "RIGHT",
              body: `${fence}suggestion\nFOUR-FIVE\n${fence}`,
            },
          ],
        },
      });
      const listed = await ok<PullComment[]>(
        "GET",
        api(`/pulls/${n}/comments`),
        { auth: bearer(rita) },
      );
      two = listed.find((m) => m.pull_request_review_id === rv.id)!;
      eq(
        two.diff_hunk,
        "@@ -0,0 +1,5 @@\n+one\n+two\n+three\n+four\n+five",
        "review comment diff_hunk",
      );
      const rep = await ok<PullComment>(
        "POST",
        api(`/pulls/${n}/comments/${one.id}/replies`),
        { auth: bearer(alice), body: { body: "sure" } },
      );
      eq(rep.diff_hunk, one.diff_hunk, "reply diff_hunk");
    },
  );

  await check(
    "pulls: applying suggestions makes one commit on the head branch, CAS'd, attributed, re-review",
    async () => {
      const n = pr.number;
      await ok("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      eq(
        (
          await call("POST", api(`/pulls/${n}/suggestions`), {
            auth: bearer(rita),
            body: { comments: [one.id] },
          })
        ).status,
        403,
        "reader applies",
      );
      const plain = await ok<{ id: number }>(
        "POST",
        api(`/pulls/${n}/comments`),
        {
          auth: bearer(walt),
          body: { body: "no suggestion here", path: "s.txt", line: 1 },
        },
      );
      eq(
        (
          await call("POST", api(`/pulls/${n}/suggestions`), {
            auth: bearer(alice),
            body: { comments: [plain.id] },
          })
        ).status,
        422,
        "no suggestion block",
      );
      const before = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      const r = await call<ApplyResult>(
        "POST",
        api(`/pulls/${n}/suggestions`),
        { auth: bearer(alice), body: { comments: [one.id, two.id] } },
      );
      eq(r.status, 201, `apply ${r.text}`);
      budget(r, "apply suggestions");
      const sha = r.json.sha;
      await git(work, "fetch", "-q", remote(R, alice), "sugg");
      eq(await git(work, "rev-parse", "FETCH_HEAD"), sha, "branch moved");
      eq(
        await git(work, "show", "FETCH_HEAD:s.txt"),
        "one\nTWO\nthree\nFOUR-FIVE",
        "content",
      );
      eq(
        await git(work, "log", "-1", "--format=%P|%an|%cn", "FETCH_HEAD"),
        `${pr.head.sha}|${alice.name}|${alice.name}`,
        "parent, author, committer",
      );
      const msg = await git(work, "log", "-1", "--format=%B", "FETCH_HEAD");
      // Suggestions' authors are known by login: their noreply addresses carry no id.
      const host = new URL(t.BASE).hostname;
      expect(
        msg.startsWith("Apply suggestions from code review") &&
          msg.includes(
            `Co-authored-by: ${walt.name} <${walt.name}@noreply.${host}>`,
          ) &&
          msg.includes(
            `Co-authored-by: ${rita.name} <${rita.name}@noreply.${host}>`,
          ),
        `message ${msg}`,
      );
      const log = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      const last = log
        .slice(before.length)
        .find((e) => e.ref === "refs/heads/sugg");
      eq(
        [last?.agent, last?.old, last?.new],
        [alice.name, pr.head.sha, sha],
        "attributed CAS",
      );
      const got = await ok<Pull>("GET", api(`/pulls/${n}`), {
        auth: bearer(rita),
      });
      eq(
        [got.head.sha, got.revision, got.review_state],
        [sha, r.json.revision, "open"],
        "new revision, approval dismissed",
      );
      eq(
        (
          await ok<{ user: { login: string }; state: string }[]>(
            "GET",
            api(`/pulls/${n}/reviews`),
            { auth: bearer(rita) },
          )
        ).find((v) => v.user.login === walt.name && v.state !== "COMMENTED")
          ?.state,
        "DISMISSED",
        "re-review",
      );
      // One event for the act: the pull request's synchronize (the review.* alias is gone; docs/API.md, Events).
      const ev = await ok<{
        events: {
          type: string;
          action: string;
          number: number;
          after: string;
          agent: string;
        }[];
      }>(
        "GET",
        `/api/repos/${R}/events?types=review.suggestions_applied,pull_request&limit=1000`,
        { auth: bearer(rita) },
      );
      expect(
        !ev.events.some((e) => e.type === "review.suggestions_applied"),
        "no review.suggestions_applied alias",
      );
      expect(
        ev.events.some(
          (e) =>
            e.type === "pull_request" &&
            e.action === "synchronize" &&
            e.number === n &&
            e.after === sha &&
            e.agent === alice.name,
        ),
        "synchronize",
      );
      // The lines changed since: applying again is a conflict, not a silent edit.
      const again = await call("POST", api(`/pulls/${n}/suggestions`), {
        auth: bearer(alice),
        body: { comments: [one.id] },
      });
      eq(again.status, 409, `outdated ${again.text}`);
    },
  );

  // The engine knows a repository by its storage key (r<id>), not its handle: an owner/name
  // handle can't even be an engine path. A pull request on an owner/name repository goes
  // through mergeability, files, a suggestion and a squash merge.
  await check(
    "pulls: owner/name repository: mergeability, files, suggestion, squash merge via the engine",
    async () => {
      const owner = await ok<Account>("POST", "/api/users", {
        body: { login: `pe-${R}`.slice(0, 39) },
      });
      const made = await ok<{ full_name: string; url: string }>(
        "POST",
        "/api/repos",
        { auth: bearer(owner), body: { owner: owner.name, name: "prs" } },
      );
      const enc = encodeURIComponent(made.full_name);
      const u = new URL(made.url);
      const ownerRemote = `${u.protocol}//${owner.name}:${encodeURIComponent(owner.token)}@${u.host}${u.pathname}`;
      await git(work, "checkout", "-q", "-B", "on-main", pr.head.sha);
      await git(work, "push", "-q", ownerRemote, "HEAD:refs/heads/main");
      await git(work, "checkout", "-q", "-B", "topic");
      writeFileSync(join(work, "o.txt"), "owner\nname\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "add o");
      await git(work, "push", "-q", ownerRemote, "topic");
      const p = await ok<Pull>("POST", `/api/repos/${enc}/pulls`, {
        auth: bearer(owner),
        body: { title: "Add o", head: "topic", base: "main" },
      });
      const got = await ok<Pull>("GET", `/api/repos/${enc}/pulls/${p.number}`, {
        auth: bearer(owner),
      });
      eq(
        [got.mergeable, got.mergeability?.squash.state, got.changed_files],
        [true, "clean", 1],
        "mergeability and size",
      );
      const files = await ok<{ filename: string }[]>(
        "GET",
        `/api/repos/${enc}/pulls/${p.number}/files`,
        { auth: bearer(owner) },
      );
      eq(
        files.map((f) => f.filename),
        ["o.txt"],
        "files",
      );
      const cm = await ok<PullComment>(
        "POST",
        `/api/repos/${enc}/pulls/${p.number}/comments`,
        {
          auth: bearer(owner),
          body: {
            body: `${fence}suggestion\nNAME\n${fence}`,
            path: "o.txt",
            line: 2,
          },
        },
      );
      eq(cm.diff_hunk, "@@ -0,0 +1,2 @@\n+owner\n+name", "diff_hunk");
      const ap = await call(
        "POST",
        `/api/repos/${enc}/pulls/${p.number}/suggestions`,
        { auth: bearer(owner), body: { comments: [cm.id] } },
      );
      eq(ap.status, 201, `apply ${ap.text}`);
      const m = await call<MergeResult>(
        "PUT",
        `/api/repos/${enc}/pulls/${p.number}/merge`,
        {
          auth: bearer(owner),
          body: { merge_method: "squash", commit_title: "Add o" },
        },
      );
      eq([m.status, m.json.merge_method], [200, "squash"], `merge ${m.text}`);
      const clone = join(t.tmp, "prs");
      await git(t.tmp, "clone", "-q", ownerRemote, clone);
      eq(
        [
          await git(clone, "log", "-1", "--format=%s"),
          await git(clone, "show", "HEAD:o.txt"),
        ],
        ["Add o", "owner\nNAME"],
        "merged through the engine",
      );
    },
  );

  await check(
    "pulls: an empty -o title= is no title: the commit's subject names the pull request",
    async () => {
      await git(work, "checkout", "-q", "-B", "emptytitle", pr.head.sha);
      writeFileSync(join(work, "g.txt"), "g\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "Add g, titled by its subject");
      await git(
        work,
        "push",
        "-q",
        "-o",
        "topic=empty-title",
        "-o",
        "title=",
        remote(R, alice),
        "HEAD:refs/for/main",
      );
      const open = await ok<Pull[]>("GET", api("/pulls?state=open"), {
        auth: bearer(rita),
      });
      expect(
        open.some((x) => x.title === "Add g, titled by its subject"),
        `titles: ${open.map((x) => x.title).join(" | ")}`,
      );
    },
  );

  await check(
    "pulls: suggestions on a refs/for pull request make a new revision",
    async () => {
      await git(work, "checkout", "-q", "-B", "forpr", pr.head.sha);
      writeFileSync(join(work, "f.txt"), "alpha\nbeta\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "add f");
      await git(
        work,
        "push",
        "-q",
        "-o",
        "topic=sugg-for",
        "-o",
        "title=Add f",
        remote(R, alice),
        "HEAD:refs/for/main",
      );
      const open = await ok<Pull[]>("GET", api("/pulls?state=open"), {
        auth: bearer(rita),
      });
      const p = open.find((x) => x.title === "Add f")!;
      const cm = await ok<PullComment>(
        "POST",
        api(`/pulls/${p.number}/comments`),
        {
          auth: bearer(walt),
          body: {
            body: `${fence}suggestion\nBETA\n${fence}`,
            path: "f.txt",
            line: 2,
          },
        },
      );
      const r = await call<ApplyResult>(
        "POST",
        api(`/pulls/${p.number}/suggestions`),
        {
          auth: bearer(alice),
          body: { comments: [cm.id], commit_message: "Uppercase beta" },
        },
      );
      eq(r.status, 201, `apply ${r.text}`);
      const got = await ok<Pull>("GET", api(`/pulls/${p.number}`), {
        auth: bearer(rita),
      });
      eq([got.head.sha, got.revision], [r.json.sha, 2], "new revision");
      const ls = await git(work, "ls-remote", remote(R, rita));
      expect(
        ls.includes(`${r.json.sha}\trefs/pull/${p.number}/head`),
        "refs/pull/<n>/head moved",
      );
      eq(
        await git(work, "log", "-1", "--format=%s|%cn", r.json.sha).catch(
          async () => {
            await git(
              work,
              "fetch",
              "-q",
              remote(R, alice),
              `refs/pull/${p.number}/head`,
            );
            return git(work, "log", "-1", "--format=%s|%cn", "FETCH_HEAD");
          },
        ),
        `Uppercase beta|${alice.name}`,
        "commit",
      );
    },
  );
}

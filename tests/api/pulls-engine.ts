// Pull requests through the engine (collab-engine): mergeability per method, review comments'
// diff_hunk, and applying ```suggestion blocks as a commit on the head. Run by tests/api/run.ts
// after collab.ts, on its repository (main protected; alice and walt write, rita reads).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, type CollabRepo, type Helpers, type Resp } from "./types.ts";

// The API shapes this file reads (only the fields it reads).
interface Pull {
  number: number;
  title: string;
  head: { sha: string };
  revision: number;
  review_state: string;
  mergeable: boolean | null;
  rebaseable: boolean | null;
  mergeable_state: string;
  changed_files: number | null;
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
  // The gateway's subrequest ceilings read its counter header; serve:system has none, so what's
  // kept is that the call answered.
  const budget = (r: Resp, what: string) =>
    expect(r.status < 300, `${what}: ${r.status} ${r.text}`);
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
      // mergeable is null and the state "unknown" until githost has checked, a moment after the open.
      const r = await t.until(
        () =>
          call<Pull>("GET", api(`/pulls/${pr.number}`), { auth: bearer(rita) }),
        (x) => x.json.mergeable !== null,
        "the pull's mergeability check",
      );
      budget(r, "GET pull");
      const got = r.json;
      eq(
        [got.mergeable, got.rebaseable, got.mergeable_state],
        [true, null, "blocked"],
        "mergeability (rebaseable is always null; the per-method states are gone)",
      );
      // Remembered for list views.
      const listed = must(
        (
          await ok<Pull[]>("GET", api("/pulls?head=acceptance:sugg"), {
            auth: bearer(rita),
          })
        )[0],
        "the pull listed by head",
      );
      eq(
        [listed.number, listed.mergeable],
        [pr.number, true],
        "stored check, in the list",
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
      // A writer's COMMENT review: the reader's one is refused (collab.ts's gap check for it).
      const rv = await ok<{ id: number }>("POST", api(`/pulls/${n}/reviews`), {
        auth: bearer(walt),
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
      // Suggestions' authors get the commit identity githost writes for them: `<id>+<login>@noreply.<host>`,
      // a scoped agent's `/` as `.`.
      const host = new URL(t.BASE).hostname;
      const trailer = (who: { name: string; id: number }) =>
        `Co-authored-by: ${who.name} <${who.id}+${who.name.replace("/", ".")}@noreply.${host}>`;
      expect(
        msg.startsWith("Apply suggestions from code review") &&
          msg.includes(trailer(walt)),
        `message ${msg}`,
      );
      const log = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      const last = log
        .slice(before.length)
        .find((e) => e.ref === "refs/heads/sugg");
      eq(
        [last?.agent, last?.old, last?.new],
        // The ref log keeps the agent's bare name, without the owner prefix.
        [alice.name.split("/").pop(), pr.head.sha, sha],
        "attributed CAS",
      );
      const got = await ok<Pull>("GET", api(`/pulls/${n}`), {
        auth: bearer(rita),
      });
      eq(
        [got.head.sha, got.review_state],
        [sha, "open"],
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
      const ev = await ok<
        {
          type: string;
          actor: { login: string };
          payload: {
            action: string;
            number: number;
            pull_request?: { head: { sha: string } };
          };
        }[]
      >("GET", api("/events?per_page=100"), { auth: bearer(rita) });
      expect(
        !ev.some((e) => e.type === "review.suggestions_applied"),
        "no review.suggestions_applied alias",
      );
      expect(
        ev.some(
          (e) =>
            e.type === "PullRequestEvent" &&
            e.payload.action === "synchronize" &&
            e.payload.number === n &&
            e.actor.login === alice.name,
        ),
        // The feed's pull_request is the pull's number, title and links; the head is on the delivery
        // (docs/api/v3.md, Webhooks: "a synchronize is at the head it pushed") and the pull itself, above.
        "synchronize",
      );
      // The lines changed since: applying again is a conflict, not a silent edit.
      // A gap, unfiled: docs/api/pulls.md says 409 for an outdated suggestion; pulls-suggest.ts:171 answers 422.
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
      const owner = await t.mk("pe", "user");
      const made = await ok<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        {
          auth: bearer(owner),
          body: { name: "prs" },
        },
      );
      const enc = made.full_name;
      const ownerRemote = remote(made.full_name, owner);
      await git(work, "checkout", "-q", "-B", "on-main", pr.head.sha);
      await git(work, "push", "-q", ownerRemote, "HEAD:refs/heads/main");
      await git(work, "checkout", "-q", "-B", "topic");
      writeFileSync(join(work, "o.txt"), "owner\nname\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "add o");
      await git(work, "push", "-q", ownerRemote, "topic");
      const p = await ok<Pull>("POST", `/api/v3/repos/${enc}/pulls`, {
        auth: bearer(owner),
        body: { title: "Add o", head: "topic", base: "main" },
      });
      // mergeable and the size are null until githost has checked, a moment after the open.
      const got = await t.until(
        () =>
          ok<Pull>("GET", `/api/v3/repos/${enc}/pulls/${p.number}`, {
            auth: bearer(owner),
          }),
        (x) => x.mergeable !== null && x.changed_files !== null,
        "the new pull's check",
      );
      eq(
        [got.mergeable, got.mergeable_state, got.changed_files],
        [true, "clean", 1],
        "mergeability and size",
      );
      const files = await ok<{ filename: string }[]>(
        "GET",
        `/api/v3/repos/${enc}/pulls/${p.number}/files`,
        { auth: bearer(owner) },
      );
      eq(
        files.map((f) => f.filename),
        ["o.txt"],
        "files",
      );
      const cm = await ok<PullComment>(
        "POST",
        `/api/v3/repos/${enc}/pulls/${p.number}/comments`,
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
        `/api/v3/repos/${enc}/pulls/${p.number}/suggestions`,
        { auth: bearer(owner), body: { comments: [cm.id] } },
      );
      eq(ap.status, 201, `apply ${ap.text}`);
      const m = await call<MergeResult>(
        "PUT",
        `/api/v3/repos/${enc}/pulls/${p.number}/merge`,
        {
          auth: bearer(owner),
          body: { merge_method: "squash", commit_title: "Add o" },
        },
      );
      eq(m.status, 200, `merge ${m.text}`);
      eq(
        (
          await ok<{ merge_method: string }>(
            "GET",
            `/api/v3/repos/${enc}/pulls/${p.number}`,
            { auth: bearer(owner) },
          )
        ).merge_method,
        "squash",
        "merged by squash",
      );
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
      eq(got.head.sha, r.json.sha, "new revision's head");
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

// Collab's routes at their worst cases, for the subrequest audit (tests/api/audit.ts): full pages
// (per_page=100), the most labels, assignees and requested reviewers, bodies with the most
// references, a pull request of 120 commits and 300 files under 51 code-owner sets with every
// protection rule on, 100 review threads, and a merge that brings 120 "Fixes #n" commits to the
// default branch (the collab queue's push job at MAX_PUSH_COMMITS). Run after collab.ts; the
// counts are recorded by run.ts's call() and checked by collabAuditCheck(). /api/graphql's
// operations over these routes are audited in tests/api/graphql.ts (GRAPHQL_CEILINGS).
import { mkdirSync, writeFileSync } from "node:fs";
import { unthrottle } from "./unthrottle.ts";
import { dirname, join } from "node:path";
import { must, type Helpers, type Principal } from "./types.ts";

// The API shapes this file reads (only the fields it reads).
interface Account {
  name: string;
  token: string;
}
interface Numbered {
  number: number;
}
interface Ided {
  id: number;
}
interface CodeOwners {
  sets: { pattern: string; paths: number; sample: string[] }[];
  truncated: boolean;
  unowned: number;
  unowned_sample: string[];
}

export async function collabAudit(t: Helpers) {
  const { check, ok, call, git, eq, bearer, remote, mk, tmp, R } = t;
  const expect: Helpers["expect"] = t.expect;
  await check(
    "collab: worst cases for the subrequest audit (full pages, most labels/assignees/refs, 300 files, 51 owner sets, 100 threads, a 120-commit merge)",
    async () => {
      const W = `${R}-audit`;
      const v3 = (p: string) => `/api/v3/repos/acceptance/${W}${p}`;
      const legacy = (p: string) => `/api/repos/${W}${p}`;
      const people: Principal[] = [];
      for (let i = 0; i < 10; i++) people.push(await mk(`aud${i}`));
      // 100 comments and 100 issues in a burst: past the secondary limit (tests/api/unthrottle.ts).
      await unthrottle(call, ...people.map((p) => p.name));
      const alice = must(people[0], "alice");
      const walt = must(people[1], "walt");
      const reader = await mk("audr");
      await ok("POST", "/api/repos", {
        body: {
          name: W,
          writers: people.map((p) => p.name),
          readers: [reader.name],
        },
      });
      const w = join(tmp, "audit");
      await git(tmp, "init", "-q", "-b", "main", w);
      const put = (f: string, s: string) => {
        mkdirSync(dirname(join(w, f)), { recursive: true });
        writeFileSync(join(w, f), s);
      };
      // 51 owner sets (more than githost lists: truncated), one directory each.
      put(
        "CODEOWNERS",
        Array.from(
          { length: 51 },
          (_, i) =>
            `/d${i}/ @${must(people[i % 10], `person ${i % 10}`).name} @acceptance/team${i}`,
        ).join("\n") + "\n",
      );
      put("README.md", "audit\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "first");
      await git(w, "push", "-q", remote(W, alice), "main");

      // Labels, a milestone, and 100 issues, each body naming MAX_REFS (20) issues.
      for (let i = 0; i < 30; i++)
        await ok("POST", v3("/labels"), {
          auth: bearer(alice),
          body: { name: `l${i}`, color: "aaaaaa" },
        });
      await ok("POST", v3("/milestones"), {
        auth: bearer(alice),
        body: { title: "m1" },
      });
      const refs = (from: number) =>
        Array.from({ length: 20 }, (_, i) => `#${from + i}`).join(" ");
      const issues: number[] = [];
      for (let i = 0; i < 100; i++)
        issues.push(
          (
            await ok<Numbered>("POST", v3("/issues"), {
              auth: bearer(alice),
              body: {
                title: `i${i}`,
                body: `${refs(1)} @${walt.name}`,
                labels: ["l0", "l1", "l2"],
                assignees: people.map((p) => p.name),
                milestone: 1,
              },
            })
          ).number,
        );
      const n1 = issues[0];
      await ok("POST", v3(`/issues/${n1}/labels`), {
        auth: bearer(alice),
        body: { labels: Array.from({ length: 30 }, (_, i) => `l${i}`) },
      });
      for (let i = 0; i < 100; i++)
        await ok("POST", v3(`/issues/${n1}/comments`), {
          auth: bearer(walt),
          body: { body: `${refs(1)} @${alice.name}` },
        });
      await ok("PATCH", v3(`/issues/${n1}`), {
        auth: bearer(alice),
        body: {
          body: refs(21),
          labels: Array.from({ length: 30 }, (_, i) => `l${i}`),
          assignees: people.map((p) => p.name),
        },
      });
      for (const p of [v3, legacy]) {
        await ok("GET", p("/issues?state=all&per_page=100"), {
          auth: bearer(reader),
        });
        await ok("GET", p("/issues?state=all&per_page=100&page=2"), {
          auth: bearer(reader),
        });
        await ok("GET", p(`/issues/${n1}`), { auth: bearer(reader) });
        await ok("GET", p(`/issues/${n1}/comments?per_page=100`), {
          auth: bearer(reader),
        });
        await ok("GET", p("/issues/comments?per_page=100"), {
          auth: bearer(reader),
        });
        await ok("GET", p("/labels?per_page=100"), { auth: bearer(reader) });
        await ok("GET", p("/milestones?state=all&per_page=100"), {
          auth: bearer(reader),
        });
        await ok("GET", p("/assignees?per_page=100"), { auth: bearer(reader) });
        // The issue page's bundles: 100 comments naming 20 issues each, 30 labels, 10 assignees;
        // the conversation's window with a Load more slice (head, slice and tail in one call).
        await ok("GET", p(`/issues/${n1}/page`), { auth: bearer(reader) });
        await ok("GET", p(`/issues/${n1}/page?timeline_from=50`), {
          auth: bearer(reader),
        });
        await ok("GET", p(`/issues/${n1}/lists`), { auth: bearer(reader) });
      }
      await ok("GET", v3(`/issues/${n1}/timeline?per_page=100`), {
        auth: bearer(reader),
      });
      await ok("GET", v3(`/issues/${n1}/events?per_page=100`), {
        auth: bearer(reader),
      });

      // Every protection rule on main.
      await ok("PUT", v3("/branches/main/protection"), {
        body: {
          required_status_checks: {
            strict: true,
            contexts: Array.from({ length: 10 }, (_, i) => `ctx${i}`),
          },
          enforce_admins: false,
          required_pull_request_reviews: {
            required_approving_review_count: 6,
            dismiss_stale_reviews: true,
            require_code_owner_reviews: true,
            require_last_push_approval: true,
          },
          restrictions: null,
          required_conversation_resolution: true,
        },
      });
      await ok("GET", v3("/branches/main/protection"));
      await ok("GET", v3("/rules/branches/main"), { auth: bearer(reader) });

      // 120 commits touching 300 files in all 51 owned directories, each closing an issue.
      await git(w, "checkout", "-q", "-b", "big");
      for (let c = 0; c < 120; c++) {
        for (let f = 0; f < (c < 119 ? 2 : 62); f++)
          put(`d${(c * 2 + f) % 51}/f${c}-${f}.txt`, `${c}\n`);
        await git(w, "add", ".");
        await git(w, "commit", "-qm", `c${c}\n\nFixes #${issues[c % 100]}`);
      }
      await git(w, "push", "-q", remote(W, alice), "big");
      const pr = await ok<Numbered>("POST", v3("/pulls"), {
        auth: bearer(alice),
        body: {
          title: "big",
          head: "big",
          base: "main",
          body: `${refs(1)} closes #${n1}`,
        },
      });
      const n = pr.number;
      await ok("POST", v3(`/pulls/${n}/requested_reviewers`), {
        auth: bearer(alice),
        body: { reviewers: people.slice(1).map((p) => p.name) },
      });
      // 100 review threads in one review, then replies and resolutions.
      // 51 sets: githost lists 50 and says truncated; each listed set still counts its own paths
      // exactly (5 or 6 here, all 300 decided), and the paths of the one left out are in no count.
      const co = (
        await ok<{ code_owners?: CodeOwners | undefined }>(
          "GET",
          v3(`/pulls/${n}`),
          {
            auth: bearer(reader),
          },
        )
      ).code_owners;
      const per: Record<string, number> = {};
      for (let c = 0; c < 120; c++)
        for (let f = 0; f < (c < 119 ? 2 : 62); f++)
          per[`/d${(c * 2 + f) % 51}/`] =
            (per[`/d${(c * 2 + f) % 51}/`] ?? 0) + 1;
      eq(
        [co?.sets.length, co?.truncated, co?.unowned, co?.unowned_sample],
        [50, true, 0, []],
        "50 sets, truncated, none unowned",
      );
      const owners = must(co, "the pull request's code_owners");
      const off = owners.sets.filter(
        (x) =>
          x.paths !== per[x.pattern] ||
          x.sample.length !== 3 ||
          !x.sample.every((p) => `/${p}`.startsWith(x.pattern)),
      );
      eq(off, [], "each listed set's count and sample");
      const left = Object.keys(per).filter(
        (k) => !owners.sets.some((x) => x.pattern === k),
      );
      const leftOut = must(left[0], "the left-out set");
      eq(
        [
          left.length,
          owners.sets.reduce((a, x) => a + x.paths, 0) +
            must(per[leftOut], "the left-out set's count"),
        ],
        [1, 300],
        "the left-out set holds the rest",
      );
      const files = await ok<unknown[]>(
        "GET",
        v3(`/pulls/${n}/files?per_page=100&page=3`),
        { auth: bearer(reader) },
      );
      expect(files.length > 0, "page 3 of the files");
      const head = (
        await ok<{ head: { sha: string } }>("GET", v3(`/pulls/${n}`), {
          auth: bearer(reader),
        })
      ).head.sha;
      const all: { filename: string }[] = [];
      for (let pg = 1; pg <= 3; pg++)
        all.push(
          ...(await ok<{ filename: string }[]>(
            "GET",
            v3(`/pulls/${n}/files?per_page=100&page=${pg}`),
            { auth: bearer(reader) },
          )),
        );
      const rv = await ok<Ided>("POST", v3(`/pulls/${n}/reviews`), {
        auth: bearer(walt),
        body: {
          commit_id: head,
          event: "COMMENT",
          body: refs(1),
          comments: all.slice(0, 100).map((f) => ({
            path: f.filename,
            line: 1,
            side: "RIGHT",
            // A reference, a mention and a commit id: every lookup the bodies' HTML makes.
            body: `note ${refs(1)} @${alice.name} ${head.slice(0, 7)}`,
          })),
        },
      });
      const threads = await ok<Ided[]>(
        "GET",
        v3(`/pulls/${n}/threads?per_page=100`),
        { auth: bearer(reader) },
      );
      eq(threads.length, 100, "100 threads");
      const thread = must(threads[0], "the first thread");
      await ok("POST", v3(`/pulls/${n}/comments/${thread.id}/replies`), {
        auth: bearer(alice),
        body: { body: refs(1) },
      });
      await ok("PUT", v3(`/pulls/${n}/threads/${thread.id}/resolution`), {
        auth: bearer(alice),
      });
      await ok("DELETE", v3(`/pulls/${n}/threads/${thread.id}/resolution`), {
        auth: bearer(alice),
      });
      await ok("GET", v3(`/pulls/${n}/threads/${thread.id}`), {
        auth: bearer(reader),
      });
      for (const p of [v3, legacy]) {
        await ok("GET", p(`/pulls/${n}`), { auth: bearer(walt) });
        // The pull request page's bundles: 300 files, 51 owner sets, 100 threads, every rule on.
        await ok("GET", p(`/pulls/${n}/page`), { auth: bearer(walt) });
        await ok("GET", p(`/pulls/${n}/view`), { auth: bearer(walt) });
        await ok("GET", p(`/issues/${n}/page`), { auth: bearer(walt) });
        await ok("GET", p("/pulls?state=all&per_page=100"), {
          auth: bearer(reader),
        });
        await ok("GET", p(`/pulls/${n}/commits?per_page=100&page=2`), {
          auth: bearer(reader),
        });
        await ok("GET", p(`/pulls/${n}/files?per_page=100`), {
          auth: bearer(reader),
        });
        await ok("GET", p(`/pulls/${n}/comments?per_page=100`), {
          auth: bearer(reader),
        });
        await ok("GET", p("/pulls/comments?per_page=100"), {
          auth: bearer(reader),
        });
        await ok("GET", p(`/pulls/${n}/reviews?per_page=100`), {
          auth: bearer(reader),
        });
        await ok(
          "GET",
          p(`/pulls/${n}/reviews/${rv.id}/comments?per_page=100`),
          { auth: bearer(reader) },
        );
        await ok("GET", p(`/pulls/${n}/requested_reviewers`), {
          auth: bearer(reader),
        });
      }
      // The rest of the routes, once each (their cost doesn't depend on size).
      const n2 = issues[1];
      await ok("GET", v3(`/issues/${n2}/labels?per_page=100`), {
        auth: bearer(reader),
      });
      await ok("PUT", v3(`/issues/${n2}/labels`), {
        auth: bearer(alice),
        body: { labels: ["l3", "l4"] },
      });
      await ok("DELETE", v3(`/issues/${n2}/labels`), { auth: bearer(alice) });
      await ok("PUT", v3(`/issues/${n2}/lock`), {
        auth: bearer(alice),
        body: {},
      });
      await call("DELETE", v3(`/issues/${n2}/lock`), { auth: bearer(alice) });
      await ok("GET", v3(`/issues/${n2}/reactions`), { auth: bearer(reader) });
      const ic = must(
        (
          await ok<Ided[]>("GET", v3(`/issues/${n1}/comments?per_page=1`), {
            auth: bearer(reader),
          })
        )[0],
        "an issue comment",
      );
      const icr = await ok<Ided>(
        "POST",
        v3(`/issues/comments/${ic.id}/reactions`),
        { auth: bearer(alice), body: { content: "heart" } },
      );
      await ok("GET", v3(`/issues/comments/${ic.id}/reactions`), {
        auth: bearer(reader),
      });
      await call(
        "DELETE",
        v3(`/issues/comments/${ic.id}/reactions/${icr.id}`),
        { auth: bearer(alice) },
      );
      await ok("POST", v3("/labels"), {
        auth: bearer(alice),
        body: { name: "gone", color: "000000" },
      });
      await call("DELETE", v3("/labels/gone"), { auth: bearer(alice) });
      await ok("PATCH", v3("/milestones/1"), {
        auth: bearer(alice),
        body: { description: refs(1) },
      });
      const ms = await ok<Numbered>("POST", v3("/milestones"), {
        auth: bearer(alice),
        body: { title: "m2" },
      });
      await call("DELETE", v3(`/milestones/${ms.number}`), {
        auth: bearer(alice),
      });
      await ok("GET", v3(`/pulls/${n}/reviews/${rv.id}`), {
        auth: bearer(reader),
      });
      await ok("PUT", v3(`/pulls/${n}/reviews/${rv.id}`), {
        auth: bearer(walt),
        body: { body: refs(1) },
      });
      const pc = must(
        (
          await ok<Ided[]>("GET", v3(`/pulls/${n}/comments?per_page=1`), {
            auth: bearer(reader),
          })
        )[0],
        "a review comment",
      );
      await ok("GET", v3(`/pulls/comments/${pc.id}`), { auth: bearer(reader) });
      await ok("PATCH", v3(`/pulls/comments/${pc.id}`), {
        auth: bearer(walt),
        body: { body: refs(1) },
      });
      await ok("POST", v3(`/pulls/comments/${pc.id}/reactions`), {
        auth: bearer(alice),
        body: { content: "+1" },
      });
      await ok("GET", v3(`/pulls/comments/${pc.id}/reactions`), {
        auth: bearer(reader),
      });
      await call("DELETE", v3(`/pulls/comments/${pc.id}`), {
        auth: bearer(walt),
      });

      // Approvals from six (stale-dismissing), then a merge every rule blocks, then one that goes.
      for (const p of people.slice(1, 7))
        await ok("POST", v3(`/pulls/${n}/reviews`), {
          auth: bearer(p),
          body: { event: "APPROVE", body: refs(1) },
        });
      const blocked = await call("PUT", v3(`/pulls/${n}/merge`), {
        auth: bearer(walt),
        body: { merge_method: "merge" },
      });
      eq(blocked.status, 405, `blocked merge ${blocked.text}`);
      // What the old …/reviews reads (removed in v0.3.0) measured here: the pull with six
      // approvals and every rule blocking, its list, and the cross-repository list, a full page.
      await ok("GET", legacy(`/pulls/${n}`), { auth: bearer(reader) });
      await ok("GET", legacy("/pulls?state=all&per_page=100"), {
        auth: bearer(reader),
      });
      await ok("GET", "/api/pulls?state=all&limit=100", {
        auth: bearer(reader),
      });
      // An administrator merges past the rules (enforce_admins off): 120 commits reach main.
      const m = await call("PUT", v3(`/pulls/${n}/merge`), {
        body: { merge_method: "merge" },
      });
      eq(m.status, 200, `admin merge ${m.text}`);
      // The push job runs on the collab queue; wait for it to close the issues its commits fix.
      let closed = 0;
      for (let i = 0; i < 80 && closed === 0; i++) {
        closed = (
          await ok<unknown[]>("GET", v3(`/issues?state=closed&per_page=100`), {
            auth: bearer(reader),
          })
        ).length;
        if (closed === 0) await new Promise((r) => setTimeout(r, 250));
      }
      expect(closed > 0, "the merge's Fixes closed issues (queue)");

      // A public repository's issue naming issues in four other repositories: the queue's
      // cross_reference_out job records at most MAX_FOREIGN_REFS (3) of them.
      const ana = await ok<Account>("POST", "/api/users", {
        body: { login: `aud-ana-${R}` },
      });
      const repos: string[] = [];
      for (const name of ["pub", "t1", "t2", "t3", "t4"]) {
        const made = await ok<{ full_name: string }>("POST", "/api/repos", {
          auth: bearer(ana),
          body: { owner: ana.name, name, visibility: "public" },
        });
        repos.push(made.full_name);
      }
      for (const full of repos.slice(1))
        await ok("POST", `/api/v3/repos/${full}/issues`, {
          auth: bearer(ana),
          body: { title: "target" },
        });
      await ok("POST", `/api/v3/repos/${repos[0]}/issues`, {
        auth: bearer(ana),
        body: {
          title: "names four",
          body: repos
            .slice(1)
            .map((f) => `${f}#1`)
            .join(" "),
        },
      });
      let xref = false;
      for (let i = 0; i < 80 && !xref; i++) {
        xref = (
          await ok<{ event: string }[]>(
            "GET",
            `/api/v3/repos/${repos[1]}/issues/1/timeline`,
            { auth: bearer(ana) },
          )
        ).some((e) => e.event === "cross-referenced");
        if (!xref) await new Promise((r) => setTimeout(r, 250));
      }
      expect(xref, "cross-referenced from another repository (queue)");
    },
  );

  await check(
    "collab: conversations at their worst cases for the audit (a taken name retried, a moved file re-read)",
    async () => {
      const C = `${R}-conv-audit`;
      const writer = await mk("audconv");
      await ok("POST", "/api/repos", {
        body: { name: C, writers: [writer.name], readers: [] },
      });
      const w = join(tmp, "conv-audit");
      await git(tmp, "init", "-q", "-b", "main", w);
      const put = (f: string, s: string) => {
        mkdirSync(dirname(join(w, f)), { recursive: true });
        writeFileSync(join(w, f), s);
      };
      const day = new Date().toISOString().slice(0, 10);
      put(".githost/config", "status: STATUS.md\nissues: issues/\n");
      put("STATUS.md", "# Audit\n");
      put("issues/a.md", "---\nstate: todo\n---\n# A\n");
      // Taken names: the next comment and the next issue each retry once.
      put(`issues/a/${day}-${writer.name}.md`, "First.\n");
      put("issues/b.md", "# B\n");
      // A checklist item whose child's name is taken: promote retries once with the next.
      put("issues/c.md", "# C\n\n- [ ] Child\n");
      put("issues/child.md", "# Child\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "conversations");
      await git(w, "push", "-q", remote(C, writer), "main");
      const api = `/api/repos/${C}/conversations`;
      const subject = encodeURIComponent("file:issues/a.md");
      const as = { auth: bearer(writer) };
      for (let i = 0; i < 100; i++) {
        if ((await call("GET", `${api}/${subject}`, as)).status === 200) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      eq((await call("GET", `${api}?state=all`, as)).status, 200, "list");
      eq((await call("GET", `${api}/${subject}`, as)).status, 200, "read");
      eq(
        (
          await call("POST", `${api}/${subject}/entries`, {
            ...as,
            body: { markdown: "x" },
          })
        ).status,
        201,
        "comment, its name taken once",
      );
      eq(
        (await call("POST", api, { ...as, body: { title: "B" } })).status,
        201,
        "open, its name taken once",
      );
      eq(
        (
          await call("PATCH", `${api}/${subject}`, {
            ...as,
            body: { state: "closed" },
          })
        ).status,
        200,
        "close",
      );
      eq(
        (
          await call(
            "POST",
            `${api}/${encodeURIComponent("file:issues/c.md")}/promote`,
            { ...as, body: { item: "Child" } },
          )
        ).status,
        201,
        "promote, the child's name taken once",
      );
      // A comment edited, then deleted: its file read and committed (a moved file re-read once at worst).
      const entry = `${api}/${subject}/entries/${encodeURIComponent(`${day}-${writer.name}.md`)}`;
      eq(
        (
          await call("PATCH", entry, {
            ...as,
            body: { markdown: "First, edited." },
          })
        ).status,
        200,
        "a comment edited",
      );
      eq((await call("DELETE", entry, as)).status, 200, "a comment deleted");
      // The issue file by its number through GitHub's issue routes: each misses the database, then
      // reads the file (docs/api/record.md "Numbers for issue files"); writes go through its conversation.
      const conv = await ok<{ subject: { number: number | null } }>(
        "GET",
        `${api}/${subject}`,
        as,
      );
      const n = must(conv.subject.number ?? undefined, "issues/a.md's number");
      const issue = `/api/repos/${C}/issues/${n}`;
      eq((await call("GET", issue, as)).status, 200, "the file by number");
      eq(
        (await call("GET", `${issue}/comments`, as)).status,
        200,
        "its comments",
      );
      const y = await call<{ id: number }>("POST", `${issue}/comments`, {
        ...as,
        body: { body: "y" },
      });
      eq(y.status, 201, "a comment by number");
      // The comment file by its REST id: read, edited and deleted through its conversation.
      const byId = `/api/repos/${C}/issues/comments/${y.json.id}`;
      eq((await call("GET", byId, as)).status, 200, "the comment file by id");
      eq(
        (await call("PATCH", byId, { ...as, body: { body: "y, edited" } }))
          .status,
        200,
        "edited by id",
      );
      eq((await call("DELETE", byId, as)).status, 204, "deleted by id");
      eq(
        (await call("PATCH", issue, { ...as, body: { state: "open" } })).status,
        200,
        "reopened by number",
      );
      eq(
        (await call("GET", `/api/repos/${C}/issues?state=all`, as)).status,
        200,
        "listed beside the database's issues",
      );
      // Projects, the board and an issue folder's schema and counts: each one Repo DO read; making
      // a project, its target and one commit.
      const repo = `/api/repos/${C}`;
      for (const r of [
        "projects",
        "projects?path=",
        "board",
        "issues/schema",
        "issues/counts",
      ])
        eq((await call("GET", `${repo}/${r}`, as)).status, 200, r);
      eq(
        (
          await call("POST", `${repo}/projects`, {
            ...as,
            body: { name: "Audit project" },
          })
        ).status,
        201,
        "a project",
      );
    },
  );
}

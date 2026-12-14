// Watches (apps/gateway/src/watches/store.ts, docs/api/record.md "Watches"), end to end through
// real git pushes and server-side commits on a real serve: an agent watches AGENTS.md, another
// agent's push rings it once (reason `watch`, one thread per watch), later pushes only widen that
// thread, its own push never rings it, reading the thread re-arms it, a watch on a branch hears
// only that branch, and a reader can watch too. Read markers (PUT /user/marks) only move forward.
// The routes' subrequests are held by tests/api/audit.ts and budget.ts; the ring's (the notify
// queues' invocations, from serve's audit log) here: a push adds none of its own.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";
import { NOTIFIED_MS } from "./waits.ts";

interface WatchOut {
  id: string;
  paths: string[];
  ref: string | null;
  branch: string | null;
  repository: { full_name: string };
  last_rang_at: string | null;
}
interface Thread {
  id: string;
  reason: string;
  unread: boolean;
  updated_at: string;
  repository: { full_name: string } | null;
  subject: { title: string; url: string; type: string };
  watch?: {
    id: string;
    before: string;
    after: string;
    paths: string[];
    total: number;
  };
}
interface Mark {
  thing: string;
  at: string;
  previous: string | null;
}

export async function run(t: Helpers) {
  const { check, ok, call, git, eq, bearer, remote, mk, tmp, R: base } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `wt-${base}`;
  const V = `/api/v3/repos/acceptance/${R}`;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const poll = async <T>(
    f: () => Promise<T>,
    done: (v: T) => boolean,
    what: string,
    ms = 30_000,
  ): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (done(v)) return v;
      if (Date.now() - t0 > ms)
        throw new Error(
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 600)}`,
        );
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  const wa = await mk("wt-a");
  const wb = await mk("wt-b");
  const reader = await mk("wt-r");
  const outsider = await mk("wt-o");
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [wa.name, wb.name], readers: [reader.name] },
  });
  const work = join(tmp, "wt");
  await git(tmp, "init", "-q", "-b", "main", work);
  const put = (f: string, s: string) => {
    mkdirSync(join(work, f, ".."), { recursive: true });
    writeFileSync(join(work, f), s);
  };
  put("AGENTS.md", "# Rules\n");
  put("src/x.ts", "export const x = 1;\n");
  put("docs/plan.md", "# Plan\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(R, wa), "main");
  /** Change `files` on `branch` and push it as `who`; the new tip. */
  const push = async (
    who: { name: string; token: string },
    files: string[],
    branch = "main",
  ) => {
    await git(work, "checkout", "-q", branch);
    for (const f of files) put(f, `${f} ${Math.random()}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `change ${files.join(", ")}`);
    await git(work, "push", "-q", remote(R, who), branch);
    return git(work, "rev-parse", "HEAD");
  };
  const threads = (a: { token: string }) =>
    ok<Thread[]>("GET", "/api/v3/notifications?all=true&reason=watch", as(a));
  const threadOf = (id: string) => (l: Thread[]) =>
    l.find(
      (x) =>
        x.repository?.full_name === `acceptance/${R}` && x.watch?.id === id,
    );

  await check(
    "watches: PUT makes a watch (201, then 200), refusing bad ids, globs and strangers; GET lists it here and in /user/watches",
    async () => {
      const r = await call<WatchOut>("PUT", `${V}/watches/rules`, {
        ...as(wa),
        body: { paths: ["AGENTS.md"] },
      });
      eq(r.status, 201, `PUT: ${r.text}`);
      eq(r.json.paths, ["AGENTS.md"], "paths");
      eq(r.json.ref, null, "ref: the default branch");
      eq(r.json.last_rang_at, null, "never rang");
      const again = await call<WatchOut>("PUT", `${V}/watches/rules`, {
        ...as(wa),
        body: { paths: ["AGENTS.md"] },
      });
      eq(again.status, 200, `PUT again: ${again.text}`);
      for (const [id, body, what] of [
        ["-bad", { paths: ["AGENTS.md"] }, "an id starting with '-'"],
        ["ok", { paths: [] }, "no paths"],
        ["ok", { paths: ["../x"] }, "a path with .."],
        ["ok", { paths: ["a**b"] }, "** inside a segment"],
      ] as [string, unknown, string][]) {
        const bad = await call("PUT", `${V}/watches/${id}`, {
          ...as(wa),
          body,
        });
        eq(bad.status, 422, `${what}: ${bad.text}`);
      }
      const stranger = await call("PUT", `${V}/watches/x`, {
        ...as(outsider),
        body: { paths: ["AGENTS.md"] },
      });
      eq(stranger.status, 404, `an outsider: ${stranger.text}`);
      // A reader may watch: it's their attention, not a write.
      const rd = await call<WatchOut>("PUT", `${V}/watches/plans`, {
        ...as(reader),
        body: { paths: ["docs/"], ref: "main" },
      });
      eq(rd.status, 201, `a reader's watch: ${rd.text}`);
      eq(rd.json.paths, ["docs/**"], "a trailing / is everything under it");
      eq(rd.json.ref, "refs/heads/main", "a named ref");
      const here = await ok<WatchOut[]>("GET", `${V}/watches`, as(wa));
      eq(
        here.map((w) => w.id),
        ["rules"],
        "GET …/watches: the caller's own only",
      );
      const mine = await ok<WatchOut[]>("GET", "/api/v3/user/watches", as(wa));
      expect(
        mine.some(
          (w) =>
            w.id === "rules" && w.repository.full_name === `acceptance/${R}`,
        ),
        `GET /user/watches: ${JSON.stringify(mine)}`,
      );
    },
  );

  let first = "";
  await check(
    "watches: another agent's push rings the watcher once (reason watch, its own thread), naming the paths it matched",
    async () => {
      const before = await git(work, "rev-parse", "HEAD");
      const tip = await push(wb, ["AGENTS.md", "src/x.ts"]);
      const th = threadOf("rules")(
        await poll(
          () => threads(wa),
          (l) => threadOf("rules")(l) !== undefined,
          "wa's watch thread",
        ),
      )!;
      eq(th.reason, "watch", "reason");
      eq(th.unread, true, "unread");
      eq(th.subject.title, "AGENTS.md changed on main", "title");
      expect(
        th.subject.url.endsWith(`/compare/${before}...${tip}`),
        `url: ${th.subject.url}`,
      );
      eq(th.watch?.paths, ["AGENTS.md"], "only the matched path");
      first = th.updated_at;
      const mine = await ok<WatchOut[]>("GET", "/api/v3/user/watches", as(wa));
      expect(
        mine.find((w) => w.id === "rules")?.last_rang_at !== null,
        `last_rang_at set: ${JSON.stringify(mine)}`,
      );
    },
  );

  await check(
    "watches: while unread, later pushes only widen the thread (no new ring); the watcher's own push never rings",
    async () => {
      const start = (await threads(wa)).find((x) => x.watch?.id === "rules")!
        .watch!.before;
      // wa's own change to AGENTS.md: nothing for wa.
      await push(wa, ["AGENTS.md"]);
      // Then wb's, to AGENTS.md and the reader's docs: wa's thread widens, the reader's rings.
      const tip = await push(wb, ["AGENTS.md", "docs/plan.md"]);
      await poll(
        () => threads(reader),
        (l) => threadOf("plans")(l) !== undefined,
        "the reader's ring",
      );
      const th = threadOf("rules")(
        await poll(
          () => threads(wa),
          (l) => threadOf("rules")(l)?.watch?.after === tip,
          "wa's thread widened",
        ),
      )!;
      eq(th.unread, true, "still unread");
      eq(th.updated_at, first, "its time kept: it didn't ring again");
      eq(th.watch?.before, start, "the range starts where it first rang");
      const all = (await threads(wa)).filter((x) => x.watch?.id === "rules");
      eq(all.length, 1, "one thread per watch");
    },
  );

  await check(
    "watches: reading the thread re-arms it: a server-side commit by another agent rings again",
    async () => {
      const th = (await threads(wa)).find((x) => x.watch?.id === "rules")!;
      const r = await call(
        "PATCH",
        `/api/v3/notifications/threads/${th.id}`,
        as(wa),
      );
      eq(r.status, 205, "PATCH thread");
      await git(work, "checkout", "-q", "main");
      const tip = await git(work, "rev-parse", "HEAD");
      await ok("POST", `${V}/files`, {
        ...as(wb),
        body: {
          expect: tip,
          message: "Rules: one more",
          edits: [{ path: "AGENTS.md", content: "# Rules\n\nOne more.\n" }],
        },
      });
      await git(work, "pull", "-q", "--ff-only", remote(R, wa), "main");
      const again = threadOf("rules")(
        await poll(
          () => threads(wa),
          (l) => threadOf("rules")(l)?.unread === true,
          "wa's watch rang again",
        ),
      )!;
      expect(
        again.updated_at > first,
        `a new ring: ${again.updated_at} > ${first}`,
      );
      eq(again.watch?.before, tip, "the range starts afresh");
    },
  );

  await check(
    "watches: a watch on a branch hears that branch only",
    async () => {
      await ok("PUT", `${V}/watches/feature`, {
        ...as(wa),
        body: { paths: ["src/*.ts"], ref: "feature" },
      });
      await git(work, "checkout", "-q", "-b", "feature");
      await git(work, "push", "-q", remote(R, wb), "feature");
      await git(work, "checkout", "-q", "main");
      // On main: the src watch is on feature, so only `rules` could hear (and this doesn't touch it).
      await push(wb, ["src/x.ts"]);
      const tip = await push(wb, ["src/y.ts"], "feature");
      const th = threadOf("feature")(
        await poll(
          () => threads(wa),
          (l) => threadOf("feature")(l) !== undefined,
          "the branch watch",
        ),
      )!;
      eq(th.subject.title, "src/y.ts changed on feature", "title");
      eq(th.watch?.after, tip, "feature's push, not main's");
    },
  );

  await check(
    "watches: DELETE removes it (204, then 404); GET /notifications?reason=watch lists only watch threads",
    async () => {
      const d = await call("DELETE", `${V}/watches/feature`, as(wa));
      eq(d.status, 204, "DELETE");
      const d2 = await call("DELETE", `${V}/watches/feature`, as(wa));
      eq(d2.status, 404, "DELETE again");
      const mine = await ok<WatchOut[]>("GET", "/api/v3/user/watches", as(wa));
      expect(
        !mine.some((w) => w.id === "feature"),
        `gone from /user/watches: ${JSON.stringify(mine)}`,
      );
      expect(
        (await threads(wa)).every((x) => x.reason === "watch"),
        "reason=watch filters",
      );
    },
  );

  await check(
    "watches: the ring's queue invocations stay within their bounds (notify ≤ 14, notify-deliver ≤ 10: one Inbox call per delivery)",
    async () => {
      const log = join(tmp, "serve.log");
      if (!existsSync(log)) return; // a host this run didn't start: its log isn't here
      const most = new Map<string, number>();
      for (const m of readFileSync(log, "utf8").matchAll(
        /audit queue (githost-notify(?:-deliver)?)(?:-\d+)?(?:-preview)? \S+ (\d+)/g,
      )) {
        const [, q = "", n = "0"] = m;
        most.set(q, Math.max(most.get(q) ?? 0, Number(n)));
      }
      expect(
        most.has("githost-notify-deliver"),
        `deliveries seen: ${JSON.stringify([...most])}`,
      );
      for (const [q, ceiling] of [
        ["githost-notify", 14],
        ["githost-notify-deliver", 10],
      ] as [string, number][])
        expect(
          (most.get(q) ?? 0) <= ceiling,
          `${q}: ${most.get(q)} subrequests, ceiling ${ceiling}`,
        );
    },
  );

  await check(
    "watches: reordering is quiet: a rank-only edit to an issue file rings no one; a move to another column rings; a rank and body edit rings",
    async () => {
      const B = `wt-board-${base}`;
      const VB = `/api/v3/repos/acceptance/${B}`;
      await ok("POST", "/api/repos", {
        body: { name: B, writers: [wa.name, wb.name], readers: [] },
      });
      const bw = join(tmp, "wt-board");
      await git(tmp, "init", "-q", "-b", "main", bw);
      const bput = (f: string, s: string) => {
        mkdirSync(join(bw, f, ".."), { recursive: true });
        writeFileSync(join(bw, f), s);
      };
      const card = (state: string, rank: string, body = "") =>
        `---\nstate: ${state}\nrank: ${rank}\n---\n# Card\n${body}`;
      bput(
        ".githost/config",
        "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n",
      );
      bput("STATUS.md", "# Status\n");
      bput("issues/1.md", card("todo", "a0"));
      bput("issues/2.md", card("todo", "a1"));
      await git(bw, "add", ".");
      await git(bw, "commit", "-qm", "board");
      await git(bw, "push", "-q", remote(B, wa), "main");
      // The issue index is built by the record pass after the push.
      await poll(
        () =>
          call<{ columns?: { cards?: unknown[] }[] }>(
            "GET",
            `/api/repos/${B}/record/board`,
            as(wa),
          ),
        (r) =>
          r.status === 200 &&
          (r.json.columns ?? []).some((c) => (c.cards ?? []).length === 2),
        "the board's two cards",
      );
      await ok("PUT", `${VB}/watches/issues`, {
        ...as(wa),
        body: { paths: ["issues/"] },
      });
      const edit = async (path: string, content: string) => {
        const tip = (
          await ok<{ commit: { sha: string } }>(
            "GET",
            `${VB}/branches/main`,
            as(wb),
          )
        ).commit.sha;
        await ok("POST", `${VB}/files`, {
          ...as(wb),
          body: {
            expect: tip,
            message: `edit ${path}`,
            edits: [{ path, content }],
          },
        });
        return tip;
      };
      const mine = (l: Thread[]) =>
        l.find(
          (x) =>
            x.repository?.full_name === `acceptance/${B}` &&
            x.watch?.id === "issues",
        );
      // A drag: card 1 moves up (rank only), then card 2 moves to doing.
      await edit("issues/1.md", card("todo", "a2"));
      const beforeMove = await edit("issues/2.md", card("doing", "a1"));
      const th = mine(
        await poll(
          () => threads(wa),
          (l) => mine(l) !== undefined,
          "the column move rings",
          NOTIFIED_MS,
        ),
      )!;
      eq(
        th.watch?.paths,
        ["issues/2.md"],
        "only the moved card: the reorder rang nothing",
      );
      eq(
        th.watch?.before,
        beforeMove,
        "the ring starts at the move, not the reorder",
      );
      // Read, then a rank change with an edit to the text: not only a reorder, so it rings.
      await call("PATCH", `/api/v3/notifications/threads/${th.id}`, as(wa));
      await edit("issues/1.md", card("todo", "a3", "\nMore detail.\n"));
      const again = mine(
        await poll(
          () => threads(wa),
          (l) => mine(l)?.unread === true,
          "a rank and body edit rings",
          NOTIFIED_MS,
        ),
      )!;
      eq(again.watch?.paths, ["issues/1.md"], "the edited card");
    },
  );

  await check(
    "watches: a change set back rings nothing in the end, pushed or committed here; front matter reformatted with equal values rings nothing",
    async () => {
      const N = `wt-net-${base}`;
      const VN = `/api/v3/repos/acceptance/${N}`;
      await ok("POST", "/api/repos", {
        body: { name: N, writers: [wa.name, wb.name], readers: [] },
      });
      const nw = join(tmp, "wt-net");
      await git(tmp, "init", "-q", "-b", "main", nw);
      const nput = (f: string, s: string) => {
        mkdirSync(join(nw, f, ".."), { recursive: true });
        writeFileSync(join(nw, f), s);
      };
      const card = (state: string, rank: string) =>
        `---\nstate: ${state}\nrank: ${rank}\n---\n# Card\n`;
      nput(
        ".githost/config",
        "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n",
      );
      nput("STATUS.md", "# Status\n");
      nput("issues/1.md", card("todo", "a0"));
      nput("issues/2.md", card("todo", "a1"));
      await git(nw, "add", ".");
      await git(nw, "commit", "-qm", "board");
      await git(nw, "push", "-q", remote(N, wa), "main");
      await poll(
        () =>
          call<{ columns?: { cards?: unknown[] }[] }>(
            "GET",
            `/api/repos/${N}/record/board`,
            as(wa),
          ),
        (r) =>
          r.status === 200 &&
          (r.json.columns ?? []).some((c) => (c.cards ?? []).length === 2),
        "the board's two cards",
      );
      await ok("PUT", `${VN}/watches/issues`, {
        ...as(wa),
        body: { paths: ["issues/"] },
      });
      const mine = (l: Thread[]) =>
        l.find(
          (x) =>
            x.repository?.full_name === `acceptance/${N}` &&
            x.watch?.id === "issues",
        );
      // This serve settles at once (NOTIFY_SETTLE=0): the change rings, and its undoing withdraws
      // the ring. Without the blobs compared, the thread would stay unread.
      const ringThenQuiet = async (
        change: () => Promise<unknown>,
        undo: () => Promise<unknown>,
        what: string,
      ) => {
        await change();
        await poll(
          () => threads(wa),
          (l) => mine(l)?.unread === true,
          `${what}: the change rings`,
          NOTIFIED_MS,
        );
        await undo();
        await poll(
          () => threads(wa),
          (l) => mine(l)?.unread === false,
          `${what}: set back, nothing is left to tell`,
          NOTIFIED_MS,
        );
      };
      const gitEdit = async (content: string) => {
        nput("issues/1.md", content);
        await git(nw, "commit", "-qam", "edit 1");
        await git(nw, "push", "-q", remote(N, wb), "main");
      };
      await ringThenQuiet(
        () => gitEdit(card("doing", "a0")),
        () => gitEdit(card("todo", "a0")),
        "pushed",
      );
      const edit = async (path: string, content: string) => {
        const tip = (
          await ok<{ commit: { sha: string } }>(
            "GET",
            `${VN}/branches/main`,
            as(wb),
          )
        ).commit.sha;
        await ok("POST", `${VN}/files`, {
          ...as(wb),
          body: {
            expect: tip,
            message: `edit ${path}`,
            edits: [{ path, content }],
          },
        });
      };
      await ringThenQuiet(
        () => edit("issues/2.md", card("doing", "a1")),
        () => edit("issues/2.md", card("todo", "a1")),
        "committed here",
      );
      // A trailing space on the state line: no value changes, so only the later real edit rings.
      await edit("issues/1.md", card("todo ", "a0"));
      await edit("issues/2.md", card("done", "a1"));
      const th = mine(
        await poll(
          () => threads(wa),
          (l) => mine(l)?.unread === true,
          "the real edit rings",
          NOTIFIED_MS,
        ),
      );
      eq(
        th?.watch?.paths,
        ["issues/2.md"],
        "only the edited card: the reformat rang nothing",
      );
    },
  );

  await check(
    "marks: PUT /user/marks/{thing} answers the one before, and only moves forward",
    async () => {
      const thing = `record:${base}/projects/web`;
      const m1 = await ok<Mark>("PUT", `/api/v3/user/marks/${thing}`, {
        ...as(wa),
        body: { at: 2_000_000_000_000 - 1 },
      });
      eq(m1.previous, null, "first: none before");
      const m2 = await ok<Mark>("PUT", `/api/v3/user/marks/${thing}`, {
        ...as(wa),
        body: { at: 1_000_000_000_000 },
      });
      eq(m2.previous, m1.at, "second: the first");
      eq(m2.at, m1.at, "an earlier time doesn't move it back");
      const other = await ok<Mark>(
        "PUT",
        `/api/v3/user/marks/${thing}`,
        as(wb),
      );
      eq(other.previous, null, "one marker per person");
    },
  );
}

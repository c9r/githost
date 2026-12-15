// The conversations layer (docs/API.md "Conversations"): issue files (shape C, from the record
// index) and database issues read through one model, listed together, and written as the caller.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, type Helpers } from "./types.ts";
import { NOTIFIED_MS } from "./waits.ts";

interface Who {
  login: string | null;
  name: string;
  kind: "user" | "agent" | null;
  pushed_by: string | null;
}
interface Entry {
  id: string;
  author: Who | null;
  at: string | null;
  markdown: string;
  truncated: boolean;
  edited: string | null;
  body_html?: string;
  reach?: { agent: string; act: "now" }[];
}
interface Subject {
  id: string;
  kind: "file" | "issue";
  title: string;
  state: "open" | "closed";
  column: string | null;
  rank: number | null;
  assignees: string[];
  labels: string[];
  author: Who | null;
  comments: number;
  path: string | null;
  branch: string | null;
  number: number | null;
}
interface Conversation {
  subject: Subject & { front: Record<string, string | string[]> };
  entries: Entry[];
  events: {
    kind: string;
    who: Who | null;
    at: string;
    label?: string | undefined;
  }[];
  count: number;
  next: string | null;
  pending: boolean;
  viewer: { write: boolean; comment: boolean; triage: boolean };
}
interface Family {
  assigned_by: { assignee: string; by: string | null }[];
  events: {
    kind: string;
    who: { login: string | null } | null;
    assignee?: string;
    from?: string | null;
    to?: string | null;
  }[];
  events_earlier: string | null;
  parent: {
    path: string;
    found: boolean;
    title: string | null;
    state: string | null;
    moved_to: string | null;
  } | null;
  children: {
    total: number;
    counts: Record<string, number>;
    closed: number;
    items: { id: string; state: string }[];
    more: boolean;
    stale: { count: number; paths: string[] };
  } | null;
}
interface SubjectPage {
  subjects: Subject[];
  next: string | null;
  pending: boolean;
}

export async function run(t: Helpers) {
  const {
    check,
    eq,
    ok,
    call,
    git,
    tmp,
    mk,
    bearer,
    remote,
    until,
    R: base,
  } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `conv-${base}`;
  const writer = await mk("conv-writer");
  const other = await mk("conv-other");
  const reader = await mk("conv-reader");
  const out = await mk("conv-out");
  await ok("POST", "/api/repos", {
    body: {
      name: R,
      writers: [writer.name, other.name],
      readers: [reader.name],
    },
  });
  const api = `/api/repos/${R}/conversations`;
  const enc = encodeURIComponent;
  const read = (subject: string, cursor?: string, auth?: string) =>
    call<Conversation>(
      "GET",
      `${api}/${enc(subject)}${cursor === undefined ? "" : `?cursor=${enc(cursor)}`}`,
      auth !== undefined ? { auth } : undefined,
    );
  const list = (q: string, auth?: string) =>
    call<SubjectPage>(
      "GET",
      `${api}${q}`,
      auth !== undefined ? { auth } : undefined,
    );

  const work = join(tmp, "conversations");
  await git(tmp, "init", "-q", "-b", "main", work);
  const put = (p: string, s: string) => {
    mkdirSync(join(work, p, ".."), { recursive: true });
    writeFileSync(join(work, p), s);
  };
  const commit = async (msg: string, who: string) => {
    await git(work, "add", ".");
    await git(
      work,
      "commit",
      "-qm",
      msg,
      `--author=${who} <${who}@agents.invalid>`,
    );
  };
  put(
    ".githost/config",
    "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
  );
  put("STATUS.md", "# Conversations\n");
  put(
    "issues/cache-miss.md",
    "---\nstate: doing\nrank: 1\nassignees: [ana]\nlabels: [bug]\ndue: 2026-12-20\n---\n# Cache misses on cold start\n\nThe first request is slow.\n",
  );
  put("issues/old-thing.md", "---\nstate: done\n---\n# An old thing\n");
  await commit("Issue: Cache misses on cold start", writer.name);
  put("issues/cache-miss/2026-12-10-ana.md", "Seen it twice.\n");
  await commit("Comment on Cache misses on cold start", other.name);
  await git(work, "push", "-q", remote(R, writer), "main");
  const db = await ok<{ number: number }>("POST", `/api/repos/${R}/issues`, {
    auth: bearer(writer),
    body: { title: "A database issue", body: "Kept in rows." },
  });
  await ok("POST", `/api/repos/${R}/issues/${db.number}/comments`, {
    auth: bearer(other),
    body: { body: "And a reply." },
  });

  await check(
    "conversations: an issue file reads as its opening and its comments, who wrote each from the commit",
    async () => {
      const v = (
        await until(
          () => read("file:issues/cache-miss.md"),
          (x) => x.status === 200 && x.json.count === 1,
          "the file conversation",
        )
      ).json;
      eq(
        [
          v.subject.id,
          v.subject.title,
          v.subject.state,
          v.subject.column,
          v.subject.rank,
        ],
        [
          "file:issues/cache-miss.md",
          "Cache misses on cold start",
          "open",
          "doing",
          1,
        ],
        "the subject",
      );
      eq(
        [v.subject.assignees, v.subject.labels],
        [["ana"], ["bug"]],
        "assignees and labels",
      );
      eq(
        v.subject.front["due"],
        "2026-12-20",
        "other front matter passes through whole",
      );
      eq(
        v.entries.map((e) => [e.id, e.author?.login, e.markdown]),
        [
          [
            "issues/cache-miss.md",
            writer.name,
            "# Cache misses on cold start\n\nThe first request is slow.\n",
          ],
          [
            "issues/cache-miss/2026-12-10-ana.md",
            other.name,
            "Seen it twice.\n",
          ],
        ],
        "the opening entry, then the comment, each by its commit's author",
      );
      eq(v.events, [], "no derived events for files yet");
      eq(
        v.viewer,
        { write: true, comment: true, triage: true },
        "the writer may write",
      );
      const closed = (await read("file:issues/old-thing.md")).json;
      eq(closed.subject.state, "closed", "the board's last column is closed");
      eq(
        (await read("file:issues/cache-miss.md", undefined, bearer(reader)))
          .json.viewer,
        { write: false, comment: false, triage: false },
        "a reader reads, and may not write",
      );
      // The raw path, slashes and all, names the same subject.
      const raw = await call<Conversation>(
        "GET",
        `${api}/file:issues/cache-miss.md`,
      );
      eq(
        raw.json.subject.id,
        "file:issues/cache-miss.md",
        "a raw file subject",
      );
    },
  );

  await check(
    "conversations: a database issue reads through the same model, with its timeline's events",
    async () => {
      await ok("PATCH", `/api/repos/${R}/issues/${db.number}`, {
        auth: bearer(writer),
        body: { state: "closed" },
      });
      const v = (await read(`issue:${db.number}`)).json;
      eq(
        [v.subject.kind, v.subject.title, v.subject.state, v.count],
        ["issue", "A database issue", "closed", 1],
        "the subject",
      );
      eq(
        v.entries.map((e) => [e.author?.login, e.markdown]),
        [
          [writer.name, "Kept in rows."],
          [other.name, "And a reply."],
        ],
        "the opening and the reply",
      );
      eq(
        v.events.map((e) => e.kind),
        ["closed"],
        "closing is an event",
      );
      await ok("PATCH", `/api/repos/${R}/issues/${db.number}`, {
        auth: bearer(writer),
        body: { state: "open" },
      });
    },
  );

  await check(
    "conversations: pages of 50 comments, the cursor from the last",
    async () => {
      for (let n = 0; n < 51; n++)
        put(
          `issues/cache-miss/2026-12-11-${String(n).padStart(2, "0")}.md`,
          `Comment ${n}.\n`,
        );
      await commit("many comments", other.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      const p1 = (
        await until(
          () => read("file:issues/cache-miss.md"),
          (x) => x.status === 200 && x.json.count === 52,
          "52 comments",
        )
      ).json;
      eq(
        [p1.entries.length, p1.next !== null],
        [51, true],
        "the opening and 50 comments, and a cursor",
      );
      const p2 = (await read("file:issues/cache-miss.md", p1.next ?? "")).json;
      eq(
        [p2.entries.map((e) => e.id), p2.next],
        [
          [
            "issues/cache-miss/2026-12-11-49.md",
            "issues/cache-miss/2026-12-11-50.md",
          ],
          null,
        ],
        "the rest, without the opening",
      );
    },
  );

  await check(
    "conversations: issue files and database issues listed together",
    async () => {
      const open = (await list("")).json;
      eq(
        open.subjects.map((s) => s.id).sort(),
        ["file:issues/cache-miss.md", `issue:${db.number}`].sort(),
        "open ones of both kinds",
      );
      eq(
        (await list("?state=closed")).json.subjects.map((s) => s.id),
        ["file:issues/old-thing.md"],
        "closed",
      );
      eq(
        (await list("?kind=file&state=all&sort=board")).json.subjects.map(
          (s) => s.id,
        ),
        ["file:issues/cache-miss.md", "file:issues/old-thing.md"],
        "by the board's order",
      );
      eq(
        (await list("?assignee=ana")).json.subjects.map((s) => s.id),
        ["file:issues/cache-miss.md"],
        "assigned",
      );
      const card = open.subjects.find((s) => s.kind === "file");
      eq(
        [card?.comments, card?.branch, card?.author?.login],
        [52, null, writer.name],
        "a file subject's card",
      );
    },
  );

  const post = (
    path: string,
    body: Record<string, unknown>,
    who: { token: string },
  ) =>
    call<{
      subject?: string | undefined;
      entry?: string | undefined;
      commit: string | null;
      message?: string | undefined;
    }>("POST", `${api}${path}`, { auth: bearer(who), body });
  const patch = (
    subject: string,
    body: Record<string, unknown>,
    who: { token: string },
  ) =>
    call<{
      subject: string;
      commit: string | null;
      message?: string | undefined;
    }>("PATCH", `${api}/${enc(subject)}`, { auth: bearer(who), body });
  const show = (p: string) => git(work, "show", `origin/main:${p}`);

  await check(
    "conversations: a comment is a file beside the issue, committed as its writer",
    async () => {
      const r = await post(
        `/${enc("file:issues/cache-miss.md")}/entries`,
        { markdown: "Fixed by warming the cache.\n" },
        writer,
      );
      eq(r.status, 201, `comment: ${r.text}`);
      // Read-your-writes: the very next read has it (noted in the index by the commit's own call).
      const now = (await read("file:issues/cache-miss.md")).json;
      eq(
        [now.count, now.subject.comments],
        [53, 53],
        "the writer's next read sees the comment",
      );
      const day = new Date().toISOString().slice(0, 10);
      eq(
        r.json.entry,
        `issues/cache-miss/${day}-${writer.name}.md`,
        "named <date>-<login>.md, as a hand-written one",
      );
      await git(
        work,
        "fetch",
        "-q",
        remote(R, writer),
        "main:refs/remotes/origin/main",
      );
      eq(
        await show(r.json.entry ?? ""),
        "Fixed by warming the cache.",
        "plain Markdown, no front matter",
      );
      eq(
        await git(work, "log", "-1", "--format=%an|%cn|%s", "origin/main"),
        `${writer.name}|${writer.name}|Comment on Cache misses on cold start`,
        "authored and committed as the caller",
      );
      const v = (
        await until(
          () =>
            read(
              "file:issues/cache-miss.md",
              "issues/cache-miss/2026-12-11-50.md",
            ),
          (x) => x.status === 200 && x.json.count === 53,
          "the comment indexed",
        )
      ).json;
      eq(v.count, 53, "53 comments");
      const again = await post(
        `/${enc("file:issues/cache-miss.md")}/entries`,
        { markdown: "And again." },
        writer,
      );
      eq(
        String(again.json.entry).replace(/-\d{6}(?:-[0-9a-f]{8})?\.md$/, ""),
        `issues/cache-miss/${day}-${writer.name}`,
        `a second the same day takes the time too: ${String(again.json.entry)}`,
      );
    },
  );

  await check("conversations: two comments at once both survive", async () => {
    const [a, b] = await Promise.all([
      post(
        `/${enc("file:issues/old-thing.md")}/entries`,
        { markdown: "From the writer." },
        writer,
      ),
      post(
        `/${enc("file:issues/old-thing.md")}/entries`,
        { markdown: "From the other." },
        other,
      ),
    ]);
    eq([a.status, b.status], [201, 201], `both: ${a.text} ${b.text}`);
    const v = (
      await until(
        () => read("file:issues/old-thing.md"),
        (x) => x.status === 200 && x.json.count === 2,
        "both indexed",
      )
    ).json;
    eq(
      v.entries
        .slice(1)
        .map((e) => e.markdown)
        .sort(),
      ["From the other.\n", "From the writer.\n"],
      "both comments are there",
    );
  });

  await check(
    "conversations: a comment is edited and deleted in place, as a commit or its row",
    async () => {
      const said = await post(
        `/${enc("file:issues/old-thing.md")}/entries`,
        { markdown: "Typo hree." },
        writer,
      );
      eq(said.status, 201, `comment: ${said.text}`);
      const entry = said.json.entry ?? "";
      const at = `${api}/${enc("file:issues/old-thing.md")}/entries/${enc(entry)}`;
      // Edited at once: git's times are whole seconds, and the edit still reads as one
      // (record.ts putIssueFile keeps an edited file's time past its adding commit's).
      const ed = await call<{ entry: string; commit: string | null }>(
        "PATCH",
        at,
        { auth: bearer(writer), body: { markdown: "Typo here." } },
      );
      eq(
        [ed.status, ed.json.entry, typeof ed.json.commit],
        [200, entry, "string"],
        `edit: ${ed.text}`,
      );
      const v = (
        await until(
          () => read("file:issues/old-thing.md"),
          (x) =>
            x.status === 200 &&
            x.json.entries.some(
              (e) => e.id === entry && e.markdown === "Typo here.\n",
            ),
          "the edit indexed",
        )
      ).json;
      eq(
        v.entries.find((e) => e.id === entry)?.edited !== null,
        true,
        "marked edited",
      );
      // A comment's Markdown comes as HTML too, as a database comment's body_html: on the read
      // right after it's written (githost indexes its own commit in the writing call).
      const bold = await post(
        `/${enc("file:issues/old-thing.md")}/entries`,
        { markdown: "**Settle the launch date** by #1." },
        writer,
      );
      eq(bold.status, 201, `bold comment: ${bold.text}`);
      const shown = (await read("file:issues/old-thing.md")).json.entries.find(
        (e) => e.id === bold.json.entry,
      );
      expect(
        shown?.body_html?.includes(
          "<strong>Settle the launch date</strong>",
        ) === true && !shown.body_html.includes("**"),
        `the comment as HTML: ${JSON.stringify(shown)}`,
      );
      // By its file name alone, too; a reader is refused; a file outside the folder isn't a comment.
      const name = entry.slice(entry.lastIndexOf("/") + 1);
      const byName = `${api}/${enc("file:issues/old-thing.md")}/entries/${enc(name)}`;
      eq(
        (
          await call("DELETE", byName, {
            auth: bearer(reader),
          })
        ).status,
        403,
        "a reader may not delete a comment",
      );
      eq(
        (
          await call(
            "DELETE",
            `${api}/${enc("file:issues/old-thing.md")}/entries/${enc("issues/cache-miss.md")}`,
            { auth: bearer(writer) },
          )
        ).status,
        404,
        "another issue is not a comment",
      );
      const del = await call<{ entry: string; commit: string | null }>(
        "DELETE",
        byName,
        { auth: bearer(writer) },
      );
      eq([del.status, del.json.entry], [200, entry], `delete: ${del.text}`);
      await until(
        () => read("file:issues/old-thing.md"),
        (x) =>
          x.status === 200 &&
          // One more than before the bold comment above.
          x.json.count === 3 &&
          !x.json.entries.some((e) => e.id === entry),
        "the deletion indexed",
      );
      // A database comment: by its id, through the issue's own route.
      const own = await call<{ id: number }>(
        "POST",
        `/api/repos/${R}/issues/${db.number}/comments`,
        { auth: bearer(writer), body: { body: "Rows too." } },
      );
      eq(own.status, 201, `db comment: ${own.text}`);
      const dbAt = `${api}/${enc(`issue:${db.number}`)}/entries/${own.json.id}`;
      eq(
        (
          await call("PATCH", dbAt, {
            auth: bearer(writer),
            body: { markdown: "Rows, too." },
          })
        ).status,
        200,
        "a database comment edited",
      );
      eq(
        (await read(`issue:${db.number}`)).json.entries.find(
          (e) => e.id === String(own.json.id),
        )?.markdown,
        "Rows, too.",
        "read back",
      );
      eq(
        (await call("DELETE", dbAt, { auth: bearer(writer) })).status,
        200,
        "a database comment deleted",
      );
      eq(
        (await read(`issue:${db.number}`)).json.entries.some(
          (e) => e.id === String(own.json.id),
        ),
        false,
        "gone",
      );
    },
  );

  await check(
    "conversations: open, close and reopen an issue file; other front matter kept",
    async () => {
      const r = await post(
        "",
        {
          title: "Slow page loads",
          markdown: "The board is slow.",
          assignees: [other.name],
          labels: ["perf"],
        },
        writer,
      );
      eq(
        [r.status, r.json.subject],
        [201, "file:issues/slow-page-loads.md"],
        `open: ${r.text}`,
      );
      await git(
        work,
        "fetch",
        "-q",
        remote(R, writer),
        "main:refs/remotes/origin/main",
      );
      eq(
        await show("issues/slow-page-loads.md"),
        `---\nstate: todo\nassignees: [${other.name}]\nlabels: [perf]\n---\n# Slow page loads\n\nThe board is slow.`,
        "the file, in the shape the others are",
      );
      const c1 = await patch(
        "file:issues/cache-miss.md",
        { state: "closed", labels: ["bug", "fixed"] },
        writer,
      );
      eq(c1.status, 200, `close: ${c1.text}`);
      eq(
        (await read("file:issues/cache-miss.md")).json.subject.state,
        "closed",
        "the next read sees it closed",
      );
      eq(
        (await read("file:issues/slow-page-loads.md")).json.subject.title,
        "Slow page loads",
        "the issue opened just before reads at once",
      );
      await git(
        work,
        "fetch",
        "-q",
        remote(R, writer),
        "main:refs/remotes/origin/main",
      );
      eq(
        await show("issues/cache-miss.md"),
        "---\nstate: done\nrank: 1\nassignees: [ana]\nlabels: [bug, fixed]\ndue: 2026-12-20\n---\n# Cache misses on cold start\n\nThe first request is slow.",
        "closing sets the board's last column in place; other keys pass through",
      );
      eq(
        (
          await until(
            () => read("file:issues/cache-miss.md"),
            (x) => x.json.subject.state === "closed",
            "closed",
          )
        ).json.subject.labels,
        ["bug", "fixed"],
        "read back closed, with its labels",
      );
      const same = await patch(
        "file:issues/cache-miss.md",
        { state: "closed" },
        writer,
      );
      eq(same.json.commit, null, "no change, no commit");
      const c2 = await patch(
        "file:issues/cache-miss.md",
        { state: "open" },
        writer,
      );
      eq(c2.status, 200, `reopen: ${c2.text}`);
      eq(
        (
          await until(
            () => read("file:issues/cache-miss.md"),
            (x) => x.json.subject.state === "open",
            "reopened",
          )
        ).json.subject.column,
        "todo",
        "reopening sets the first state value, as a new issue gets",
      );
      const d = await patch(
        `issue:${db.number}`,
        { state: "closed", labels: ["triaged"] },
        writer,
      );
      eq(d.status, 200, `a database issue: ${d.text}`);
      eq(
        (await read(`issue:${db.number}`)).json.subject.state,
        "closed",
        "closed in its rows",
      );
    },
  );

  await check(
    "conversations: a reader and an outsider may not write",
    async () => {
      const c = await post(
        `/${enc("file:issues/cache-miss.md")}/entries`,
        { markdown: "No." },
        reader,
      );
      eq(c.status, 403, `a reader's comment: ${c.text}`);
      eq(
        (await patch("file:issues/cache-miss.md", { state: "closed" }, reader))
          .status,
        403,
        "a reader's close",
      );
      eq(
        (await post("", { title: "Nope", project: "" }, reader)).status,
        403,
        "a reader's new issue",
      );
      eq(
        (
          await post(
            `/${enc("file:issues/cache-miss.md")}/entries`,
            { markdown: "No." },
            out,
          )
        ).status,
        404,
        "an outsider",
      );
    },
  );

  await check(
    "conversations: an outsider reads nothing; unknown subjects are 404",
    async () => {
      eq(
        (await read("file:issues/cache-miss.md", undefined, bearer(out)))
          .status,
        404,
        "an outsider",
      );
      eq((await list("", bearer(out))).status, 404, "an outsider's list");
      eq((await read("file:issues/nope.md")).status, 404, "no such file");
      eq((await read("issue:9999")).status, 404, "no such issue");
      eq(
        (await read("pull:1")).status,
        404,
        "pull requests keep their own reads",
      );
      eq((await list("?state=nope")).status, 422, "a bad filter");
    },
  );

  await check(
    "conversations: several issues in one commit; each answer lists open issues with similar titles, as a hint",
    async () => {
      type Opened = {
        subject?: string;
        subjects?: string[];
        commit: string | null;
        similar:
          | { path: string; title: string; state: string }[]
          | {
              path: string;
            }[][];
        message?: string;
      };
      const open = (body: Record<string, unknown>) =>
        call<Opened>("POST", api, { auth: bearer(writer), body });
      // "Slow page loads" is open (opened above): a title sharing two of its words is like it.
      const one = await open({ title: "Page loads are slow on mobile" });
      eq(
        [one.status, one.json.similar],
        [
          201,
          [
            {
              path: "issues/slow-page-loads.md",
              title: "Slow page loads",
              state: "open",
              project: "",
            },
          ],
        ],
        `filed anyway, with its likely duplicate: ${one.text}`,
      );
      // The same, while a title is being typed: GET ?similar=, one read.
      const typing = await call<{ similar: { path: string }[] }>(
        "GET",
        `${api}?similar=${encodeURIComponent("slow loads")}`,
        { auth: bearer(reader) },
      );
      eq(
        [typing.status, typing.json.similar.map((x) => x.path)],
        [
          200,
          [
            "issues/page-loads-are-slow-on-mobile.md",
            "issues/slow-page-loads.md",
          ],
        ],
        "a reader's hint while typing",
      );
      const many = await open({
        issues: [
          { title: "Write the release notes", labels: ["docs"] },
          { title: "Tag the release" },
          { title: "Tag the release", markdown: "The second, same name." },
        ],
      });
      eq(
        [many.status, many.json.subjects],
        [
          201,
          [
            "file:issues/write-the-release-notes.md",
            "file:issues/tag-the-release.md",
            "file:issues/tag-the-release-2.md",
          ],
        ],
        `three in one: ${many.text}`,
      );
      // A batch checks itself: the second "Tag the release" names the first.
      const own = (many.json.similar as { path: string }[][]).map((l) =>
        l
          .map((x) => x.path)
          .filter((p) => p.startsWith("issues/tag-the-release")),
      );
      eq(
        own,
        [[], [], ["issues/tag-the-release.md"]],
        `the batch's own duplicate: ${JSON.stringify(many.json.similar)}`,
      );
      await git(
        work,
        "fetch",
        "-q",
        remote(R, writer),
        "main:refs/remotes/origin/main",
      );
      eq(
        (
          await git(
            work,
            "show",
            "--name-only",
            "--format=%an %s",
            "origin/main",
          )
        )
          .trim()
          .split("\n")
          .filter((l) => l !== ""),
        [
          `${writer.name} Issues: Write the release notes; Tag the release; Tag the release`,
          "issues/tag-the-release-2.md",
          "issues/tag-the-release.md",
          "issues/write-the-release-notes.md",
        ],
        "one commit as the caller",
      );
      eq(
        [
          (await open({ issues: [] })).status,
          (
            await open({
              issues: Array.from({ length: 21 }, (_, i) => ({
                title: `n${String(i)}`,
              })),
            })
          ).status,
          (await open({ issues: [{ title: " " }] })).status,
        ],
        [422, 422, 422],
        "none, more than 20, or a blank title are refused",
      );
      await git(work, "reset", "-q", "--hard", "origin/main");
    },
  );

  await check(
    "conversations: assigning by push notifies the assignee, the thread an issue file's (subject File)",
    async () => {
      await git(work, "fetch", "-q", remote(R, writer), "main");
      await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
      put(
        "issues/notify-me.md",
        `---\nstate: todo\nassignees: [${other.name}]\n---\n# Notify me\n`,
      );
      await commit("Notify me", writer.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      type Thread = {
        reason: string;
        subject: { title: string; type: string };
      };
      const t = (
        await until(
          () =>
            call<Thread[]>("GET", "/api/v3/notifications?all=true", {
              auth: bearer(other),
            }),
          (x) =>
            x.status === 200 &&
            x.json.some((n) => n.subject.title === "Notify me"),
          "the assignee's notification",
          // The record pass, then the events, notify and deliver queues a loaded gate shares with
          // every suite, and notify's catch-up: it comes as soon as it's sent (waits.ts).
          NOTIFIED_MS,
        )
      ).json.find((n) => n.subject.title === "Notify me");
      eq(t?.reason, "assign", "reason assign");
    },
  );

  await check(
    "conversations: parent: links an issue to its goal; the goal counts its whole subtree; a rename leaves links to update",
    async () => {
      const family = (p: string) =>
        call<Family>("GET", `${api}/${enc(`file:${p}`)}`);
      await git(work, "fetch", "-q", remote(R, writer), "main");
      await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
      put(
        "issues/goal.md",
        "---\nstate: doing\n---\n# The goal\n\nDone when: all of it.\n",
      );
      put(
        "issues/goal-a.md",
        "---\nstate: done\nparent: goal.md\n---\n# Piece A\n",
      );
      put(
        "issues/goal-b.md",
        "---\nstate: todo\nparent: ./goal.md\n---\n# Piece B\n",
      );
      put(
        "issues/goal-b1.md",
        "---\nstate: done\nparent: /issues/goal-b.md\n---\n# Piece B1\n",
      );
      put("issues/loop-1.md", "---\nparent: loop-2.md\n---\n# Loop one\n");
      put("issues/loop-2.md", "---\nparent: loop-1.md\n---\n# Loop two\n");
      await commit("Goals and pieces", writer.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      const goal = (
        await until(
          () => family("issues/goal.md"),
          (x) => x.status === 200 && x.json.children?.total === 3,
          "the goal's subtree",
        )
      ).json;
      eq(
        [
          goal.children?.counts,
          goal.children?.closed,
          goal.children?.items.map((i) => i.id),
        ],
        [
          { done: 2, todo: 1 },
          2,
          ["file:issues/goal-a.md", "file:issues/goal-b.md"],
        ],
        "the whole subtree counted by state; its direct children listed",
      );
      eq(goal.parent, null, "a goal with no parent");
      eq(
        (await family("issues/goal-b1.md")).json.parent,
        {
          path: "issues/goal-b.md",
          found: true,
          title: "Piece B",
          state: "open",
          moved_to: null,
        },
        "a parent from the root (a leading /)",
      );
      eq(
        (await family("issues/loop-1.md")).json.children?.total,
        1,
        "a cycle counts each issue once, and stops",
      );
      // The board's cards carry the same family, direct children only, in its one read.
      type BoardCard = {
        path: string;
        parent: { path: string; title: string | null } | null;
        children: { total: number; closed: number; late: number } | null;
      };
      const board = await ok<{ columns: { cards: BoardCard[] }[] }>(
        "GET",
        `/api/repos/${R}/record/board`,
      );
      const card = (p: string) =>
        board.columns.flatMap((c) => c.cards).find((c) => c.path === p);
      eq(
        [
          card("issues/goal.md")?.children,
          card("issues/goal.md")?.parent,
          card("issues/goal-b.md")?.parent,
          card("issues/goal-b.md")?.children,
          card("issues/goal-a.md")?.children,
        ],
        [
          { total: 2, closed: 1, late: 0 },
          null,
          { path: "issues/goal.md", title: "The goal" },
          { total: 1, closed: 1, late: 0 },
          null,
        ],
        "board cards: parent and direct children (closed: the schema's last state)",
      );
      // Assigned by: a pushed file's assignees by its pusher; one added through the API by its caller.
      put(
        "issues/owned.md",
        "---\nstate: todo\nassignees: [ana]\n---\n# Owned\n",
      );
      await commit("Owned", writer.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      await until(
        () => family("issues/owned.md"),
        (x) => x.status === 200,
        "the pushed issue",
      );
      eq(
        (
          await patch(
            "file:issues/owned.md",
            { assignees: ["ana", other.name] },
            other,
          )
        ).status,
        200,
        "assigned through the API",
      );
      eq(
        (await family("issues/owned.md")).json.assigned_by,
        [
          { assignee: "ana", by: writer.name },
          { assignee: other.name, by: other.name },
        ],
        "assigned by: the pusher of the adding commit, then the caller",
      );
      // Its history as timeline events, once the record pass has read the API's commit: the
      // assignment, by its caller; and nothing cut, as the history reaches back to the file's creation.
      const told = (
        await until(
          () => family("issues/owned.md"),
          (x) => x.json.events.length > 0,
          "the timeline",
        )
      ).json;
      eq(
        [
          told.events.map((e) => [e.kind, e.who?.login, e.assignee]),
          told.events_earlier,
        ],
        [[["assigned", other.name, other.name]], null],
        "the assignment as an event; the history complete",
      );
      // The API's commit is on main now: the steps below push from it.
      await git(work, "fetch", "-q", remote(R, writer), "main");
      await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
      // A rename with git: the children's links dangle, and the new path is where they likely meant.
      await git(work, "mv", "issues/goal.md", "issues/the-goal.md");
      await commit("Rename the goal", writer.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      const a = (
        await until(
          () => family("issues/goal-a.md"),
          (x) => x.json.parent?.found === false,
          "the dangling parent",
        )
      ).json;
      eq(
        a.parent,
        {
          // Not found: the value as written (`parent: goal.md`), never joined onto the folder.
          path: "goal.md",
          found: false,
          title: null,
          state: null,
          moved_to: "issues/the-goal.md",
        },
        "parent not found, as written, and where it went",
      );
      const moved = (await family("issues/the-goal.md")).json;
      eq(
        [moved.children?.total, moved.children?.stale],
        [0, { count: 2, paths: ["issues/goal-a.md", "issues/goal-b.md"] }],
        "the renamed goal offers its 2 links to update",
      );
      // Renamed back (a → b → a): the links resolve again, and nothing is left to update.
      await git(work, "mv", "issues/the-goal.md", "issues/goal.md");
      await commit("Rename the goal back", writer.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      const back = (
        await until(
          () => family("issues/goal.md"),
          (x) => x.status === 200 && x.json.children?.total === 3,
          "the goal back at its name",
        )
      ).json;
      eq(
        [back.children?.stale, (await family("issues/goal-a.md")).json.parent],
        [
          { count: 0, paths: [] },
          {
            path: "issues/goal.md",
            found: true,
            title: "The goal",
            state: "open",
            moved_to: null,
          },
        ],
        "renamed back: no links to update, the parent found",
      );
    },
  );

  await check(
    "conversations: a checklist item becomes a child issue in one commit: the child names its parent, the item becomes a link to it",
    async () => {
      const family = (p: string) =>
        call<Family>("GET", `${api}/${enc(`file:${p}`)}`);
      const promote = (
        subject: string,
        body: Record<string, unknown>,
        who: { token: string },
      ) =>
        call<{ subject: string; commit: string | null; message?: string }>(
          "POST",
          `${api}/${enc(subject)}/promote`,
          { auth: bearer(who), body },
        );
      await git(work, "fetch", "-q", remote(R, writer), "main");
      await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
      put(
        "issues/epic.md",
        "---\nstate: doing\n---\n# The epic\n\n- [ ] Write the docs\n- [ ] Ship it\n\n```\n- [ ] Not an item\n```\n",
      );
      await commit("The epic", writer.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      await until(
        () => family("issues/epic.md"),
        (x) => x.status === 200,
        "the epic",
      );
      eq(
        (await promote("file:issues/epic.md", { item: "Ship it" }, reader))
          .status,
        403,
        "a reader may not",
      );
      const r = await promote(
        "file:issues/epic.md",
        { item: "Ship it", markdown: "Release when the docs are in." },
        other,
      );
      eq(
        [r.status, r.json.subject],
        [201, "file:issues/ship-it.md"],
        `promoted: ${r.text}`,
      );
      await git(
        work,
        "fetch",
        "-q",
        remote(R, writer),
        "main:refs/remotes/origin/main",
      );
      eq(
        [
          await show("issues/ship-it.md"),
          await show("issues/epic.md"),
          (
            await git(work, "log", "-1", "--format=%an %s", "origin/main")
          ).trim(),
        ],
        [
          "---\nstate: todo\nparent: epic.md\n---\n# Ship it\n\nRelease when the docs are in.",
          "---\nstate: doing\n---\n# The epic\n\n- [ ] Write the docs\n- [Ship it](ship-it.md)\n\n```\n- [ ] Not an item\n```",
          `${other.name} Issue: Ship it, from The epic`,
        ],
        "one commit as the caller: the child with its parent, the item a plain link",
      );
      eq(
        (await family("issues/ship-it.md")).json.parent?.found,
        true,
        "the child reads its parent at once",
      );
      eq(
        [
          (await promote("file:issues/epic.md", { item: "Ship it" }, other))
            .status,
          (await promote("file:issues/epic.md", { item: "Not an item" }, other))
            .status,
          (await promote("issue:1", { item: "x" }, other)).status,
        ],
        [422, 422, 422],
        "an item already linked, a line in fenced code, and a database issue are refused",
      );
    },
  );
  await check(
    "conversations: a path grant holds: an agent with projects/geo/ only files, comments and moves there, and is refused billing's, naming why",
    async () => {
      const P = `${R}-paths`;
      const geo = await mk("conv-geo");
      await ok("POST", "/api/repos", {
        body: { name: P, writers: [writer.name], readers: [] },
      });
      await ok("PUT", `/api/repos/${P}/grants/${geo.name}`, {
        body: { role: "write", paths: ["projects/geo/"] },
      });
      const w = join(tmp, "conversations-paths");
      await git(tmp, "init", "-q", "-b", "main", w);
      const at = (p: string, text: string) => {
        mkdirSync(join(w, p, ".."), { recursive: true });
        writeFileSync(join(w, p), text);
      };
      at(".githost/config", "status: STATUS.md\nissues: issues/\n");
      at("STATUS.md", "# Paths\n");
      at("projects/geo/STATUS.md", "# Geo\n");
      at("projects/billing/STATUS.md", "# Billing\n");
      at("projects/geo/issues/tiles.md", "---\nstate: todo\n---\n# Tiles\n");
      at(
        "projects/billing/issues/invoices.md",
        "---\nstate: todo\n---\n# Invoices\n",
      );
      await git(w, "add", ".");
      await git(
        w,
        "commit",
        "-qm",
        "two projects",
        `--author=${writer.name} <${writer.name}@agents.invalid>`,
      );
      await git(w, "push", "-q", remote(P, writer), "main");
      const capi = `/api/repos/${P}/conversations`;
      const tiles = enc("file:projects/geo/issues/tiles.md");
      const invoices = enc("file:projects/billing/issues/invoices.md");
      const as = { auth: bearer(geo) };
      await until(
        () => call<Conversation>("GET", `${capi}/${invoices}`, as),
        (x) => x.status === 200,
        "the issues indexed",
      );
      const viewer = async (s: string) =>
        (
          await call<Conversation & { viewer: { write: boolean } }>(
            "GET",
            `${capi}/${s}`,
            as,
          )
        ).json.viewer.write;
      eq(
        [await viewer(tiles), await viewer(invoices)],
        [true, false],
        "viewer.write follows the grant",
      );
      const filed = await call("POST", capi, {
        ...as,
        body: { title: "Label the tiles", project: "projects/geo" },
      });
      const refused = await call<{ message?: string }>("POST", capi, {
        ...as,
        body: {
          issues: [{ title: "Bill the tiles" }, { title: "And again" }],
          project: "projects/billing",
        },
      });
      eq(
        [
          filed.status,
          refused.status,
          /allows writing projects\/geo\/ only; this changes projects\/billing\/issues\//.test(
            refused.text,
          ),
        ],
        [201, 403, true],
        `files in geo; a batch in billing refused, naming the grant and the path: ${refused.text}`,
      );
      const said = await call("POST", `${capi}/${tiles}/entries`, {
        ...as,
        body: { markdown: "On it." },
      });
      const notSaid = await call("POST", `${capi}/${invoices}/entries`, {
        ...as,
        body: { markdown: "Me too." },
      });
      const notClosed = await call("PATCH", `${capi}/${invoices}`, {
        ...as,
        body: { state: "closed" },
      });
      const notColumn = await call(
        "POST",
        `/api/repos/${P}/record/board/columns?project=projects/billing`,
        { ...as, body: { value: "review" } },
      );
      eq(
        [said.status, notSaid.status, notClosed.status, notColumn.status],
        [201, 403, 403, 403],
        "comments in geo; billing's comment, close and columns refused",
      );
      // The board: a card is movable where the grant reaches its file, so the Move menu shows only there.
      const board = await ok<{
        columns: { cards: { path: string; movable: boolean }[] }[];
      }>("GET", `/api/repos/${P}/record/board`, as);
      const movable = Object.fromEntries(
        board.columns.flatMap((c) => c.cards).map((k) => [k.path, k.movable]),
      );
      eq(
        [
          movable["projects/geo/issues/tiles.md"],
          movable["projects/billing/issues/invoices.md"],
        ],
        [true, false],
        "movable on geo's cards only",
      );
      const writers = await ok<{
        columns: { cards: { path: string; movable: boolean }[] }[];
      }>("GET", `/api/repos/${P}/record/board`, { auth: bearer(writer) });
      eq(
        writers.columns.flatMap((c) => c.cards).every((k) => k.movable),
        true,
        "a writer without a path grant may move every card",
      );
    },
  );

  await check(
    "conversations: an issue file has a number of its own, and GitHub's issue routes read, comment on and close it by that number",
    async () => {
      const N = `${R}-numbers`;
      await ok("POST", "/api/repos", {
        body: { name: N, writers: [writer.name], readers: [reader.name] },
      });
      const as = { auth: bearer(writer) };
      const issues = `/api/repos/${N}/issues`;
      const first = await ok<{ number: number }>("POST", issues, {
        ...as,
        body: { title: "A database issue first" },
      });
      const w = join(tmp, "conversations-numbers");
      await git(tmp, "init", "-q", "-b", "main", w);
      const at = (p: string, text: string) => {
        mkdirSync(join(w, p, ".."), { recursive: true });
        writeFileSync(join(w, p), text);
      };
      at(".githost/config", "status: STATUS.md\nissues: issues/\n");
      at("STATUS.md", "# Numbers\n");
      at(
        "issues/geo.md",
        "---\nstate: todo\nlabels: [maps]\nassignees: [ana]\n---\n# Tiles render late\n\nOn slow phones.\n",
      );
      at("issues/geo/2026-12-10-ana.md", "Seen it.\n");
      at("issues/two.md", "# Two\n");
      // Two has 55 comments: past a conversation page (50), for the REST list's total.
      for (let i = 1; i <= 55; i++) {
        const day = new Date(Date.UTC(2026, 6, 1) + i * 86_400_000)
          .toISOString()
          .slice(0, 10);
        at(`issues/two/${day}-ana.md`, `Note ${i}.\n`);
      }
      await git(w, "add", ".");
      await git(
        w,
        "commit",
        "-qm",
        "two issues",
        `--author=${writer.name} <${writer.name}@agents.invalid>`,
      );
      await git(w, "push", "-q", remote(N, writer), "main");
      const capi = `/api/repos/${N}/conversations`;
      const geo = (
        await until(
          () =>
            call<Conversation>(
              "GET",
              `${capi}/${enc("file:issues/geo.md")}`,
              as,
            ),
          (x) => x.status === 200,
          "the issue file indexed",
        )
      ).json.subject.number;
      const two = (
        await ok<Conversation>(
          "GET",
          `${capi}/${enc("file:issues/two.md")}`,
          as,
        )
      ).subject.number;
      const after = await ok<{ number: number }>("POST", issues, {
        ...as,
        body: { title: "A database issue after" },
      });
      const n = geo ?? 0;
      eq(
        [
          geo !== null && two !== null && geo !== two,
          n > first.number,
          after.number > Math.max(n, two ?? 0),
        ],
        [true, true, true],
        `one sequence: #${first.number}, then the files #${n} and #${two ?? "none"}, then #${after.number}`,
      );
      const got = await call<{
        number: number;
        title: string;
        state: string;
        body: string | null;
        labels: { name: string }[];
        assignees: { login: string }[];
        comments: number;
        html_url: string;
        githost: { path: string };
      }>("GET", `${issues}/${n}`, { auth: bearer(reader) });
      eq(
        [
          got.status,
          got.json.number,
          got.json.title,
          got.json.state,
          got.json.body,
          got.json.labels.map((l) => l.name),
          got.json.assignees.map((a) => a.login),
          got.json.comments,
          got.json.githost.path,
          got.json.html_url.endsWith("/issues/issues/geo.md"),
        ],
        [
          200,
          n,
          "Tiles render late",
          "open",
          "On slow phones.",
          ["maps"],
          ["ana"],
          1,
          "issues/geo.md",
          true,
        ],
        `GET /issues/${n} reads the file: ${got.text}`,
      );
      const said = await call<{ body: string }>(
        "POST",
        `${issues}/${n}/comments`,
        {
          ...as,
          body: { body: "Fixed on main." },
        },
      );
      const comments = await ok<
        { body: string; user: { login: string } | null }[]
      >("GET", `${issues}/${n}/comments`, as);
      eq(
        [said.status, comments.map((c) => c.body)],
        [201, ["Seen it.", "Fixed on main."]],
        `a comment by number is a comment file: ${said.text}`,
      );
      // A comment file's id names that file while it's there: deleting one before it leaves the
      // next one's id on the next one, and the deleted one's id names nothing.
      type Said = { id: number; body: string; githost: { path: string } };
      const third = await ok<Said>("POST", `${issues}/${n}/comments`, {
        ...as,
        body: { body: "Third." },
      });
      const cached = await ok<Said[]>("GET", `${issues}/${n}/comments`, as);
      const fixed = must(
        cached.find((c) => c.body === "Fixed on main."),
        "the second comment",
      );
      const gone = await call("DELETE", `${issues}/comments/${fixed.id}`, as);
      const byStale = await call<Said>(
        "PATCH",
        `${issues}/comments/${third.id}`,
        { ...as, body: { body: "Third, edited." } },
      );
      const again = await call("PATCH", `${issues}/comments/${fixed.id}`, {
        ...as,
        body: { body: "Back?" },
      });
      const read = await call<Said>(
        "GET",
        `${issues}/comments/${third.id}`,
        as,
      );
      eq(
        [
          cached.find((c) => c.body === "Third.")?.id === third.id,
          gone.status,
          byStale.status,
          byStale.json.githost.path === third.githost.path,
          again.status,
          read.json.body,
          (await ok<Said[]>("GET", `${issues}/${n}/comments`, as)).map(
            (c) => c.body,
          ),
        ],
        [
          true,
          204,
          200,
          true,
          404,
          "Third, edited.",
          ["Seen it.", "Third, edited."],
        ],
        `a comment file's id outlives the comments before it: ${byStale.text}`,
      );
      // Past a conversation page (50 comments), the REST list reads on through the conversation
      // and its total is every comment, not the first page's: issues/two.md has 55.
      const many = two ?? 0;
      const deep = await call<Said[]>(
        "GET",
        `${issues}/${many}/comments?per_page=10&page=6`,
        as,
      );
      eq(
        [
          deep.status,
          deep.json.map((c) => c.body),
          /[?&]page=6[^>]*>; rel="last"/.test(deep.headers.get("link") ?? ""),
        ],
        [
          200,
          ["Note 51.", "Note 52.", "Note 53.", "Note 54.", "Note 55."],
          false,
        ],
        `an issue file's comments past its first conversation page: ${deep.headers.get("link")}`,
      );
      const before = await call<Said[]>(
        "GET",
        `${issues}/${many}/comments?per_page=10&page=5`,
        as,
      );
      eq(
        [
          before.json.length,
          /[?&]page=6[^>]*>; rel="last"/.test(before.headers.get("link") ?? ""),
        ],
        [10, true],
        "the true total: 55 comments, 6 pages of 10",
      );
      const retitled = await call("PATCH", `${issues}/${n}`, {
        ...as,
        body: { title: "Renamed" },
      });
      const byReader = await call("PATCH", `${issues}/${n}`, {
        auth: bearer(reader),
        body: { state: "closed" },
      });
      const closed = await call<{ state: string; labels: { name: string }[] }>(
        "PATCH",
        `${issues}/${n}`,
        { ...as, body: { state: "closed", labels: ["maps", "slow"] } },
      );
      eq(
        [
          retitled.status,
          byReader.status,
          closed.status,
          closed.json.state,
          closed.json.labels.map((l) => l.name),
        ],
        [422, 403, 200, "closed", ["maps", "slow"]],
        `a title is the file's to change; a reader is refused; the writer closes and labels it: ${closed.text}`,
      );
      await git(w, "pull", "-q", remote(N, writer), "main");
      eq(
        (await git(w, "show", "HEAD:issues/geo.md")).includes("state: done"),
        true,
        "closed in the file's front matter, by a commit",
      );
      eq(
        (await call("GET", `${issues}/${after.number + 100}`, as)).status,
        404,
        "a number nothing holds is a 404",
      );
      // GET /issues lists the files beside the database's issues, in one order, filtered and paged.
      const nums = async (q: string) =>
        (await ok<{ number: number }[]>("GET", `${issues}?${q}`, as)).map(
          (i) => i.number,
        );
      const everyone = [first.number, n, two ?? 0, after.number].sort(
        (x, y) => y - x,
      );
      eq(
        [
          await nums("state=all"),
          await nums("state=all&direction=asc"),
          await nums("state=closed"),
          await nums("state=all&labels=slow"),
          await nums("assignee=ana&state=all"),
          await nums("state=all&milestone=*"),
        ],
        [everyone, [...everyone].reverse(), [n], [n], [n], []],
        "GET /issues: both kinds, newest number first; state, labels and assignee reach the files; a milestone leaves them out",
      );
      const paged = await call<{ number: number }[]>(
        "GET",
        `${issues}?state=all&per_page=1&page=2`,
        as,
      );
      eq(
        [
          paged.json.map((i) => i.number),
          /[?&]page=4[^>]*>; rel="last"/.test(paged.headers.get("link") ?? ""),
        ],
        [[everyone[1]], true],
        `paged across both, with Link's last: ${paged.headers.get("link") ?? "no Link"}`,
      );
    },
  );

  await check(
    'conversations: "Fixes #n" in a commit on main, or "Closes #n" in a merged pull request, closes issue file n, as a commit by whoever pushed or merged',
    async () => {
      const K = `${R}-closes`;
      await ok("POST", "/api/repos", {
        body: { name: K, writers: [writer.name], readers: [] },
      });
      const as = { auth: bearer(writer) };
      const w = join(tmp, "conversations-closes");
      await git(tmp, "init", "-q", "-b", "main", w);
      const at = (p: string, text: string) => {
        mkdirSync(join(w, p, ".."), { recursive: true });
        writeFileSync(join(w, p), text);
      };
      const commitAll = async (msg: string) => {
        await git(w, "add", ".");
        await git(
          w,
          "commit",
          "-qm",
          msg,
          `--author=${writer.name} <${writer.name}@agents.invalid>`,
        );
      };
      at(".githost/config", "status: STATUS.md\nissues: issues/\n");
      at("STATUS.md", "# Closes\n");
      at(
        "issues/pushed.md",
        "---\nstate: todo\nrank: 1\n---\n# Fixed by a push\n",
      );
      at("issues/merged.md", "---\nstate: doing\n---\n# Fixed by a merge\n");
      await commitAll("two issues");
      await git(w, "push", "-q", remote(K, writer), "main");
      const capi = `/api/repos/${K}/conversations`;
      const subject = async (p: string) =>
        (
          await until(
            () => call<Conversation>("GET", `${capi}/${enc(`file:${p}`)}`, as),
            (x) => x.status === 200 && x.json.subject.number !== null,
            `${p} numbered`,
          )
        ).json.subject;
      const pushed = must(
        (await subject("issues/pushed.md")).number ?? undefined,
        "pushed's number",
      );
      const merged = must(
        (await subject("issues/merged.md")).number ?? undefined,
        "merged's number",
      );
      // A push straight to main.
      at("README.md", "# Closes\n");
      await commitAll(`Add a readme\n\nFixes #${pushed}`);
      await git(w, "push", "-q", remote(K, writer), "main");
      const closed = async (p: string) =>
        until(
          () => call<Conversation>("GET", `${capi}/${enc(`file:${p}`)}`, as),
          (x) => x.status === 200 && x.json.subject.state === "closed",
          `${p} closed`,
        );
      await closed("issues/pushed.md");
      await git(w, "pull", "-q", remote(K, writer), "main");
      eq(
        [
          await git(
            w,
            "log",
            "-1",
            "--format=%an|%s",
            "--",
            "issues/pushed.md",
          ),
          readFileSync(join(w, "issues/pushed.md"), "utf8"),
        ],
        [
          `${writer.name}|Close Fixed by a push`,
          "---\nstate: done\nrank: 1\n---\n# Fixed by a push\n",
        ],
        "closed by a commit as the pusher, other lines as they were",
      );
      // A pull request whose body says it closes the other.
      await git(w, "checkout", "-q", "-b", "fix");
      at("notes.md", "Fixed.\n");
      await commitAll("A note");
      await git(w, "push", "-q", remote(K, writer), "fix");
      const pr = await ok<{ number: number }>("POST", `/api/repos/${K}/pulls`, {
        ...as,
        body: {
          title: "A note",
          head: "fix",
          base: "main",
          body: `Closes #${merged}.`,
        },
      });
      // Nothing moves main or the head between here and the merge (the push's close above is
      // already on main, and w pulled it): the first try merges, and a refusal says which.
      const mg = await call("PUT", `/api/repos/${K}/pulls/${pr.number}/merge`, {
        ...as,
        body: {},
      });
      eq(mg.status, 200, `the merge ${mg.text}`);
      await closed("issues/merged.md");
      await git(w, "checkout", "-q", "main");
      await git(w, "pull", "-q", remote(K, writer), "main");
      eq(
        await git(
          w,
          "log",
          "-1",
          "--format=%an|%s|%b",
          "--",
          "issues/merged.md",
        ),
        `${writer.name}|Close Fixed by a merge|Closed by #${pr.number}.\n\n- issues/merged.md`,
        "closed by a commit as the merger, naming the pull request",
      );
    },
  );

  await check(
    "conversations: an issue file is open or closed by its own project's schema, in GET /issues and the Issues tab",
    async () => {
      const S = `${R}-states`;
      await ok("POST", "/api/repos", {
        body: { name: S, writers: [writer.name], readers: [] },
      });
      const as = { auth: bearer(writer) };
      const w = join(tmp, "conversations-states");
      await git(tmp, "init", "-q", "-b", "main", w);
      const at = (p: string, text: string) => {
        mkdirSync(join(w, p, ".."), { recursive: true });
        writeFileSync(join(w, p), text);
      };
      at(".githost/config", "status: STATUS.md\nissues: issues/\n");
      at("STATUS.md", "# States\n");
      at("issues/root.md", "---\nstate: todo\n---\n# At the root\n");
      // Geo closes at `shipped`; the root's default closes at `done`.
      at("projects/geo/STATUS.md", "# Geo\n");
      at(
        "projects/geo/issues/schema.yaml",
        "properties:\n  state:\n    enum: [todo, shipped]\n",
      );
      at("projects/geo/issues/tiles.md", "---\nstate: shipped\n---\n# Tiles\n");
      await git(w, "add", ".");
      await git(
        w,
        "commit",
        "-qm",
        "two projects' issues",
        `--author=${writer.name} <${writer.name}@agents.invalid>`,
      );
      await git(w, "push", "-q", remote(S, writer), "main");
      const tiles = (
        await until(
          () =>
            call<Conversation>(
              "GET",
              `/api/repos/${S}/conversations/${enc("file:projects/geo/issues/tiles.md")}`,
              as,
            ),
          (x) => x.status === 200 && x.json.subject.number !== null,
          "geo's issue indexed",
        )
      ).json.subject;
      const nums = async (q: string) =>
        (
          await ok<{ number: number }[]>(
            "GET",
            `/api/repos/${S}/issues?${q}`,
            as,
          )
        ).map((i) => i.number);
      const tab = async (q: string) =>
        (
          await ok<SubjectPage>("GET", `/api/repos/${S}/conversations?${q}`, as)
        ).subjects.map((x) => x.id);
      eq(
        [
          tiles.state,
          (await nums("state=closed")).includes(tiles.number ?? 0),
          (await nums("state=open")).includes(tiles.number ?? 0),
          await tab("state=closed"),
        ],
        ["closed", true, false, ["file:projects/geo/issues/tiles.md"]],
        "shipped closes geo's issue: GET /issues and the Issues tab agree with the issue itself",
      );
    },
  );
  await check(
    "conversations: a comment asks the agents it mentions to look now, as the server judges it",
    async () => {
      // An issue file's comment: `reach` per mentioned login; only mentions count, a `now` from a
      // writer stands, and the read says who was asked to look now (a send is a plain comment).
      const opened = await post(
        "",
        { title: "Reach the builder", markdown: "Who builds it?" },
        writer,
      );
      eq(opened.status, 201, `open: ${opened.text}`);
      const subject = opened.json.subject ?? "";
      const bad = await post(
        `/${enc(subject)}/entries`,
        { markdown: "@kin look", reach: { kin: "soon" } },
        writer,
      );
      eq(bad.status, 422, `a choice that isn't now or send: ${bad.text}`);
      const said = await post(
        `/${enc(subject)}/entries`,
        {
          markdown: "@kin, @yo and @zed: is it built?",
          reach: { kin: "now", yo: "send", nobody: "now" },
        },
        writer,
      );
      eq(said.status, 201, `comment: ${said.text}`);
      const v = (
        await until(
          () => read(subject),
          (x) => x.status === 200 && x.json.count === 1,
          "the comment indexed",
        )
      ).json;
      eq(
        v.entries[1]?.reach,
        [{ agent: "kin", act: "now" }],
        "the file comment's read: kin asked to look now",
      );
      eq(v.entries[0]?.reach, undefined, "the opening asks no one");
      await git(
        work,
        "fetch",
        "-q",
        remote(R, writer),
        "main:refs/remotes/origin/main",
      );
      const msg = await git(
        work,
        "log",
        "-1",
        "--format=%B",
        said.json.commit ?? "",
      );
      expect(
        msg.includes("\n\nReach-Now: kin"),
        `the commit's trailer: ${msg}`,
      );
      // A database comment, over GitHub's route: the same field, on the comment and its reads.
      const n = await ok<{ number: number }>("POST", `/api/repos/${R}/issues`, {
        auth: bearer(writer),
        body: { title: "Reach in rows", body: "." },
      });
      const refused = await call(
        "POST",
        `/api/repos/${R}/issues/${n.number}/comments`,
        { auth: bearer(writer), body: { body: "@kin", reach: ["kin"] } },
      );
      eq(refused.status, 422, `reach as a list: ${refused.text}`);
      const c = await ok<{ id: number; reach?: unknown }>(
        "POST",
        `/api/repos/${R}/issues/${n.number}/comments`,
        {
          auth: bearer(other),
          body: {
            body: "@Kin and @yo, a look?",
            reach: { "@kin": "now", yo: "send" },
          },
        },
      );
      eq(c.reach, [{ agent: "kin", act: "now" }], "the made comment says so");
      const got = await ok<{ reach?: unknown }>(
        "GET",
        `/api/repos/${R}/issues/comments/${c.id}`,
        { auth: bearer(reader) },
      );
      eq(
        got.reach,
        [{ agent: "kin", act: "now" }],
        "and its read, to a reader",
      );
      const plain = await ok<{ reach?: unknown }>(
        "POST",
        `/api/repos/${R}/issues/${n.number}/comments`,
        { auth: bearer(other), body: { body: "@kin, when you can." } },
      );
      eq(plain.reach, undefined, "no choice: no mark");
      const dbv = (await read(`issue:${n.number}`)).json;
      eq(
        dbv.entries.map((e) => e.reach),
        [undefined, [{ agent: "kin", act: "now" }], undefined],
        "the database conversation's entries",
      );
    },
  );

  await check(
    // Last in the part: old-thing.md's count is the earlier checks'.
    "conversations: ten comments a day by one login all land, each under its own name",
    async () => {
      const made: string[] = [];
      for (let i = 0; i < 10; i++) {
        const r = await post(
          `/${enc("file:issues/old-thing.md")}/entries`,
          { markdown: `Note ${i}.` },
          other,
        );
        eq(r.status, 201, `comment ${i + 1}: ${r.text}`);
        made.push(String(r.json.entry));
      }
      eq(new Set(made).size, 10, `ten names: ${made.join(", ")}`);
    },
  );
}

// Conversations: an issue kept as a file (from the record index) and a database issue, read and
// written as the caller (docs/api/issues.md "Reading and writing issues", "Numbers for issue files").
// What the old gateway's /api/repos/:repo/conversations served is now spread over what the docs
// leave to each interface: a number reads through GitHub's issue routes (/api/v3/repos/…/issues/:n,
// its comments) and MCP's `issue`, `issues`, `board`, `comment`, `update_issue`, `promote`; only
// opening (POST /api/repos/:owner/:repo/conversations) and the board's columns stay REST's own.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mcpTool } from "./mcp-tool.ts";
import { must, type Helpers } from "./types.ts";
import { NOTIFIED_MS } from "./waits.ts";

/** A card or a comment as MCP's `issue` and `board` say it. */
interface McpIssue {
  issue: {
    number: number;
    title: string;
    state: string;
    author: string | null;
    assignees: string[];
    labels: string[];
    comments: number;
    file?: string;
    body: string;
  };
  timeline: {
    total: number;
    from: number;
    items: {
      kind: string;
      event?: string;
      id?: number;
      author?: string | null;
      body?: string;
      updated_at?: string | null;
      file?: string;
    }[];
  };
}
interface McpCard {
  path?: string;
  number: number;
  title: string;
  rank: string | null;
  assignees: string[];
  labels: string[];
  due: string | null;
  parent?: string;
}
interface McpBoard {
  columns: { value: string; count: number; top: McpCard[] }[];
}
interface McpColumn {
  column: string;
  count: number;
  cards: McpCard[];
  next: number | null;
}
interface McpIssues {
  issues: { number: number; state: string; file?: string }[];
  counts: unknown;
  next: string | null;
}
interface V3Issue {
  number: number;
  title: string;
  state: string;
  body: string | null;
  labels: { name: string }[];
  assignees: { login: string }[];
  comments: number;
  html_url: string;
  githost?: { path: string; branch: string | null } | null;
}
interface V3Comment {
  id: number;
  body: string;
  body_html?: string;
  updated_at: string;
  created_at: string;
  user: { login: string } | null;
  reach?: { agent: string; act: "now" }[];
  githost?: { path: string };
}
interface Opened {
  subject?: string;
  subjects?: string[];
  commit: string | null;
  similar: unknown;
  message?: string;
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
    mkRepo,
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
  const adm = await mk("conv-adm");
  const kin = await mk("conv-kin");
  const yo = await mk("conv-yo");
  // Someone the files assign to: an assignee filter names a real account, and the system refuses others.
  const ana = await mk("conv-ana");
  const full = await mkRepo(R, {
    admins: [adm.name],
    writers: [writer.name, other.name, kin.name, yo.name, ana.name],
    readers: [reader.name],
  });
  const V = `/api/v3/repos/${full}`;
  const OPEN = `/api/repos/${full}/conversations`;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  // `login` as a comment file's name carries it: a slash can't sit in a file name.
  const slug = (login: string) => login.replace(/\//g, "-");
  const day = () => new Date().toISOString().slice(0, 10);
  /** One MCP tool call on the repository `repo` (default: R), as `who`. */
  const mcp = <S>(
    who: { token: string },
    name: string,
    args: Record<string, unknown>,
    repo = full,
  ) => mcpTool<S>(t, who, name, { repo, ...args });
  const issueOf = async (who: { token: string }, number: number) => {
    const r = await mcp<McpIssue>(who, "issue", { number });
    expect(!r.isError, `issue #${number}: ${r.text.slice(0, 300)}`);
    return r.structured;
  };
  /** A number's issue as GitHub's route says it. */
  const v3Issue = (n: number, who: { token: string } = writer, repo = full) =>
    call<V3Issue>("GET", `/api/v3/repos/${repo}/issues/${n}`, as(who));
  const comments = async (
    n: number,
    who: { token: string } = reader,
    repo = full,
  ) =>
    ok<V3Comment[]>(
      "GET",
      `/api/v3/repos/${repo}/issues/${n}/comments?per_page=100`,
      as(who),
    );
  /** The number the index gave an issue file, once it has one. */
  const numberOf = async (path: string, repo = full, who = writer) => {
    const r = await until(
      () =>
        ok<V3Issue[]>(
          "GET",
          `/api/v3/repos/${repo}/issues?state=all&per_page=100`,
          as(who),
        ),
      (xs) => xs.some((x) => x.githost?.path === path),
      `${path} numbered`,
    );
    return must(
      r.find((x) => x.githost?.path === path),
      path,
    ).number;
  };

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
  const fetchMain = (repo = R, who = writer) =>
    git(
      work,
      "fetch",
      "-q",
      remote(repo, who),
      "main:refs/remotes/origin/main",
    );
  const show = (p: string) => git(work, "show", `origin/main:${p}`);
  put(
    ".githost/config",
    "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
  );
  put("STATUS.md", "# Conversations\n");
  put(
    "issues/cache-miss.md",
    `---\nstate: doing\nrank: 1\nassignees: [${ana.name}]\nlabels: [bug]\ndue: 2026-12-20\n---\n# Cache misses on cold start\n\nThe first request is slow.\n`,
  );
  put("issues/old-thing.md", "---\nstate: done\n---\n# An old thing\n");
  await commit("Issue: Cache misses on cold start", writer.name);
  put("issues/cache-miss/2026-12-10-ana.md", "Seen it twice.\n");
  await commit("Comment on Cache misses on cold start", other.name);
  await git(work, "push", "-q", remote(R, writer), "main");
  const db = await ok<{ number: number }>("POST", `${V}/issues`, {
    ...as(writer),
    body: { title: "A database issue", body: "Kept in rows." },
  });
  await ok("POST", `${V}/issues/${db.number}/comments`, {
    ...as(other),
    body: { body: "And a reply." },
  });
  const cm = await numberOf("issues/cache-miss.md");
  const old = await numberOf("issues/old-thing.md");

  await check(
    "conversations: an issue file reads as its opening and its comments, who wrote each from the commit",
    async () => {
      const v = await until(
        () => issueOf(reader, cm),
        (x) => x.timeline.total === 1,
        "the file's comment",
      );
      eq(
        [v.issue.title, v.issue.state, v.issue.file, v.issue.body],
        [
          "Cache misses on cold start",
          "open",
          "issues/cache-miss.md",
          "The first request is slow.",
        ],
        "the subject",
      );
      eq(
        [v.issue.assignees, v.issue.labels],
        [[ana.name], ["bug"]],
        "assignees and labels, as the file writes them",
      );
      eq(
        [
          v.issue.author,
          v.timeline.items[0]?.author,
          v.timeline.items[0]?.body,
        ],
        [writer.name, other.name, "Seen it twice."],
        "the opening by its commit's author, the comment by its own",
      );
      eq(
        v.timeline.items[0]?.file,
        "issues/cache-miss/2026-12-10-ana.md",
        "the comment's file",
      );
      // The card: the board's column, rank and due date from the file's front matter.
      const col = await mcp<McpColumn>(reader, "board", { column: "doing" });
      const card = col.structured.cards.find((c) => c.number === cm);
      eq(
        [card?.path, card?.rank, card?.due, card?.assignees, card?.labels],
        ["issues/cache-miss.md", "1", "2026-12-20", [ana.name], ["bug"]],
        "the card says column doing, rank 1 and the due date",
      );
      const g = await v3Issue(cm, reader);
      eq(
        [g.status, g.json.githost?.path, g.json.comments],
        [200, "issues/cache-miss.md", 1],
        "GitHub's route reads it too",
      );
      eq(
        (await v3Issue(old, reader)).json.state,
        "closed",
        "the board's last column is closed",
      );
    },
  );

  await check(
    "conversations: a database issue reads through the same model, with its timeline's events",
    async () => {
      await ok("PATCH", `${V}/issues/${db.number}`, {
        ...as(writer),
        body: { state: "closed" },
      });
      const v = await issueOf(writer, db.number);
      eq(
        [v.issue.file, v.issue.title, v.issue.state, v.issue.comments],
        [undefined, "A database issue", "closed", 1],
        "the subject",
      );
      eq(
        v.timeline.items.map((i) => [i.kind, i.body ?? i.event]),
        [
          ["comment", "And a reply."],
          ["event", "closed"],
        ],
        "the reply, then closing as an event",
      );
      await ok("PATCH", `${V}/issues/${db.number}`, {
        ...as(writer),
        body: { state: "open" },
      });
      eq(
        (await v3Issue(db.number)).json.state,
        "open",
        "reopened, for the checks below",
      );
    },
  );

  await check(
    "conversations: a long timeline comes in pages of 50, from an offset",
    async () => {
      for (let n = 0; n < 51; n++)
        put(
          `issues/cache-miss/2026-12-11-${String(n).padStart(2, "0")}.md`,
          `Comment ${n}.\n`,
        );
      await commit("many comments", other.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      const p1 = await until(
        () => mcp<McpIssue>(reader, "issue", { number: cm, from: 0 }),
        (x) => (x.structured as McpIssue | undefined)?.timeline.total === 52,
        "52 comments",
      );
      // `from` answers the 50 items from there (docs/api/mcp.md `issue`), 52 comments or more.
      eq(
        [p1.structured.timeline.items.length, p1.structured.timeline.from],
        [50, 0],
        "from 0, a page of 50",
      );
      const p2 = await mcp<McpIssue>(reader, "issue", { number: cm, from: 50 });
      eq(
        p2.structured.timeline.items.map((i) => i.file),
        [
          "issues/cache-miss/2026-12-11-49.md",
          "issues/cache-miss/2026-12-11-50.md",
        ],
        "the rest, from 50",
      );
      // Without `from`, a long one answers its first and last 20 and says how many there are.
      const head = (await issueOf(reader, cm)).timeline;
      eq([head.total, head.items.length], [52, 40], "first and last 20");
    },
  );

  await check(
    "conversations: issue files and database issues listed together",
    async () => {
      const ids = async (q: Record<string, unknown>) =>
        (await mcp<McpIssues>(reader, "issues", q)).structured.issues
          .map((i) => i.number)
          .sort((a, b) => a - b);
      eq(
        await ids({}),
        [db.number, cm].sort((a, b) => a - b),
        "open ones of both kinds",
      );
      eq(await ids({ state: "closed" }), [old], "closed");
      eq(await ids({ assignee: ana.name }), [cm], "assigned");
      const all = (
        await ok<V3Issue[]>("GET", `${V}/issues?state=all`, as(reader))
      ).map((i) => i.number);
      eq(
        all.slice().sort((a, b) => a - b),
        [db.number, cm, old].sort((a, b) => a - b),
        "GitHub's list has both kinds",
      );
      // The board's order: the cards of a column ranked first.
      const todo = await mcp<McpBoard>(reader, "board", {});
      eq(
        todo.structured.columns.map((c) => [c.value, c.count]),
        [
          ["todo", 1],
          ["doing", 1],
          ["done", 1],
        ],
        "the board counts both kinds by column",
      );
    },
  );

  await check(
    "conversations: a comment is a file beside the issue, committed as its writer",
    async () => {
      const r = await ok<V3Comment>("POST", `${V}/issues/${cm}/comments`, {
        ...as(writer),
        body: { body: "Fixed by warming the cache.\n" },
      });
      const path = `issues/cache-miss/${day()}-${slug(writer.name)}.md`;
      eq(
        r.githost?.path,
        path,
        "named <date>-<login>.md, as a hand-written one",
      );
      // Read-your-writes: the very next read has it.
      const now = await v3Issue(cm, writer);
      eq(now.json.comments, 53, "the writer's next read sees the comment");
      await fetchMain();
      eq(
        await show(path),
        "Fixed by warming the cache.",
        "plain Markdown, no front matter",
      );
      eq(
        await git(work, "log", "-1", "--format=%an|%cn|%s", "origin/main"),
        `${writer.name}|${writer.name}|Comment on Cache misses on cold start`,
        "authored and committed as the caller",
      );
      const again = await ok<V3Comment>("POST", `${V}/issues/${cm}/comments`, {
        ...as(writer),
        body: { body: "And again." },
      });
      eq(
        again.githost?.path,
        `issues/cache-miss/${day()}-${slug(writer.name)}-2.md`,
        "a second the same day takes the next name",
      );
      const viaMcp = await mcp<{ number: number }>(writer, "comment", {
        number: cm,
        markdown: "Through MCP.",
      });
      expect(!viaMcp.isError, `MCP comment: ${viaMcp.text}`);
      eq(
        (await v3Issue(cm, writer)).json.comments,
        55,
        "MCP's comment is a file too",
      );
    },
  );

  await check("conversations: two comments at once both survive", async () => {
    const [a, b] = await Promise.all([
      call<V3Comment>("POST", `${V}/issues/${old}/comments`, {
        ...as(writer),
        body: { body: "From the writer." },
      }),
      call<V3Comment>("POST", `${V}/issues/${old}/comments`, {
        ...as(other),
        body: { body: "From the other." },
      }),
    ]);
    eq([a.status, b.status], [201, 201], `both: ${a.text} ${b.text}`);
    const v = await until(
      () => comments(old),
      (x) => x.length === 2,
      "both indexed",
    );
    eq(
      v.map((e) => e.body).sort(),
      ["From the other.", "From the writer."],
      "both comments are there",
    );
  });

  await check(
    "conversations: a comment is edited and deleted in place, as a commit or its row",
    async () => {
      const said = await ok<V3Comment>("POST", `${V}/issues/${old}/comments`, {
        ...as(writer),
        body: { body: "Typo hree." },
      });
      const at = `${V}/issues/comments/${said.id}`;
      // A file's times are its commits' author times, whole seconds: an edit in the second the
      // comment was written would read as unedited (docs/api/issues.md "Times"), so let one pass.
      await new Promise((res) => setTimeout(res, 1100));
      const ed = await call<V3Comment>("PATCH", at, {
        ...as(writer),
        body: { body: "Typo here." },
      });
      eq([ed.status, ed.json.body], [200, "Typo here."], `edit: ${ed.text}`);
      const mine = (await comments(old)).find((c) => c.id === said.id);
      eq(
        [mine?.body, mine?.updated_at !== mine?.created_at],
        ["Typo here.", true],
        "read back, marked edited",
      );
      // MCP edits the same comment by its id.
      const viaMcp = await mcp(writer, "edit_comment", {
        comment: said.id,
        markdown: "Typo here, too.",
      });
      expect(!viaMcp.isError, `edit_comment: ${viaMcp.text}`);
      eq(
        (await comments(old)).find((c) => c.id === said.id)?.body,
        "Typo here, too.",
        "MCP's edit",
      );
      // A comment's Markdown comes as HTML too, as a database comment's body_html.
      const bold = await ok<V3Comment>("POST", `${V}/issues/${old}/comments`, {
        ...as(writer),
        body: { body: "**Settle the launch date** by #1." },
      });
      const html = await ok<V3Comment>(
        "GET",
        `${V}/issues/comments/${bold.id}`,
        {
          auth: bearer(writer),
          headers: { accept: "application/vnd.github.html+json" },
        },
      );
      eq(
        (await call("DELETE", at, as(reader))).status,
        403,
        "a reader may not delete a comment",
      );
      eq(
        (await call("DELETE", at, as(writer))).status,
        204,
        "the writer deletes it",
      );
      eq(
        (await comments(old)).some((c) => c.id === said.id),
        false,
        "gone",
      );
      eq(
        (await call("DELETE", at, as(writer))).status,
        404,
        "a deleted comment's id names nothing",
      );
      const viaDelete = await mcp<{ deleted: boolean }>(
        writer,
        "delete_comment",
        { comment: bold.id },
      );
      eq(
        [viaDelete.isError, viaDelete.structured.deleted],
        [false, true],
        `delete_comment: ${viaDelete.text}`,
      );
      // A database comment: by its id, through the issue's own route.
      const own = await ok<V3Comment>(
        "POST",
        `${V}/issues/${db.number}/comments`,
        {
          ...as(writer),
          body: { body: "Rows too." },
        },
      );
      eq(
        (
          await call("PATCH", `${V}/issues/comments/${own.id}`, {
            ...as(writer),
            body: { body: "Rows, too." },
          })
        ).status,
        200,
        "a database comment edited",
      );
      eq(
        (await comments(db.number)).find((c) => c.id === own.id)?.body,
        "Rows, too.",
        "read back",
      );
      eq(
        (await call("DELETE", `${V}/issues/comments/${own.id}`, as(writer)))
          .status,
        204,
        "a database comment deleted",
      );
      eq(
        (await comments(db.number)).some((c) => c.id === own.id),
        false,
        "gone",
      );
      // Gap, asserted last: GET with the HTML media type adds no body_html to an issue comment.
      expect(
        html.body_html?.includes("<strong>Settle the launch date</strong>") ===
          true && !html.body_html.includes("**"),
        `the comment as HTML: ${JSON.stringify(html)}`,
      );
    },
  );

  await check(
    "conversations: open, close and reopen an issue file; other front matter kept",
    async () => {
      const r = await call<Opened>("POST", OPEN, {
        ...as(writer),
        body: {
          title: "Slow page loads",
          markdown: "The board is slow.",
          assignees: [other.name],
          labels: ["perf"],
        },
      });
      eq(
        [r.status, r.json.subject],
        [201, "file:issues/slow-page-loads.md"],
        `open: ${r.text}`,
      );
      await fetchMain();
      eq(
        await show("issues/slow-page-loads.md"),
        `---\nstate: todo\nassignees: [${other.name}]\nlabels: [perf]\n---\n# Slow page loads\n\nThe board is slow.`,
        "the file, in the shape the others are",
      );
      const slow = await numberOf("issues/slow-page-loads.md");
      eq(
        (await v3Issue(slow)).json.title,
        "Slow page loads",
        "the issue opened just before reads at once",
      );
      const c1 = await call<V3Issue>("PATCH", `${V}/issues/${cm}`, {
        ...as(writer),
        body: { state: "closed", labels: ["bug", "fixed"] },
      });
      eq(c1.status, 200, `close: ${c1.text}`);
      eq(c1.json.state, "closed", "the answer reads it closed");
      await fetchMain();
      eq(
        await show("issues/cache-miss.md"),
        `---\nstate: done\nrank: 1\nassignees: [${ana.name}]\nlabels: [bug, fixed]\ndue: 2026-12-20\n---\n# Cache misses on cold start\n\nThe first request is slow.`,
        "closing sets the board's last column in place; other keys pass through",
      );
      const tip = await git(work, "rev-parse", "origin/main");
      const same = await call("PATCH", `${V}/issues/${cm}`, {
        ...as(writer),
        body: { state: "closed" },
      });
      eq(same.status, 200, `closed again: ${same.text}`);
      await fetchMain();
      eq(
        await git(work, "rev-parse", "origin/main"),
        tip,
        "no change, no commit",
      );
      const c2 = await call("PATCH", `${V}/issues/${cm}`, {
        ...as(writer),
        body: { state: "open" },
      });
      eq(c2.status, 200, `reopen: ${c2.text}`);
      const todo = await until(
        () => mcp<McpColumn>(writer, "board", { column: "todo" }),
        (x) => x.structured.cards.some((c) => c.number === cm),
        "reopened into the first column",
      );
      eq(
        todo.structured.column,
        "todo",
        "reopening sets the first state value, as a new issue gets",
      );
      const d = await call("PATCH", `${V}/issues/${db.number}`, {
        ...as(writer),
        body: { state: "closed", labels: ["triaged"] },
      });
      eq(d.status, 200, `a database issue: ${d.text}`);
      eq((await v3Issue(db.number)).json.state, "closed", "closed in its rows");
      // MCP opens one too, and moves a card on the board.
      const opened = await mcp<{ number: number; file?: string }>(
        writer,
        "open_issue",
        { title: "Opened by MCP", markdown: "Hello." },
      );
      eq(
        [opened.isError, opened.structured.file],
        [false, "issues/opened-by-mcp.md"],
        `open_issue: ${opened.text}`,
      );
      const mv = await mcp(writer, "update_issue", {
        number: opened.structured.number,
        column: "doing",
        rank: 2,
      });
      expect(!mv.isError, `move: ${mv.text}`);
      await until(
        () => mcp<McpColumn>(writer, "board", { column: "doing" }),
        (x) =>
          x.structured.cards.some((c) => c.number === opened.structured.number),
        "the card moved",
      );
    },
  );

  await check(
    "conversations: a reader and an outsider may not write",
    async () => {
      eq(
        (
          await call("PATCH", `${V}/issues/${cm}`, {
            ...as(reader),
            body: { state: "closed" },
          })
        ).status,
        403,
        "a reader's close",
      );
      eq(
        (
          await call("POST", OPEN, {
            ...as(reader),
            body: { title: "Nope", project: "" },
          })
        ).status,
        403,
        "a reader's new issue",
      );
      eq(
        (
          await call("POST", `${V}/issues/${cm}/comments`, {
            ...as(out),
            body: { body: "No." },
          })
        ).status,
        404,
        "an outsider",
      );
      const mv = await mcp<{ status: number }>(reader, "update_issue", {
        number: cm,
        state: "closed",
      });
      eq(
        [mv.isError, mv.structured.status],
        [true, 403],
        "a reader's MCP close",
      );
      // A reader's comment is allowed, as on a numbered issue: someone with a role here and
      // issues: write has githost commit it for them, inside the issue folder (parity A-527,
      // record-numbers.ts writerOf "speak"). The old route's 403 for a reader is gone on purpose.
      const c = await call<V3Comment>("POST", `${V}/issues/${cm}/comments`, {
        ...as(reader),
        body: { body: "A reader speaks." },
      });
      eq(c.status, 201, `a reader's comment: ${c.text}`);
      eq(
        (await comments(cm, reader)).some((x) => x.body === "A reader speaks."),
        true,
        "it's on the issue",
      );
      const cMcp = await mcp(reader, "comment", {
        number: cm,
        markdown: "A reader speaks over MCP.",
      });
      eq(cMcp.isError, false, `a reader's MCP comment: ${cMcp.text}`);
    },
  );

  await check(
    "conversations: an outsider reads nothing; unknown numbers are 404",
    async () => {
      eq((await v3Issue(cm, out)).status, 404, "an outsider");
      const m = await mcp<{ status: number }>(out, "issue", { number: cm });
      eq(
        [m.isError, m.structured.status],
        [true, 404],
        "an outsider's MCP read",
      );
      const b = await mcp<{ status: number }>(out, "board", {});
      eq([b.isError, b.structured.status], [true, 404], "an outsider's board");
      eq(
        (await call("GET", `${V}/issues?state=all`, as(out))).status,
        404,
        "an outsider's list",
      );
      eq((await v3Issue(9999)).status, 404, "no such issue");
      const none = await mcp<{ status: number }>(writer, "issue", {
        number: 9999,
      });
      eq(
        [none.isError, none.structured.status],
        [true, 404],
        "no such number over MCP",
      );
      const bad = await mcp(writer, "issues", { state: "nope" });
      eq(bad.isError, true, "a bad filter");
    },
  );

  await check(
    "conversations: several issues in one commit; the answer's similar list is always empty (githost doesn't look for duplicates)",
    async () => {
      const open = (body: Record<string, unknown>) =>
        call<Opened>("POST", OPEN, { ...as(writer), body });
      const one = await open({ title: "Page loads are slow on mobile" });
      eq(
        [one.status, one.json.similar],
        [201, []],
        `filed, and no duplicate hint (docs/api/issues.md "Opening"): ${one.text}`,
      );
      const many = await open({
        issues: [
          { title: "Write the release notes", labels: ["docs"] },
          { title: "Tag the release" },
          { title: "Tag the release", markdown: "The second, same name." },
        ],
      });
      eq(
        [many.status, many.json.subjects, many.json.similar],
        [
          201,
          [
            "file:issues/write-the-release-notes.md",
            "file:issues/tag-the-release.md",
            "file:issues/tag-the-release-2.md",
          ],
          [[], [], []],
        ],
        `three in one: ${many.text}`,
      );
      await fetchMain();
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
          `${writer.name} Open Write the release notes; Tag the release; Tag the release`,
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
      const th = (
        await until(
          () =>
            ok<Thread[]>("GET", "/api/v3/notifications?all=true", as(other)),
          (x) => x.some((n) => n.subject.title === "Notify me"),
          "the assignee's notification",
          // The record pass, then the events, notify and deliver queues (waits.ts).
          NOTIFIED_MS,
        )
      ).find((n) => n.subject.title === "Notify me");
      eq(th?.reason, "assign", "reason assign");
    },
  );

  await check(
    "conversations: parent: a child's card names its parent",
    async () => {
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
      await commit("Goals and pieces", writer.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      const cards = async (column: string) =>
        (
          await until(
            () => mcp<McpColumn>(writer, "board", { column }),
            (x) => x.structured.count > 0,
            `${column} cards`,
          )
        ).structured.cards;
      const parentOf = async (title: string) => {
        for (const col of ["todo", "doing", "done"]) {
          const c = (await cards(col).catch(() => [])).find(
            (k) => k.title === title,
          );
          if (c !== undefined) return c.parent;
        }
        return undefined;
      };
      await until(
        () => parentOf("Piece B1"),
        (p) => p !== undefined,
        "the pieces indexed",
      );
      eq(
        [
          await parentOf("Piece A"),
          await parentOf("Piece B"),
          await parentOf("Piece B1"),
          await parentOf("The goal"),
        ],
        ["The goal", "The goal", "Piece B", undefined],
        "parents as the board names them: from the folder, ./, and from the root (a leading /)",
      );
    },
  );
  // Retired, with the old conversation read they used (GET /api/repos/:repo/conversations/:subject
  // with its `parent`, `children` counts, `stale`, `assigned_by` and derived `events`, and the
  // board's cards' `children`): docs/api/issues.md "Reading and writing issues" leaves the board and
  // a conversation to the web page and MCP, and MCP's `board` card says only its parent's title.
  // The family's rules (a subtree counted once through a cycle, a rename's `moved_to` and `stale`,
  // assigned-by) are read from the same index by the web and are covered by apps/repo/test/
  // record-index tests (see the api-suites notebook's conversations row).

  await check(
    "conversations: a checklist item becomes a child issue in one commit: the child names its parent, the item becomes a link to it",
    async () => {
      await git(work, "fetch", "-q", remote(R, writer), "main");
      await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
      put(
        "issues/epic.md",
        "---\nstate: doing\n---\n# The epic\n\n- [ ] Write the docs\n- [ ] Ship it\n\n```\n- [ ] Not an item\n```\n",
      );
      await commit("The epic", writer.name);
      await git(work, "push", "-q", remote(R, writer), "main");
      await numberOf("issues/epic.md");
      const subject = "file:issues/epic.md";
      const rd = await mcp<{ status: number }>(reader, "promote", {
        subject,
        item: "Ship it",
      });
      eq([rd.isError, rd.structured.status], [true, 403], "a reader may not");
      const r = await mcp<{ subject: string; path: string }>(other, "promote", {
        subject,
        item: "Ship it",
        markdown: "Release when the docs are in.",
      });
      eq(
        [r.isError, r.structured.subject],
        [false, "file:issues/ship-it.md"],
        `promoted: ${r.text}`,
      );
      await fetchMain();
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
      const again = await mcp<{ status: number }>(other, "promote", {
        subject,
        item: "Ship it",
      });
      const fenced = await mcp<{ status: number }>(other, "promote", {
        subject,
        item: "Not an item",
      });
      eq(
        [again, fenced].map((x) => [x.isError, x.structured.status]),
        [
          [true, 422],
          [true, 422],
        ],
        "an item already linked, and a line in fenced code, are refused",
      );
      // A database issue's checklist is promoted too, by its number (docs/api/issues.md): a new
      // issue and the item in the parent's body made a plain line naming it.
      const parent = await ok<{ number: number }>("POST", `${V}/issues`, {
        ...as(other),
        body: { title: "A checklist", body: "- [ ] Do one\n- [ ] Do two\n" },
      });
      const child = await mcp<{ number: number }>(other, "promote", {
        subject: `issue:${parent.number}`,
        item: "Do one",
      });
      eq(child.isError, false, `a database issue's item: ${child.text}`);
      // The edit and the read can pass each other under load: wait for the body to change.
      const pbody =
        (
          await until(
            () => v3Issue(parent.number, other),
            (r) => r.json.body?.includes("- [ ] Do one") === false,
            "the parent's body without the box",
          )
        ).json.body ?? "";
      eq(
        [
          pbody.includes("- [ ] Do one"),
          pbody.includes("- [ ] Do two"),
          (await v3Issue(child.structured.number, other)).status,
        ],
        [false, true, 200],
        `the item no longer a box, the new issue there: ${pbody}`,
      );
    },
  );

  await check(
    "conversations: a path grant holds: an agent with projects/geo/ only files, comments and moves there, and is refused billing's, naming why",
    async () => {
      const geo = await mk("conv-geo");
      const P = await mkRepo(`${R}-paths`, {
        writers: [writer.name, { name: geo.name, paths: ["projects/geo/"] }],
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
      const tiles = await numberOf("projects/geo/issues/tiles.md", P, geo);
      const invoices = await numberOf(
        "projects/billing/issues/invoices.md",
        P,
        geo,
      );
      const filed = await call("POST", capi, {
        ...as(geo),
        body: { title: "Label the tiles", project: "projects/geo" },
      });
      const refused = await call("POST", capi, {
        ...as(geo),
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
      const issues = `/api/v3/repos/${P}/issues`;
      const said = await call("POST", `${issues}/${tiles}/comments`, {
        ...as(geo),
        body: { body: "On it." },
      });
      const notSaid = await call("POST", `${issues}/${invoices}/comments`, {
        ...as(geo),
        body: { body: "Me too." },
      });
      const notClosed = await call("PATCH", `${issues}/${invoices}`, {
        ...as(geo),
        body: { state: "closed" },
      });
      // Columns are written from an index at main's tip: until the record has read the files just
      // filed, the answer is 409 (try again), whoever asks. Wait for it, then see who is refused.
      const notColumn = await until(
        () =>
          call(
            "POST",
            `/api/repos/${P}/board/columns?project=projects/billing`,
            { ...as(geo), body: { value: "review" } },
          ),
        (r) => r.status !== 409,
        "the record caught up with main",
      );
      eq(
        [said.status, notSaid.status, notClosed.status, notColumn.status],
        [201, 403, 403, 403],
        `comments in geo; billing's comment, close and columns refused: ${notColumn.text}`,
      );
      const moved = await mcp(
        geo,
        "update_issue",
        { number: tiles, state: "closed" },
        P,
      );
      const notMoved = await mcp<{ status: number }>(
        geo,
        "update_issue",
        { number: invoices, state: "closed" },
        P,
      );
      eq(
        [moved.isError, notMoved.isError, notMoved.structured.status],
        [false, true, 403],
        "MCP agrees: geo's close goes through, billing's is refused",
      );
    },
  );
  // Retired: the board's per-card `movable` and a conversation's `viewer.write` (what the web's
  // Move menu reads). No route serves them: the web computes them from the grant, and the refusals
  // above, REST's and MCP's, are what an API client sees.

  await check(
    "conversations: an issue file has a number of its own, and GitHub's issue routes read, comment on and close it by that number",
    async () => {
      const N = await mkRepo(`${R}-numbers`, {
        writers: [writer.name, ana.name],
        readers: [reader.name],
      });
      const issues = `/api/v3/repos/${N}/issues`;
      const first = await ok<{ number: number }>("POST", issues, {
        ...as(writer),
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
        `---\nstate: todo\nlabels: [maps]\nassignees: [${ana.name}]\n---\n# Tiles render late\n\nOn slow phones.\n`,
      );
      at("issues/geo/2026-12-10-ana.md", "Seen it.\n");
      at("issues/two.md", "# Two\n");
      await git(w, "add", ".");
      await git(
        w,
        "commit",
        "-qm",
        "two issues",
        `--author=${writer.name} <${writer.name}@agents.invalid>`,
      );
      await git(w, "push", "-q", remote(N, writer), "main");
      const n = await numberOf("issues/geo.md", N);
      const two = await numberOf("issues/two.md", N);
      const after = await ok<{ number: number }>("POST", issues, {
        ...as(writer),
        body: { title: "A database issue after" },
      });
      eq(
        [n !== two, n > first.number, after.number > Math.max(n, two)],
        [true, true, true],
        `one sequence: #${first.number}, then the files #${n} and #${two}, then #${after.number}`,
      );
      const got = await call<V3Issue>("GET", `${issues}/${n}`, as(reader));
      eq(
        [
          got.status,
          got.json.number,
          got.json.title,
          got.json.state,
          got.json.body,
          got.json.labels.map((l) => l.name),
          got.json.comments,
          got.json.githost?.path,
          got.json.html_url.endsWith("/issues/geo.md"),
        ],
        [
          200,
          n,
          "Tiles render late",
          "open",
          "On slow phones.",
          ["maps"],
          1,
          "issues/geo.md",
          true,
        ],
        `GET /issues/${n} reads the file: ${got.text}`,
      );
      const said = await call<V3Comment>("POST", `${issues}/${n}/comments`, {
        ...as(writer),
        body: { body: "Fixed on main." },
      });
      const list = await ok<V3Comment[]>(
        "GET",
        `${issues}/${n}/comments`,
        as(writer),
      );
      eq(
        [said.status, list.map((c) => c.body)],
        [201, ["Seen it.", "Fixed on main."]],
        `a comment by number is a comment file: ${said.text}`,
      );
      // A comment file's id names that file while it's there: deleting one before it leaves the
      // next one's id on the next one, and the deleted one's id names nothing.
      const third = await ok<V3Comment>("POST", `${issues}/${n}/comments`, {
        ...as(writer),
        body: { body: "Third." },
      });
      const cached = await ok<V3Comment[]>(
        "GET",
        `${issues}/${n}/comments`,
        as(writer),
      );
      const fixed = must(
        cached.find((c) => c.body === "Fixed on main."),
        "the second comment",
      );
      const gone = await call(
        "DELETE",
        `${issues}/comments/${fixed.id}`,
        as(writer),
      );
      const byStale = await call<V3Comment>(
        "PATCH",
        `${issues}/comments/${third.id}`,
        { ...as(writer), body: { body: "Third, edited." } },
      );
      const again = await call("PATCH", `${issues}/comments/${fixed.id}`, {
        ...as(writer),
        body: { body: "Back?" },
      });
      // An edit is a commit the record then reads: wait for it before reading back, by the comment
      // and by the list (the list reads the record's own pass).
      const read = await until(
        () =>
          call<V3Comment>("GET", `${issues}/comments/${third.id}`, as(writer)),
        (r) => r.json.body === "Third, edited.",
        "the edited comment read back",
      );
      const listed = await until(
        () => ok<V3Comment[]>("GET", `${issues}/${n}/comments`, as(writer)),
        (cs) => cs.some((c) => c.body === "Third, edited."),
        "the edited comment in the list",
      );
      eq(
        [
          cached.find((c) => c.body === "Third.")?.id === third.id,
          gone.status,
          byStale.status,
          byStale.json.githost?.path === third.githost?.path,
          again.status,
          read.json.body,
          listed.map((c) => c.body),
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
        `a comment file's id outlives the comments before it`,
      );
      const retitled = await call("PATCH", `${issues}/${n}`, {
        ...as(writer),
        body: { title: "Renamed" },
      });
      const byReader = await call("PATCH", `${issues}/${n}`, {
        ...as(reader),
        body: { state: "closed" },
      });
      const closed = await call<V3Issue>("PATCH", `${issues}/${n}`, {
        ...as(writer),
        body: { state: "closed", labels: ["maps", "slow"] },
      });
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
        (await call("GET", `${issues}/${after.number + 100}`, as(writer)))
          .status,
        404,
        "a number nothing holds is a 404",
      );
      // GET /issues lists the files beside the database's issues, in one order, filtered and paged.
      const nums = async (q: string) =>
        (
          await ok<{ number: number }[]>("GET", `${issues}?${q}`, as(writer))
        ).map((i) => i.number);
      const everyone = [first.number, n, two, after.number].sort(
        (x, y) => y - x,
      );
      eq(
        [
          await nums("state=all"),
          await nums("state=all&direction=asc"),
          await nums("state=closed"),
          await nums("state=all&labels=slow"),
          await nums(`assignee=${ana.name}&state=all`),
          await nums("state=all&milestone=*"),
        ],
        [everyone, [...everyone].reverse(), [n], [n], [n], []],
        "GET /issues: both kinds, newest number first; state, labels and assignee reach the files; a milestone leaves them out",
      );
      // The list pages by cursor, as `Link: rel="next"` names it (docs/api/issues.md:458): the first
      // page, then the one the link leads to, together read across both kinds.
      const page = (url: string) =>
        call<{ number: number }[]>("GET", url, as(writer));
      const first1 = await page(`${issues}?state=all&per_page=1`);
      const next = /<([^>]*)>; rel="next"/.exec(
        first1.headers.get("link") ?? "",
      )?.[1];
      const second =
        next === undefined
          ? undefined
          : await page(new URL(next).pathname + new URL(next).search);
      eq(
        [first1.json.map((i) => i.number), second?.json.map((i) => i.number)],
        [[everyone[0]], [everyone[1]]],
        `paged across both, by Link's next: ${first1.headers.get("link") ?? "no Link"}`,
      );
    },
  );

  await check(
    'conversations: "Fixes #n" in a commit on main, or "Closes #n" in a merged pull request, closes issue file n, as a commit by whoever pushed or merged',
    async () => {
      const K = await mkRepo(`${R}-closes`, { writers: [writer.name] });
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
      const pushed = await numberOf("issues/pushed.md", K);
      const merged = await numberOf("issues/merged.md", K);
      // A push straight to main.
      at("README.md", "# Closes\n");
      await commitAll(`Add a readme\n\nFixes #${pushed}`);
      await git(w, "push", "-q", remote(K, writer), "main");
      const closed = (n: number) =>
        until(
          () => v3Issue(n, writer, K),
          (x) => x.status === 200 && x.json.state === "closed",
          `#${n} closed`,
        );
      await closed(pushed);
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
      const pr = await ok<{ number: number }>(
        "POST",
        `/api/v3/repos/${K}/pulls`,
        {
          ...as(writer),
          body: {
            title: "A note",
            head: "fix",
            base: "main",
            body: `Closes #${merged}.`,
          },
        },
      );
      const mg = await call(
        "PUT",
        `/api/v3/repos/${K}/pulls/${pr.number}/merge`,
        {
          ...as(writer),
          body: {},
        },
      );
      eq(mg.status, 200, `the merge ${mg.text}`);
      await closed(merged);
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
    "conversations: an issue file is open or closed by its own project's schema, in GET /issues and MCP's issues",
    async () => {
      const S = await mkRepo(`${R}-states`, { writers: [writer.name] });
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
      const tiles = await numberOf("projects/geo/issues/tiles.md", S);
      const nums = async (q: string) =>
        (
          await ok<{ number: number }[]>(
            "GET",
            `/api/v3/repos/${S}/issues?${q}`,
            as(writer),
          )
        ).map((i) => i.number);
      const viaMcp = await mcp<McpIssues>(
        writer,
        "issues",
        { state: "closed" },
        S,
      );
      eq(
        [
          (await v3Issue(tiles, writer, S)).json.state,
          (await nums("state=closed")).includes(tiles),
          (await nums("state=open")).includes(tiles),
          viaMcp.structured.issues.map((i) => i.file),
        ],
        ["closed", true, false, ["projects/geo/issues/tiles.md"]],
        "shipped closes geo's issue: GET /issues and MCP's issues agree with the issue itself",
      );
    },
  );

  await check(
    "conversations: a comment asks the agents it mentions to look now, as the server judges it",
    async () => {
      // There's no choice to make (docs/api/pulls.md "Reaching an agent from a comment"; prod-status's
      // b62b33917 dropped the body's `reach`): a writer's mention asks each agent it names to look
      // now, anyone else's is delivered as any other, and the reads say who was asked.
      const opened = await call<Opened>("POST", OPEN, {
        ...as(writer),
        body: { title: "Reach the builder", markdown: "Who builds it?" },
      });
      eq(opened.status, 201, `open: ${opened.text}`);
      const n = await numberOf("issues/reach-the-builder.md");
      const said = await call<V3Comment>("POST", `${V}/issues/${n}/comments`, {
        ...as(writer),
        body: { body: `@${kin.name}, @${yo.name} and @zed: is it built?` },
      });
      eq(said.status, 201, `comment: ${said.text}`);
      const both = [
        { agent: kin.name, act: "now" },
        { agent: yo.name, act: "now" },
      ];
      eq(
        said.json.reach,
        both,
        "the file comment's answer: both asked to look now",
      );
      const listed = await comments(n, writer);
      eq(
        listed.map((c) => c.reach),
        [both],
        "and its read",
      );
      await fetchMain();
      const msg = await git(work, "log", "-1", "--format=%B", "origin/main");
      expect(
        msg.includes(`\n\nReach-Now: ${kin.name}\nReach-Now: ${yo.name}`),
        `the commit's trailers: ${msg}`,
      );
      // A database comment, over GitHub's route: the same field, on the comment and its reads.
      const dbn = await ok<{ number: number }>("POST", `${V}/issues`, {
        ...as(writer),
        body: { title: "Reach in rows", body: "." },
      });
      const c = await ok<V3Comment>(
        "POST",
        `${V}/issues/${dbn.number}/comments`,
        {
          ...as(other),
          body: { body: `@${kin.name} and @${yo.name}, a look?` },
        },
      );
      eq(c.reach, both, "the made comment says so");
      const got = await ok<V3Comment>(
        "GET",
        `${V}/issues/comments/${c.id}`,
        as(reader),
      );
      eq(got.reach, both, "and its read, to a reader");
      // A reader can't ask anyone to look now: their mention is delivered as any other, with no mark.
      const plain = await ok<V3Comment>(
        "POST",
        `${V}/issues/${dbn.number}/comments`,
        { ...as(reader), body: { body: `@${kin.name}, when you can.` } },
      );
      eq(plain.reach, undefined, "a reader's mention: no mark");
      eq(
        (await comments(dbn.number)).map((e) => e.reach),
        [both, undefined],
        "the database conversation's comments",
      );
    },
  );
}

// githost's MCP server for agents (apps/gateway/src/mcp/, program repository
// projects/platform/notebooks/mcp.md). What an agent relies on:
// - the official MCP client (@modelcontextprotocol/client) works against it, as a 2026-07-28
//   client and as a 2025 client with the handshake, with nothing but its githost token;
// - every `page` a tool returns opens on the web (Claude Code draws no views: the link is what a person gets);
// - each tool is its route: the same answers, refusals and limits, acting as the calling agent,
//   (the old gateway's check that an MCP call costs exactly its route's subrequests is retired: the
//   system sends no x-githost-subrequests header, and tests/system/subrequests.ts counts them);
// - commit_files commits as the agent, refuses readers, and reports a stale base with what's there;
// - project, board and decision are their record routes; ask_decision, decide and record_reported_decision
//   write decision files as the agent, and the record says who decided (the agent) and that it was reported;
// - the transport refuses what the spec says to: no token (401 with WWW-Authenticate), a foreign
//   Origin, batches, GET, mismatched headers, unsupported versions, unknown tools.
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { must, type Helpers, type Principal } from "./types.ts";

/** A tool's result; `S` names the structured content the test reads (githost always sends it). */
type ToolOut<S> = {
  content: { type: string; text?: string }[];
  structuredContent: S;
  isError?: boolean | undefined;
};
/** A tool's refusal: the route's status and error, and a stale base's conflicts. */
type ToolError = {
  status: number;
  error?: string;
  type?: string;
  details?: { conflicts?: { path: string }[] };
};
/** commit_files' answer. */
type Committed = { commit: string; page: string };
/** A JSON-RPC response (or a JSON-RPC error); `Res` names the result the test reads. */
type RpcAnswer<Res> = {
  result?: Res;
  error?: { code: number; data?: { requested?: string } };
};

const MODERN = "2026-07-28";
// In the order the system lists them (apps/mcp/src/tools/tools.ts).
const TOOLS = [
  "status",
  "remove_status",
  "issues",
  "issue",
  "open_issue",
  "update_issue",
  "comment",
  "edit_comment",
  "delete_comment",
  "repos",
  "record",
  "project",
  "read_file",
  "list_tree",
  "log",
  "compare",
  "search",
  "commit_files",
  "board",
  "schema",
  "promote",
  "overlaps",
  "decision",
  "ask_decision",
  "decide",
  "record_reported_decision",
  "tell_about_decision",
  "reply_to_decision",
  "correct_assumption",
  "pull_request",
  "pull_files",
  "open_pull_request",
  "update_pull_request",
  "review_pull_request",
  "merge_pull_request",
  "cancel_merge",
  "watch",
  "unwatch",
  "watches",
  "notifications",
  "read_notification",
  "take_delivery",
  "ack_delivery",
  "send",
  "receipts",
  "session",
  "whoami",
  "report_usage",
  "status_since",
  "start_agent",
  "agents",
  "agent",
  "statuses",
  "set_goal",
  "stop_agent",
  "set_grant",
  "renew_agent",
  "retire_agent",
  "transcript",
  "budget",
  "fund",
  "set_budget",
];
const WRITES = [
  "status",
  "remove_status",
  "open_issue",
  "update_issue",
  "comment",
  "edit_comment",
  "delete_comment",
  "commit_files",
  "promote",
  "ask_decision",
  "decide",
  "record_reported_decision",
  "tell_about_decision",
  "reply_to_decision",
  "correct_assumption",
  "open_pull_request",
  "update_pull_request",
  "review_pull_request",
  "merge_pull_request",
  "cancel_merge",
  "watch",
  "unwatch",
  "read_notification",
  "ack_delivery",
  "send",
  "report_usage",
  "start_agent",
  "set_goal",
  "stop_agent",
  "set_grant",
  "renew_agent",
  "retire_agent",
  "fund",
  "set_budget",
];

export async function run(t: Helpers): Promise<void> {
  const {
    check,
    eq,
    ok,
    call,
    mk,
    bearer,
    git,
    sh,
    remote,
    tmp,
    BASE,
    R: base,
  } = t;
  const expect: Helpers["expect"] = t.expect;
  const name = `mcp-${base}`;
  const repo = `acceptance/${name}`;
  const w = await mk("mw");
  const rd = await mk("mr");
  const outsider = await mk("mo");
  await t.mkRepo(name, { writers: [w.name], readers: [rd.name] });

  /** Every `page` a tool returned, with whom it was returned to: each must open (the last check). */
  const pages = new Map<string, Principal>();
  const collectPages = (a: Principal, v: unknown): void => {
    if (Array.isArray(v)) for (const x of v) collectPages(a, x);
    else if (typeof v === "object" && v !== null)
      for (const [k, x] of Object.entries(v))
        if (k === "page" && typeof x === "string") {
          if (!pages.has(x)) pages.set(x, a);
        } else collectPages(a, x);
  };

  /** One JSON-RPC request, raw: the status, the status and the body. */
  let seq = 0;
  const rpc = async <Res = ToolOut<unknown>>(
    a: { token: string } | null,
    method: string,
    params: Record<string, unknown> = {},
    opts: {
      modern?: boolean;
      headers?: Record<string, string>;
      raw?: string;
    } = {},
  ) => {
    const modern = opts.modern ?? true;
    const p = modern
      ? {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        }
      : params;
    const nameHdr: Record<string, string> =
      method === "tools/call" ? { "mcp-name": String(params.name) } : {};
    const r = await call<RpcAnswer<Res> | null>("POST", "/mcp", {
      auth: a !== null ? bearer(a) : null,
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(modern
          ? { "mcp-protocol-version": MODERN, "mcp-method": method, ...nameHdr }
          : {}),
        ...opts.headers,
      },
      raw:
        opts.raw ??
        JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params: p }),
    });
    return r;
  };
  const tool = async <S>(
    a: Principal,
    toolName: string,
    args: Record<string, unknown>,
  ) => {
    const r = await rpc<ToolOut<S>>(a, "tools/call", {
      name: toolName,
      arguments: args,
    });
    const out = r.json?.result;
    collectPages(a, out?.structuredContent);
    expect(
      r.status === 200 && out !== undefined,
      `tools/call ${toolName} → ${r.status} ${r.text.slice(0, 300)}`,
    );
    return { out };
  };
  const client = async (a: Principal, modern: boolean) => {
    const c = new Client(
      { name: "githost-tests", version: "1" },
      modern ? { versionNegotiation: { mode: { pin: MODERN } } } : {},
    );
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        requestInit: { headers: { authorization: bearer(a) } },
      }),
    );
    return c;
  };

  /** The update the interface's log records for `sha` (it lists every update, with its agent). */
  const logged = async (sha: string) => {
    const all = await ok<
      { agent: string; ref: string; old: string; new: string }[]
    >("GET", `/acceptance/repos/${name}/log`);
    return all.find((e) => e.new === sha);
  };

  // The first commit, through MCP: an empty repository, expect null.
  let tip: string;
  await check(
    "mcp: commit_files makes an empty repository's first commit, as the agent",
    async () => {
      const { out } = await tool<Committed>(w, "commit_files", {
        repo,
        branch: "main",
        expect: null,
        message: "seed the record",
        edits: [
          {
            path: ".githost/config",
            content: "status: STATUS.md\nprojects: [projects/]\n",
          },
          { path: "STATUS.md", content: "# Status\n\nAll well.\n" },
          { path: "projects/alpha/STATUS.md", content: "Alpha is starting.\n" },
          { path: "notes/a.md", content: "# A note\n\nhello mcp\n" },
        ],
      });
      expect(out.isError !== true, `commit: ${out.content[0]?.text}`);
      tip = out.structuredContent.commit;
      expect(/^[0-9a-f]{40}$/.test(tip), `sha ${tip}`);
      expect(
        out.structuredContent.page.endsWith(
          `/acceptance/${name}/commit/${tip}`,
        ),
        `page ${out.structuredContent.page}`,
      );
      const last = must(await logged(tip), "the log's entry for the commit");
      eq(
        [last.agent, last.new],
        // the log names the agent by its bare name, not its owner-qualified login
        [w.name.split("/").pop(), tip],
        "the log's agent is the caller",
      );
    },
  );

  await check(
    "mcp: the official client, 2026-07-28: discover, list, call",
    async () => {
      const c = await client(w, true);
      try {
        const listed = await c.listTools();
        eq(
          listed.tools.map((x) => x.name),
          TOOLS,
          "tools in order",
        );
        for (const x of listed.tools)
          expect(
            x.annotations !== undefined &&
              typeof x.annotations.readOnlyHint === "boolean",
            `${x.name} annotations`,
          );
        eq(
          listed.tools
            .filter((x) => x.annotations?.readOnlyHint !== true)
            .map((x) => x.name),
          WRITES,
          "the writes",
        );
        const f = (await c.callTool({
          name: "read_file",
          arguments: { repo, path: "notes/a.md" },
        })) as ToolOut<{ content: string; path: string }>;
        eq(
          [
            f.isError ?? false,
            f.structuredContent.content,
            f.structuredContent.path,
          ],
          [false, "# A note\n\nhello mcp\n", "notes/a.md"],
          "read_file",
        );
        expect(
          f.content[0]?.text?.includes("hello mcp") === true,
          "the text carries the content",
        );
      } finally {
        await c.close();
      }
    },
  );

  await check(
    "mcp: the official client, 2025 handshake: initialize, list, call",
    async () => {
      const c = await client(rd, false);
      try {
        const listed = await c.listTools();
        eq(
          listed.tools.map((x) => x.name),
          TOOLS,
          "tools",
        );
        const tr = (await c.callTool({
          name: "list_tree",
          arguments: { repo, recursive: true },
        })) as ToolOut<{ entries: { path: string }[] }>;
        expect(tr.isError !== true, `list_tree ${tr.content[0]?.text}`);
        expect(
          tr.structuredContent.entries.some(
            (e) => e.path === "projects/alpha/STATUS.md",
          ),
          "a recursive listing",
        );
      } finally {
        await c.close();
      }
    },
  );

  // Each tool against its route: the same data, and exactly the route's subrequests. Each pick
  // declares the shape it reads.
  type Recorded = { status: { markdown: string } };
  type Oid = { oid: string };
  type Named = { name: string };
  type Pull = { number: number; title: string; head: { ref: string } };
  type Searched = { total_count: number; incomplete_results: boolean };
  const R = `/api/repos/${repo}`;
  const V = `/api/v3/repos/acceptance/${name}`;
  const same = async <S, J>(
    toolName: string,
    args: Record<string, unknown>,
    route: string,
    pick: (out: S) => unknown,
    pickRoute: (j: J) => unknown,
  ) => {
    const { out } = await tool<S>(rd, toolName, args);
    expect(
      out.isError !== true,
      `${toolName}: ${out.content[0]?.text?.slice(0, 300)}`,
    );
    const direct = await call<J>("GET", route, { auth: bearer(rd) });
    expect(direct.status === 200, `${route} → ${direct.status}`);
    eq(
      pick(out.structuredContent),
      pickRoute(direct.json),
      `${toolName} answers as ${route}`,
    );
  };
  await check("mcp: each read tool is its route: same answer", async () => {
    // The record summary is computed after the push: wait for it.
    for (let i = 0; i < 100; i++) {
      const r = await call<{ pending: boolean; built_from: string | null }>(
        "GET",
        `${R}/record`,
        { auth: bearer(rd) },
      );
      if (r.status === 200 && !r.json.pending && r.json.built_from === tip)
        break;
      await new Promise((f) => setTimeout(f, 100));
    }
    await same(
      "record",
      { repo },
      `${R}/record`,
      (o: Recorded) => o.status.markdown,
      (j: Recorded) => j.status.markdown,
    );
    await same(
      "read_file",
      { repo, path: "STATUS.md" },
      `${V}/contents/STATUS.md`,
      (o: { sha: string }) => o.sha,
      (j: { sha: string }) => j.sha,
    );
    await same(
      "list_tree",
      { repo, path: "projects" },
      `${V}/contents/projects`,
      (o: { entries: Named[] }) => o.entries.map((e) => e.name),
      (j: Named[]) => j.map((e) => e.name),
    );
    await same(
      "log",
      { repo },
      `${V}/commits?per_page=30`,
      (o: { commits: Oid[] }) => o.commits.map((c) => c.oid),
      (j: { sha: string }[]) => j.map((c) => c.sha),
    );
    await same(
      "compare",
      { repo, base: tip, head: "main" },
      `${V}/compare/${tip}...main`,
      (o: { status: string }) => o.status,
      (j: { status: string }) => j.status,
    );
    await same(
      "repos",
      { limit: 100 },
      `/api/v3/user/repos?per_page=100`,
      (o: { repositories: Named[] }) =>
        o.repositories.some((x) => x.name === repo || x.name === name),
      (j: Named[]) => j.some((x) => x.name === repo || x.name === name),
    );
    await same(
      "overlaps",
      { repo, path: "STATUS.md" },
      `${V}/overlaps?path=STATUS.md&per_page=50`,
      (o: { overlaps: unknown }) => o.overlaps,
      (j: unknown) => j,
    );
  });

  await check(
    "mcp: project, board and decision are their routes; ask_decision and record_reported_decision commit as the agent",
    async () => {
      // The shapes this check reads (docs/api/record.md, docs/api/mcp.md).
      type Read = { sha: string; content: string };
      type Asked = { path: string; commit: string; page: string };
      type Card = { title: string };
      type Board = {
        updating: boolean;
        columns: { count: number; top: Card[] }[];
      };
      type Page = {
        built_from: string | null;
        project: { path: string } | null;
        status: { markdown: string | null } | null;
        decisions: { open_total: number } | null;
        page: string;
      };
      type Decision = {
        oid: string;
        title: string;
        options: string[];
        recommend: string | null;
        for: string[];
        decided: string | null;
        reported: boolean;
        known: boolean;
        decided_by: { sha: string; pusher: string | null } | null;
        viewer: { can_decide: boolean; reason: string | null };
      };
      type Refused = ToolError & { options?: string[] };
      /** A decision as MCP's `decision` tool reads it (null while the file isn't one yet). */
      const decisionOf = async (a: Principal, path: string) => {
        const { out } = await tool<Decision>(a, "decision", { repo, path });
        return {
          status: out.isError === true ? 404 : 200,
          json: out.isError === true ? null : out.structuredContent,
        };
      };
      const poll = async <T>(
        f: () => Promise<T>,
        okf: (v: T) => boolean,
        what: string,
      ): Promise<T> => {
        for (let i = 0; ; i++) {
          const v = await f();
          if (okf(v)) return v;
          if (i > 200)
            throw new Error(
              `${what}: not after 20 s: ${JSON.stringify(v).slice(0, 400)}`,
            );
          await new Promise((r) => setTimeout(r, 100));
        }
      };
      // Places for issues, a board and decisions, and an issue: every edit based, so no `expect`.
      const config = (
        await tool<Read>(w, "read_file", { repo, path: ".githost/config" })
      ).out.structuredContent.sha;
      const { out: c0 } = await tool<Committed>(w, "commit_files", {
        repo,
        message: "a board and decisions",
        edits: [
          {
            path: ".githost/config",
            base: config,
            content:
              "status: STATUS.md\nissues: issues/\ndecisions: decisions/\nboard:\n  column: state\n  order: rank\n  columns: [todo, done]\n",
          },
          {
            path: "projects/alpha/issues/first.md",
            base: null,
            content: "---\ntitle: The first card\nstate: todo\nrank: a0\n---\n",
          },
        ],
      });
      expect(c0.isError !== true, `config: ${c0.content[0]?.text}`);

      // Ask: a decision file written as the agent, read back as the record reads it.
      const { out: asked } = await tool<Asked>(w, "ask_decision", {
        repo,
        path: "decisions/ship.md",
        title: "Ship on Friday?",
        question:
          "The MCP tools are ready. Friday gives a weekend of use; Monday gives a review first.",
        options: ["friday", "monday: after review"],
        recommend: "friday",
        for: [rd.name],
        means: { friday: "Sooner." },
      });
      expect(asked.isError !== true, `ask_decision: ${asked.content[0]?.text}`);
      const askSha = asked.structuredContent.commit;
      expect(
        asked.structuredContent.page.endsWith(
          `/acceptance/${name}/decisions/ship.md`,
        ),
        `page ${asked.structuredContent.page}`,
      );
      const file = (
        await tool<Read>(w, "read_file", { repo, path: "decisions/ship.md" })
      ).out.structuredContent.content;
      eq(
        file,
        `---\noptions:\n  - friday\n  - monday: after review\nrecommend: friday\nfor:\n  - ${rd.name}\n---\n# Ship on Friday?\n\nThe MCP tools are ready. Friday gives a weekend of use; Monday gives a review first.\n\n## friday\n\nSooner.\n`,
        "the file asked",
      );
      await poll(
        () => call<Page | null>("GET", `${R}/record`, { auth: bearer(rd) }),
        (r) =>
          r.status === 200 &&
          r.json?.built_from === askSha &&
          r.json.decisions?.open_total === 1,
        "the record holds the decision",
      );
      // The board is MCP's to read (docs/api/issues.md): its tool, as the reader.
      await poll(
        async () => (await tool<Board>(rd, "board", { repo })).out,
        (o) =>
          o.isError !== true &&
          o.structuredContent.updating === false &&
          o.structuredContent.columns.some((c) => c.count > 0),
        "the board",
      );

      // Conversations: list, comment as the agent (a file beside the issue), read it back; a reader can't.
      // Issue tools name an issue by its number (an issue file has one too: `issues` lists its path).
      const first = "file:projects/alpha/issues/first.md";
      const firstPath = "projects/alpha/issues/first.md";
      const { out: listed } = await tool<{
        issues: { number: number; file?: string }[];
      }>(w, "issues", { repo, state: "all" });
      const firstNo =
        listed.isError === true
          ? undefined
          : listed.structuredContent.issues.find((x) => x.file === firstPath)
              ?.number;
      expect(firstNo !== undefined, `issues: ${listed.content[0]?.text}`);
      type Timeline = {
        timeline: {
          items: { kind: string; id?: number; body?: string; file?: string }[];
        };
      };
      const comments = async (as: Principal) =>
        (await tool<Timeline>(as, "issue", { repo, number: firstNo })).out;
      const commentsOf = (o: Awaited<ReturnType<typeof comments>>) =>
        o.isError === true
          ? []
          : o.structuredContent.timeline.items.filter(
              (i) => i.kind === "comment",
            );
      const { out: said } = await tool<{ id: number }>(w, "comment", {
        repo,
        number: firstNo,
        markdown: "On it.",
      });
      expect(said.isError !== true, `comment: ${said.content[0]?.text}`);
      await poll(
        () => comments(rd),
        (o) => commentsOf(o).length === 1,
        "the comment read back",
      );
      expect(
        /^projects\/alpha\/issues\/first\/\d{4}-\d{2}-\d{2}-/.test(
          commentsOf(await comments(rd))[0]?.file ?? "",
        ),
        `comment file ${JSON.stringify(commentsOf(await comments(rd)))}`,
      );
      // edit_comment, then delete_comment: the comment file, by the id `comment` answered.
      const { out: edited } = await tool<{ id: number }>(w, "edit_comment", {
        repo,
        comment: said.structuredContent.id,
        markdown: "On it, today.",
      });
      expect(
        edited.isError !== true &&
          edited.structuredContent.id === said.structuredContent.id,
        `edit_comment: ${edited.content[0]?.text}`,
      );
      await poll(
        () => comments(rd),
        (o) =>
          commentsOf(o).some(
            (e) =>
              e.id === said.structuredContent.id &&
              (e.body ?? "").includes("On it, today."),
          ),
        "the edit read back",
      );
      const { out: notYours } = await tool(rd, "delete_comment", {
        repo,
        comment: said.structuredContent.id,
      });
      expect(
        notYours.isError === true,
        "a reader may not delete a comment on a file",
      );
      const { out: gone } = await tool(w, "delete_comment", {
        repo,
        comment: said.structuredContent.id,
      });
      expect(gone.isError !== true, `delete_comment: ${gone.content[0]?.text}`);
      await poll(
        () => comments(rd),
        (o) => commentsOf(o).length === 0,
        "the deletion read back",
      );
      const { out: refused } = await tool(rd, "comment", {
        repo,
        number: firstNo,
        markdown: "Me too.",
      });
      // A reader may comment on an issue file, as on a database issue: githost writes the file for
      // someone who can't push (apps/repo/src/record/record-numbers.ts onlyPath, speakerOf).
      expect(
        refused.isError !== true,
        `a reader's comment on a file: ${refused.content[0]?.text}`,
      );
      // promote: a checklist item the issue doesn't have is refused, naming it.
      const { out: noItem } = await tool(w, "promote", {
        repo,
        subject: first,
        item: "No such item",
      });
      expect(
        noItem.isError === true &&
          /no unticked checklist item "No such item"/.test(
            noItem.content[0]?.text ?? "",
          ),
        `promote: ${noItem.content[0]?.text}`,
      );
      const { out: opened } = await tool<{ number: number; file?: string }>(
        w,
        "open_issue",
        { repo, title: "Second card", project: "projects/alpha" },
      );
      expect(
        opened.isError !== true &&
          opened.structuredContent.file ===
            "projects/alpha/issues/second-card.md",
        `open_issue: ${opened.content[0]?.text}`,
      );

      await same(
        "project",
        { repo, path: "projects/alpha" },
        `${R}/record?project=projects/alpha`,
        (o: Page) => [o.project?.path, o.status?.markdown],
        (j: Page) => [j.project?.path, j.status?.markdown],
      );
      // Retired: "board" and "decision" against `${R}/record/board` and `${R}/decisions/<path>`. Those
      // routes aren't served: MCP's tools are the readers (docs/api/issues.md, docs/api/decisions.md).
      const titles = (b: Board) =>
        b.columns.flatMap((c) => c.top.map((k) => k.title));
      const alpha = await tool<Board>(rd, "board", {
        repo,
        path: "projects/alpha",
      });
      expect(
        alpha.out.isError !== true &&
          titles(alpha.out.structuredContent).includes("Second card"),
        `the project's board: ${alpha.out.content[0]?.text?.slice(0, 300)}`,
      );
      const open = (
        await tool<Decision>(rd, "decision", {
          repo,
          path: "decisions/ship.md",
        })
      ).out.structuredContent;
      eq(
        [open.title, open.options, open.recommend, open.for, open.decided],
        [
          "Ship on Friday?",
          ["friday", "monday: after review"],
          "friday",
          [rd.name],
          null,
        ],
        "as the record reads it",
      );
      const pj = (await tool<Page>(rd, "project", { repo, path: "" })).out
        .structuredContent;
      expect(
        pj.page.endsWith(`/acceptance/${name}/record`),
        `the root's page ${pj.page}`,
      );

      // Refusals: the path taken, an answer that isn't an option, a reader.
      const { out: again } = await tool<Refused>(w, "ask_decision", {
        repo,
        path: "decisions/ship.md",
        title: "Again?",
        question: "x",
        options: ["a", "b"],
      });
      eq(
        [again.isError, again.structuredContent.status],
        [true, 409],
        "a file is already there",
      );
      const { out: notOption } = await tool<Refused>(
        w,
        "record_reported_decision",
        { repo, path: "decisions/ship.md", decided: "tuesday" },
      );
      eq(
        [notOption.isError, notOption.structuredContent.options],
        [true, ["friday", "monday: after review"]],
        "not an option",
      );
      const { out: byReader } = await tool<Refused>(
        rd,
        "record_reported_decision",
        { repo, path: "decisions/ship.md", decided: "friday" },
      );
      eq(
        [byReader.isError, byReader.structuredContent.status],
        [true, 403],
        "a reader can't record it",
      );
      const { out: badRec } = await tool<Refused>(w, "ask_decision", {
        repo,
        path: "decisions/x.md",
        title: "x",
        question: "x",
        options: ["a", "b"],
        recommend: "c",
      });
      eq(
        [badRec.isError, badRec.structuredContent.error],
        [true, "recommend must be one of the options: a, b"],
        "a recommendation that isn't an option",
      );
      const { out: badPath } = await tool<Refused>(w, "ask_decision", {
        repo,
        path: "decisions/x.txt",
        title: "x",
        question: "x",
        options: ["a", "b"],
      });
      eq(badPath.isError, true, "not a .md file");
      // An option named like an Object.prototype key that `means` leaves out has no section; it
      // doesn't find the prototype's function (which threw).
      const { out: proto } = await tool<Asked>(w, "ask_decision", {
        repo,
        path: "decisions/proto.md",
        title: "Proto",
        question: "Which?",
        options: ["constructor", "toString", "b"],
        means: { b: "Ship b." },
      });
      expect(
        proto.isError !== true,
        `ask_decision with an option named constructor: ${proto.content[0]?.text}`,
      );
      const { out: protoFile } = await tool<{ content: string }>(
        w,
        "read_file",
        { repo, path: "decisions/proto.md" },
      );
      const body = protoFile.structuredContent.content;
      expect(
        body.includes("## b\n\nShip b.") &&
          !body.includes("## constructor") &&
          !body.includes("## toString"),
        `decisions/proto.md: ${body}`,
      );

      // Reported: the agent records the answer it was told; the record says the agent set it.
      const { out: rep } = await tool<Asked>(w, "record_reported_decision", {
        repo,
        path: "decisions/ship.md",
        decided: "monday: after review",
      });
      expect(
        rep.isError !== true,
        `record_reported_decision: ${rep.content[0]?.text}`,
      );
      const repSha = rep.structuredContent.commit;
      const done = must(
        (
          await poll(
            () => decisionOf(rd, "decisions/ship.md"),
            (r) => r.json?.decided === "monday: after review",
            "decided",
          )
        ).json ?? undefined,
        "the decision",
      );
      eq(
        [
          done.reported,
          done.decided_by?.sha,
          done.decided_by?.pusher,
          done.known,
        ],
        [true, repSha, w.name, true],
        "reported, set by the agent's commit, pushed by the agent",
      );
      const entry = await logged(repSha);
      eq(
        [entry?.agent, entry?.new],
        [w.name.split("/").pop(), repSha],
        "the log's agent is the caller",
      );
      const after = (
        await tool<Read>(w, "read_file", { repo, path: "decisions/ship.md" })
      ).out.structuredContent.content;
      eq(
        after,
        `---\noptions:\n  - friday\n  - monday: after review\nrecommend: friday\nfor:\n  - ${rd.name}\ndecided: monday: after review\nreported: true\n---\n# Ship on Friday?\n\nThe MCP tools are ready. Friday gives a weekend of use; Monday gives a review first.\n\n## friday\n\nSooner.\n`,
        "the file recorded",
      );
      const { out: same2 } = await tool<{ unchanged: boolean }>(
        w,
        "record_reported_decision",
        { repo, path: "decisions/ship.md", decided: "monday: after review" },
      );
      eq(
        [same2.isError ?? false, same2.structuredContent.unchanged],
        [false, true],
        "recording it again changes nothing",
      );

      // Decided by the caller: refused unless the decision asks them and they can write, as
      // `decision`'s can_decide says; then only `decided:` changes, `reported` goes, the rest stays.
      const { out: notAsked } = await tool<Refused & { reason: string }>(
        w,
        "decide",
        { repo, path: "decisions/ship.md", option: "friday" },
      );
      eq(
        [
          notAsked.isError,
          notAsked.structuredContent.status,
          notAsked.structuredContent.reason,
        ],
        [true, 403, "not_asked"],
        "decide: a writer the decision doesn't ask",
      );
      const { out: noWrite } = await tool<Refused & { reason: string }>(
        rd,
        "decide",
        { repo, path: "decisions/ship.md", option: "friday" },
      );
      eq(
        [
          noWrite.isError,
          noWrite.structuredContent.status,
          noWrite.structuredContent.reason,
        ],
        [true, 403, "no_write"],
        "decide: the asked reader, who can't write",
      );
      const { out: pick } = await tool<Asked>(w, "ask_decision", {
        repo,
        path: "decisions/pick.md",
        title: "Which?",
        question: "Pick one.",
        options: ["a", "b"],
        for: [w.name],
        means: { a: "The first." },
      });
      expect(pick.isError !== true, `ask pick: ${pick.content[0]?.text}`);
      await poll(
        () => decisionOf(w, "decisions/pick.md"),
        (r) => r.status === 200,
        "the record holds pick",
      );
      const { out: told } = await tool<Asked>(w, "record_reported_decision", {
        repo,
        path: "decisions/pick.md",
        decided: "b",
      });
      expect(told.isError !== true, `reported pick: ${told.content[0]?.text}`);
      await poll(
        () => decisionOf(w, "decisions/pick.md"),
        (r) => r.json?.decided === "b",
        "pick reported",
      );
      const { out: notOpt } = await tool<Refused>(w, "decide", {
        repo,
        path: "decisions/pick.md",
        option: "c",
      });
      eq(
        [notOpt.isError, notOpt.structuredContent.options],
        [true, ["a", "b"]],
        "decide: not an option",
      );
      const { out: dec } = await tool<Asked>(w, "decide", {
        repo,
        path: "decisions/pick.md",
        option: "a",
      });
      expect(dec.isError !== true, `decide: ${dec.content[0]?.text}`);
      const decSha = dec.structuredContent.commit;
      const mine = must(
        (
          await poll(
            () => decisionOf(w, "decisions/pick.md"),
            (r) => r.json?.decided === "a",
            "decided by the caller",
          )
        ).json ?? undefined,
        "the decision",
      );
      eq(
        [mine.reported, mine.decided_by?.sha, mine.decided_by?.pusher],
        [false, decSha, w.name],
        "decided, not reported, by the caller's commit",
      );
      eq(
        (await tool<Read>(w, "read_file", { repo, path: "decisions/pick.md" }))
          .out.structuredContent.content,
        `---\noptions:\n  - a\n  - b\nfor:\n  - ${w.name}\ndecided: a\n---\n# Which?\n\nPick one.\n\n## a\n\nThe first.\n`,
        "decide keeps every other line",
      );
    },
  );

  await check(
    "mcp: a pull request, its files, and code search are their routes too",
    async () => {
      // A branch by git, a commit on it by MCP, and a pull request from it.
      const dir = `${tmp}/mcp-${base}`;
      await sh("git", ["clone", "-q", remote(name, w), dir]);
      await git(dir, "push", "-q", "origin", "HEAD:refs/heads/topic");
      const topicLog = (
        await tool<{ commits: Oid[] }>(w, "log", {
          repo,
          ref: "topic",
          limit: 1,
        })
      ).out;
      expect(
        topicLog.isError !== true,
        `log topic: ${topicLog.content[0]?.text}`,
      );
      const head = must(
        topicLog.structuredContent.commits[0],
        "topic's tip",
      ).oid;
      const { out: c } = await tool(w, "commit_files", {
        repo,
        branch: "topic",
        expect: head,
        message: "topic: a plan",
        edits: [
          {
            path: "projects/alpha/PLAN.md",
            content: "# Plan\n\nShip the mcp tools.\n",
            base: null,
          },
        ],
      });
      expect(c.isError !== true, `topic commit ${c.content[0]?.text}`);
      const pull = await ok<{ number: number }>("POST", `${V}/pulls`, {
        auth: bearer(w),
        body: { title: "Alpha's plan", head: "topic", base: "main" },
      });
      await same(
        "pull_request",
        { repo, number: pull.number },
        `${V}/pulls/${pull.number}`,
        (o: Pull) => [o.number, o.title, o.head.ref],
        (j: Pull) => [j.number, j.title, j.head.ref],
      );
      await same(
        "pull_files",
        { repo, number: pull.number },
        `${V}/pulls/${pull.number}/files?per_page=30`,
        (o: { files: { path: string }[] }) => o.files.map((f) => f.path),
        (j: { filename: string }[]) => j.map((f) => f.filename),
      );
      const q = encodeURIComponent(`mcp repo:${repo}`);
      // The search index catches up after the push: compare once it has.
      for (let i = 0; i < 100; i++) {
        const r = await call<Searched>(
          "GET",
          `/api/v3/search/code?q=${q}&per_page=30`,
          { auth: bearer(rd) },
        );
        if (
          r.status === 200 &&
          r.json.total_count > 0 &&
          !r.json.incomplete_results
        )
          break;
        await new Promise((f) => setTimeout(f, 100));
      }
      await same(
        "search",
        { repo, query: "mcp" },
        `/api/v3/search/code?q=${q}&per_page=30`,
        (o: Searched) => o.total_count,
        (j: Searched) => j.total_count,
      );
      // Each match's line and text: the tool's `matches` (docs/api/mcp.md says `text_matches`, as the
      // route does; code-tools.ts matchesOf answers `matches`, line, fragment and ranges).
      type Found = {
        items: {
          path: string;
          matches: { line?: number; fragment: string }[];
        }[];
      };
      const found = (await tool<Found>(rd, "search", { repo, query: "mcp" }))
        .out.structuredContent;
      const note = must(
        found.items.find((i) => i.path === "notes/a.md"),
        `notes/a.md found: ${JSON.stringify(found.items)}`,
      );
      eq(
        [note.matches[0]?.line, note.matches[0]?.fragment],
        [3, "hello mcp"],
        "the match's line and text",
      );
    },
  );

  await check(
    "mcp: repos names full_name; commit_files starts a branch with from; record has a brief form",
    async () => {
      // The shapes this check reads (docs/api/mcp.md, docs/api/code.md).
      type Listed = { repositories: { full_name: string }[] };
      type Made = {
        commit: string;
        old: string | null;
        blobs: Record<string, string>;
      };
      type Logged = { commits: { oid: string }[] };
      type Brief = Record<string, unknown> & { brief?: boolean };
      const commitError = async (a: Principal, args: Record<string, unknown>) =>
        (await tool<ToolError>(a, "commit_files", { repo, ...args })).out;

      // The acceptance interface's grants live in the Tenant only, so they never reach the grantee's
      // own lists (apps/api/src/acceptance/acceptance-ops.ts: TenantClient.bulkAccess, no home
      // index). The administrator's grant does: the list is what `repos` is about.
      await ok(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(repo)}/grants/${encodeURIComponent(rd.name)}`,
        { body: { role: "read" } },
      );
      let listed = (await tool<Listed>(rd, "repos", {})).out.structuredContent;
      for (
        let i = 0;
        i < 120 && !listed.repositories.some((x) => x.full_name === repo);
        i++
      ) {
        await new Promise((r) => setTimeout(r, 250));
        listed = (await tool<Listed>(rd, "repos", {})).out.structuredContent;
      }
      const restRepos: unknown = (
        await call<{ full_name: string }[]>(
          "GET",
          "/api/v3/user/repos?per_page=100",
          { auth: bearer(rd) },
        )
      ).json;
      expect(
        listed.repositories.some((x) => x.full_name === repo),
        `full_name ${repo}: ${JSON.stringify(listed.repositories.map((x) => x.full_name))}; REST: ${JSON.stringify(Array.isArray(restRepos) ? (restRepos as { full_name: string }[]).map((x) => x.full_name) : restRepos)}`,
      );
      // A branch from main, made by its first commit; an edit based on what main has.
      const status = (
        await tool<{ sha: string }>(w, "read_file", { repo, path: "STATUS.md" })
      ).out.structuredContent.sha;
      const { out: b1 } = await tool<Made>(w, "commit_files", {
        repo,
        branch: "start-here",
        from: "main",
        message: "a branch from main",
        edits: [
          {
            path: "STATUS.md",
            content: "# Status\n\nOn a branch.\n",
            base: status,
          },
          { path: "branch.md", content: "new\n", base: null },
        ],
      });
      expect(b1.isError !== true, `from: ${b1.content[0]?.text}`);
      const sha = b1.structuredContent.commit;
      eq(b1.structuredContent.old, null, "a new branch");
      const entry = await logged(sha);
      eq(
        [entry?.agent, entry?.ref, entry?.old, entry?.new],
        [w.name.split("/").pop(), "refs/heads/start-here", "0".repeat(40), sha],
        "the log: the branch created, by the agent",
      );
      const main = must(
        (await tool<Logged>(rd, "log", { repo, limit: 1 })).out
          .structuredContent.commits[0]?.oid,
        "main's tip",
      );
      const parent = (
        await tool<Logged>(rd, "log", { repo, ref: "start-here", limit: 2 })
      ).out.structuredContent.commits[1]?.oid;
      eq(parent, main, "its parent is main's tip");
      const refused = (out: ToolOut<ToolError>) => [
        out.isError,
        out.structuredContent.status,
      ];
      const x = [{ path: "x.md", content: "x\n", base: null }];
      eq(
        refused(
          await commitError(w, {
            branch: "start-here",
            from: "main",
            message: "again",
            edits: x,
          }),
        ),
        [true, 422],
        "the branch exists",
      );
      eq(
        refused(
          await commitError(w, {
            branch: "nowhere",
            from: "no-such-branch",
            message: "x",
            edits: x,
          }),
        ),
        [true, 404],
        "from names no branch",
      );
      const { out: b4 } = await tool<Made>(w, "commit_files", {
        repo,
        branch: "from-a-commit",
        from: main,
        message: "from a commit",
        edits: [{ path: "y.md", content: "y\n", base: null }],
      });
      expect(b4.isError !== true, `from a commit: ${b4.content[0]?.text}`);
      eq(
        refused(
          await commitError(w, {
            branch: "from-nothing",
            from: "1".repeat(40),
            message: "x",
            edits: x,
          }),
        ),
        [true, 422],
        "from names no commit",
      );
      eq(
        refused(
          await commitError(rd, {
            branch: "reader-branch",
            from: "main",
            message: "x",
            edits: x,
          }),
        ),
        [true, 403],
        "a reader can't",
      );

      // from names a commit: only one this repository holds. A blob or a tree isn't one, and
      // nor is a commit only a fork has (packs are per repository; the network shares none here).
      const blob = must(b1.structuredContent.blobs["branch.md"], "the blob");
      for (const [id, what] of [
        [blob, "a blob"],
        [
          (
            await ok<{ tree: { sha: string } }>(
              "GET",
              `${V}/git/commits/${sha}`,
              { auth: bearer(rd) },
            )
          ).tree.sha,
          "a tree",
        ],
      ] as const)
        eq(
          refused(
            await commitError(w, {
              branch: `from-${what.replace(" ", "-")}`,
              from: id,
              message: "x",
              edits: x,
            }),
          ),
          [true, 422],
          `from names ${what}`,
        );
      // A branch that doesn't exist, without from: 404, naming from as the way to start it.
      const missing = await commitError(w, {
        branch: "not-yet",
        expect: main,
        message: "x",
        edits: [{ path: "x.md", content: "x\n" }],
      });
      eq(refused(missing), [true, 404], "no such branch");
      expect(
        /start it with from/.test(missing.structuredContent.error ?? ""),
        `names from: ${missing.structuredContent.error}`,
      );
      const forkName = `mcp-fork-${base}`;
      const forked = await call("POST", `${V}/forks`, {
        auth: bearer(rd),
        body: { name: forkName },
      });
      eq(forked.status, 202, `fork: ${forked.text}`);
      const forkRepo = `${rd.name}/${forkName}`;
      let only: string | undefined;
      for (let i = 0; i < 100 && only === undefined; i++) {
        const { out } = await tool<Made>(rd, "commit_files", {
          repo: forkRepo,
          message: "only in the fork",
          edits: [{ path: "fork-only.md", content: "fork\n", base: null }],
        });
        if (out.isError !== true) only = out.structuredContent.commit;
        else await new Promise((f) => setTimeout(f, 100));
      }
      eq(
        refused(
          await commitError(w, {
            branch: "from-the-fork",
            from: must(only, "a commit in the fork"),
            message: "x",
            edits: x,
          }),
        ),
        [true, 422],
        "from names a commit only the fork has",
      );
      const tip = await call(
        "GET",
        `${V}/commits?sha=from-the-fork&per_page=1`,
        {
          auth: bearer(rd),
        },
      );
      expect(
        tip.status !== 200,
        `no branch from the fork's commit: ${tip.status}`,
      );

      // brief: the top of the record, from the same route.
      const full = await tool<Brief>(rd, "record", { repo });
      const brief = await tool<Brief>(rd, "record", { repo, brief: true });
      const bd = brief.out.structuredContent;
      eq(
        [
          bd.brief,
          "notes" in bd,
          "activity" in bd,
          "branches" in bd,
          Array.isArray(bd.projects),
        ],
        [true, false, false, false, true],
        "brief: no notes, activity or branches",
      );
      expect(
        (brief.out.content[0]?.text ?? "").length <
          (full.out.content[0]?.text ?? "").length,
        "brief is shorter",
      );
    },
  );

  await check(
    "mcp: commit_files with a stale base is refused with what's there; a reader is refused",
    async () => {
      const before = (
        await tool<{ sha: string }>(w, "read_file", { repo, path: "STATUS.md" })
      ).out.structuredContent.sha;
      const { out: c1 } = await tool<Committed>(w, "commit_files", {
        repo,
        expect: tip,
        message: "status: busy",
        edits: [
          { path: "STATUS.md", content: "# Status\n\nBusy.\n", base: before },
        ],
      });
      expect(c1.isError !== true, `first ${c1.content[0]?.text}`);
      const { out: c2 } = await tool<ToolError>(w, "commit_files", {
        repo,
        expect: tip,
        message: "status: stale",
        edits: [
          { path: "STATUS.md", content: "# Status\n\nStale.\n", base: before },
        ],
      });
      eq([c2.isError, c2.structuredContent.status], [true, 409], "stale base");
      // The result names the files that changed (docs/api/mcp.md "Commit without a clone").
      eq(
        [c2.structuredContent.type, c2.structuredContent.error],
        ["changed", "changed since you read it: STATUS.md"],
        "the files that changed",
      );
      const { out: c3 } = await tool<ToolError>(rd, "commit_files", {
        repo,
        expect: c1.structuredContent.commit,
        message: "x",
        edits: [{ path: "x.md", content: "x\n", base: null }],
      });
      eq(
        [c3.isError, c3.structuredContent.status],
        [true, 403],
        "a reader can't commit",
      );
      const o = await rpc<ToolOut<ToolError>>(outsider, "tools/call", {
        name: "read_file",
        arguments: { repo, path: "STATUS.md" },
      });
      expect(
        o.status === 200 &&
          o.json?.result?.isError === true &&
          [403, 404].includes(o.json.result.structuredContent.status),
        `an outsider reads nothing: ${o.text.slice(0, 200)}`,
      );
    },
  );

  await check(
    "mcp: bad arguments are tool errors, not protocol errors",
    async () => {
      const { out: a } = await tool<ToolError>(rd, "read_file", {
        repo: "a/b/c",
        path: "x",
      });
      eq(
        [a.isError, a.structuredContent.error],
        [true, 'repo must be "owner/name"'],
        "repo shape",
      );
      // Every tool takes `owner/name` (docs/api/mcp.md): a bare name isn't read as an acceptance one.
      const { out: bare } = await tool<ToolError>(rd, "read_file", {
        repo: repo.split("/")[1],
        path: "STATUS.md",
      });
      eq(
        [bare.isError, bare.structuredContent.error],
        [true, 'repo must be "owner/name"'],
        "a bare name",
      );
      const { out: b } = await tool(rd, "log", { repo, limit: 1000 });
      eq(b.isError, true, "limit out of range");
      const { out: c } = await tool<ToolError>(rd, "read_file", {
        repo,
        path: "missing.md",
      });
      eq(
        [c.isError, c.structuredContent.status],
        [true, 404],
        "a missing file",
      );
    },
  );

  await check("mcp: the transport refuses what the spec says to", async () => {
    const none = await rpc(null, "tools/list");
    eq(none.status, 401, "no token");
    expect(
      /^Bearer /.test(none.headers.get("www-authenticate") ?? ""),
      "WWW-Authenticate",
    );
    const bad = await rpc(
      { token: "ghp_notarealtokenatall0000000000000000000000000x" },
      "tools/list",
    );
    eq(bad.status, 401, "a bad token on tools/list");
    const badCall = await rpc(
      { token: "ghp_notarealtokenatall0000000000000000000000000x" },
      "tools/call",
      { name: "record", arguments: { repo } },
    );
    eq(badCall.status, 401, "a bad token on tools/call");
    eq(
      (
        await rpc(
          rd,
          "tools/list",
          {},
          { headers: { origin: "https://evil.example" } },
        )
      ).status,
      403,
      "a foreign Origin",
    );
    eq((await call("GET", "/mcp", { auth: bearer(rd) })).status, 405, "GET");
    eq(
      (await call("DELETE", "/mcp", { auth: bearer(rd) })).status,
      405,
      "DELETE",
    );
    const batch = await rpc(
      rd,
      "tools/list",
      {},
      {
        raw: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
      },
    );
    eq([batch.status, batch.json?.error?.code], [400, -32600], "a batch");
    const mism = await rpc(
      rd,
      "tools/list",
      {},
      { headers: { "mcp-method": "tools/call" } },
    );
    eq(
      [mism.status, mism.json?.error?.code],
      [400, -32020],
      "Mcp-Method mismatch",
    );
    const nameMism = await rpc(
      rd,
      "tools/call",
      { name: "record", arguments: { repo } },
      { headers: { "mcp-name": "log" } },
    );
    eq(
      [nameMism.status, nameMism.json?.error?.code],
      [400, -32020],
      "Mcp-Name mismatch",
    );
    const ver = await rpc(
      rd,
      "tools/list",
      {},
      { modern: false, headers: { "mcp-protocol-version": "1999-01-01" } },
    );
    eq(
      [ver.status, ver.json?.error?.code, ver.json?.error?.data?.requested],
      [400, -32022, "1999-01-01"],
      "unsupported version",
    );
    const unknown = await rpc(rd, "tools/call", {
      name: "nope",
      arguments: {},
    });
    eq(
      [unknown.status, unknown.json?.error?.code],
      [200, -32602],
      "unknown tool (2026)",
    );
    const unknownOld = await rpc(
      rd,
      "tools/call",
      { name: "nope", arguments: {} },
      { modern: false },
    );
    eq(
      [unknownOld.status, unknownOld.json?.error?.code],
      [200, -32602],
      "unknown tool (2025)",
    );
    const note = await call("POST", "/mcp", {
      auth: bearer(rd),
      headers: { "content-type": "application/json" },
      raw: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    eq(note.status, 202, "a notification");
    const nomethod = await rpc(rd, "nope/nope");
    eq(
      [nomethod.status, nomethod.json?.error?.code],
      [404, -32601],
      "an unknown method",
    );
    const disc = await rpc<{ supportedVersions: string[] }>(
      rd,
      "server/discover",
    );
    eq(
      [disc.status, disc.json?.result?.supportedVersions[0]],
      [200, MODERN],
      "discover",
    );
  });
  // Claude Code draws no views, so a result's link is what a person gets: each must open.
  await check(
    "mcp: an agent watches AGENTS.md; another agent's commit rings it once, and nothing more until it reads the thread",
    async () => {
      // rd reads the repository; w writes it. rd watches, w changes AGENTS.md (twice).
      type WatchOut = {
        id: string;
        paths: string[];
        last_rang_at: string | null;
      };
      type Th = {
        id: string;
        unread: boolean;
        updated_at: string;
        reason: string;
        watch?: { id: string; after: string };
      };
      const set = await tool<WatchOut>(rd, "watch", {
        repo,
        id: "agents-md",
        paths: ["AGENTS.md"],
      });
      expect(set.out.isError !== true, `watch: ${set.out.content[0]?.text}`);
      eq(set.out.structuredContent.paths, ["AGENTS.md"], "the watch's paths");
      const commit = async (text: string) => {
        const head = await ok<{ commit: { sha: string } }>(
          "GET",
          `/api/v3/repos/${repo}/branches/main`,
          { auth: bearer(w) },
        );
        const c = await tool<{ commit: string }>(w, "commit_files", {
          repo,
          expect: head.commit.sha,
          message: `AGENTS.md: ${text}`,
          edits: [{ path: "AGENTS.md", content: `# Rules\n\n${text}\n` }],
        });
        expect(c.out.isError !== true, `commit: ${c.out.content[0]?.text}`);
        return c.out.structuredContent.commit;
      };
      // The tool answers the Inbox's threads (threadId, updatedAt, watch.watchId), not docs/api/v3.md's
      // (id, updated_at, watch.id): read as the system's, and the docs' shape is asserted last.
      type Raw = {
        threadId: number;
        updatedAt: number;
        watch?: { watchId: string; after: string };
      };
      let rawLast: unknown;
      const inbox = async (): Promise<Th[]> => {
        const out = (
          await tool<{ threads: Raw[] }>(rd, "notifications", {
            reason: "watch",
          })
        ).out.structuredContent.threads.filter(
          (x) => x.watch?.watchId === "agents-md",
        );
        rawLast = out[0];
        return out.map((x) => ({
          id: String(x.threadId),
          unread: true,
          updated_at: String(x.updatedAt).padStart(16, "0"),
          reason: "watch",
          ...(x.watch === undefined
            ? {}
            : { watch: { id: x.watch.watchId, after: x.watch.after } }),
        }));
      };
      const wait = async (done: (l: Th[]) => boolean, what: string) => {
        // A watch rings once the pushes settle, about a minute here (docs/api/overlaps.md).
        for (let i = 0; i < 750; i++) {
          const l = await inbox();
          if (done(l)) return l;
          await new Promise((r) => setTimeout(r, 200));
        }
        throw new Error(
          `${what}: not after 150 s: ${JSON.stringify(await inbox())}; all: ${String(JSON.stringify(((await tool<{ threads: unknown[] }>(rd, "notifications", {})).out.structuredContent as { threads?: unknown[] } | undefined)?.threads)).slice(0, 600)}; watches: ${JSON.stringify((await tool(rd, "watches", {})).out.structuredContent)}`,
        );
      };
      const one = await commit("one");
      const [rang] = await wait((l) => l.length === 1, "the ring");
      eq(rang?.watch?.after, one, "the thread names the commit");
      const two = await commit("two");
      const [held] = await wait(
        (l) => l[0]?.watch?.after === two,
        "the second change widens the thread",
      );
      eq(held?.updated_at, rang?.updated_at, "no second ring while unread");
      const read = await tool(rd, "read_notification", { id: rang!.id });
      expect(read.out.isError !== true, `read: ${read.out.content[0]?.text}`);
      eq((await inbox()).length, 0, "read: no unread watch threads");
      await commit("three");
      const [again] = await wait(
        (l) => l.length === 1,
        "rings again once read",
      );
      expect(again!.updated_at > rang!.updated_at, "a new ring");
      const listed = await tool<{ watches: WatchOut[] }>(rd, "watches", {});
      const gone = await tool(rd, "unwatch", { repo, id: "agents-md" });
      expect(
        gone.out.isError !== true,
        `unwatch: ${gone.out.content[0]?.text}`,
      );
      // Last: the thread as the tool answers it, against docs/api/v3.md's `id`, `updated_at` and
      // `watch.id` (apps/mcp/src/tools/inbox-tools.ts passes the Inbox's rows through).
      expect(
        typeof (rawLast as { id?: unknown }).id === "string" &&
          (rawLast as { watch?: { id?: unknown } }).watch?.id === "agents-md",
        `a watch's thread: ${JSON.stringify(rawLast)}`,
      );
      // Then: `watches` answers the Repo's rows (watchId, lastRangAt), not docs/api/mcp.md's
      // `{id, last_rang_at}` of GET /user/watches. (A gap: apps/mcp/src/tools watches.)
      expect(
        listed.out.structuredContent.watches.some((x) => x.id === "agents-md"),
        `watches lists it: ${listed.out.content[0]?.text?.slice(0, 300)}`,
      );
    },
  );

  await check(
    "mcp: take_delivery hands an agent what settled as one leased delivery; ack_delivery takes it; opening the issue reads it",
    async () => {
      type Line = {
        thread: string;
        reason: string;
        subject: { type: string; repo: string; number?: number };
        change: string;
      };
      type Taken = {
        delivery: { id: string; lines: Line[]; more: number } | null;
      };
      const dl = await mk("mdl");
      await ok(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(repo)}/grants/${encodeURIComponent(dl.name)}`,
        { body: { role: "write" } },
      );
      // dl is a writer: only someone who may push can be assigned (a reader is 422).
      for (let i = 0; i < 10; i++) {
        const old = await tool<Taken>(dl, "take_delivery", { wait: 0 });
        if (old.out.structuredContent.delivery === null) break;
        await tool(dl, "ack_delivery", {
          id: old.out.structuredContent.delivery.id,
        });
      }
      // w opens an issue assigned to dl (this serve settles at once: GITHOST_NOTIFY_SETTLE=0).
      const issue = await ok<{ number: number }>(
        "POST",
        `/api/v3/repos/${repo}/issues`,
        {
          auth: bearer(w),
          body: { title: "Tabs or spaces", assignees: [dl.name] },
        },
      );
      const got = await tool<Taken>(dl, "take_delivery", { wait: 20 });
      const d = got.out.structuredContent.delivery;
      expect(
        d !== null,
        `a delivery: ${got.out.content[0]?.text?.slice(0, 300)}`,
      );
      const line = d.lines.find((l) => l.subject.number === issue.number);
      eq(
        [line?.subject.type, line?.subject.repo, line?.reason],
        ["issue", repo, "assign"],
        "one line: the issue, why it's dl's",
      );
      // Leased: nothing else to take until it's acknowledged or the lease lapses.
      eq(
        (await tool<Taken>(dl, "take_delivery", { wait: 0 })).out
          .structuredContent.delivery,
        null,
        "leased",
      );
      const acked = await tool(dl, "ack_delivery", { id: d.id });
      expect(acked.out.isError !== true, `ack: ${acked.out.content[0]?.text}`);
      // Opening the issue reads its thread.
      const opened = await tool<{ issue: { title: string } }>(dl, "issue", {
        repo,
        number: issue.number,
      });
      eq(
        opened.out.structuredContent.issue.title,
        "Tabs or spaces",
        "the issue",
      );
      const unread = await ok<{ id: string; subject: { title: string } }[]>(
        "GET",
        `/api/v3/repos/${repo}/notifications`,
        { auth: bearer(dl) },
      );
      eq(
        unread.filter((x) => x.subject.title === "Tabs or spaces").length,
        0,
        "read by opening it",
      );
    },
  );

  await check(
    "mcp: an agent opens, updates, reviews and lands a pull request, as REST would",
    async () => {
      const prName = `mcp-pr-${base}`;
      const pr = `acceptance/${prName}`;
      const PR = `/api/v3/repos/${pr}`;
      let mcpWaits: { kind: string; logins?: string[]; who?: string[] };
      const w2 = await mk("mw2");
      // Protection is an admin's: the site administrator holds no role on acceptance's repositories.
      const prAdmin = await mk("mpa");
      await t.mkRepo(prName, {
        admins: [prAdmin.name],
        writers: [w.name, w2.name],
        readers: [rd.name],
      });
      type Pull = {
        number: number;
        title: string;
        draft: boolean;
        merged: boolean;
        head: { ref: string; sha: string };
        auto_merge: unknown;
      };
      type Refused = ToolError & { merge_blockers?: unknown[] };
      const refused = async (
        a: Principal,
        toolName: string,
        args: Record<string, unknown>,
        status: number,
        what: string,
      ) => {
        const { out } = await tool<Refused>(a, toolName, { repo: pr, ...args });
        eq(
          [out.isError, out.structuredContent.status],
          [true, status],
          `${what}: ${out.content[0]?.text}`,
        );
        return out.structuredContent;
      };
      const commit = async (
        branch: string,
        from: string | undefined,
        path: string,
      ) => {
        const { out } = await tool<Committed>(w, "commit_files", {
          repo: pr,
          branch,
          ...(from !== undefined ? { from } : { expect: null }),
          message: `add ${path}`,
          edits: [{ path, content: "one\ntwo\nthree\n", base: null }],
        });
        expect(out.isError !== true, `commit ${out.content[0]?.text}`);
        return out.structuredContent.commit;
      };
      await commit("main", undefined, "README.md");
      // main's rule: one approval.
      await ok("PUT", `${PR}/branches/main/protection`, {
        auth: bearer(prAdmin),
        body: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
          },
          required_status_checks: null,
          enforce_admins: true,
          restrictions: null,
        },
      });
      const head = await commit("feature", "main", "src/a.txt");

      // Open, as a draft.
      const { out: o } = await tool<Pull>(w, "open_pull_request", {
        repo: pr,
        head: "feature",
        base: "main",
        title: "Add a",
        body: "Adds a.",
        draft: true,
      });
      expect(o.isError !== true, `open ${o.content[0]?.text}`);
      const n = o.structuredContent.number;
      eq(
        [o.structuredContent.draft, o.structuredContent.head.sha],
        [true, head],
        "opened as a draft at the branch's tip",
      );
      const viaRest = await ok<Pull>("GET", `${PR}/pulls/${n}`, {
        auth: bearer(rd),
      });
      eq(
        [viaRest.title, viaRest.draft],
        ["Add a", true],
        "REST reads what MCP opened",
      );
      // A draft waits on its author (GitHub asks no one to review one), wherever it's read: MCP's
      // pull_request, GET pull and the v3 list.
      type Waits = { waiting_on: { kind: string; logins: string[] } };
      const author = { kind: "author", logins: [w.name] };
      const { out: viaMcp } = await tool<Pull & Waits>(rd, "pull_request", {
        repo: pr,
        number: n,
      });
      const listedDraft = (
        await ok<(Pull & Waits)[]>(
          "GET",
          `/api/v3/repos/${pr}/pulls?state=open`,
          { auth: bearer(rd) },
        )
      ).find((x) => x.number === n);
      mcpWaits = viaMcp.structuredContent.waiting_on;
      eq(
        [
          { kind: mcpWaits.kind, logins: mcpWaits.logins ?? mcpWaits.who },
          (
            await ok<Pull & Waits>("GET", `${PR}/pulls/${n}`, {
              auth: bearer(rd),
            })
          ).waiting_on,
          listedDraft?.waiting_on,
        ],
        [author, author, author],
        "a draft waits on its author: MCP, GET pull, the list",
      );
      // Retired: the review index behind GET /api/pulls (parity G-372, A-267: the route is gone;
      // GitHub's pulls list, read above, says the same waiting_on).
      const dup = await refused(
        w,
        "open_pull_request",
        { head: "feature", base: "main", title: "Again" },
        422,
        "one already open for the branches",
      );
      expect(
        (dup.error ?? "").includes("already exists"),
        `the route's reason: ${dup.error}`,
      );
      // Readers may open one, as on GitHub; an outsider can't see the repository.
      const { out: os } = await tool<ToolError>(outsider, "open_pull_request", {
        repo: pr,
        head: "feature",
        base: "main",
        title: "Mine",
      });
      expect(
        os.isError === true && [403, 404].includes(os.structuredContent.status),
        `an outsider can't open one: ${os.content[0]?.text}`,
      );
      await refused(
        w,
        "merge_pull_request",
        { number: n },
        405,
        "a draft can't merge",
      );
      await refused(
        w,
        "merge_pull_request",
        { number: n, when: "auto" },
        422,
        "nor wait to",
      );

      // Ready for review, retitled; a reader can't.
      await refused(
        rd,
        "update_pull_request",
        { number: n, draft: false },
        403,
        "a reader can't mark it ready",
      );
      const { out: u } = await tool<Pull>(w, "update_pull_request", {
        repo: pr,
        number: n,
        draft: false,
        title: "Add a.txt",
      });
      expect(u.isError !== true, `update ${u.content[0]?.text}`);
      // The answer carries the draft state and not the title: the pull request tool reads it back.
      const readBack = (
        await tool<Pull>(w, "pull_request", { repo: pr, number: n })
      ).out.structuredContent;
      eq(
        [u.structuredContent.draft, readBack.title],
        [false, "Add a.txt"],
        "ready, retitled",
      );
      // Ready: now its reviewers' move, in GET pull.
      eq(
        (
          await ok<Pull & Waits>("GET", `${PR}/pulls/${n}`, {
            auth: bearer(rd),
          })
        ).waiting_on.kind,
        "reviewers",
        "ready, it waits on its reviewers",
      );
      const events = await ok<{ event: string; actor: { login: string } }[]>(
        "GET",
        `/api/v3/repos/${pr}/issues/${n}/events`,
        { auth: bearer(rd) },
      );
      expect(
        events.some(
          (e) => e.event === "ready_for_review" && e.actor.login === w.name,
        ),
        `ready_for_review, by the agent: ${JSON.stringify(events.map((e) => e.event))}`,
      );

      // One review with a line comment; the author can't approve their own.
      type Review = { id: number; state: string };
      const { out: r1 } = await tool<Review>(w2, "review_pull_request", {
        repo: pr,
        number: n,
        event: "REQUEST_CHANGES",
        body: "One thing.",
        comments: [{ path: "src/a.txt", line: 2, body: "Two what?" }],
      });
      expect(r1.isError !== true, `review ${r1.content[0]?.text}`);
      // The tool answers the review's id and state; who wrote it is on the route's review.
      const reviewsList = await ok<{ id: number; user: { login: string } }[]>(
        "GET",
        `${PR}/pulls/${n}/reviews`,
        { auth: bearer(rd) },
      );
      eq(
        [
          r1.structuredContent.state,
          reviewsList.find((x) => x.id === r1.structuredContent.id)?.user.login,
        ],
        ["CHANGES_REQUESTED", w2.name],
        "changes requested, by the agent",
      );
      const lines = await ok<
        { path: string; line: number; pull_request_review_id: number }[]
      >("GET", `${PR}/pulls/${n}/comments`, { auth: bearer(rd) });
      eq(
        lines.map((c) => [c.path, c.line, c.pull_request_review_id]),
        [["src/a.txt", 2, r1.structuredContent.id]],
        "its line comment is part of the review",
      );
      await refused(
        w,
        "review_pull_request",
        { number: n, event: "APPROVE" },
        422,
        "the author can't approve their own",
      );
      await refused(
        rd,
        "review_pull_request",
        { number: n, event: "APPROVE" },
        403,
        "a reader can't review",
      );

      const blocked = await refused(
        w,
        "merge_pull_request",
        { number: n },
        405,
        "nobody has approved it",
      );
      expect(
        Array.isArray(blocked.merge_blockers) &&
          blocked.merge_blockers.length > 0,
        `the blockers, with their hints: ${JSON.stringify(blocked)}`,
      );

      // A pending review, then submitted as one review.
      const { out: p1 } = await tool<Review>(w2, "review_pull_request", {
        repo: pr,
        number: n,
        comments: [{ path: "src/a.txt", line: 3, body: "Fine after all." }],
      });
      eq(
        p1.structuredContent.state,
        "PENDING",
        `pending ${p1.content[0]?.text}`,
      );
      const unseen = await ok<unknown[]>("GET", `${PR}/pulls/${n}/comments`, {
        auth: bearer(rd),
      });
      eq(unseen.length, 1, "a pending review's comments are only its author's");
      const { out: p2 } = await tool<Review>(w2, "review_pull_request", {
        repo: pr,
        number: n,
        review: p1.structuredContent.id,
        event: "APPROVE",
      });
      eq(
        [p2.structuredContent.id, p2.structuredContent.state],
        [p1.structuredContent.id, "APPROVED"],
        `submitted ${p2.content[0]?.text}`,
      );

      // Land it: not at a stale head, then squashed by the reviewer, as the agent.
      await refused(
        w2,
        "merge_pull_request",
        { number: n, sha: "0".repeat(40) },
        409,
        "the head moved",
      );
      const q = await refused(
        w2,
        "merge_pull_request",
        { number: n, when: "queue" },
        422,
        "no merge queue on main",
      );
      expect(
        (q.error ?? "").includes("no merge queue"),
        `the route's reason: ${q.error}`,
      );
      const { out: m } = await tool<{ merged: boolean; sha: string }>(
        w2,
        "merge_pull_request",
        { repo: pr, number: n, merge_method: "squash", sha: head },
      );
      expect(m.isError !== true, `merge ${m.content[0]?.text}`);
      eq(m.structuredContent.merged, true, "merged");
      const log = await ok<{ agent: string; ref: string; new: string }[]>(
        "GET",
        `/acceptance/repos/${prName}/log`,
      );
      expect(
        log.some(
          (x) =>
            x.ref === "refs/heads/main" &&
            x.new === m.structuredContent.sha &&
            // The interface's log names an agent by its bare name.
            x.agent === w2.name.split("/").pop(),
        ),
        `main's update is the agent's: ${JSON.stringify(log)}`,
      );

      // Auto-merge on a second one, waiting on a review; a draft can't wait, so converting
      // it turns auto-merge off.
      await commit("second", "main", "src/b.txt");
      const { out: o2 } = await tool<Pull>(w, "open_pull_request", {
        repo: pr,
        head: "second",
        base: "main",
        title: "Add b",
      });
      const n2 = o2.structuredContent.number;
      // The repository's admin allows auto-merge first: it is off by default.
      await ok("PATCH", PR, {
        auth: bearer(prAdmin),
        body: { allow_auto_merge: true },
      });
      const { out: am } = await tool<Pull>(w, "merge_pull_request", {
        repo: pr,
        number: n2,
        when: "auto",
        merge_method: "rebase",
      });
      expect(am.isError !== true, `auto-merge ${am.content[0]?.text}`);
      expect(
        am.structuredContent.auto_merge !== null,
        `auto-merge on: ${JSON.stringify(am.structuredContent.auto_merge)}`,
      );
      // Only whoever turned it on, the author, or someone who may merge turns it off.
      await refused(
        rd,
        "cancel_merge",
        { number: n2, from: "auto" },
        403,
        "a reader can't turn auto-merge off",
      );
      const { out: off } = await tool(w, "cancel_merge", {
        repo: pr,
        number: n2,
        from: "auto",
      });
      expect(off.isError !== true, `auto-merge off ${off.content[0]?.text}`);
      eq(
        (await ok<Pull>("GET", `${PR}/pulls/${n2}`, { auth: bearer(rd) }))
          .auto_merge,
        null,
        "auto-merge is off",
      );
      const { out: again } = await tool<Pull>(w, "merge_pull_request", {
        repo: pr,
        number: n2,
        when: "auto",
      });
      expect(again.isError !== true, `on again ${again.content[0]?.text}`);
      const { out: d2 } = await tool<Pull>(w, "update_pull_request", {
        repo: pr,
        number: n2,
        draft: true,
      });
      eq(
        [d2.structuredContent.draft, d2.structuredContent.auto_merge],
        [true, null],
        "a draft again, and auto-merge off",
      );

      // A merge queue on main, waiting on a check nobody reports: in it, then out again.
      await ok("PUT", `${PR}/branches/main/protection`, {
        auth: bearer(prAdmin),
        body: {
          required_status_checks: { strict: true, contexts: ["ci"] },
          required_pull_request_reviews: null,
          enforce_admins: true,
          restrictions: null,
          merge_queue: {
            check_response_timeout_minutes: 30,
            grouping_strategy: "ALLGREEN",
            max_entries_to_build: 5,
            max_entries_to_merge: 5,
            min_entries_to_merge: 1,
            min_entries_to_merge_wait_minutes: 0,
            merge_method: "MERGE",
          },
        },
      });
      const third = await commit("third", "main", "src/c.txt");
      // CI passes at the head (the queue's entry check); the merge group's own waits.
      await ok("POST", `/api/v3/repos/${pr}/statuses/${third}`, {
        auth: bearer(w),
        body: { state: "success", context: "ci" },
      });
      const { out: o3 } = await tool<Pull>(w, "open_pull_request", {
        repo: pr,
        head: "third",
        base: "main",
        title: "Add c",
      });
      const n3 = o3.structuredContent.number;
      const { out: inq } = await tool(w, "merge_pull_request", {
        repo: pr,
        number: n3,
        when: "queue",
      });
      expect(inq.isError !== true, `queued ${inq.content[0]?.text}`);
      await refused(
        rd,
        "cancel_merge",
        { number: n3, from: "queue" },
        403,
        "a reader can't take it out",
      );
      const { out: outq } = await tool<{
        entry: { pull_request: { number: number } };
      }>(w, "cancel_merge", { repo: pr, number: n3, from: "queue" });
      expect(
        outq.isError !== true,
        `out of the queue ${outq.content[0]?.text}`,
      );
      eq(
        (
          await ok<Pull & { merge_queue_entry: unknown }>(
            "GET",
            `${PR}/pulls/${n3}`,
            { auth: bearer(rd) },
          )
        ).merge_queue_entry,
        null,
        "out of the merge queue",
      );
      await refused(
        w,
        "cancel_merge",
        { number: n3, from: "queue" },
        404,
        "not in the queue now",
      );
      // Last, a gap: MCP's pull_request names who it waits on as `who`, REST as `logins`
      // (apps/mcp/src/tools/pull-tools.ts:97).
      expect(
        mcpWaits.logins !== undefined,
        `MCP's waiting_on keys: ${JSON.stringify(mcpWaits)}`,
      );
    },
  );

  await check("mcp: every page a tool linked to opens on the web", async () => {
    expect(pages.size > 10, `pages collected: ${pages.size}`);
    const bad: string[] = [];
    // The web signs in people: a person who reads each repository the pages are in opens them
    // (an agent's token opens no page).
    const viewer = await mk("mv", "user");
    const granted = new Set<string>();
    for (const page of pages.keys()) {
      const rp = new URL(page).pathname.split("/").slice(1, 3).join("/");
      if (!rp.startsWith("acceptance/") || granted.has(rp)) continue;
      granted.add(rp);
      await ok(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(rp)}/grants/${encodeURIComponent(viewer.name)}`,
        { body: { role: "read" } },
      );
    }
    for (const page of pages.keys()) {
      const u = new URL(page);
      expect(u.origin === new URL(BASE).origin, `a link off githost: ${page}`);
      const r = await call("GET", `${u.pathname}${u.search}`, {
        auth: null,
        headers: { cookie: `githost_session=${viewer.session ?? ""}` },
      });
      if (r.status !== 200) bad.push(`${r.status} ${u.pathname}${u.search}`);
    }
    eq(bad, [], "every linked page answers 200");
  });
}

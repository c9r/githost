// githost's MCP server for agents (apps/gateway/src/mcp/, program repository
// projects/platform/notebooks/mcp.md). What an agent relies on:
// - the official MCP client (@modelcontextprotocol/client) works against it, as a 2026-07-28
//   client and as a 2025 client with the handshake, with nothing but its githost token;
// - each tool is its route: the same answers, refusals and limits, acting as the calling agent,
//   and the same subrequests (an MCP call costs exactly the route it wraps);
// - commit_files commits as the agent, refuses readers, and reports a stale base with what's there;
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
  isError?: boolean;
};
/** A tool's refusal: the route's status and error, and a stale base's conflicts. */
type ToolError = {
  status: number;
  error?: string;
  details?: { conflicts?: { path: string }[] };
};
/** commit_files' answer. */
type Committed = { commit: { sha: string }; page: string };
/** A JSON-RPC response (or a JSON-RPC error); `Res` names the result the test reads. */
type RpcAnswer<Res> = {
  result?: Res;
  error?: { code: number; data?: { requested?: string } };
};

const MODERN = "2026-07-28";
const TOOLS = [
  "repos",
  "record",
  "read_file",
  "list_tree",
  "log",
  "compare",
  "pull_request",
  "pull_files",
  "overlaps",
  "search",
  "commit_files",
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
  await ok("POST", "/api/repos", {
    body: { name, writers: [w.name], readers: [rd.name] },
  });

  /** One JSON-RPC request, raw: the status, the body and the subrequests it cost. */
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
      auth: a ? bearer(a) : null,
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
    return { ...r, cost: Number(r.headers.get("x-githost-subrequests")) };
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
    expect(
      r.status === 200 && out,
      `tools/call ${toolName} → ${r.status} ${r.text.slice(0, 300)}`,
    );
    return { out, cost: r.cost };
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
      expect(!out.isError, `commit: ${out.content[0]?.text}`);
      tip = out.structuredContent.commit.sha;
      expect(/^[0-9a-f]{40}$/.test(tip), `sha ${tip}`);
      expect(
        out.structuredContent.page.endsWith(
          `/acceptance/${name}/commit/${tip}`,
        ),
        `page ${out.structuredContent.page}`,
      );
      const log = await ok<{ agent: string; new: string }[]>(
        "GET",
        `/api/repos/${encodeURIComponent(repo)}/log?limit=1`,
      );
      const last = must(log[0], "the log's latest entry");
      eq(
        [last.agent, last.new],
        [w.name, tip],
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
            x.annotations && typeof x.annotations.readOnlyHint === "boolean",
            `${x.name} annotations`,
          );
        eq(
          listed.tools
            .filter((x) => !x.annotations?.readOnlyHint)
            .map((x) => x.name),
          ["commit_files"],
          "the only write",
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
          f.content[0]?.text?.includes("hello mcp"),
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
        expect(!tr.isError, `list_tree ${tr.content[0]?.text}`);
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
  const R = `/api/repos/${encodeURIComponent(repo)}`;
  const V = `/api/v3/repos/acceptance/${name}`;
  const same = async <S, J>(
    toolName: string,
    args: Record<string, unknown>,
    route: string,
    pick: (out: S) => unknown,
    pickRoute: (j: J) => unknown,
  ) => {
    const { out, cost } = await tool<S>(rd, toolName, args);
    expect(!out.isError, `${toolName}: ${out.content[0]?.text?.slice(0, 300)}`);
    const direct = await call<J>("GET", route, { auth: bearer(rd) });
    expect(direct.status === 200, `${route} → ${direct.status}`);
    eq(
      pick(out.structuredContent),
      pickRoute(direct.json),
      `${toolName} answers as ${route}`,
    );
    eq(
      cost,
      Number(direct.headers.get("x-githost-subrequests")),
      `${toolName} costs what ${route} costs`,
    );
  };
  await check(
    "mcp: each read tool is its route: same answer, same subrequests",
    async () => {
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
        `${R}/blob?path=STATUS.md`,
        (o: { sha: string }) => o.sha,
        (j: { oid: string }) => j.oid,
      );
      await same(
        "list_tree",
        { repo, path: "projects" },
        `${R}/tree?path=projects&limit=500`,
        (o: { entries: unknown }) => o.entries,
        (j: { entries: unknown }) => j.entries,
      );
      await same(
        "log",
        { repo },
        `${R}/commits?limit=30`,
        (o: { commits: Oid[] }) => o.commits.map((c) => c.oid),
        (j: Oid[]) => j.map((c) => c.oid),
      );
      await same(
        "compare",
        { repo, base: tip, head: "main" },
        `${R}/compare?base=${tip}&head=main&per_page=30`,
        (o: { status: string }) => o.status,
        (j: { status: string }) => j.status,
      );
      await same(
        "repos",
        { limit: 100 },
        `/api/repos?limit=100`,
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
    },
  );

  await check(
    "mcp: a pull request, its files, and code search are their routes too",
    async () => {
      // A branch by git, a commit on it by MCP, and a pull request from it.
      const dir = `${tmp}/mcp-${base}`;
      await sh("git", ["clone", "-q", remote(name, w), dir]);
      await git(dir, "push", "-q", "origin", "HEAD:refs/heads/topic");
      const head = must(
        (
          await tool<{ commits: Oid[] }>(w, "log", {
            repo,
            ref: "topic",
            limit: 1,
          })
        ).out.structuredContent.commits[0],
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
      expect(!c.isError, `topic commit ${c.content[0]?.text}`);
      const pull = await ok<{ number: number }>("POST", `${R}/pulls`, {
        auth: bearer(w),
        body: { title: "Alpha's plan", head: "topic", base: "main" },
      });
      await same(
        "pull_request",
        { repo, number: pull.number },
        `${R}/pulls/${pull.number}`,
        (o: Pull) => [o.number, o.title, o.head.ref],
        (j: Pull) => [j.number, j.title, j.head.ref],
      );
      await same(
        "pull_files",
        { repo, number: pull.number },
        `${R}/pulls/${pull.number}/files?per_page=30`,
        (o: { files: { filename: string }[] }) =>
          o.files.map((f) => f.filename),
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
      expect(!c1.isError, `first ${c1.content[0]?.text}`);
      const { out: c2 } = await tool<ToolError>(w, "commit_files", {
        repo,
        expect: tip,
        message: "status: stale",
        edits: [
          { path: "STATUS.md", content: "# Status\n\nStale.\n", base: before },
        ],
      });
      eq([c2.isError, c2.structuredContent.status], [true, 409], "stale base");
      expect(
        c2.structuredContent.details?.conflicts?.[0]?.path === "STATUS.md",
        `conflicts ${JSON.stringify(c2.structuredContent)}`,
      );
      const { out: c3 } = await tool<ToolError>(rd, "commit_files", {
        repo,
        expect: c1.structuredContent.commit.sha,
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
          o.json?.result?.isError &&
          [403, 404].includes(o.json.result.structuredContent.status),
        `an outsider reads nothing: ${o.text.slice(0, 200)}`,
      );
    },
  );

  await check(
    "mcp: bad arguments are tool errors, not protocol errors",
    async () => {
      const { out: a } = await tool<ToolError>(rd, "read_file", {
        repo: "no-slash",
        path: "x",
      });
      eq(
        [a.isError, a.structuredContent.error],
        [true, 'repo must be "owner/name"'],
        "repo shape",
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
      [disc.status, disc.json?.result?.supportedVersions?.[0], disc.cost],
      [200, MODERN, 0],
      "discover costs nothing",
    );
  });
}

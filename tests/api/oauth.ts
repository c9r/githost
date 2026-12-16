// githost as its own OAuth authorization server for /mcp: the owner's connector (apps/gateway/src/
// oauth/, accounts/connector.ts; program projects/platform/notebooks/mcp.md). What an owner and a
// client like claude.ai rely on:
// - discovery: /mcp's 401 names the protected-resource metadata, which names githost as the
//   authorization server, whose metadata says S256 PKCE, public clients, client ID metadata documents;
// - authorize checks the client's own document (its client_id, its redirect_uris) and shows an error
//   without redirecting when the client or redirect can't be trusted; later errors go back to the client;
// - the owner signs in, sees the client named from its document and marked unverified, and approves;
//   the page's CSP lets the form's redirect reach the client's origin, and no other;
// - a code is single use, PKCE-bound, and a replay revokes its grant;
// - refresh tokens rotate; the replaced one may be retried once within 60 s (that retry ends the pair
//   the first use made), and any other reuse revokes the grant;
// - a connector token works at /mcp only, as the owner, with the connector's tools; the API and git
//   refuse it; its `decide` is the owner's commit, labeled `Via: claude-chat` with the app's name;
// - every tool, the agents' and the connector's, meets the Connectors Directory's criteria, and the
//   server says what it is (title, description, website, icons);
// - views: show_decision and view_decide are listed only to a client that draws views (2026 `_meta`,
//   or a 2025 client's signed session id); show_decision's binding lets its view decide, once, the
//   file as shown, as the owner labeled `Via: view`; a forged, foreign, stale or replayed one can't;
// - in Chromium and WebKit, pr-type's decision view, drawn by ext-apps' own host (AppBridge) from a
//   live show_decision, decides with a real tap as the owner;
// - Settings → Connections lists it, and ending it stops its tokens at once.
// The time rules (code and token lifetimes, the grace window, the idle and one-year limits) are unit
// tests over the same functions (apps/gateway/test/connector.test.ts).
import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import type * as Playwright from "playwright-core";
import type { Helpers } from "./types.ts";

type Tokens = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
};
type OAuthErr = { error: string; error_description: string };
type ResourceMeta = { resource: string; authorization_servers: string[] };
type ServerMeta = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  code_challenge_methods_supported: string[];
  client_id_metadata_document_supported: boolean;
};
type ToolList = { result?: { tools: ListedTool[] } };
type ListedTool = {
  name: string;
  description: string;
  annotations?: Record<string, unknown>;
};
type ToolOut = {
  result?:
    | {
        isError?: boolean | undefined;
        content: { text: string }[];
        structuredContent: Record<string, unknown>;
      }
    | undefined;
  error?: { code: number; message: string } | undefined;
};

/** The note's tool names, in tools/list's order (mcp/tools.ts CONNECTOR_TOOLS). */
const CONNECTOR_TOOLS = [
  "repos",
  "program_status",
  "record",
  "project",
  "board",
  "decision",
  "search",
  "decide",
];

/**
 * The Connectors Directory's criteria for one listed tool, as failures: a title and readOnlyHint,
 * destructiveHint on a write, and a description that says what the tool does, never orders the
 * model to call something.
 */
function directoryFailures(t: ListedTool): string[] {
  const a = t.annotations ?? {};
  const out: string[] = [];
  if (typeof a.title !== "string" || a.title === "") out.push("no title");
  if (typeof a.readOnlyHint !== "boolean") out.push("no readOnlyHint");
  if (a.readOnlyHint === false && typeof a.destructiveHint !== "boolean")
    out.push("a write without destructiveHint");
  if (
    /\b(you must|always|never forget to|make sure to) (call|use|run)\b|^(call|use|run) /i.test(
      t.description,
    )
  )
    out.push("an imperative description");
  return out.map((f) => `${t.name}: ${f}`);
}

/** The test client's name as githost shows it: one line, no controls or format characters. */
const SHOWN = "Test chat Co-authored-by: Mallory <m@example.com> evil";

/**
 * A minimal MCP Apps host for the decision view, run in the browser: ext-apps' AppBridge over
 * postMessage to a sandboxed iframe holding the view's page. It calls show_decision and reads the page
 * through its own server's /mcp relay, hands the view the result, and passes the view's tools/call on.
 */
const HOST_SCRIPT = `
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
const w = Object.assign(window, {
  hostState: "starting",
  opened: [] as string[],
  calls: [] as string[],
});
const q = new URLSearchParams(location.search);
const repo = q.get("repo") ?? "";
const item = q.get("item") ?? "";
// Another view: its tool, its arguments (JSON) and its page; the decision view's by default.
const tool = q.get("tool") ?? "show_decision";
const args = JSON.parse(q.get("args") ?? "null") ?? { repo, item };
const uri = q.get("uri") ?? "ui://githost/decision";
let n = 0;
async function rpc(method: string, params: Record<string, unknown>): Promise<any> {
  const r = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }),
  });
  const j = await r.json();
  if (j.error !== undefined) throw new Error(JSON.stringify(j.error));
  return j.result;
}
try {
  const shown = await rpc("tools/call", { name: tool, arguments: args });
  const page = await rpc("resources/read", { uri });
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.style.cssText = "width:420px;height:" + (q.get("height") ?? "240") + "px;border:0;display:block";
  document.body.append(iframe);
  const view = iframe.contentWindow as Window;
  const bridge = new AppBridge(
    null,
    { name: "githost-test-host", version: "1" },
    { openLinks: {}, serverTools: {} },
  );
  bridge.oncalltool = async (params) => {
    const out = await rpc("tools/call", params);
    w.calls.push(params.name + ": " + JSON.stringify(out).slice(0, 300));
    return out;
  };
  bridge.onopenlink = async ({ url }) => {
    w.opened.push(url);
    return {};
  };
  bridge.oninitialized = () => {
    void bridge.sendToolInput({ arguments: args });
    void bridge.sendToolResult(shown);
    w.hostState = "ready";
  };
  await bridge.connect(new PostMessageTransport(view, view));
  iframe.srcdoc = page.contents[0].text;
} catch (e) {
  w.hostState = "failed: " + String(e);
}
`;

const b64url = (b: Buffer) =>
  b
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** A PKCE verifier and its S256 challenge. */
function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return {
    verifier,
    challenge: b64url(createHash("sha256").update(verifier).digest()),
  };
}

export async function run(t: Helpers): Promise<void> {
  const { check, eq, call, ok, mk, bearer, BASE, sh, tmp, until } = t;
  const expect: Helpers["expect"] = t.expect;
  const owner = await mk("conn-owner", "user");
  const agent = await mk("conn-agent");

  // The client: its metadata document and its redirect, (fetched as https://r<port>.receiver.test by auth, which
  // GITHOST_TEST_RECEIVERS=1 routes to this loopback server).
  const docs = new Map<string, unknown>();
  const server: Server = createServer((req, res) => {
    const doc = docs.get(req.url ?? "");
    if ((req.url ?? "").startsWith("/callback")) {
      res.writeHead(200, { "content-type": "text/plain" }).end("connected");
      return;
    }
    if (req.url === "/moved.json") {
      res.writeHead(302, { location: "/client.json" }).end();
      return;
    }
    if (req.url === "/big.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pad: "x".repeat(20_000) }));
      return;
    }
    if (doc === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(doc));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  // A public https name the Workers' outbound fetch (GITHOST_TEST_RECEIVERS=1) sends to this server.
  const cbase = `https://r${port}.receiver.test`;
  const clientId = `${cbase}/client.json`;
  const redirect = `${cbase}/callback`;
  docs.set("/client.json", {
    client_id: clientId,
    // A stranger's name, with a newline, a forged trailer, a line separator and a bidi override:
    // githost shows and writes it as one plain line (SHOWN).
    client_name:
      "Test\r\n chat\nCo-authored-by: Mallory <m@example.com>\u2028\u202Eevil",
    redirect_uris: [redirect],
    token_endpoint_auth_method: "none",
  });
  // Redirects githost must never send a browser to: listed alone, the document is refused; beside a
  // usable one, they're left out.
  const unsafe = [
    "javascript:alert(1)",
    "data:text/html,<p>x</p>",
    "chatapp://callback",
    "http://chat.example/callback",
    `${cbase}/callback#frag`,
  ];
  docs.set("/unsafe.json", {
    client_id: `${cbase}/unsafe.json`,
    redirect_uris: unsafe,
  });
  docs.set("/mixed.json", {
    client_id: `${cbase}/mixed.json`,
    redirect_uris: [...unsafe, redirect],
  });
  docs.set("/other.json", {
    client_id: `${cbase}/someone-else.json`,
    redirect_uris: [redirect],
  });

  /** A request that doesn't follow redirects. */
  const raw = (path: string, init: RequestInit = {}) =>
    fetch(path.startsWith("http") ? path : `${BASE}${path}`, {
      redirect: "manual",
      ...init,
    });
  const authorizeUrl = (q: Record<string, string>) =>
    `/oauth/authorize?${new URLSearchParams(q).toString()}`;

  // A session for the owner: the consent page and Settings → Connections are for a person signed in.
  const session = owner.session ?? "";
  const cookie = `githost_session=${session}`;

  let resource = "";
  await check("oauth: /mcp's 401 leads to githost's metadata", async () => {
    const none = await call("POST", "/mcp", {
      auth: null,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      raw: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    eq(none.status, 401, "no token");
    const wa = none.headers.get("www-authenticate") ?? "";
    const meta = /resource_metadata="([^"]+)"/.exec(wa)?.[1];
    expect(
      meta !== undefined && /scope="mcp"/.test(wa),
      `WWW-Authenticate: ${wa}`,
    );
    const pr = await ok<ResourceMeta>("GET", new URL(meta).pathname, {
      auth: null,
    });
    resource = pr.resource;
    expect(resource.endsWith("/mcp"), `resource ${resource}`);
    const as = await ok<ServerMeta>(
      "GET",
      "/.well-known/oauth-authorization-server",
      { auth: null },
    );
    eq(
      [
        pr.authorization_servers,
        as.code_challenge_methods_supported,
        as.client_id_metadata_document_supported,
        as.authorization_endpoint.endsWith("/oauth/authorize"),
        as.token_endpoint.endsWith("/oauth/token"),
      ],
      [[as.issuer], ["S256"], true, true, true],
      "the metadata",
    );
  });

  await check(
    "oauth: authorize refuses what it can't trust, showing the error, not redirecting",
    async () => {
      const p = pkce();
      const base = {
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirect,
        code_challenge: p.challenge,
        code_challenge_method: "S256",
        state: "s1",
        resource,
      };
      for (const [what, q] of [
        ["no client_id", { ...base, client_id: "" }],
        ["a client_id that isn't a URL", { ...base, client_id: "chat" }],
        [
          "a document that names another client",
          { ...base, client_id: `${cbase}/other.json` },
        ],
        [
          "a document that isn't there",
          { ...base, client_id: `${cbase}/none.json` },
        ],
        [
          "a document behind a redirect",
          { ...base, client_id: `${cbase}/moved.json` },
        ],
        ["a document over 16 KiB", { ...base, client_id: `${cbase}/big.json` }],
        [
          "a redirect the document doesn't list",
          { ...base, redirect_uri: `${cbase}/elsewhere` },
        ],
        [
          "a document whose redirects are all unsafe",
          { ...base, client_id: `${cbase}/unsafe.json` },
        ],
        ...unsafe.map(
          (u) =>
            [
              `a listed redirect githost won't send a browser to: ${u}`,
              { ...base, client_id: `${cbase}/mixed.json`, redirect_uri: u },
            ] as const,
        ),
      ] as const) {
        const r = await raw(authorizeUrl(q));
        await r.body?.cancel();
        // The system shows the error on its own page (web's /connect), never at the client's redirect.
        const to = new URL(r.headers.get("location") ?? "http://x/", BASE);
        eq(
          [r.status, to.origin, to.pathname, to.searchParams.has("error")],
          [303, new URL(BASE).origin, "/connect", true],
          what,
        );
      }
      // Beside the unsafe ones, the document's usable redirect still works.
      const mixed = await raw(
        authorizeUrl({ ...base, client_id: `${cbase}/mixed.json` }),
      );
      await mixed.body?.cancel();
      expect(
        mixed.status === 303 &&
          (mixed.headers.get("location") ?? "").includes("/connect?req="),
        `the mixed document's usable redirect: ${mixed.status} ${mixed.headers.get("location")}`,
      );
      // Trusted client and redirect: errors go back to it, with the state and the issuer.
      for (const [what, q, error] of [
        ["no PKCE", { ...base, code_challenge: "" }, "invalid_request"],
        [
          "plain PKCE",
          { ...base, code_challenge_method: "plain" },
          "invalid_request",
        ],
        [
          "another resource",
          { ...base, resource: "https://elsewhere.example/mcp" },
          "invalid_target",
        ],
        [
          "a scope githost doesn't grant",
          { ...base, scope: "repo" },
          "invalid_scope",
        ],
        [
          "response_type token",
          { ...base, response_type: "token" },
          "unsupported_response_type",
        ],
      ] as const) {
        const r = await raw(authorizeUrl(q));
        await r.body?.cancel();
        const to = new URL(r.headers.get("location") ?? "http://x/");
        eq(
          [
            r.status,
            to.origin + to.pathname,
            to.searchParams.get("error"),
            to.searchParams.get("state"),
            to.searchParams.get("iss") !== null,
          ],
          [302, redirect, error, "s1", true],
          what,
        );
      }
    },
  );

  /** Authorize, consent as the owner, and return the code (and the verifier it needs). */
  const connect = async (
    approve = true,
  ): Promise<{ code: string; verifier: string; location: URL }> => {
    const p = pkce();
    const r = await raw(
      authorizeUrl({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirect,
        code_challenge: p.challenge,
        code_challenge_method: "S256",
        state: "st",
        scope: "mcp offline_access",
        resource,
      }),
    );
    await r.body?.cancel();
    expect(r.status === 303, `authorize → ${r.status}`);
    const consent = new URL(r.headers.get("location") ?? "", BASE);
    expect(consent.pathname === "/connect", `to ${consent.toString()}`);
    const req = consent.searchParams.get("req") ?? "";
    const post = await raw(consent.pathname + consent.search, {
      method: "POST",
      headers: {
        cookie,
        origin: new URL(BASE).origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        req,
        action: approve ? "approve" : "decline",
      }),
    });
    await post.body?.cancel();
    expect(post.status === 303, `consent → ${post.status}`);
    const location = new URL(post.headers.get("location") ?? "http://x/");
    return {
      code: location.searchParams.get("code") ?? "",
      verifier: p.verifier,
      location,
    };
  };

  const token = (f: Record<string, string>) =>
    call<Tokens & OAuthErr>("POST", "/oauth/token", {
      auth: null,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      raw: new URLSearchParams(f).toString(),
    });
  const exchange = (code: string, verifier: string) =>
    token({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirect,
      resource,
    });
  const refreshWith = (rt: string) =>
    token({
      grant_type: "refresh_token",
      refresh_token: rt,
      client_id: clientId,
      resource,
    });
  const tools = (access: string) =>
    call<ToolList>("POST", "/mcp", {
      auth: `Bearer ${access}`,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      raw: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  /** One tools/call, as whoever holds `auth`. */
  const toolCall = async (
    auth: string,
    name: string,
    args: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) => {
    // Null when the body isn't JSON (an event stream, an error page): the checks then say so.
    const r = await call<ToolOut | null>("POST", "/mcp", {
      auth,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      raw: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    eq(r.status, 200, `tools/call ${name}: ${r.text.slice(0, 200)}`);
    if (r.json === null)
      throw new Error(`tools/call ${name}: not JSON: ${r.text.slice(0, 200)}`);
    return r.json;
  };

  // The old gateway's reads of a decision, a blob, the log and a board were routes; the system
  // leaves them to MCP's tools, GitHub's contents and commits, and the interface's log.
  /** A decision file as MCP's `decision` tool reads it, as the agent (status 404 while it isn't one). */
  const decisionAt = async (repo: string, path: string) => {
    const r = await toolCall(bearer(agent), "decision", { repo, path });
    const bad = r.result?.isError === true;
    return {
      status: bad ? 404 : 200,
      json: (bad ? {} : r.result?.structuredContent) as {
        options?: string[];
        decided?: unknown;
        decided_by?: { commit?: unknown };
      },
    };
  };
  /** A file at the default branch: its blob id and text. */
  const blobAt = async (repo: string, path: string) => {
    const f = await ok<{ sha: string; content: string }>(
      "GET",
      `/api/v3/repos/${repo}/contents/${path}`,
    );
    return {
      oid: f.sha,
      content: Buffer.from(f.content, "base64").toString("utf8"),
    };
  };
  /** The interface's log entry for the default branch's tip: who made the latest update. */
  const lastUpdate = async (repo: string) => {
    const [tip] = await ok<{ sha: string }[]>(
      "GET",
      `/api/v3/repos/${repo}/commits?per_page=1`,
      // The site administrator has no role on acceptance's repositories (private: 404).
      { auth: bearer(agent) },
    );
    const all = await ok<{ agent: string; new: string }[]>(
      "GET",
      `/acceptance/repos/${repo.slice("acceptance/".length)}/log`,
    );
    return all.find((e) => e.new === tip?.sha);
  };
  /** A project's board as MCP's `board` tool reads it. */
  const boardAt = async (repo: string, project: string) => {
    const r = await toolCall(bearer(agent), "board", { repo, project });
    const bad = r.result?.isError === true;
    return {
      status: bad ? 404 : 200,
      json: (bad ? {} : r.result?.structuredContent) as { columns?: unknown },
    };
  };

  await check(
    "oauth: the consent page names the client, unverified, and lets its form reach only that client",
    async () => {
      const p = pkce();
      const r = await raw(
        authorizeUrl({
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirect,
          code_challenge: p.challenge,
          code_challenge_method: "S256",
          resource,
        }),
      );
      await r.body?.cancel();
      const consent = r.headers.get("location") ?? "";
      const signedOut = await raw(consent);
      await signedOut.body?.cancel();
      expect(
        signedOut.status >= 300 &&
          signedOut.status < 400 &&
          (signedOut.headers.get("location") ?? "").includes("/signin"),
        `signed out → ${signedOut.status} ${signedOut.headers.get("location")}`,
      );
      const page = await raw(consent, { headers: { cookie } });
      const html = await page.text();
      eq(page.status, 200, "the consent page");
      expect(
        html.includes(SHOWN.replace("<", "&lt;").replace(">", "&gt;")) &&
          html.includes("Unverified") &&
          !html.includes("\u202E"),
        "names the client, unverified",
      );
      // The site-wide policy, with the consent page's form-action among its directives.
      const formAction = (page.headers.get("content-security-policy") ?? "")
        .split(/[;,]/)
        .map((d) => d.trim())
        .filter((d) => d.startsWith("form-action"));
      eq(
        formAction.join(" | "),
        `form-action 'self' ${cbase}`,
        "form-action: githost and the client's origin only",
      );
      const declined = await connect(false);
      eq(
        [
          declined.location.searchParams.get("error"),
          declined.location.searchParams.get("state"),
        ],
        ["access_denied", "st"],
        "declining goes back to the client with access_denied",
      );
    },
  );

  await check(
    "oauth: a code is PKCE-bound and single use; a replay revokes its grant",
    async () => {
      const c = await connect();
      expect(c.code.startsWith("ghc_"), `code ${c.code.slice(0, 4)}`);
      eq(c.location.searchParams.get("iss"), new URL(resource).origin, "iss");
      const wrong = await exchange(c.code, pkce().verifier);
      eq(
        [wrong.status, wrong.json.error],
        [400, "invalid_grant"],
        "a wrong verifier",
      );
      const other = await token({
        grant_type: "authorization_code",
        code: c.code,
        code_verifier: c.verifier,
        client_id: `${cbase}/someone-else.json`,
        redirect_uri: redirect,
      });
      eq(
        [other.status, other.json.error],
        [400, "invalid_grant"],
        "another client",
      );
      const t1 = await exchange(c.code, c.verifier);
      eq(t1.status, 200, `exchange: ${t1.text.slice(0, 200)}`);
      eq(
        [
          t1.json.token_type,
          t1.json.expires_in,
          t1.json.scope,
          t1.json.access_token.slice(0, 4),
          t1.json.refresh_token.slice(0, 4),
        ],
        ["Bearer", 3600, "mcp offline_access", "ghu_", "ghr_"],
        "the pair",
      );
      eq(
        (await tools(t1.json.access_token)).status,
        200,
        "the access token works at /mcp",
      );
      const replay = await exchange(c.code, c.verifier);
      eq(
        [replay.status, replay.json.error],
        [400, "invalid_grant"],
        "the code again",
      );
      eq(
        (await tools(t1.json.access_token)).status,
        401,
        "its grant is revoked",
      );
    },
  );

  let live: Tokens | undefined;
  await check(
    "oauth: a connector token is the owner at /mcp, with the connector's tools, and nothing anywhere else",
    async () => {
      const c = await connect();
      const t1 = await exchange(c.code, c.verifier);
      eq(t1.status, 200, "exchange");
      live = t1.json;
      const list = await tools(live.access_token);
      const names = (list.json.result?.tools ?? []).map((x) => x.name);
      eq(names, CONNECTOR_TOOLS, "the connector's own tools, and no agent's");
      const me = await call<{
        result?: { structuredContent?: { repositories?: unknown } };
      }>("POST", "/mcp", {
        auth: `Bearer ${live.access_token}`,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        raw: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "repos", arguments: {} },
        }),
      });
      eq(me.status, 200, `repos as the owner: ${me.text.slice(0, 200)}`);
      for (const path of ["/api/me", "/api/v3/user", "/api/v3/user/repos"])
        eq(
          (await call("GET", path, { auth: `Bearer ${live.access_token}` }))
            .status,
          401,
          `${path} refuses it`,
        );
      const git = await sh(
        "git",
        [
          "ls-remote",
          `${BASE.replace("://", `://x-access-token:${live.access_token}@`)}/acceptance/none.git`,
        ],
        tmp,
      );
      expect(git.code !== 0, "git refuses it");
      eq(
        (await call("GET", "/api/me", { auth: `Bearer ${live.refresh_token}` }))
          .status,
        401,
        "a refresh token is no credential",
      );
    },
  );

  await check(
    "oauth: the connector acts as the owner: program_status, record, and decide as the owner's commit labeled via claude-chat",
    async () => {
      expect(live !== undefined, "a live pair");
      const as = `Bearer ${live.access_token}`;
      const name = `surface-${owner.name}`;
      const repo = `acceptance/${name}`;
      await t.mkRepo(name, { writers: [owner.name, agent.name] });
      // An agent sets up the record and asks the owner.
      const seeded = await toolCall(bearer(agent), "commit_files", {
        repo,
        branch: "main",
        expect: null,
        message: "seed",
        edits: [
          {
            path: ".githost/config",
            content: "status: STATUS.md\ndecisions: decisions/\n",
          },
          { path: "STATUS.md", content: "# Status\n\nAll well.\n" },
        ],
      });
      expect(seeded.result?.isError !== true, "the agent seeds the record");
      const asked = await toolCall(bearer(agent), "ask_decision", {
        repo,
        path: "decisions/pick.md",
        title: "Pick one",
        question: "Which?",
        options: ["a", "b"],
        for: [owner.name],
      });
      expect(asked.result?.isError !== true, "the agent asks the owner");
      // The record's index catches up with the push.
      await until(
        () => decisionAt(repo, "decisions/pick.md"),
        (r) => r.status === 200,
        "the record holds the decision",
      );

      const status = await toolCall(as, "program_status", { repo });
      expect(
        status.result?.isError !== true &&
          typeof status.result?.structuredContent.page === "string",
        `program_status: ${status.result?.content[0]?.text}`,
      );
      const file = await toolCall(as, "record", {
        repo,
        read: "file",
        path: "STATUS.md",
      });
      expect(
        String(file.result?.structuredContent.content).includes("All well."),
        `record file: ${file.result?.content[0]?.text}`,
      );
      const history = await toolCall(as, "record", { repo, read: "history" });
      expect(history.result?.isError !== true, "record history");
      const bad = await toolCall(as, "record", { repo, read: "constructor" });
      eq(bad.result?.isError, true, "record with an unknown read");
      const write = await toolCall(as, "commit_files", {
        repo,
        branch: "main",
        message: "x",
        edits: [],
      });
      eq(
        write.error?.code,
        -32602,
        "an agent's tool is unknown to the connector",
      );

      // The connector decides what it has read: `decision`'s oid says which version the answer is to.
      const seenDecision = await toolCall(as, "decision", {
        repo,
        path: "decisions/pick.md",
      });
      const decided = await toolCall(as, "decide", {
        repo,
        item: "decisions/pick.md",
        choice: "a",
        oid: String(seenDecision.result?.structuredContent.oid),
      });
      expect(
        decided.result?.isError !== true,
        `decide: ${decided.result?.content[0]?.text}`,
      );
      const sha = String(decided.result?.structuredContent.commit);
      const log = [await lastUpdate(repo)];
      eq(
        [log[0]?.agent, log[0]?.new],
        [owner.name, sha],
        "the commit is the owner's",
      );
      const commit = await ok<{ commit: { message: string } }>(
        "GET",
        `/api/v3/repos/${repo}/commits/${sha}`,
        { auth: bearer(agent) },
      );
      eq(
        commit.commit.message,
        `Decided: a\n\nVia: claude-chat\nVia-Client: ${SHOWN} (${new URL(cbase).host})`,
        "labeled as made through the app",
      );
      await until(
        () => decisionAt(repo, "decisions/pick.md"),
        (r) => r.json.decided === "a",
        "the record says it's decided",
      );
    },
  );

  await check(
    "oauth: views are listed only to a client that draws them; show_decision binds, and view_decide commits as the owner, once, what was shown",
    async () => {
      expect(live !== undefined, "a live pair");
      const as = `Bearer ${live.access_token}`;
      const repo = `acceptance/surface-${owner.name}`;
      const rpc = (
        method: string,
        params: Record<string, unknown>,
        headers: Record<string, string> = {},
        auth = as,
      ) =>
        call<{
          result?: Record<string, unknown> & {
            tools?: ListedTool[];
            contents?: { uri: string; mimeType: string; text: string }[];
          };
          error?: { code: number; message?: string };
        }>("POST", "/mcp", {
          auth,
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...headers,
          },
          raw: JSON.stringify({ jsonrpc: "2.0", id: 9, method, params }),
        });
      const viewNames = (tools: ListedTool[] | undefined) =>
        (tools ?? [])
          .map((x) => x.name)
          .filter((n) => n === "show_decision" || n === "view_decide");

      // Gating: nothing advertised, none; a 2026 client's _meta, or a 2025 client's session id.
      eq(
        viewNames((await rpc("tools/list", {})).json.result?.tools),
        [],
        "a client advertising nothing",
      );
      const modern = await rpc(
        "tools/list",
        {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { "io.modelcontextprotocol/ui": {} },
            },
          },
        },
        { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
      );
      eq(
        viewNames(modern.json.result?.tools),
        ["show_decision", "view_decide"],
        `a 2026 client advertising the ui extension: ${modern.text.slice(0, 200)}`,
      );
      const shown = modern.json.result?.tools?.find(
        (x) => x.name === "show_decision",
      );
      expect(
        JSON.stringify(shown).includes(
          '"resourceUri":"ui://githost/decision"',
        ) &&
          JSON.stringify(shown).includes(
            '"ui/resourceUri":"ui://githost/decision"',
          ),
        `show_decision names its view under both keys: ${JSON.stringify(shown)}`,
      );
      const init = await rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } },
        clientInfo: { name: "some-chat", version: "1" },
      });
      const sid = init.headers.get("mcp-session-id") ?? "";
      expect(sid !== "", "a 2025 client gets a session id");
      const session = { "mcp-session-id": sid };
      eq(
        viewNames((await rpc("tools/list", {}, session)).json.result?.tools),
        ["show_decision", "view_decide"],
        "a 2025 client whose session id says it advertised the extension",
      );
      const forged = await rpc(
        "tools/list",
        {},
        {
          "mcp-session-id": `${sid.slice(0, -4)}AAAA`,
        },
      );
      const plain = await rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "some-chat", version: "1" },
      });
      eq(
        viewNames(
          (
            await rpc(
              "tools/list",
              {},
              {
                "mcp-session-id": plain.headers.get("mcp-session-id") ?? "",
              },
            )
          ).json.result?.tools,
        ),
        [],
        "a 2025 client that advertised nothing",
      );
      const agentInit = await rpc(
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } },
          clientInfo: { name: "agent", version: "1" },
        },
        {},
        bearer(agent),
      );
      eq(
        agentInit.headers.get("mcp-session-id"),
        null,
        "an agent's token gets no session id",
      );

      // The page: one self-contained document, the MCP Apps type.
      // Pages are for a connection that draws views: the 2025 session that advertised them.
      const page = await rpc(
        "resources/read",
        { uri: "ui://githost/decision" },
        session,
      );
      const doc = page.json.result?.contents?.[0];
      expect(
        doc !== undefined &&
          doc.mimeType === "text/html;profile=mcp-app" &&
          doc.text.includes("<html") &&
          !/<script[^>]+src=/i.test(doc.text),
        `the decision page: ${page.text.slice(0, 200)}`,
      );

      // A decision asking the owner, shown and decided from the view.
      const ask = async (path: string) => {
        const out = await toolCall(bearer(agent), "ask_decision", {
          repo,
          path,
          title: path,
          question: "Which?",
          options: ["a", "b"],
          for: [owner.name],
        });
        expect(out.result?.isError !== true, `ask ${path}`);
        await until(
          () => decisionAt(repo, path),
          (r) => r.status === 200,
          `the record holds ${path}`,
        );
      };
      const show = async (path: string) => {
        const out = await toolCall(
          as,
          "show_decision",
          { repo, item: path },
          session,
        );
        const sc = out.result?.structuredContent ?? {};
        expect(
          out.result?.isError !== true &&
            typeof sc.binding === "string" &&
            sc.binding !== "" &&
            sc.repo === repo &&
            typeof sc.page === "string",
          `show_decision ${path}: ${JSON.stringify(sc).slice(0, 300)}`,
        );
        return String(sc.binding);
      };
      const tap = (binding: string, option: string, auth = as) =>
        toolCall(auth, "view_decide", { binding, option }, session);

      await ask("decisions/view.md");
      const binding = await show("decisions/view.md");
      const refused = async (
        binding: string,
        option: string,
        what: string,
        auth = as,
      ) => {
        const out = await tap(binding, option, auth);
        eq(out.result?.isError, true, what);
        return {
          reason: out.result?.structuredContent.reason,
          error: String(out.result?.structuredContent.error),
        };
      };
      const forgedTap = await refused(
        `${binding.slice(0, -4)}AAAA`,
        "b",
        "a forged binding",
      );
      expect(
        forgedTap.error.startsWith(
          "that view wasn't drawn for this connection",
        ),
        forgedTap.error,
      );
      const unlisted = await refused(
        binding,
        "c",
        "an option the view didn't show",
      );
      expect(
        unlisted.error.startsWith("option must be one of those shown: a, b"),
        unlisted.error,
      );
      // The owner's other connection: its own grant, so not this view's.
      const c2 = await connect();
      const t2 = await exchange(c2.code, c2.verifier);
      eq(t2.status, 200, "a second connection");
      const foreign = await refused(
        binding,
        "b",
        "another connection's binding",
        `Bearer ${t2.json.access_token}`,
      );
      eq(foreign.reason, "not_yours", "refused as another connection's");
      const byAgent = await tap(binding, "b", bearer(agent));
      eq(byAgent.error?.code, -32602, "an agent's token has no view_decide");
      const done = await tap(binding, "b");
      expect(
        done.result?.isError !== true &&
          done.result?.structuredContent.decided === "b",
        `view_decide: ${done.result?.content[0]?.text}`,
      );
      const sha = String(done.result.structuredContent.commit);
      const log = [await lastUpdate(repo)];
      eq(
        [log[0]?.agent, log[0]?.new],
        [owner.name, sha],
        "the tap is the owner's commit",
      );
      const commit = await ok<{ commit: { message: string } }>(
        "GET",
        `/api/v3/repos/${repo}/commits/${sha}`,
        { auth: bearer(agent) },
      );
      eq(
        commit.commit.message,
        `Decided: b\n\nVia: view\nVia-Client: ${SHOWN} (${new URL(cbase).host})`,
        "labeled as made in the view",
      );
      const replay = await refused(binding, "a", "the same binding again");
      eq(
        replay.reason,
        "stale",
        "a replay is stale: the file isn't what was shown",
      );
      // The tap's answer binds the file as it now is: the view can change the answer with it.
      const rebound = String(done.result.structuredContent.binding);
      expect(
        rebound !== "" && rebound !== binding,
        "a new binding after the tap",
      );
      const changed = await tap(rebound, "a");
      expect(
        changed.result?.isError !== true &&
          changed.result?.structuredContent.decided === "a",
        `changing the answer with the new binding: ${changed.result?.content[0]?.text}`,
      );
      const again = await refused(rebound, "b", "the new binding, used");
      eq(again.reason, "stale", "used once, it's stale too");

      // Changed after it was shown: the owner never decides on text they didn't see.
      await ask("decisions/moved.md");
      const moved = await show("decisions/moved.md");
      const blob = await blobAt(repo, `decisions/moved.md`);
      const edit = await toolCall(bearer(agent), "commit_files", {
        repo,
        branch: "main",
        message: "reword",
        edits: [
          {
            path: "decisions/moved.md",
            base: blob.oid,
            content: blob.content.replace("Which?", "Which, really?"),
          },
        ],
      });
      expect(
        edit.result?.isError !== true,
        `reword: ${edit.result?.content[0]?.text}`,
      );
      const stale = await refused(
        moved,
        "a",
        "a decision changed since it was shown",
      );
      eq(stale.reason, "stale", "refused as stale");
      // A session id githost doesn't know is 404 with a JSON-RPC error, as MCP's Streamable HTTP
      // transport says, so a client whose session expired initializes again and gets its views back
      // (docs/api/mcp.md; a missing id is what means no views).
      eq(
        [forged.status, typeof forged.json.error?.message, forged.json.result],
        [404, "string", undefined],
        "an unknown session id: 404 and a JSON-RPC error",
      );
    },
  );

  await check(
    "oauth: show_for_you lists what asks the owner, each decision answerable in place; show_project reads a project, and only view_mark_seen marks it seen",
    async () => {
      expect(live !== undefined, "a live pair");
      const as = `Bearer ${live.access_token}`;
      const repo = `acceptance/surface-${owner.name}`;
      const init = await call<unknown>("POST", "/mcp", {
        auth: as,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        raw: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } },
            clientInfo: { name: "some-chat", version: "1" },
          },
        }),
      });
      const session = {
        "mcp-session-id": init.headers.get("mcp-session-id") ?? "",
      };
      const rpc = (method: string, params: Record<string, unknown>) =>
        call<{
          result?: {
            tools?: ListedTool[];
            contents?: { uri: string; mimeType: string; text: string }[];
          };
        }>("POST", "/mcp", {
          auth: as,
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...session,
          },
          raw: JSON.stringify({ jsonrpc: "2.0", id: 9, method, params }),
        });
      const listed = (await rpc("tools/list", {})).json.result?.tools ?? [];
      for (const [name, uri] of [
        ["show_for_you", "ui://githost/for-you"],
        ["show_project", "ui://githost/project"],
        ["view_mark_seen", "ui://githost/project"],
      ] as const) {
        const t = listed.find((x) => x.name === name);
        expect(
          t !== undefined &&
            JSON.stringify(t).includes(`"resourceUri":"${uri}"`),
          `${name} is listed with its view: ${JSON.stringify(t ?? null).slice(0, 200)}`,
        );
      }
      for (const uri of ["ui://githost/for-you", "ui://githost/project"]) {
        const doc = (await rpc("resources/read", { uri })).json.result
          ?.contents?.[0];
        expect(
          doc !== undefined &&
            doc.mimeType === "text/html;profile=mcp-app" &&
            doc.text.includes("<html") &&
            !/<script[^>]+src=/i.test(doc.text),
          `${uri}: one self-contained page`,
        );
      }

      // For you: a decision just asked of the owner is first, and its row decides.
      const asked = await toolCall(bearer(agent), "ask_decision", {
        repo,
        path: "decisions/for-you.md",
        title: "For you",
        question: "Which?",
        options: ["a", "b"],
        for: [owner.name],
      });
      expect(asked.result?.isError !== true, "ask decisions/for-you.md");
      await until(
        () => decisionAt(repo, "decisions/for-you.md"),
        (r) => r.status === 200,
        "the record holds decisions/for-you.md",
      );
      type Row = {
        kind: string;
        title: string;
        repo: string;
        page: string;
        path?: string;
        binding?: string;
      };
      const fy = await toolCall(as, "show_for_you", {}, session);
      const sc = (fy.result?.structuredContent ?? {}) as {
        items?: Row[];
        page?: number;
        more?: boolean;
        total?: number;
      };
      const items = sc.items ?? [];
      expect(
        fy.result?.isError !== true &&
          items.length <= 3 &&
          sc.page === 1 &&
          (sc.total ?? 0) >= items.length,
        `show_for_you: ${JSON.stringify(sc).slice(0, 300)}`,
      );
      const row = items.find((i) => i.path === "decisions/for-you.md");
      expect(
        row !== undefined &&
          row.kind === "decision" &&
          `acceptance/${row.repo}` === repo && // the handle: acceptance repositories go by their name
          row.page.includes("decisions/for-you.md") &&
          typeof row.binding === "string",
        `the new decision is a row with a binding: ${JSON.stringify(items).slice(0, 400)}`,
      );
      const decided = await toolCall(
        as,
        "view_decide",
        { binding: row.binding, option: "a" },
        session,
      );
      expect(
        decided.result?.isError !== true &&
          decided.result?.structuredContent.decided === "a",
        `deciding from the For you row: ${decided.result?.content[0]?.text}`,
      );
      const byAgent = await toolCall(bearer(agent), "show_for_you", {});
      eq(byAgent.error?.code, -32602, "an agent's token has no show_for_you");

      // The row's options are the file's, read with its oid, not the feed's card, which may lag.
      const opts = "decisions/for-you-options.md";
      const optsAsked = await toolCall(bearer(agent), "ask_decision", {
        repo,
        path: opts,
        title: "Options moved",
        question: "Which?",
        options: ["a", "b"],
        for: [owner.name],
      });
      expect(optsAsked.result?.isError !== true, `ask ${opts}`);
      await until(
        () => decisionAt(repo, opts),
        (r) => r.status === 200,
        `the record holds ${opts}`,
      );
      const before = await blobAt(repo, `${opts}`);
      const reworded = await toolCall(bearer(agent), "commit_files", {
        repo,
        branch: "main",
        message: "new options",
        edits: [
          {
            path: opts,
            base: before.oid,
            // Whatever form ask_decision wrote the list in: inline, or one item a line.
            content: before.content.replace(
              /^options:.*(?:\n[ \t]*- .*)*/m,
              "options: [x, y]",
            ),
          },
        ],
      });
      expect(
        reworded.result?.isError !== true && /^options:/m.test(before.content),
        `new options: ${reworded.result?.content[0]?.text}`,
      );
      // Its record page has the new file: the For you row reads that, whether or not the feed has.
      await until(
        () => decisionAt(repo, opts),
        (r) => JSON.stringify(r.json.options) === '["x","y"]',
        `the record has ${opts}'s new options`,
      );
      const moved = (
        ((await toolCall(as, "show_for_you", {}, session)).result
          ?.structuredContent.items ?? []) as (Row & {
          options?: string[];
        })[]
      ).find((i) => i.path === opts);
      eq(moved?.options, ["x", "y"], "the row shows the file's options");
      const old = await toolCall(
        as,
        "view_decide",
        { binding: moved?.binding ?? "", option: "a" },
        session,
      );
      eq(
        old.result?.isError,
        true,
        "an option the file no longer lists is refused",
      );
      const dots = await toolCall(
        as,
        "show_project",
        { repo, project: "projects/../../x" },
        session,
      );
      eq(dots.result?.isError, true, "a project path with .. is refused");

      // A project with a plan and a board, set up by the agent.
      const cfg = await blobAt(repo, `.githost/config`);
      const seeded = await toolCall(bearer(agent), "commit_files", {
        repo,
        branch: "main",
        message: "a project",
        edits: [
          {
            path: ".githost/config",
            base: cfg.oid,
            content:
              "status: STATUS.md\nplan: PLAN.md\ndecisions: decisions/\nprojects: [projects/]\nissues: issues/\n",
          },
          {
            path: "projects/alpha/STATUS.md",
            base: null,
            content: "# Alpha\n\nAlpha is measuring.\n",
          },
          {
            path: "projects/alpha/PLAN.md",
            base: null,
            content: "# Plan\n\n## Measure\n\nFirst.\n\n## Ship\n\nThen.\n",
          },
          {
            path: "projects/alpha/issues/a-1.md",
            base: null,
            content: `---\nstate: doing\nassignees: [${owner.name}]\n---\n# Gauge the load\n`,
          },
        ],
      });
      expect(
        seeded.result?.isError !== true,
        `seed the project: ${seeded.result?.content[0]?.text}`,
      );
      await until(
        () => boardAt(repo, "projects/alpha"),
        (r) => r.status === 200 && r.json.columns !== undefined,
        "the project's board",
      );
      type Shown = {
        project: string;
        page: string;
        board_page: string;
        status: { opening: string };
        plan: { outline: string[] };
        board: {
          columns: { value: string | null; count: number }[];
          doing: { title: string; assignees: string[] }[];
        } | null;
        changed: { subject: string }[];
        seen_at: string | null;
        binding: string;
      };
      const project = async () => {
        const out = await toolCall(
          as,
          "show_project",
          { repo, project: "projects/alpha" },
          session,
        );
        expect(
          out.result?.isError !== true,
          `show_project: ${out.result?.content[0]?.text}`,
        );
        return out.result!.structuredContent as Shown;
      };
      const p1 = await project();
      expect(
        p1.status.opening.includes("Alpha is measuring.") &&
          p1.page.endsWith(`/${repo}/projects/projects/alpha`) &&
          p1.board_page === `${p1.page}/board`,
        `the project's opening and links: ${JSON.stringify(p1).slice(0, 400)}`,
      );
      eq(p1.plan.outline, ["Measure", "Ship"], "the plan's outline");
      eq(
        p1.board?.doing.map((d) => [d.title, d.assignees]),
        [["Gauge the load", [owner.name]]],
        "Doing, with who has it",
      );
      expect(
        p1.changed.some((c) => c.subject === "a project") &&
          p1.seen_at === null &&
          p1.binding !== "",
        `never seen: everything is new: ${JSON.stringify(p1.changed)}`,
      );
      const p2 = await project();
      eq(p2.seen_at, null, "showing it marked nothing");
      const forged = await toolCall(
        as,
        "view_mark_seen",
        { binding: `${p2.binding.slice(0, -4)}AAAA` },
        session,
      );
      eq(forged.result?.isError, true, "a forged binding marks nothing");
      const marked = await toolCall(
        as,
        "view_mark_seen",
        { binding: p2.binding },
        session,
      );
      expect(
        marked.result?.isError !== true &&
          marked.result?.structuredContent.seen === true,
        `view_mark_seen: ${marked.result?.content[0]?.text}`,
      );
      const p3 = await project();
      expect(
        typeof p3.seen_at === "string" && p3.changed.length === 0,
        `seen: nothing new since: ${JSON.stringify([p3.seen_at, p3.changed])}`,
      );
    },
  );

  await check(
    "oauth: every tool meets the Connectors Directory's criteria, and the server says what it is",
    async () => {
      expect(live !== undefined, "a live pair");
      const failures: string[] = [];
      for (const auth of [`Bearer ${live.access_token}`, bearer(agent)]) {
        const list = await call<ToolList>("POST", "/mcp", {
          auth,
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          raw: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        for (const t of list.json.result?.tools ?? [])
          failures.push(...directoryFailures(t));
      }
      eq(failures, [], "the criteria");
      const init = await call<{
        result?: {
          serverInfo: {
            title?: string;
            description?: string;
            websiteUrl?: string;
            icons?: { src: string; mimeType: string }[];
          };
        };
      }>("POST", "/mcp", {
        auth: `Bearer ${live.access_token}`,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        raw: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "tests", version: "1" },
          },
        }),
      });
      const info = init.json.result?.serverInfo;
      expect(
        info !== undefined &&
          (info.title ?? "") !== "" &&
          (info.description ?? "") !== "" &&
          (info.websiteUrl ?? "").startsWith("http") &&
          (info.icons ?? []).length > 0,
        `serverInfo: ${JSON.stringify(info)}`,
      );
      for (const icon of info.icons ?? []) {
        const r = await raw(icon.src);
        await r.body?.cancel();
        eq(
          [r.status, (r.headers.get("content-type") ?? "").split(";")[0]],
          [200, icon.mimeType],
          `the icon ${icon.src}`,
        );
      }
    },
  );

  await check(
    "oauth: refresh tokens rotate; one retry within the grace, then reuse revokes the grant",
    async () => {
      expect(live !== undefined, "a live pair");
      const first = await refreshWith(live.refresh_token);
      eq(first.status, 200, `refresh: ${first.text.slice(0, 200)}`);
      // The client didn't get that answer: it retries the same token, within the grace.
      const retry = await refreshWith(live.refresh_token);
      eq(retry.status, 200, "one retry within the grace");
      eq(
        (await tools(first.json.access_token)).status,
        401,
        "the retry ends the pair the first use made",
      );
      eq(
        (await tools(retry.json.access_token)).status,
        200,
        "the retry's pair works",
      );
      const again = await refreshWith(live.refresh_token);
      eq(
        [again.status, again.json.error],
        [400, "invalid_grant"],
        "a third use",
      );
      eq(
        (await tools(retry.json.access_token)).status,
        401,
        "reuse revoked the grant",
      );
    },
  );

  await check(
    "oauth: Settings → Connections lists a connection, and ending it stops its tokens at once",
    async () => {
      const c = await connect();
      const t1 = (await exchange(c.code, c.verifier)).json;
      // The connections are Settings' page, not a REST route: web reads auth's /service/connections on
      // the signed-in person's claim (apps/web/src/pages/settings/connections.astro), and nothing at
      // /api/user/connections answers (apps/api/src/routes.ts has none). So the page is the list.
      const listed = await raw("/settings/connections", {
        headers: { cookie },
      });
      eq(listed.status, 200, "the Connections page");
      const html = await listed.text();
      expect(html.includes(SHOWN), `the page lists ${SHOWN}`);
      const ids = [
        ...html.matchAll(/confirm=revoke&(?:amp;)?id=([^"&']+)/g),
      ].map((m) => decodeURIComponent(m[1] ?? ""));
      expect(ids.length > 0, "the page has an End link for the connection");
      const mine = { id: ids[0] ?? "" };
      const ended = await raw("/settings/connections", {
        method: "POST",
        headers: {
          cookie,
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ action: "revoke", id: mine.id }),
      });
      eq(ended.status, 303, "end it");
      await ended.body?.cancel();
      eq(
        (await tools(t1.access_token)).status,
        401,
        "its access token stops at once",
      );
      eq(
        (await refreshWith(t1.refresh_token)).json.error,
        "invalid_grant",
        "and its refresh token",
      );
      const page = await raw("/settings/connections", { headers: { cookie } });
      eq(page.status, 200, "the Connections page");
      await page.body?.cancel();
    },
  );

  // The decision view in a real MCP Apps host: ext-apps' own AppBridge (the host side of the
  // protocol pr-type's view speaks), on a loopback page in Chromium and WebKit. The page's server
  // relays /mcp to githost with the connection's token, as a chat's backend does; the host draws
  // show_decision's result and passes the view's tools/call through. A tap decides as the owner.
  await check(
    "oauth: in Chromium and WebKit, the decision view in an MCP Apps host decides as the owner",
    async () => {
      const engines = [
        ["Chromium", process.env.PROGRAM_BROWSER],
        ["WebKit", process.env.PROGRAM_WEBKIT],
      ] as const;
      if (engines.every(([, e]) => e === undefined || e === "")) {
        console.log("SKIP the decision view in a host: no browser endpoint");
        return;
      }
      const c = await connect();
      const t = await exchange(c.code, c.verifier);
      eq(t.status, 200, "a connection for the host");
      const as = `Bearer ${t.json.access_token}`;
      const mcpHeaders = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      const init = await raw("/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: as },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } },
            clientInfo: { name: "githost-test-host", version: "1" },
          },
        }),
      });
      await init.body?.cancel();
      const sid = init.headers.get("mcp-session-id") ?? "";
      expect(sid !== "", "the host's session id");

      // The host page's script, bundled from apps/mcp (where ext-apps and esbuild live). It
      // runs in the browser; a string here, since the tests' TypeScript has no DOM.
      const mcpApp = new URL("../../apps/mcp/package.json", import.meta.url);
      const esbuild = createRequire(mcpApp)("esbuild") as {
        build(o: Record<string, unknown>): Promise<{
          outputFiles: { text: string }[];
        }>;
      };
      const built = await esbuild.build({
        stdin: {
          contents: HOST_SCRIPT,
          loader: "ts",
          resolveDir: new URL(".", mcpApp).pathname,
        },
        bundle: true,
        format: "esm",
        platform: "browser",
        write: false,
        logLevel: "silent",
      });
      const hostJs = built.outputFiles[0]?.text ?? "";
      const host = createServer((req, res) => {
        if (req.url === "/host.js") {
          res.writeHead(200, { "content-type": "text/javascript" }).end(hostJs);
          return;
        }
        if (req.url === "/mcp" && req.method === "POST") {
          const chunks: Buffer[] = [];
          req.on("data", (b: Buffer) => chunks.push(b));
          req.on("end", () => {
            void fetch(`${BASE}/mcp`, {
              method: "POST",
              headers: {
                ...mcpHeaders,
                authorization: as,
                "mcp-session-id": sid,
              },
              body: Buffer.concat(chunks).toString(),
            })
              .then(async (r) => {
                res
                  .writeHead(r.status, { "content-type": "application/json" })
                  .end(await r.text());
              })
              .catch(() => res.writeHead(502).end());
          });
          return;
        }
        res
          .writeHead(200, { "content-type": "text/html" })
          .end(
            '<!doctype html><meta charset="utf-8"><title>Host</title><body style="margin:0"><script type="module" src="/host.js"></script></body>',
          );
      });
      await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
      const hostUrl = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
      const repo = `acceptance/surface-${owner.name}`;
      const R = `/api/repos/${repo}`;
      const pw = createRequire(import.meta.url)(
        "playwright-core",
      ) as typeof Playwright;
      // A real tap, the way the owner on a phone presses: once, where the view has drawn the button,
      // after the view says its drawing is on screen (<html data-ready>, bridge.ts). From then
      // nothing in the view moves or redraws until it takes the tap, so one tap must land.
      const press = async (
        name: string,
        page: Playwright.Page,
        button: Playwright.Locator,
      ) => {
        // A view takes a tap at once, in the page: the button it pressed is disabled, or the view
        // is drawn again without it. Or the host has seen the view's tool call already, when the
        // view answered within a look.
        const calls = () => page.evaluate<number>("globalThis.calls.length");
        const before = await calls();
        // isDisabled waits for its element: when the view redraws without the button between the
        // count and it, a short wait that runs out is "not yet", and the next look sees it gone.
        const taken = async () =>
          (await calls()) > before ||
          (await button.count()) === 0 ||
          (await button
            .first()
            .isDisabled({ timeout: 500 })
            .catch(() => false));
        await button.waitFor({ timeout: 15_000 });
        const view = page.frameLocator("iframe");
        await view
          .locator("html[data-ready]")
          .waitFor({ state: "attached", timeout: 15_000 });
        const bb = await button.boundingBox();
        expect(bb !== null, `${name}: the view draws the button`);
        const [x, y] = [bb.x + bb.width / 2, bb.y + bb.height / 2];
        // Chromium routes input into a view's frame by what it last composited, which can trail the
        // view's own frames under load: a first tap at a ready view's button was dropped once in a
        // gate. The pointer over the button until the view sees it there (:hover) says input at
        // that point reaches the button; then the one tap. (WebKit's remote mouse lands offset
        // (mcp.md, step 4a), and its taps land where sent.)
        const hovered = () =>
          button
            .first()
            .evaluate<boolean, undefined>("(e) => e.matches(':hover')");
        let over = name !== "Chromium";
        for (let i = 0; i < 100 && !over; i++) {
          await page.mouse.move(x, y);
          over = await hovered();
          if (!over) await new Promise((r) => setTimeout(r, 100));
        }
        await page.touchscreen.tap(x, y);
        let took = false;
        for (let i = 0; i < 50 && !took; i++) {
          took = await taken();
          if (!took) await new Promise((r) => setTimeout(r, 100));
        }
        if (!took) {
          // What tells a dropped tap's causes apart: did the view move, redraw or never see input.
          const frameBox = await page.locator("iframe").boundingBox();
          const at =
            frameBox === null
              ? "no frame"
              : await view
                  .locator("html")
                  .evaluate<string, undefined>(
                    `() => { const e = document.elementFromPoint(${x} - ${frameBox.x}, ${y} - ${frameBox.y}); return e === null ? "nothing" : e.tagName + " " + (e.textContent ?? "").trim().slice(0, 40); }`,
                  );
          console.log(
            `INFO ${name}: the tap not taken; ${JSON.stringify({
              tapped: { x, y },
              box: bb,
              boxNow: await button.first().boundingBox(),
              frame: frameBox,
              ready: await view.locator("html[data-ready]").count(),
              hovered: over,
              atPoint: at,
              calls: await page.evaluate<string[]>("globalThis.calls"),
            })}`,
          );
        }
        expect(took, `${name}: one tap on a ready view, and the view took it`);
      };
      // One frame of what the host shows, to look at: written only when VIEW_FRAMES names a folder.
      const frame = async (
        name: string,
        page: Playwright.Page,
        context: Playwright.BrowserContext,
        file: string,
      ) => {
        const dir = process.env.VIEW_FRAMES;
        if (dir === undefined || dir === "" || name !== "Chromium") return;
        const cdp = await context.newCDPSession(page);
        const got = new Promise<string>((r) =>
          cdp.on("Page.screencastFrame", (f: { data: string }) => r(f.data)),
        );
        await cdp.send("Page.startScreencast", { format: "png" });
        writeFileSync(`${dir}/${file}.png`, Buffer.from(await got, "base64"));
        await cdp.send("Page.stopScreencast");
      };
      try {
        for (const [name, endpoint] of engines) {
          if (endpoint === undefined || endpoint === "") {
            console.log(
              `SKIP the decision view in ${name}: no browser endpoint`,
            );
            continue;
          }
          const item = `decisions/host-${name.toLowerCase()}.md`;
          const asked = await toolCall(bearer(agent), "ask_decision", {
            repo,
            path: item,
            title: `Ship from ${name}?`,
            question: "Ship it now, or hold it?",
            options: ["ship", "hold"],
            for: [owner.name],
          });
          expect(asked.result?.isError !== true, `ask ${item}`);
          await until(
            () => decisionAt(repo, item),
            (r) => r.status === 200,
            `the record holds ${item}`,
          );
          const browser =
            name === "Chromium"
              ? await pw.chromium.connectOverCDP(endpoint)
              : await pw.webkit.connect(endpoint);
          try {
            const context = await browser.newContext({ hasTouch: true });
            const page = await context.newPage();
            // The tab in front, as the owner's chat is: a remote Chromium renders a page it opened
            // behind another for a few frames and then stops, and the view's frame not at all, so a
            // tap went by what was last on screen and the view's ready signal would never come.
            await page.bringToFront();
            await page.goto(
              `${hostUrl}/?${new URLSearchParams({ repo, item }).toString()}`,
            );
            // Expressions the page evaluates: this suite's types have no DOM, and the host page's state
            // lives on its window (HOST_SCRIPT).
            await page.waitForFunction(
              'globalThis.hostState === "ready"',
              undefined,
              { timeout: 15_000 },
            );
            const hold = page
              .frameLocator("iframe")
              .locator("button", { hasText: "hold" })
              .first();
            await press(name, page, hold);
            // What the view did, said if the tap didn't decide.
            const seen = async () =>
              JSON.stringify({
                calls: await page.evaluate<string[]>("globalThis.calls"),
                view: (
                  await page.frameLocator("iframe").locator("body").innerText()
                ).slice(0, 400),
              });
            const decided = await until(
              () => decisionAt(repo, item),
              (r) => r.json.decided === "hold",
              `${name}: the tap decided ${item}`,
            ).catch(async (e: unknown) => {
              throw new Error(`${String(e)}; the host saw ${await seen()}`);
            });
            expect(decided.json.decided === "hold", `${name}: decided hold`);
            const log = [await lastUpdate(repo)];
            const sha = log[0]?.new ?? "";
            eq(
              log[0]?.agent,
              owner.name,
              `${name}: the tap is the owner's commit`,
            );
            const commit = await ok<{ commit: { message: string } }>(
              "GET",
              `/api/v3/repos/${repo}/commits/${sha}`,
              { auth: bearer(agent) },
            );
            eq(
              commit.commit.message,
              `Decided: hold\n\nVia: view\nVia-Client: ${SHOWN} (${new URL(cbase).host})`,
              `${name}: labeled as made in the view`,
            );
            await frame(name, page, context, "decision");

            // The project view: something new since it was marked seen, and Mark seen moves the marker.
            const status = await blobAt(repo, `projects/alpha/STATUS.md`);
            const moved = await toolCall(bearer(agent), "commit_files", {
              repo,
              branch: "main",
              message: `alpha, from ${name}`,
              edits: [
                {
                  path: "projects/alpha/STATUS.md",
                  base: status.oid,
                  content: `${status.content}\nMeasured in ${name}.\n`,
                },
              ],
            });
            expect(moved.result?.isError !== true, `${name}: alpha moves`);
            await until(
              () =>
                call<{ activity?: { subject?: string }[] }>(
                  "GET",
                  `${R}/record?project=projects%2Falpha`,
                  { auth: bearer(agent) },
                ),
              (r) =>
                r.json.activity?.some(
                  (c) => c.subject === `alpha, from ${name}`,
                ) === true,
              `${name}: the record has alpha's change`,
            );
            const open = async (
              tool: string,
              args: Record<string, unknown>,
              uri: string,
            ) => {
              await page.goto(
                `${hostUrl}/?${new URLSearchParams({ tool, args: JSON.stringify(args), uri, height: "420" }).toString()}`,
              );
              await page.waitForFunction(
                'globalThis.hostState === "ready"',
                undefined,
                { timeout: 15_000 },
              );
            };
            await open(
              "show_project",
              { repo, project: "projects/alpha" },
              "ui://githost/project",
            );
            const view = page.frameLocator("iframe");
            await view
              .getByText(`alpha, from ${name}`)
              .waitFor({ timeout: 15_000 });
            await frame(name, page, context, "project");
            await press(
              name,
              page,
              view.getByRole("button", { name: "Mark seen" }),
            );
            await view.getByText("Marked seen.").waitFor({ timeout: 15_000 });
            const again = await toolCall(
              as,
              "show_project",
              { repo, project: "projects/alpha" },
              { "mcp-session-id": sid },
            );
            eq(
              (again.result?.structuredContent.changed as unknown[] | undefined)
                ?.length,
              0,
              `${name}: Mark seen moved the marker past what it showed`,
            );

            // For you: a decision asked of the owner, answered from its row.
            const fyItem = `decisions/for-you-${name.toLowerCase()}.md`;
            const fyAsked = await toolCall(bearer(agent), "ask_decision", {
              repo,
              path: fyItem,
              title: `Measure in ${name}?`,
              question: "Measure it now?",
              options: ["now", "later"],
              for: [owner.name],
            });
            expect(fyAsked.result?.isError !== true, `ask ${fyItem}`);
            await until(
              () => decisionAt(repo, fyItem),
              (r) => r.status === 200,
              `the record holds ${fyItem}`,
            );
            await open("show_for_you", {}, "ui://githost/for-you");
            const row = view.locator("li", { hasText: `Measure in ${name}?` });
            await row.waitFor({ timeout: 15_000 });
            await frame(name, page, context, "for-you");
            await press(name, page, row.getByRole("button", { name: "later" }));
            await until(
              () => decisionAt(repo, fyItem),
              (r) => r.json.decided === "later",
              `${name}: the For you row decided ${fyItem}`,
            );
          } finally {
            await browser.close();
          }
        }
      } finally {
        host.close();
      }
    },
  );

  // A browser checks a form's redirect against the page's CSP form-action: Connect must reach the
  // client's origin in Chromium and in WebKit (VizMode's consent page didn't, with 'self' alone).
  await check(
    "oauth: in Chromium and WebKit, Connect on the consent page reaches the client",
    async () => {
      const pw = createRequire(import.meta.url)(
        "playwright-core",
      ) as typeof Playwright;
      const engines = [
        [
          "Chromium",
          process.env.PROGRAM_BROWSER,
          (e: string) => pw.chromium.connectOverCDP(e),
        ],
        [
          "WebKit",
          process.env.PROGRAM_WEBKIT,
          (e: string) => pw.webkit.connect(e),
        ],
      ] as const;
      for (const [name, endpoint, open] of engines) {
        if (endpoint === undefined || endpoint === "") {
          console.log(`SKIP oauth consent in ${name}: no browser endpoint`);
          continue;
        }
        const browser = await open(endpoint);
        try {
          const context = await browser.newContext({ hasTouch: true });
          await context.addCookies([
            { name: "githost_session", value: session, url: BASE },
          ]);
          // The client's origin is a name only this run resolves (*.receiver.test: auth and repo's
          // fetches map it to a local receiver). A remote browser can't take a resolver rule, so
          // its navigation there is answered here: what's checked is where Connect goes.
          await context.route(
            (u) => u.hostname.endsWith(".receiver.test"),
            (r) =>
              r.fulfill({
                status: 200,
                contentType: "text/html",
                body: "client",
              }),
          );
          const page = await context.newPage();
          const p = pkce();
          await page.goto(
            `${BASE}${authorizeUrl({
              response_type: "code",
              client_id: clientId,
              redirect_uri: redirect,
              code_challenge: p.challenge,
              code_challenge_method: "S256",
              state: "browser",
              resource,
            })}`,
          );
          const btn = page.getByRole("button", { name: "Connect" });
          await btn.scrollIntoViewIfNeeded();
          const bb = await btn.boundingBox();
          expect(bb !== null, `${name}: Connect is laid out`);
          const [x, y] = [bb.x + bb.width / 2, bb.y + bb.height / 2];
          // Nothing covers the button, by the page's own hit test, where the pointer goes.
          // An expression the page evaluates: this suite's types have no DOM, and the page has it.
          const top = await page.evaluate<string>(
            `document.elementFromPoint(${x}, ${y})?.textContent ?? ""`,
          );
          eq(
            top.trim(),
            "Connect",
            `${name}: the button is on top where it's clicked`,
          );
          // A real pointer press at the button's center, as a person's, in each engine. Not
          // Playwright's click(): in the remote Chromium no animation frame ever runs, so its
          // "stable" wait never ends; and the remote WebKit maps mouse events to the wrong place
          // (a click sent at (360, 220) arrives at about (-818, 1335) whatever the viewport), while
          // its touch events land where sent. So Chromium gets raw DevTools mouse events and WebKit
          // a tap, which is how the owner on a phone presses Connect (mcp.md, step 4a).
          const reached = page.waitForRequest(
            (r) => r.url().startsWith(redirect),
            { timeout: 15_000 },
          );
          if (name === "Chromium") {
            const cdp = await context.newCDPSession(page);
            for (const type of [
              "mouseMoved",
              "mousePressed",
              "mouseReleased",
            ] as const)
              await cdp.send("Input.dispatchMouseEvent", {
                type,
                x,
                y,
                button: "left",
                clickCount: 1,
              });
          } else await page.touchscreen.tap(x, y);
          // The request itself, not the page that follows it: the client's name resolves only here.
          const back = new URL((await reached).url());
          expect(
            (back.searchParams.get("code") ?? "").startsWith("ghc_") &&
              back.searchParams.get("state") === "browser",
            `${name}: back at ${back.toString()}`,
          );
          const code = back.searchParams.get("code") ?? "";
          eq(
            (await exchange(code, p.verifier)).status,
            200,
            `${name}: its code exchanges`,
          );
        } finally {
          await browser.close();
        }
      }
    },
  );

  server.close();
}

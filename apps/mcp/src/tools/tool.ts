// What a tool is (program design/mcp.md, "Tools"): its name and schema as MCP lists them, the
// purpose its Domain calls carry (S(mcp, purpose) on the caller's seal), its bound (how many
// subrequests one call of it makes, at most MAX_TOOL_BOUND), and its handler. A handler makes its
// client calls through `ctx.call` and its directory reads through `ctx.directory`, each one
// subrequest (a batch is one), so the bound is the number of those it can reach;
// test/tools.test.ts counts them with fakes.
//
// Tools return data, not HTML: the Domain's values as JSON text for the model and the same as
// structured content, as the gateway's did.
import type { AccountAccess } from "@githost/auth/client";
import type { Reads } from "@githost/directory/read";
import type { IssuerName, Principal } from "@githost/lib/claims";
import type { DomainAccess as InboxAccess } from "@githost/repo/inbox";
import type { CollabAccess } from "@githost/repo/issues-client";
import type { Access as ReadsAccess } from "@githost/repo/reads";

/** The bindings the registered tools' clients use: auth's Account namespace, repo's Repo and Inbox namespaces and its service. */
interface ToolBindings {
  readonly AccountDomain: AccountAccess["AccountDomain"];
  readonly RepoDomain: CollabAccess["RepoDomain"];
  readonly InboxDomain: InboxAccess["InboxDomain"];
  readonly RepoService: ReadsAccess["RepoService"];
}

/** What a handler is given: who asks, where links point, and the one way to call a Domain. */
interface ToolContext {
  readonly bindings: ToolBindings;
  /** The verified caller, from the seal. */
  readonly principal: Principal;
  /** The public origin people's pages are on. */
  readonly links: string;
  /**
   * This call's reads of the `directory` database: names to ids and back. Each query or batch is
   * one subrequest and counts toward the tool's bound, as a client call does.
   */
  readonly directory: Reads;
  /**
   * One client call to `callee`, made with `token`, mcp's service claim for the tool's purpose on
   * the caller's seal. `fn` makes exactly one client call. A Domain's 401 `grant-stale` re-verifies
   * the credential and retries `fn` once (transport-ops.ts).
   */
  call<T>(callee: IssuerName, fn: (token: string) => Promise<T>): Promise<T>;
}

type ToolArgs = Readonly<Record<string, unknown>>;

/** A tool result: text for the model, the same data as structured content. */
interface ToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent: Readonly<Record<string, unknown>>;
  readonly isError?: true;
}

interface Tool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: Readonly<Record<string, boolean | string>>;
  /** The purpose of every service claim its calls carry: what the callee's route accepts. */
  readonly purpose: string;
  /** Subrequests one call makes at most (client calls and directory reads): 1 to MAX_TOOL_BOUND. */
  readonly bound: number;
  /** Charged as a write (auth's secondary limit). */
  readonly write: boolean;
  /**
   * A view's tool: `show` draws a view (`_meta.ui.resourceUri`), `app` is called only by a view.
   * Listed only to clients that draw views.
   */
  readonly view?: "show" | "app" | undefined;
  /** A view tool's page (a ui:// resource). */
  readonly resource?: string | undefined;
  handler(args: ToolArgs, ctx: ToolContext): Promise<ToolResult>;
}

/** The most a result's text may be: under claude.ai's ~150,000 characters and Claude Code's 25,000-token default, with room. */
const MAX_TEXT = 90_000;

/** A tool result: the data as JSON text for the model, and the same as structured content. */
function toolResult(
  isError: boolean,
  data: Readonly<Record<string, unknown>>,
  lead?: string,
): ToolResult {
  let text = JSON.stringify(data);
  if (text.length > MAX_TEXT) {
    const msg =
      "the result is over " +
      String(MAX_TEXT) +
      " characters: ask for less (a narrower path, a smaller limit, the next page)";
    return {
      content: [{ type: "text", text: msg }],
      structuredContent: { error: msg },
      isError: true,
    };
  }
  if (lead !== undefined && lead !== "") text = lead + "\n" + text;
  return {
    content: [{ type: "text", text }],
    structuredContent: data,
    ...(isError ? { isError: true as const } : {}),
  };
}

/** Arguments that can't be used: a tool error the model can act on, with no call made. */
function badArguments(message: string): ToolResult {
  return toolResult(true, { error: message }, message);
}

/** A Domain's refusal, as a tool error the model can act on. */
function failed(
  status: number,
  type: string | undefined,
  message: string,
  what: string,
): ToolResult {
  return toolResult(
    true,
    { status, error: message, ...(type === undefined ? {} : { type }) },
    what + ": " + String(status) + " " + message,
  );
}

/** A JSON Schema object of `properties`, `required` listed, nothing else allowed. */
function object(
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[],
): Readonly<Record<string, unknown>> {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

const READ = { readOnlyHint: true, openWorldHint: false } as const;

/** A non-empty string argument. */
function str(a: ToolArgs, k: string): string | undefined {
  const v = a[k];
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** An integer argument in [lo, hi]; the message when it's out of range; undefined when absent. */
function int(
  a: ToolArgs,
  k: string,
  lo: number,
  hi: number,
): number | undefined | string {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi)
    return k + " must be an integer from " + String(lo) + " to " + String(hi);
  return v;
}

export type { Tool, ToolArgs, ToolBindings, ToolContext, ToolResult };
export { MAX_TEXT, READ, badArguments, failed, int, object, str, toolResult };

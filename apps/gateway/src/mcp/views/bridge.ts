// A view's side of MCP Apps (ext-apps, protocol 2026-01-26): JSON-RPC 2.0 with the host over
// window.parent.postMessage. ext-apps' own App class speaks the same messages but brings the MCP
// client and zod with it, 560 KiB of a view that is otherwise 10; this speaks only what githost's
// views use, typed by ext-apps' own declarations (imported as types, so nothing of it ships):
//
//   → ui/initialize, answered with the host's context      ← ui/notifications/tool-result
//   → ui/notifications/initialized                         ← ui/notifications/host-context-changed
//   → tools/call (a view's own tool on the server)         ← ping, ui/resource-teardown: answered {}
//   → ui/open-link                                          ← anything else asked: method not found
//   → ui/notifications/size-changed, as the page grows
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";

const PROTOCOL = "2026-01-26";

/** A tool's answer, as the host relays it: the parts a view reads. */
export interface ToolResult {
  content?: { type: string; text?: string }[];
  structuredContent?: { [key: string]: unknown };
  isError?: boolean;
}

type Json = { [key: string]: unknown };
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null;

export interface Bridge {
  /** Each tool result the host sends (the call that opened the view, and any after), once: the
   * same result again isn't handed on. */
  onToolResult: (r: ToolResult) => void;
  callTool(name: string, args: Json): Promise<ToolResult>;
  openLink(url: string): Promise<void>;
}

/** A message's params as a tool result: what's there, checked. */
function toolResult(v: unknown): ToolResult {
  if (!isRecord(v)) return {};
  const r: ToolResult = {};
  if (Array.isArray(v.content))
    r.content = v.content.flatMap((c: unknown) =>
      isRecord(c) && typeof c.type === "string"
        ? [
            typeof c.text === "string"
              ? { type: c.type, text: c.text }
              : { type: c.type },
          ]
        : [],
    );
  if (isRecord(v.structuredContent)) r.structuredContent = v.structuredContent;
  if (v.isError === true) r.isError = true;
  return r;
}

/** Fit the page to the host's context (McpUiHostContext, or the part of it that changed): its color scheme, style variables and fonts. */
export function applyContext(ctx: unknown): void {
  if (!isRecord(ctx)) return;
  const root = document.documentElement;
  const theme: McpUiHostContext["theme"] =
    ctx.theme === "light" || ctx.theme === "dark" ? ctx.theme : undefined;
  if (theme !== undefined) {
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
  }
  const styles = isRecord(ctx.styles) ? ctx.styles : {};
  if (isRecord(styles.variables))
    for (const [k, v] of Object.entries(styles.variables))
      if (typeof v === "string" && k.startsWith("--"))
        root.style.setProperty(k, v);
  const fonts = isRecord(styles.css) ? styles.css.fonts : undefined;
  if (typeof fonts === "string" && fonts !== "") {
    const s =
      document.getElementById("host-fonts") ??
      document.head.appendChild(document.createElement("style"));
    s.id = "host-fonts";
    s.textContent = fonts;
  }
}

/** Connect to the host; resolves once it has answered ui/initialize. */
export function connect(name: string, version: string): Promise<Bridge> {
  const host = window.parent;
  let next = 1;
  const waiting = new Map<
    number,
    { ok: (v: unknown) => void; fail: (e: Error) => void }
  >();
  const send = (m: Json) => host.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const request = (method: string, params: Json): Promise<unknown> =>
    new Promise((ok, fail) => {
      const id = next++;
      waiting.set(id, { ok, fail });
      send({ id, method, params });
    });
  const notify = (method: string, params: Json) => send({ method, params });

  const bridge: Bridge = {
    onToolResult: () => undefined,
    callTool: async (toolName, args) => {
      const r = await request("tools/call", {
        name: toolName,
        arguments: args,
      });
      return toolResult(r);
    },
    openLink: async (url) => {
      await request("ui/open-link", { url });
    },
  };

  // A tool result draws the view, and the page says when that drawing is on screen: <html
  // data-ready>, once its fonts have loaded and two frames have been presented, so a tap from then
  // lands on what's drawn. The same result again draws nothing (a host may send it twice), so
  // nothing is redrawn under a finger; only a new result, or the person's own tap, redraws.
  const root = document.documentElement;
  let last = "";
  let draws = 0;
  const drawn = (params: Json): void => {
    const key = JSON.stringify(params);
    if (key === last) return;
    last = key;
    const n = ++draws;
    delete root.dataset.ready;
    bridge.onToolResult(toolResult(params));
    void document.fonts.ready.then(() =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (n === draws) root.dataset.ready = "";
        }),
      ),
    );
  };

  window.addEventListener("message", (e: MessageEvent<unknown>) => {
    if (e.source !== host || !isRecord(e.data) || e.data.jsonrpc !== "2.0")
      return;
    const m = e.data;
    const id =
      typeof m.id === "number" || typeof m.id === "string" ? m.id : undefined;
    if (typeof m.method === "string") {
      const params = isRecord(m.params) ? m.params : {};
      if (m.method === "ui/notifications/tool-result") drawn(params);
      else if (m.method === "ui/notifications/host-context-changed")
        applyContext(params);
      if (id === undefined) return;
      if (m.method === "ping" || m.method === "ui/resource-teardown")
        send({ id, result: {} });
      else
        send({
          id,
          error: {
            code: -32601,
            message: `${m.method} isn't something this view does`,
          },
        });
      return;
    }
    if (typeof id !== "number") return;
    const w = waiting.get(id);
    if (w === undefined) return;
    waiting.delete(id);
    if (isRecord(m.error))
      w.fail(
        new Error(
          typeof m.error.message === "string"
            ? m.error.message
            : "The host refused.",
        ),
      );
    else w.ok(m.result);
  });

  // Tell the host how tall the page is whenever that changes, as ext-apps' autoResize does.
  let sent = "";
  const size = () => {
    const width = Math.ceil(window.innerWidth);
    const height = Math.ceil(
      document.documentElement.getBoundingClientRect().height,
    );
    if (`${width}x${height}` === sent) return;
    sent = `${width}x${height}`;
    notify("ui/notifications/size-changed", { width, height });
  };

  return request("ui/initialize", {
    appInfo: { name, version },
    appCapabilities: {},
    protocolVersion: PROTOCOL,
  }).then((r) => {
    applyContext(isRecord(r) ? r.hostContext : undefined);
    notify("ui/notifications/initialized", {});
    // A redraw is seen at once (a mutation is a microtask; layout is read synchronously), and a
    // change of width or fonts on the next rendering step, which a host may throttle.
    new MutationObserver(size).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
    new ResizeObserver(size).observe(document.documentElement);
    size();
    return bridge;
  });
}

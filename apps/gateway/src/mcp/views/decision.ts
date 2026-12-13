// The show_decision view's script: connects to the host (bridge.ts, MCP Apps over postMessage),
// draws the decision from the tool result's structuredContent, decides through view_decide, and
// opens githost through the host. build.ts bundles it with decision.css into decision.html.
import { connect, type Bridge, type ToolResult } from "./bridge.ts";
import {
  render,
  viewDecision,
  type Decided,
  type ViewDecision,
} from "./decision-view.ts";

const root = document.getElementById("app");

const say = (text: string): void => {
  const p = document.createElement("p");
  p.className = "muted small";
  p.textContent = text;
  root?.replaceChildren(p);
};

/** view_decide's answer: `{decided, commit, page}`, or an error whose text is shown as is. */
async function decide(
  host: Bridge,
  d: ViewDecision,
  option: string,
): Promise<Decided> {
  const r = await host.callTool("view_decide", { binding: d.binding, option });
  const said = (r.content ?? [])
    .flatMap((c) => (c.type === "text" && c.text !== undefined ? [c.text] : []))
    .join("\n")
    .trim();
  const s = r.structuredContent;
  if (r.isError === true || s === undefined || typeof s.decided !== "string")
    // The server's sentence alone: a tool's errors lead with its name ("view_decide: …"), which is ours, not the reader's.
    return {
      ok: false,
      error:
        said !== ""
          ? said.replace(/^[a-z][a-z0-9_]*:\s*/, "")
          : "It wasn't decided.",
    };
  return {
    ok: true,
    decided: s.decided,
    commit: typeof s.commit === "string" ? s.commit : undefined,
  };
}

const show = (host: Bridge, result: ToolResult): void => {
  const d = viewDecision(result.structuredContent);
  if (root === null) return;
  if (d === undefined) {
    say(
      result.isError === true
        ? "githost couldn't read this decision."
        : "This isn't a decision githost can show.",
    );
    return;
  }
  render(root, d, {
    decide: (option) => decide(host, d, option),
    open: (url) => void host.openLink(url),
  });
};

say("Loading the decision…");
void connect("githost-decision", "1.0.0").then((host) => {
  host.onToolResult = (r) => show(host, r);
});

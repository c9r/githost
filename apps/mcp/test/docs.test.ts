// docs/api/mcp.md's table of tools names each tool an agent has, with the arguments it takes: an
// agent reading it calls what it says.
import { describe, expect, it } from "vitest";
import page from "../../../docs/api/mcp.md?raw";
import { AGENT_TOOLS, SUPERVISOR_TOOLS } from "../src/tools/tools.ts";

/** The table's tools, each with the arguments its row gives in parentheses, sorted. */
function documented(): Record<string, string[]> {
  const start = page.indexOf("| What it reads or writes");
  const table = page.slice(start, page.indexOf("\n\n", start));
  const rows: Record<string, string[]> = {};
  for (const [, name = "", args = ""] of table.matchAll(
    /^\| `([a-z_]+)`(?: \(([^|]*?)\))? +\|/gm,
  ))
    // What follows a semicolon is a remark, not an argument.
    // An argument named twice (watch's `issue`, alone or with `why`) is still one argument.
    rows[name] = [
      ...new Set(
        [...(args.split(";")[0] ?? "").matchAll(/`([a-z_]+)`/g)].map(
          ([, arg = ""]) => arg,
        ),
      ),
    ].sort();
  return rows;
}

describe("docs/api/mcp.md", () => {
  it("names every tool an agent has, and exactly the arguments it takes", () => {
    const real: Record<string, string[]> = {};
    for (const t of [...AGENT_TOOLS, ...SUPERVISOR_TOOLS]) {
      const properties = t.inputSchema["properties"];
      real[t.name] = Object.keys(
        typeof properties === "object" && properties !== null ? properties : {},
      ).sort();
    }
    expect(documented()).toEqual(real);
  });
});

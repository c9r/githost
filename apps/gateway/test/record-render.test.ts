// A status document's HTML is rendered by the engine at the push's pass and stored with the
// renderer's version (crates/engine/src/markdown.rs VERSION); the Repo DO computes a summary again
// when its version isn't the gateway's MARKDOWN_VERSION. The two must move together.
import { describe, expect, it } from "vitest";
import markdownRs from "../../../crates/engine/src/markdown.rs?raw";
import { MARKDOWN_VERSION } from "../src/repo/record";
import { projectSlug } from "../src/projects/routes";

describe("the Markdown renderer's version", () => {
  it("is the engine's", () => {
    const m = /pub const VERSION: u32 = (\d+);/.exec(markdownRs);
    expect(m?.[1]).toBe(String(MARKDOWN_VERSION));
  });
});

describe("projectSlug", () => {
  it("names a project's folder for its name", () => {
    expect(projectSlug("Web UI")).toBe("web-ui");
    expect(projectSlug("  Ünïcode — and more! ")).toBe("unicode-and-more");
    expect(projectSlug("…")).toBe("");
  });
});

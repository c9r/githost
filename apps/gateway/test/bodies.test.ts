import { describe, expect, it } from "vitest";
// Linking itself is the engine renderer's (crates/engine/src/markdown.rs, references_link_in_conversations).
import { candidates, suggestionSegments } from "../src/bodies";

describe("conversation bodies: reference candidates", () => {
  it("takes candidates from prose only (code spans and blocks don't use lookup slots)", () => {
    expect(
      candidates(
        "`#1 @a abcdef9` #2 @b\n```\n#3 @c 1234567\n```\nabcdef1",
        "acme/atlas",
      ),
    ).toEqual({
      numbers: [2],
      logins: ["b", "acme/b"],
      shas: ["abcdef1"],
    });
  });

  it("looks up `@owner/name` and the owner's agent of a bare name (scoped agents)", () => {
    expect(
      candidates("@rhea/helper and @reviewer", "acme/atlas").logins,
    ).toEqual([
      "rhea",
      "reviewer",
      "rhea/helper",
      "acme/rhea",
      "acme/reviewer",
    ]);
  });
});

describe("conversation bodies: cut where a suggestion stands", () => {
  it("n suggestion blocks give n + 1 segments, the blocks left out", () => {
    expect(
      suggestionSegments(
        "Try this:\n```suggestion\nlet x = 1;\n```\nand\n~~~suggestion\n~~~\nthanks",
      ),
    ).toEqual(["Try this:", "and", "thanks"]);
  });

  it("other fenced blocks stay whole in their segment, a suggestion fence inside included", () => {
    const body = "Before\n````md\n```suggestion\nx\n```\n````\nafter";
    expect(suggestionSegments(body)).toEqual([body]);
  });

  it("an unclosed suggestion runs to the end; CRLF is read as LF", () => {
    expect(suggestionSegments("a\r\n```suggestion\r\nb")).toEqual(["a", ""]);
    expect(suggestionSegments("")).toEqual([""]);
  });
});

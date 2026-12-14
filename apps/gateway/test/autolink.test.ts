import { describe, expect, it } from "vitest";
// Linking itself is the engine renderer's (crates/engine/src/markdown.rs, references_link_in_conversations).
import { candidates } from "../src/releases/autolink";

describe("release-notes autolink candidates", () => {
  it("takes candidates from prose only (code spans and blocks don't use lookup slots)", () => {
    expect(
      candidates(
        "`#1 @a abcdef9` #2 @b\n```\n#3 @c 1234567\n```\nabcdef1",
        "acme/atlas",
      ),
    ).toEqual({ numbers: [2], logins: ["b"], shas: ["abcdef1"] });
  });
});

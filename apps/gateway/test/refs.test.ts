// References between issues in text (src/issues/refs.ts).
import { describe, expect, it } from "vitest";
import {
  closingReferences,
  isLocal,
  MAX_REFS,
  references,
} from "../src/issues/refs";

describe("issue references", () => {
  it("finds #n and owner/repo#n once each, not in code, emails, URLs' fragments or headings", () => {
    const t =
      "see #3 and #3, acme/web#12; `#4` and\n```\n#5\n```\nmail a#6 or x.com/p#7, issue #08";
    expect(references(t)).toEqual([
      { repo: null, number: 3 },
      { repo: "acme/web", number: 12 },
      { repo: null, number: 8 },
    ]);
    expect(references("#0 and ##2")).toEqual([]);
    expect(
      references(Array.from({ length: 30 }, (_, i) => `#${i + 1}`).join(" "))
        .length,
    ).toBe(MAX_REFS);
  });

  it("closing keywords, any case, with a colon or a repository", () => {
    expect(
      closingReferences(
        "Fixes #1, closes: #2, Resolved acme/web#3; see #4; prefix #5",
      ),
    ).toEqual([
      { repo: null, number: 1 },
      { repo: null, number: 2 },
      { repo: "acme/web", number: 3 },
    ]);
    expect(closingReferences("fixing #1 and unfixes #2")).toEqual([]);
  });

  it("closing keywords have no cap: past MAX_REFS, every one is kept", () => {
    const n = MAX_REFS + 30;
    const t = Array.from({ length: n }, (_, i) => `Fixes #${i + 1}`).join(", ");
    expect(closingReferences(t).map((r) => r.number)).toEqual(
      Array.from({ length: n }, (_, i) => i + 1),
    );
    expect(references(t).length).toBe(MAX_REFS);
  });

  it("a reference is local when it names no repository or this one", () => {
    expect(isLocal({ repo: null, number: 1 }, "acceptance/r")).toBe(true);
    expect(isLocal({ repo: "Acceptance/R", number: 1 }, "acceptance/r")).toBe(
      true,
    );
    expect(isLocal({ repo: "o/r", number: 1 }, "acceptance/r")).toBe(false);
  });
});

// The record feed's pure parts (src/repo/record-feed.ts): which logins a decision's `for:` names,
// and which arriving entries the Inbox accepts as decisions.
import { describe, expect, it } from "vitest";
import {
  FOR_LOGINS,
  isDecisionEntry,
  isFeedMessage,
  loginsOf,
} from "../src/repo/record-feed";

describe("record feed", () => {
  it("reads `for:` as logins: @ dropped, lowercased, once each, no teams or blanks, capped", () => {
    expect(loginsOf(["@Ana", "ana", " bob ", "", "org/team", "a b"])).toEqual([
      "ana",
      "bob",
    ]);
    const many = Array.from({ length: FOR_LOGINS + 5 }, (_, i) => `u${i}`);
    expect(loginsOf(many)).toHaveLength(FOR_LOGINS);
  });

  it("checks a message's own fields, and each entry by its kind", () => {
    expect(
      isFeedMessage({
        type: "githost.record_feed",
        login: "ana",
        repo_id: 7,
        entries: [],
      }),
    ).toBe(true);
    expect(isFeedMessage({ login: "ana", event: "e", at: 1 })).toBe(false);
    expect(
      isDecisionEntry({ kind: "decision", path: "d/a.md", v: 1, card: null }),
    ).toBe(true);
    // A kind this version doesn't know is skipped by the Inbox, not mistaken for a decision.
    expect(
      isDecisionEntry({
        kind: "top_of_column",
        path: "i/1.md",
        v: 1,
        card: null,
      }),
    ).toBe(false);
    expect(isDecisionEntry({ kind: "decision", path: "d/a.md" })).toBe(false);
  });
});

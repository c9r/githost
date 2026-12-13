// Comment, review and review-comment authors (issues/http.ts authorUser): a Bot whose row kept its
// owner at write shows `agent_owner` ({login, type}, as GET /users/:login does); people never do;
// rows from before it was kept show none, and rows from before the type was kept show type null,
// rather than a guess.
import { describe, expect, it } from "vitest";
import { authorUser } from "../src/issues/http";

const c = { origin: "https://h.example" };

describe("authorUser", () => {
  it("adds agent_owner to a Bot whose row kept it, and nothing else changes", () => {
    const u = authorUser(c, "builder-7", "agent", {
      id: 12,
      owner: "ines",
      ownerType: "User",
    });
    expect(u).toMatchObject({
      login: "builder-7",
      type: "Bot",
      agent_owner: { login: "ines", type: "User" },
    });
    expect(
      authorUser(c, "triage", "agent", {
        id: 13,
        owner: "guild",
        ownerType: "Organization",
      }),
    ).toHaveProperty("agent_owner", { login: "guild", type: "Organization" });
  });
  it("a row kept before the owner's type says type null, not a guess", () => {
    expect(
      authorUser(c, "builder-7", "agent", { id: 12, owner: "ines" }),
    ).toHaveProperty("agent_owner", { login: "ines", type: null });
  });
  it("a Bot row with an id but no owner says null (kept, and none)", () => {
    expect(
      authorUser(c, "lone", "agent", { id: 5, owner: null }),
    ).toHaveProperty("agent_owner", null);
  });
  it("older rows (no id kept) and people show no agent_owner", () => {
    expect(
      authorUser(c, "builder-7", "agent", { id: null, owner: null }),
    ).not.toHaveProperty("agent_owner");
    expect(
      authorUser(c, "ines", "human", { id: 3, owner: null }),
    ).not.toHaveProperty("agent_owner");
  });
});

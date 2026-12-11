// Comment, review and review-comment authors (issues/http.ts authorUser): a Bot whose row kept its
// owner at write shows `agent_owner` (the owner's login, as GET /users/:login does); people never
// do; rows from before it was kept show none, rather than a guess.
import { describe, expect, it } from "vitest";
import { authorUser } from "../src/issues/http";

const c = { origin: "https://h.example" };

describe("authorUser", () => {
  it("adds agent_owner to a Bot whose row kept it, and nothing else changes", () => {
    const u = authorUser(c, "builder-7", "agent", { id: 12, owner: "ines" });
    expect(u).toMatchObject({ login: "builder-7", type: "Bot", agent_owner: "ines" });
  });
  it("a Bot row with an id but no owner says null (kept, and none)", () => {
    expect(authorUser(c, "lone", "agent", { id: 5, owner: null })).toHaveProperty("agent_owner", null);
  });
  it("older rows (no id kept) and people show no agent_owner", () => {
    expect(authorUser(c, "builder-7", "agent", { id: null, owner: null })).not.toHaveProperty("agent_owner");
    expect(authorUser(c, "ines", "human", { id: 3, owner: null })).not.toHaveProperty("agent_owner");
  });
});

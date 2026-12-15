import { describe, expect, it } from "vitest";
import { workLine } from "../src/overlap/overlap-lines.ts";

const NOW = 1_000_000_000_000;
const work = (path: string, secondsAgo: number) => ({
  path,
  on: "maps",
  agentId: 1,
  pushedAt: NOW - secondsAgo * 1000,
});

describe("a push's overlap line", () => {
  it.each([
    [-5, "just now"],
    [59, "just now"],
    [60, "1 min ago"],
    [3599, "59 min ago"],
    [3600, "1 h ago"],
    [86_399, "23 h ago"],
    [86_400, "1 day ago"],
    [200_000, "2 days ago"],
  ])("says %i seconds ago as %s", (s, words) => {
    expect(workLine(work("a.ts", s), "ines", NOW)).toBe(
      `a.ts is also changed by ines on maps, pushed ${words}`,
    );
  });

  it("is at most 200 characters: a long path keeps its end, and who and when still show", () => {
    const line = workLine(
      work("d/".repeat(300) + "map.ts", 60),
      "scout for ines",
      NOW,
    );
    expect(line.length).toBe(200);
    expect(line).toMatch(
      /^….*d\/map\.ts is also changed by scout for ines on maps, pushed 1 min ago$/,
    );
  });
});

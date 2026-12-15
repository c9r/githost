// A comment's reach, judged at submit (src/issues/reach.ts): only mentioned logins count, the first
// MAX_REACH of them; a `now` stands only from someone who may write; a login not chosen for is left
// to the default for the agent's state; reads show only who was asked to look now.
import { describe, expect, it } from "vitest";
import {
  choicesOf,
  judgeReach,
  MAX_REACH,
  marksOf,
  parseReach,
  reachTrailers,
  storedReach,
} from "../src/issues/reach";

describe("a comment's reach", () => {
  it("parses login to now or send, and refuses anything else", () => {
    expect(parseReach(undefined)).toEqual({});
    expect(parseReach(null)).toEqual({});
    expect(parseReach({ "@Kin": "now", yo: "send" })).toEqual({
      kin: "now",
      yo: "send",
    });
    expect(typeof parseReach(["kin"])).toBe("string");
    expect(typeof parseReach("now")).toBe("string");
    expect(typeof parseReach({ kin: "soon" })).toBe("string");
    expect(typeof parseReach({ "a b": "now" })).toBe("string");
    expect(
      typeof parseReach(
        Object.fromEntries(
          Array.from({ length: 51 }, (_, i) => [`a${i}`, "now"]),
        ),
      ),
    ).toBe("string");
  });

  it("keeps a writer's choices for the logins the text mentions", () => {
    expect(
      judgeReach(
        "@kin and @Yo, with @zed; not `@code`.",
        { kin: "now", yo: "send", nobody: "now", code: "now" },
        true,
      ),
    ).toEqual({ kin: "now", yo: "send" });
  });

  it("sends a `now` from someone who may not write", () => {
    expect(
      judgeReach("@kin and @yo", { kin: "now", yo: "send" }, false),
    ).toEqual({ kin: "send", yo: "send" });
  });

  it("judges only the first MAX_REACH mentions", () => {
    const names = Array.from({ length: MAX_REACH + 2 }, (_, i) => `a${i}`);
    const asked = Object.fromEntries(names.map((n) => [n, "now" as const]));
    expect(
      Object.keys(judgeReach(names.map((n) => `@${n}`).join(" "), asked, true)),
    ).toEqual(names.slice(0, MAX_REACH));
  });

  it("stores the choices and reads back only the `now`s", () => {
    expect(storedReach({})).toBeNull();
    const s = storedReach({ kin: "now", yo: "send" });
    expect(choicesOf(s)).toEqual({ kin: "now", yo: "send" });
    expect(marksOf(s)).toEqual([{ agent: "kin", act: "now" }]);
    expect(marksOf(null)).toEqual([]);
    expect(marksOf("not json")).toEqual([]);
    expect(reachTrailers({ kin: "now", yo: "send", zed: "now" })).toBe(
      "Reach-Now: kin\nReach-Now: zed",
    );
  });
});

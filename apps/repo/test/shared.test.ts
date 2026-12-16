// One question for everyone waiting (src/keys/shared.ts): never an answer asked for before they came.
import { describe, expect, it } from "vitest";
import { Shared } from "../src/keys/shared.ts";

/** Questions that are answered when the test says so. */
function asker() {
  const asked: {
    answer: (value: string) => void;
    fail: (error: Error) => void;
  }[] = [];
  return {
    asked,
    ask: () =>
      new Promise<string>((answer, fail) => {
        asked.push({ answer, fail });
      }),
  };
}
const turn = () => new Promise((done) => setTimeout(done, 0));

describe("a shared question", () => {
  it("is asked once more for all who came while one was being asked, and they don't get that one's answer", async () => {
    const shared = new Shared<string>();
    const { asked, ask } = asker();
    const first = shared.get("a", ask);
    const later = [1, 2, 3].map(() => shared.get("a", ask));
    await turn();
    expect(asked.length).toBe(1);
    asked[0]?.answer("before");
    expect(await first).toBe("before");
    await turn();
    expect(asked.length).toBe(2);
    // Someone who comes now waits for a third.
    const last = shared.get("a", ask);
    asked[1]?.answer("after");
    expect(await Promise.all(later)).toEqual(["after", "after", "after"]);
    await turn();
    expect(asked.length).toBe(3);
    asked[2]?.answer("last");
    expect(await last).toBe("last");
  });

  it("keeps no answer once nobody waits, and never shares between keys", async () => {
    const shared = new Shared<string>();
    const { asked, ask } = asker();
    const a = shared.get("a", ask);
    const b = shared.get("b", ask);
    expect(asked.length).toBe(2);
    asked[0]?.answer("a");
    asked[1]?.answer("b");
    expect(await Promise.all([a, b])).toEqual(["a", "b"]);
    const again = shared.get("a", ask);
    expect(asked.length).toBe(3);
    asked[2]?.answer("a2");
    expect(await again).toBe("a2");
  });

  it("that fails, fails for those who shared it, and the next is asked all the same", async () => {
    const shared = new Shared<string>();
    const { asked, ask } = asker();
    const first = shared.get("a", ask);
    const second = [shared.get("a", ask), shared.get("a", ask)];
    asked[0]?.fail(new Error("no answer"));
    await expect(first).rejects.toThrow("no answer");
    await turn();
    asked[1]?.fail(new Error("again"));
    for (const p of second) await expect(p).rejects.toThrow("again");
    const third = shared.get("a", ask);
    expect(asked.length).toBe(3);
    asked[2]?.answer("yes");
    expect(await third).toBe("yes");
  });

  it("that never comes back holds nobody up for long, and its late answer goes to nobody", async () => {
    const shared = new Shared<string>(50);
    const { asked, ask } = asker();
    const stuck = shared.get("a", ask);
    const behind = shared.get("a", ask);
    await expect(stuck).rejects.toMatchObject({ status: 503 });
    await turn();
    expect(asked.length).toBe(2);
    asked[0]?.answer("too late");
    asked[1]?.answer("now");
    expect(await behind).toBe("now");
  });
});

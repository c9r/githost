// Why an asleep agent stopped, as mara reads it on its session's page and its own: one whose last turn was
// refused, one on its Claude limit, and one with nothing to do. Run by scripts/look.ts --walk.
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, check, shot } = w;
  const seed = w.seed as unknown as {
    token: string;
    runner: { token: string };
    live: { session: string; agent: string }[];
  };
  const sessionOf = (agent: string): string => {
    const s = seed.live.find((l) => l.agent === agent)?.session;
    if (s === undefined) throw new Error(`${agent} has no live session`);
    return s;
  };
  const moved = async (agent: string, body: J): Promise<void> => {
    const r = await fetch(
      `${base}/api/runner/sessions/${sessionOf(agent)}/state`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${seed.runner.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    check(`the runner says ${agent} ${JSON.stringify(body)}`, r.ok, r.status);
  };
  /** The session's ending as REST says it, once it has the cause asked for. */
  const ending = async (agent: string, cause: string): Promise<void> => {
    let saw: unknown;
    for (let i = 0; i < 40; i++) {
      const r = await fetch(
        `${base}/api/v3/users/${agent}/sessions/${sessionOf(agent)}`,
        { headers: { authorization: `Bearer ${seed.token}` } },
      );
      const s = (await r.json()) as J;
      saw = { status: r.status, state: s.state, ending: s.ending };
      const e = s.ending as J | null | undefined;
      if (e?.cause === cause) break;
      await page.waitForTimeout(500);
    }
    check(
      `REST says ${agent} stopped: ${cause}`,
      JSON.stringify(saw).includes(`"cause":"${cause}"`),
      saw,
    );
  };
  const text = async (path: string): Promise<string> => {
    await page.goto(base + path, { waitUntil: "load" });
    await page.waitForTimeout(800);
    return (await page.locator("main").innerText()).replace(/\s+/g, " ");
  };
  const pictures = async (name: string): Promise<void> => {
    for (const [width, theme] of [
      [1440, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(200);
      await shot(`${name}.${String(width)}.${theme}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  const refused = "harbor/hooks-lead";
  const limited = "harbor/keys-lead";
  const done = "harbor/floor-rate";
  await moved(refused, { state: "running" });
  await moved(refused, {
    state: "asleep",
    why: "its last turn failed: API Error: 500 Internal server error",
  });
  await moved(limited, { state: "running" });
  await moved(limited, {
    state: "asleep",
    until: Date.now() + 2 * 3600_000,
  });
  await ending(refused, "turn-refused");
  await ending(limited, "limit");

  for (const [agent, name, says, never] of [
    [
      refused,
      "refused",
      /Asleep: Claude refused its last turn\. A comment, a message or an assignment starts it again\./,
      /nothing for it to do now/,
    ],
    [
      limited,
      "limit",
      /Asleep: out of Claude usage\. It starts again by itself in/,
      /nothing for it to do now/,
    ],
    [done, "done", /Asleep: nothing for it to do now/, /starts it again/],
  ] as const) {
    const t = await text(`/agents/${agent}/sessions/${sessionOf(agent)}`);
    check(
      `${agent}'s session page says why`,
      says.test(t) && !never.test(t),
      t.slice(0, 500),
    );
    await pictures(`session-${name}`);
  }
  // The page of one that may be woken posts a wake as it opens: read each once, before any picture.
  for (const [agent, name, says, never] of [
    [refused, "refused", /Failed/, /Done for now/],
    [limited, "limit", /Out of Claude usage/, /Done for now/],
    [done, "done", /Done for now/, /Failed/],
  ] as const) {
    const wakes: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes("sessions"))
        wakes.push(r.url());
    });
    const t = await text(`/agents/${agent}`);
    check(
      `${agent}'s page says its state`,
      // Its own state: the agents it made are listed further down, with theirs.
      says.test(t.slice(0, 200)) && !never.test(t.slice(0, 200)),
      t.slice(0, 700),
    );
    check(
      `${agent}'s page ${name === "limit" ? "sends no wake" : "wakes it"} as it opens`,
      wakes.length > 0 === (name !== "limit"),
      wakes,
    );
    page.removeAllListeners("request");
    await pictures(`agent-${name}`);
  }
}

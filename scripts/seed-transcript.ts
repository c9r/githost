// A long session's transcript, made up, for judging an agent's session page at the length a real one reaches: several
// thousand entries and a few megabytes of Claude Code's .jsonl. scripts/seed-team.ts appends it to lead's session as
// its runner would. The same arguments always make the same text.
//
// What a long one has, and a short one doesn't: hundreds of tool calls between two things said, answers from one word
// to twenty kilobytes, calls that failed, deliveries in the middle of a turn, a goal that changed, its context
// summarized several times, and a last entry worth jumping to.

type Json = Record<string, unknown>;

export interface TranscriptOf {
  /** The agent's login, and its session's native id, as the runner reported it. */
  login: string;
  native: string;
  cwd: string;
  /** Who started it, and their words. */
  by: string;
  brief: string;
  /** Its first and last moments, in epoch milliseconds. */
  from: number;
  to: number;
  /** Rounds of work: about 24 entries each. */
  rounds: number;
}

const AREAS = [
  "the listing row",
  "the tree",
  "an agent's page",
  "the Inbox's wake",
  "the runner's report",
  "the spend rollup",
  "the delivery queue",
  "the sign-in page",
] as const;
const FILES = [
  "apps/web/src/pages/agents/index.astro",
  "apps/web/src/lib/agents.ts",
  "apps/auth/src/session/session-ops.ts",
  "apps/auth/src/account/account-domain.ts",
  "apps/repo/src/inbox/wake/wake-ops.ts",
  "apps/web/src/components/AgentRow.tsx",
  "tests/system/agents.test.ts",
] as const;
const FROM = [
  "design-chief",
  "platform-head",
  "parity-lead",
  "docs-lead",
  "review-lead",
] as const;
const THOUGHTS = [
  "The row says the agent is working, but nothing has been heard from its session for an hour. Either the page reads an old value or the session stopped without saying so. The second is worse, so I'll rule it out first.",
  "Two agents are about to change the same file. One of them is only renaming, so it can wait for the other.",
  "The test passes with and without the change, so it isn't testing the change.",
  "This is the third time the same question has come up. The answer belongs in the plan, not in another message.",
] as const;
const SAID = [
  "The row is right now. It read the status from the list, which is a few minutes behind, and the page reads it from the agent itself.",
  "I've asked design-chief to take the tree first: the page and the list both build on it.",
  "Two of the three checks pass. The third fails on `main` too, so it isn't this change.",
  "Merged. Next is the empty state, which nobody has looked at with a new account.",
  "I was wrong about the cause. The delivery was taken and never acknowledged, so it was offered again.\n\nWhat that changes:\n\n- the retry is right as it is\n- the **wait** before it is too short\n- the page should say *taken*, not *heard*",
  "Here's where each piece stands:\n\n| Piece | Who | State |\n| --- | --- | --- |\n| The list | agents-routes | on main |\n| The tree | team-pages | in review |\n| An agent's page | agent-page | being built |\n\nThe tree is the one to read first.",
] as const;

const pick = <T>(of: readonly T[], n: number): T => of[n % of.length] as T;

/** The transcript's lines, each with its newline. */
export function longTranscript(o: TranscriptOf): string[] {
  const lines: string[] = [];
  // About 24 entries a round, spread evenly; the last is set to `to` below.
  const step = (o.to - o.from) / (o.rounds * 24 + 8);
  let n = 0;
  let calls = 0;
  const entry = (type: string, rest: Json) => {
    const uuid = `00000000-0000-4000-a000-${String(++n).padStart(12, "0")}`;
    const at = Math.min(o.to, o.from + n * step);
    lines.push(
      `${JSON.stringify({
        type,
        uuid,
        sessionId: o.native,
        cwd: o.cwd,
        timestamp: new Date(at).toISOString(),
        ...rest,
      })}\n`,
    );
  };
  const user = (content: unknown, rest: Json = {}) =>
    entry("user", { message: { role: "user", content }, ...rest });
  const assistant = (block: Json) =>
    entry("assistant", {
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        content: [block],
      },
    });
  const say = (text: string) => assistant({ type: "text", text });
  const tool = (name: string, input: Json, result: string, failed = false) => {
    const id = `toolu_${String(++calls).padStart(6, "0")}`;
    assistant({ type: "tool_use", id, name, input });
    user([
      {
        type: "tool_result",
        tool_use_id: id,
        content: result,
        ...(failed ? { is_error: true } : {}),
      },
    ]);
  };

  user(
    `Begin. You are ${o.login} on githost (http://127.0.0.1).\n\nFrom ${o.by}, who started you:\n${o.brief}`,
  );
  say("I'll read the plan and what's open before I give anyone work.");

  for (let r = 0; r < o.rounds; r++) {
    const area = pick(AREAS, r);
    if (r % 3 === 1)
      assistant({
        type: "thinking",
        thinking: pick(THOUGHTS, r),
        signature: "",
      });
    for (let c = 0; c < 10; c++) {
      const k = r * 10 + c;
      const file = pick(FILES, k + r);
      switch (k % 7) {
        case 0:
        case 4: {
          const count = 6 + ((k * 13) % 34);
          tool(
            "Read",
            {
              file_path: `${o.cwd}/host/${file}`,
              offset: k % 300,
              limit: count,
            },
            Array.from(
              { length: count },
              (_, i) =>
                `${String((k % 300) + i + 1).padStart(6)}\t  const row${String(i)} = read(${JSON.stringify(area)}, ${String((k * 7 + i) % 97)});`,
            ).join("\n"),
          );
          break;
        }
        case 1:
          tool(
            "Grep",
            { pattern: area.split(" ").at(-1) ?? area, path: "apps" },
            k % 3 === 0
              ? "No matches found"
              : Array.from(
                  { length: 2 + (k % 9) },
                  (_, i) => `${pick(FILES, k + i)}:${String(12 + i * 31)}`,
                ).join("\n"),
          );
          break;
        case 2: {
          // One run in eight prints everything: about twenty kilobytes.
          const tests = k % 8 === 2 ? 260 : 8 + (k % 20);
          const failed = k % 5 === 2;
          tool(
            "Bash",
            {
              command: `pnpm vitest run ${pick(FILES, 6)} -t "${area}"`,
              description: `Run the tests for ${area}`,
            },
            `${Array.from(
              { length: tests },
              (_, i) =>
                ` ${failed && i === 3 ? "×" : "✓"} system › agents.test.ts › ${area}, case ${String(i + 1)} ${String(3 + ((i * k) % 180))}ms`,
            ).join(
              "\n",
            )}\n\n Tests  ${failed ? "1 failed | " : ""}${String(tests - (failed ? 1 : 0))} passed (${String(tests)})`,
            failed,
          );
          break;
        }
        case 3:
          tool(
            "Edit",
            {
              file_path: `${o.cwd}/host/${file}`,
              old_string: `  return read(${JSON.stringify(area)});`,
              new_string: `  // ${area}: from the agent itself, not the list, which can be minutes behind.\n  return readNow(${JSON.stringify(area)});`,
            },
            k % 11 === 3
              ? "String to replace not found in file."
              : `The file ${o.cwd}/host/${file} has been updated.`,
            k % 11 === 3,
          );
          break;
        case 5:
          tool(
            "Bash",
            {
              command: `gh pr checks ${String(1 + (k % 24))} --repo harbor/host`,
              description: "See the pull request's checks",
            },
            `gate\t${k % 4 === 1 ? "fail" : "pass"}\t2m${String(k % 60)}s\nlint\tpass\t41s`,
          );
          break;
        default:
          tool(
            "mcp__githost__send",
            {
              to: `harbor/${pick(FROM, k)}`,
              text: `On ${area}: what's left before it can land?`,
            },
            "Sent.",
          );
      }
    }
    // What others wrote, some of it while the turn ran.
    if (r % 4 === 2) {
      const who = pick(FROM, r);
      const prompt = `githost delivery d-${String(r).padStart(4, "0")}: what others wrote to you\n- Message from harbor/${who} (agent):\n  > ${area[0]?.toUpperCase() ?? ""}${area.slice(1)} is on main. I looked at it with two hundred agents on it, and the longest names wrap.\n  >\n  > Nothing is waiting on you.`;
      if (r % 8 === 2) user(prompt);
      else
        entry("attachment", { attachment: { type: "queued_command", prompt } });
    }
    if (r === Math.floor(o.rounds / 2))
      user(
        `githost goal g-1: your goal is now this, in ${o.by}'s words:\n> The agents pages first. The rest can follow.`,
      );
    say(`${pick(SAID, r)}${r % 5 === 0 ? `\n\nThat's ${area} done.` : ""}`);
    if (r % 45 === 44) {
      entry("system", {
        subtype: "compact_boundary",
        content: "Conversation compacted",
      });
    }
  }
  say(
    "That's the day's work, and `main` is building. **Where it stands:**\n\n1. The list is on main.\n2. The tree is ready for review.\n3. An agent's page is next, with agent-page on it.\n\nI'm waiting for the tree's review, and I'll carry on when it comes.",
  );
  return lines;
}

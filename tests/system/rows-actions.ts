// Rows per agent action, whole: everything one action costs in Durable Object storage, every object
// it reaches and every alarm it leaves behind, not one route's share. What turns a program's pace
// (pushes, tool calls and polls per agent-hour) into rows per hour.
//
//   node tests/system/rows-actions.ts
//
// starts the rows world (rows-world.ts: a counting serve, two acceptance agents on a repository, a
// runner and two agents a person made in running sessions) and runs each action REPEAT times alone,
// after a warm-up, with the serve's alarms quiet before and after; its rows are everything the trace
// holds between. The receiver's long-poll waits 25 s, as the plugin's does. Prints a Markdown table:
// per action, rows read and written (mean of the runs), what it may cost whole where it declares
// that (its `rows`, and the design's figure where it costs more today; rows.test.ts holds it), and
// each use it reached with its own rows per action, the most written first.
//
// Then what each answered, cut short. ACTIONS=<words> runs only the actions whose names contain them
// (ACTIONS=projects: the Projects ones). ROWS_DETAIL=1 prints, on stderr,
// each use's costliest statements with their rows: where to look.
import { readRows, summarize, topGrowth, traceNow, useKey } from "./rows.ts";
import { startWorld } from "./rows-world.ts";
import { alarmsQuiet } from "./subrequests.ts";

const REPEAT = Number(process.env.REPEAT ?? "3");
const ONLY = process.env.ACTIONS ?? "";
const DETAIL = process.env.ROWS_DETAIL === "1";
const world = await startWorld();
const lines: string[] = [
  "| Action | Read | Written | May (design) | What it reached (invocations, R read and W written per action) |",
  "|---|--:|--:|---|---|",
];
/** What each action answered the first time, for whoever reads the walk. */
const answers: string[] = [];
try {
  const all = world.actions(25);
  const priced = all.filter(({ name }) => name.includes(ONLY));
  if (priced.length === 0)
    throw new Error(
      `no action's name contains "${ONLY}": ${all.map((a) => a.name).join("; ")}`,
    );
  const per = (total: number): string => String(Math.round(total / REPEAT));
  for (const { name, act, rows, design } of priced) {
    const answer = await act(); // warm: a first use's own costs (a cache's fill) aren't the action's
    if (answer !== undefined && answer !== "")
      answers.push(`${name}: ${JSON.stringify(answer).slice(0, 600)}`);
    await alarmsQuiet(world.base);
    const since = await traceNow(world.base);
    for (let i = 0; i < REPEAT; i++) await act();
    await alarmsQuiet(world.base);
    const uses = await readRows(world.base, since);
    const read = uses.reduce((s, u) => s + u.read, 0) / REPEAT;
    const written = uses.reduce((s, u) => s + u.written, 0) / REPEAT;
    // A queued message's rows are also inside its alarm's: only the uses themselves here.
    const keys = new Set(uses.map(useKey));
    const reached = summarize(uses).filter((r) => keys.has(r.key));
    const what = reached
      .map(
        (r) =>
          `${r.key}${r.uses === REPEAT ? "" : ` ×${(r.uses / REPEAT).toFixed(1)}`} ${per(r.read.total)} R ${per(r.written.total)} W`,
      )
      .join("; ");
    const may =
      rows === undefined
        ? ""
        : `${String(rows.read)} R ${String(rows.written)} W${design === undefined ? "" : ` (${String(design.read)} R ${String(design.written)} W)`}`;
    lines.push(
      `| ${name} | ${String(Math.round(read))} | ${String(Math.round(written))} | ${may} | ${what} |`,
    );
    console.error(
      `${name}: ${String(Math.round(read))} read, ${String(Math.round(written))} written`,
    );
    if (DETAIL)
      for (const { key } of reached) {
        console.error(`  ${key}, per use:`);
        for (const t of topGrowth([], uses, key))
          console.error(
            `    ${String(t.read)} R ${String(t.written)} W ${t.sql}`,
          );
      }
  }
  console.log(lines.join("\n"));
  if (answers.length > 0)
    console.log("\nWhat came back:\n" + answers.join("\n"));
} finally {
  await world.stop();
}

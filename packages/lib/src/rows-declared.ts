// Which of a Worker's Durable Object routes and queued message types declare no rows (route-table's
// RowCeiling), held to a list that only shrinks (MECHANISMS.md rule 1). The rows gate
// (tests/system/rows.test.ts) judges only what its round reaches; this needs nothing to run, so a
// new route or message type declares its rows from its first commit. Each Worker's unit tests hold
// its own tables to its test/rows-undeclared.json.
import type { Message, Policies } from "./queue.ts";
import type { RowCeiling } from "./route-table.ts";

/** What this needs of a route. */
interface RowsRoute {
  readonly method: string;
  readonly path: string;
  readonly rows?: RowCeiling | undefined;
}

/** One Durable Object class: its route table, and its queue's policies if it has a queue. */
interface RowsClass {
  readonly routes: readonly RowsRoute[];
  readonly policies?: Policies<Message> | undefined;
}

/** Each route and message type that declares no rows, as `<class> <METHOD> <path>` or `<class> message <type>`. */
function undeclaredRows(
  classes: Readonly<Record<string, RowsClass>>,
): string[] {
  return Object.entries(classes).flatMap(([cls, { routes, policies }]) => [
    ...routes
      .filter((r) => r.rows === undefined)
      .map((r) => `${cls} ${r.method} ${r.path}`),
    ...Object.entries(policies ?? {})
      .filter(([, p]) => p.rows === undefined)
      .map(([type]) => `${cls} message ${type}`),
  ]);
}

/**
 * Where the tables and the list differ, a line each; empty when they agree. A route or type with no
 * rows that isn't listed must declare them: the list takes no new lines. A listed one that now
 * declares its rows, or is gone, must leave the list, so it can't come back undeclared.
 */
function undeclaredProblems(
  classes: Readonly<Record<string, RowsClass>>,
  listed: readonly string[],
): string[] {
  const now = new Set(undeclaredRows(classes));
  const was = new Set(listed);
  return [
    ...[...now]
      .filter((k) => !was.has(k))
      .map((k) => `${k}: declare its \`rows\` (the list takes no new lines)`),
    ...[...was]
      .filter((k) => !now.has(k))
      .map((k) => `${k}: declares its rows now, or is gone: delete its line`),
  ];
}

export type { RowsClass, RowsRoute };
export { undeclaredProblems, undeclaredRows };

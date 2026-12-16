// What a workflow asks to be started by, and which of it starts nothing here. GitHub's other events
// parse and never fire, so a workflow that waits for one would otherwise wait in silence. The table
// below is the one to change when an event starts firing.

import { WEBHOOK_EVENTS } from "@githost/github-shapes/webhooks";

/** An event under `on:`, with its `types:`; null for GitHub's default ones. */
type Ask = readonly [event: string, types: readonly string[] | null];

/** What of a workflow's `on:` starts nothing here. */
interface Unstarted {
  /** Whether anything it asks for starts it. True for one that asks for nothing we could read. */
  readonly canStart: boolean;
  /** The events that don't, and `event: type` for the types of one that otherwise does. */
  readonly unsupportedEvents: readonly string[];
}

/** The events that start workflows, each with the types that do; null for one without types. */
const STARTS: ReadonlyMap<string, ReadonlySet<string> | null> = new Map([
  ["push", null],
  ["workflow_dispatch", null],
  ["schedule", null],
  ["pull_request", new Set(WEBHOOK_EVENTS.pull_request)],
  ["pull_request_target", new Set(WEBHOOK_EVENTS.pull_request)],
  ["merge_group", new Set(["checks_requested"])],
  ["release", new Set(WEBHOOK_EVENTS.release)],
  [
    "issues",
    new Set([
      "opened",
      "edited",
      "closed",
      "reopened",
      "assigned",
      "unassigned",
      "labeled",
      "unlabeled",
      "locked",
      "unlocked",
      "milestoned",
      "demilestoned",
      // Its issue type set or taken off (webhooks-body.ts).
      "typed",
      "untyped",
      // An issue file's (record-events.ts); a numbered issue can't be deleted.
      "deleted",
    ]),
  ],
  ["issue_comment", new Set(["created", "edited", "deleted"])],
]);

/** The most events, types of one, and characters of a name kept: GitHub has 33 events and 21 types. */
const MAX_ASKS = 50;
const MAX_NAME = 60;

const clip = (names: readonly string[]): string[] =>
  [...new Set(names)].slice(0, MAX_ASKS).map((n) => n.slice(0, MAX_NAME));

/** `asks` as they're stored. */
function stored(asks: readonly Ask[]): string {
  return JSON.stringify(
    asks
      .slice(0, MAX_ASKS)
      .map(([event, types]) => [
        event.slice(0, MAX_NAME),
        types === null ? null : clip(types),
      ]),
  );
}

/** What of a workflow's stored asks starts nothing. */
function unstarted(text: string): Unstarted {
  const asks = JSON.parse(text) as readonly Ask[];
  const unsupportedEvents: string[] = [];
  let canStart = asks.length === 0;
  for (const [event, types] of asks) {
    const fires = STARTS.get(event);
    if (fires === undefined) {
      unsupportedEvents.push(event);
      continue;
    }
    if (fires === null || types === null) {
      canStart = true;
      continue;
    }
    const never = types.filter((t) => !fires.has(t));
    unsupportedEvents.push(...never.map((t) => `${event}: ${t}`));
    if (never.length < types.length) canStart = true;
  }
  return { canStart, unsupportedEvents };
}

export type { Ask, Unstarted };
export { stored, unstarted };

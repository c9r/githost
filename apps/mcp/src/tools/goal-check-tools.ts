// githost's plugin asks at each turn's end whether an agent whose goal isn't met goes on or rests
// (MECHANISMS.md, "The goal"). `turn_end` gives it the facts: the goal, from the agent's Account,
// and what it waits on, from its home. `turn_rest` says it rests, and on what. The plugin decides;
// these never do.
import * as GoalClient from "@githost/auth/goal-client";
import type * as Goal from "@githost/auth/goal";
import * as TenantClient from "@githost/repo/tenant";
import {
  badArguments,
  int,
  object,
  toolResult,
  type Tool,
  type ToolContext,
} from "./tool.ts";

/** The Account's goal routes take the session front; the home's `GET /waiting` takes status's. */
const SESSION_PURPOSE = "session";
const STATUS_PURPOSE = "status";
const RESTS = ["waiting", "idle", "stalled"] as const;
/** What `on` holds at most, and each name's length: auth's MAX_REST_ON. */
const MAX_ON = 16;
const MAX_ON_NAME = 32;

const HIDDEN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const ownAccount = (ctx: ToolContext, token: string) =>
  [
    { AccountDomain: ctx.bindings.AccountDomain, token },
    { accountId: ctx.principal.id },
  ] as const;

function notAnAgent(ctx: ToolContext): boolean {
  return ctx.principal.kind !== "agent";
}

/** Where to read the goal: its issue's page, or "" for a goal in words. */
function urlOf(ctx: ToolContext, issue: Goal.Issue | null): string {
  if (issue === null) return "";
  return "number" in issue
    ? ctx.links + "/" + issue.repository + "/issues/" + String(issue.number)
    : ctx.links + "/" + issue.repository + "/blob/HEAD/" + issue.path;
}

const turnEnd: Tool = {
  name: "turn_end",
  title: "Your goal, at a turn's end",
  description:
    "For githost's plugin, at the end of each turn: your goal (`goal`: its sentence, `url`, `version` and `state`, null when you have none), and what you're waiting on that githost holds (`waiting`: one of each kind, `on` a review, check, merge, mention or message, and `person` when only people can move it). With `nudged`, the turn that ended followed the plugin's nudge, and whether it used a tool is counted.",
  inputSchema: object(
    {
      nudged: {
        type: "object",
        properties: { used_tool: { type: "boolean" } },
        required: ["used_tool"],
      },
    },
    [],
  ),
  annotations: { title: "Your goal, at a turn's end", ...HIDDEN },
  purpose: SESSION_PURPOSE,
  otherPurposes: [STATUS_PURPOSE],
  // The Account's goal, then the home's facts.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    if (notAnAgent(ctx)) return badArguments("turn_end is for an agent");
    const n: unknown = a.nudged;
    if (
      n !== undefined &&
      n !== null &&
      (typeof n !== "object" ||
        typeof (n as { used_tool?: unknown }).used_tool !== "boolean")
    )
      return badArguments("nudged is {used_tool: true or false}");
    const nudged =
      n === undefined || n === null
        ? null
        : { usedTool: (n as { used_tool: boolean }).used_tool };
    const turn = await ctx.call("auth", (token) =>
      GoalClient.endTurn(...ownAccount(ctx, token), { nudged }),
    );
    const goal = turn.goal;
    if (goal === null) return toolResult(false, { goal: null, waiting: [] });
    // Failed here, the call fails: an empty list would read as nothing pending, and nudge it.
    const tenantId =
      ctx.principal.kind === "agent" ? ctx.principal.owner : null;
    if (tenantId === null) return badArguments("turn_end is for an agent");
    const home = await ctx.call(
      "repo",
      (token) =>
        TenantClient.waiting(
          { TenantDomain: ctx.bindings.TenantDomain, token },
          { tenantId },
        ),
      STATUS_PURPOSE,
    );
    return toolResult(false, {
      goal: {
        sentence: goal.sentence,
        url: urlOf(ctx, goal.issue),
        version: goal.version,
        state: goal.state,
      },
      waiting: home.waiting,
    });
  },
};

const turnRest: Tool = {
  name: "turn_rest",
  title: "Resting, your goal not met",
  description:
    "For githost's plugin: you rest with your goal not met (`as`: waiting, idle or stalled), on what (`on`, the kinds you wait on), whether only people can move it (`person_only`), and when you set yourself to wake (`wake_at`, ISO 8601), for the goal at `version`.",
  inputSchema: object(
    {
      version: { type: "integer", minimum: 1 },
      as: { type: "string", enum: [...RESTS] },
      on: {
        type: "array",
        maxItems: MAX_ON,
        items: { type: "string", maxLength: MAX_ON_NAME },
      },
      person_only: { type: "boolean" },
      wake_at: { type: "string" },
    },
    ["version", "as"],
  ),
  annotations: { title: "Resting, your goal not met", ...HIDDEN },
  purpose: SESSION_PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    if (notAnAgent(ctx)) return badArguments("turn_rest is for an agent");
    const version = int(a, "version", 1, Number.MAX_SAFE_INTEGER);
    if (typeof version !== "number")
      return badArguments(version ?? "version is the goal's version");
    const as = RESTS.find((r) => r === a.as);
    if (as === undefined) return badArguments("as is waiting, idle or stalled");
    const list: unknown = a.on ?? [];
    if (
      !Array.isArray(list) ||
      list.length > MAX_ON ||
      !list.every(
        (o): o is string =>
          typeof o === "string" && /^[a-z][a-z_-]{0,31}$/.test(o),
      )
    )
      return badArguments(
        "on is at most " + String(MAX_ON) + " short lowercase names",
      );
    const wake: unknown = a.wake_at;
    const wakeAt = typeof wake === "string" ? Date.parse(wake) : null;
    if (wake !== undefined && wake !== null && !Number.isFinite(wakeAt))
      return badArguments("wake_at is a time in ISO 8601");
    await ctx.call("auth", (token) =>
      GoalClient.restOnGoal(...ownAccount(ctx, token), {
        version,
        as,
        on: list,
        personOnly: a.person_only === true,
        wakeAt,
      }),
    );
    return toolResult(false, { rested: as });
  },
};

export { turnEnd, turnRest };

// An agent's goal, by tool (docs/api/accounts.md, "An agent's goal"): its lead sets it, the agent says
// it's done with what shows it, and whoever set it, or someone above them, answers. Each is one call
// to auth's goal aspect at the agent's own Account, which decides who may: the goal is the agent's, so
// none of them needs it to have a session.
import * as Goal from "@githost/auth/goal";
import * as GoalClient from "@githost/auth/goal-client";
import {
  AGENT,
  GOAL,
  MESSAGE,
  WRITE_ONCE,
  at,
  goalOf,
  isReport,
  messageOf,
  reportOf,
} from "./supervisor-tools.ts";
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

const VERSION = {
  type: "integer",
  minimum: 1,
  description:
    "The goal's `version` you mean, if you know it: refused when the goal has changed since.",
} as const;

/** A goal as a tool answers it. */
const goalOut = (view: Goal.View) =>
  view.goal === null
    ? null
    : {
        sentence: view.goal.sentence,
        issue: view.goal.issue,
        state: view.goal.state,
        version: view.goal.version,
      };

const setGoal: Tool = {
  name: "set_goal",
  title: "Set an agent's goal",
  description:
    "Give one of your agents a new goal (null: none). It has one at a time, and keeps it when a session ends: a running agent hears the new one at once, an asleep one is woken to it, and one with no session has it at its next start (`start_agent`). `message` is the brief, kept with the goal. When the agent says it's done, you hear so, and `answer_goal` is your answer.",
  inputSchema: object(
    {
      agent: AGENT,
      goal: GOAL,
      message: {
        ...MESSAGE,
        description:
          "The brief: what else it should know, in Markdown, up to 10,000 characters.",
      },
    },
    ["agent", "goal"],
  ),
  annotations: { title: "Set an agent's goal", ...WRITE_ONCE },
  purpose: "session",
  // The directory read, the goal.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const goal = goalOf(a);
    if (typeof goal === "string") return badArguments(goal);
    if (goal === undefined)
      return badArguments("goal is required (null clears it)");
    const message = messageOf(a);
    if (typeof message === "object") return badArguments(message.bad);
    if (goal === null && message !== undefined)
      return badArguments(
        "a brief goes with a goal: to say something as you clear it, use `send`",
      );
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const view = await ctx.call("auth", (token) =>
      GoalClient.setGoal(
        at(ctx, token),
        { accountId: report.id },
        { goal: goal === null ? null : Goal.ofSession(goal, message ?? null) },
      ),
    );
    return toolResult(
      false,
      { agent: report.login, goal: goalOut(view) },
      goal === null
        ? "Cleared: " + report.login + " has no goal now."
        : "Goal set. Running, it hears it now; asleep, it's waking to it; with no session, it has it at its next start.",
    );
  },
};

const goalDone: Tool = {
  name: "goal_done",
  title: "Say your goal is done",
  description:
    "Say your own goal is done, with what shows it. Whoever set it hears so and answers: done, or not yet with the reason, which reaches you as their words. You needn't wait: go on with anything else you have. Say it when the goal's sentence is true, not when your part of it is.",
  inputSchema: object(
    {
      evidence: {
        type: "array",
        maxItems: Goal.MAX_EVIDENCE,
        description:
          'What shows it, up to 5: `{"kind": "pull_request", "ref": "owner/name#12"}`. For a page or numbers, a `comment` that has them, by its address.',
        items: {
          type: "object",
          properties: {
            kind: { enum: Goal.EVIDENCE_KINDS },
            ref: {
              type: "string",
              maxLength: Goal.MAX_EVIDENCE_REF,
              description:
                "What it is, as its reader would name it: `owner/name#12`, or its address.",
            },
          },
          required: ["kind", "ref"],
          additionalProperties: false,
        },
      },
      version: VERSION,
    },
    ["evidence"],
  ),
  annotations: { title: "Say your goal is done", ...WRITE_ONCE },
  purpose: "session",
  // The claim, at your own Account.
  bound: 1,
  write: true,
  async handler(a, ctx) {
    if (ctx.principal.kind !== "agent")
      return badArguments("only an agent has a goal to say is done");
    const view = await ctx.call("auth", (token) =>
      GoalClient.claimGoal(
        at(ctx, token),
        { accountId: ctx.principal.id },
        { evidence: a.evidence, version: a.version },
      ),
    );
    return toolResult(
      false,
      { goal: goalOut(view) },
      "Said. Whoever set it hears so, and their answer reaches you.",
    );
  },
};

const answerGoal: Tool = {
  name: "answer_goal",
  title: "Answer whether an agent's goal is done",
  description:
    "Say whether an agent's goal is done. `done`: it has no goal then. `not_yet`: it keeps it, and goes on with your reason. For whoever set the goal, or anyone above them, who may also overrule an answer already given. Look at what it says shows it first: done is yours to judge, and nothing merged or closed decides it for you.",
  inputSchema: object(
    {
      agent: AGENT,
      answer: { enum: ["done", "not_yet"] },
      reason: {
        type: "string",
        maxLength: Goal.MAX_REASON,
        description:
          'Why, in words the agent can act on: for `not_yet`, what\'s still missing ("the phone layout is broken").',
      },
      version: VERSION,
    },
    ["agent", "answer", "reason"],
  ),
  annotations: {
    title: "Answer whether an agent's goal is done",
    ...WRITE_ONCE,
  },
  purpose: "session",
  // The directory read, the answer.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const answer = str(a, "answer");
    if (answer !== "done" && answer !== "not_yet")
      return badArguments("answer is done or not_yet");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const view = await ctx.call("auth", (token) =>
      GoalClient.callGoal(
        at(ctx, token),
        { accountId: report.id },
        { verdict: answer, reason: a.reason, version: a.version },
      ),
    );
    return toolResult(
      false,
      { agent: report.login, answer, goal: goalOut(view) },
      answer === "done"
        ? "Done: " + report.login + " hears so, and has no goal now."
        : "Not yet: " + report.login + " hears your reason and keeps its goal.",
    );
  },
};

export { answerGoal, goalDone, setGoal };

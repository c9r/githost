// An agent's budget and adoption at its Account, and a message at an Inbox, as the fakes answer
// them (src/rest/sessions-ops.ts budgetRoute, principals-ops.ts postAdopt, messages-ops.ts).
import type * as Agents from "@githost/auth/agents";
import type * as Budget from "@githost/auth/budget";
import type * as Goal from "@githost/auth/goal";
import type * as Session from "@githost/auth/session";
import type * as Inbox from "@githost/repo/inbox";
import type { Answer, Sent } from "./fakes.ts";

const BUDGET_STATE: Budget.View["state"] = {
  budget: 5_000_000,
  spent: 1_000_000,
  allotted: 500_000,
  unpriced: [],
  exhaustedAt: null,
};

const GOAL: Goal.View = {
  goal: {
    sentence: "Keep main green",
    body: "",
    issue: null,
    state: "working",
    stateAt: Date.UTC(2026, 11, 17),
    setBy: 101,
    setAt: Date.UTC(2026, 11, 17),
    version: 1,
    claim: null,
  },
  lastCall: null,
  mayCall: true,
};

/** auth's budget and creator routes at an agent's Account. */
function agentAccount(s: Sent): Answer | undefined {
  const path = s.path.split("?")[0];
  if (path === "/goal" || path === "/goal/claim" || path === "/goal/calls")
    return { status: path === "/goal/calls" ? 201 : 200, body: GOAL };
  if (path === "/goal/history")
    return {
      status: 200,
      body: { acts: [], next: null } satisfies Goal.History,
    };
  if (path === "/usage/goals" && s.method === "GET")
    return {
      status: 200,
      body: {
        goals: [
          {
            goal: "acceptance/pin#3",
            microUsd: 1_250_000,
            firstAt: Date.UTC(2026, 11, 14),
            lastAt: Date.UTC(2026, 11, 15),
          },
        ],
        others: 0,
        notSaid: 500_000,
        total: 1_750_000,
      } satisfies Session.Goals,
    };
  if (path === "/usage/days" && s.method === "GET")
    return {
      status: 200,
      body: {
        days: [
          {
            day: "2026-12-14",
            microUsd: 1_500_000,
            models: [
              {
                model: "claude-opus-5-5",
                uncached: 40,
                cached: 40,
                output: 20,
              },
            ],
          },
        ],
      } satisfies Session.Days,
    };
  if (path === "/budget" && s.method === "GET")
    return {
      status: 200,
      body: {
        state: BUDGET_STATE,
        pace: { perHour: 2_000_000, lastDay: 9_500_000 },
        lowAt: 1_700_000_000_000,
        ledger: [
          {
            id: "fund:9",
            at: 1_700_000_000_000,
            kind: "fund",
            amount: 5_000_000,
            by: 101,
            other: null,
            session: null,
            uncached: 0,
            cached: 0,
            output: 0,
            budget: 5_000_000,
            spent: 0,
            allotted: 0,
            before: null,
          },
        ],
        next: 9,
        funded: [
          { by: 101, part: 3_000_000 },
          { by: null, part: 2_000_000 },
        ],
        spendsFrom: 101,
      } satisfies Budget.View,
    };
  if (path === "/budget" && s.method === "PUT")
    return {
      status: 200,
      body:
        Reflect.get(Object(s.body), "was") === 5_000_000
          ? ({
              set: true,
              state: { ...BUDGET_STATE, budget: 3_000_000 },
              floor: false,
              back: 500_000,
              resumed: false,
            } satisfies Budget.SetAnswer)
          : ({ set: false, state: BUDGET_STATE } satisfies Budget.SetAnswer),
    };
  if (path === "/budget/fund")
    return {
      status: 200,
      body: { state: BUDGET_STATE, resumed: true } satisfies Budget.Funded,
    };
  if (path === "/stop" && s.method === "PUT")
    return {
      status: 200,
      body: {
        stopped: { at: 1_700_000_000_000, by: "mona", why: "" },
        session: { id: "s-1", state: "stopping" },
      } satisfies Session.Stopped,
    };
  if (path === "/session/model" && s.method === "PUT")
    return { status: 200, body: { model: null, effort: "high" } };
  if (path === "/remove" && s.method === "POST")
    return { status: 200, body: { job: "job-9" } };
  if (path === "/stop" && s.method === "DELETE")
    return { status: 204, body: null };
  if (path === "/creator")
    return {
      status: 200,
      body: {
        accountId: 2 ** 40 + 77,
        creatorId: 101,
        chain: [101],
      } satisfies Agents.Adopted,
    };
  return undefined;
}

/** The Inbox's POST /messages, and GET /messages/:id for whether it was read. */
function messageInbox(s: Sent): Answer | undefined {
  if (s.path === "/messages" && s.method === "POST")
    return {
      status: 201,
      body: { messageId: "m-1" } satisfies Inbox.MessageAnswer,
    };
  if (s.path === "/messages/0a1b" && s.method === "GET")
    return {
      status: 200,
      body: {
        messageId: "0a1b",
        sentAt: Date.UTC(2026, 11, 16, 6),
        readAt: null,
      } satisfies Inbox.MessageState,
    };
  return undefined;
}

export { agentAccount, messageInbox };

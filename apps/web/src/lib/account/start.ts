// Starting an agent from its page (program design picture start-agent.html): what it should do, where
// it runs (githost's containers on its owner's Claude key, or a computer of the owner's), and the most it
// may spend. The first time, with no key yet, the key is asked for in the same form, and "Save the key
// and start" is three calls in turn: the key (auth checks it with Anthropic before keeping it), the
// budget, the start. A refusal comes back beside what it's about, with everything typed but the key
// kept; a start that fails after the key is saved says only that the agent didn't start.
//
// Bounds, in subrequests: claudeKeyState 1; startPost at most 6 (the key 2, with its owner from the
// directory; the budget 2; the start 2).

import * as ClaudeClient from "@githost/auth/claude-client";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { postedRunsOn } from "../runs-on";
import { parseGoal, type Goal } from "../sessions";
import { agentAct } from "./profile";
import { agentNamed } from "./sessions";
import { claudeRefusal, giveClaudeKey } from "./claude-key";

/** "githost": its owner's containers. Otherwise a computer's id. */
export const ON_GITHOST = "githost";

/** The cookie that remembers where the viewer last started an agent: "githost" or a computer's id. */
export const START_ON_COOKIE = "githost_start_on";

/** Whether this githost runs agents in containers, and whether the owner has a key for them. Never the key. */
export interface ClaudeKeyState {
  readonly containers: boolean;
  readonly has: boolean;
}

/**
 * The owner's Claude key as the start form needs it: whether there is one, and nothing about who gave
 * it. null where auth doesn't show it to the viewer, so the form offers computers only.
 */
export async function claudeKeyState(
  s: Services,
  accountId: number,
): Promise<ClaudeKeyState | null> {
  try {
    const answer = await s.withSeal(async (on) => {
      s.budget.spend("auth claude key");
      return ClaudeClient.getKey(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId },
      );
    });
    return { containers: answer.containers, has: answer.key !== null };
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
}

/** What the form was sent with, as it's shown again after a refusal. Never the key. */
export interface StartValues {
  readonly what: string;
  readonly goal: string;
  readonly where: string;
  readonly amount: string;
  /** "" where left as it is. */
  readonly model: string;
  readonly effort: string;
  /** A model typed by name, which goes before the one selected. */
  readonly modelName: string;
}

/** Why it didn't start, and beside which field the words go. */
export interface StartRefusal {
  readonly why: string;
  readonly at: "key" | "goal" | "amount" | "form";
  /** Anthropic was away: no fault of what was typed. */
  readonly away: boolean;
}

/** The agent, and what's left of its budget as the form showed it. */
export interface StartFor {
  readonly agent: string;
  /** What it may still spend of a budget of its own, in dollars; null with none. */
  readonly left: number | null;
}

export type StartOutcome =
  | {
      readonly started: true;
      readonly session: string | null;
      readonly where: string;
    }
  | {
      readonly started: false;
      readonly values: StartValues;
      readonly refused: StartRefusal;
      readonly status: number;
    };

/** Dollars as the form reads them: "20", "$12.50". NaN for anything else. */
export function dollars(raw: string): number {
  const t = raw.trim().replace(/^\$/, "");
  return /^\d+(\.\d{1,2})?$/.test(t) ? Number(t) : Number.NaN;
}

/** Cents up: the most it may spend, as the form offers it. */
export const centsUp = (n: number): number => Math.ceil(n * 100 - 1e-6) / 100;

/** The amount, as the button names it. */
export const amountWords = (n: number): string =>
  Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;

/**
 * The start form's POST: the key if one was pasted, then the budget, then the start. Throws what
 * isn't a refusal (a 5xx) for the page's error.
 */
export async function startPost(
  s: Services,
  to: StartFor,
  form: FormData,
): Promise<StartOutcome> {
  const field = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const values: StartValues = {
    what: field("message"),
    goal: field("goal"),
    where: field("where"),
    amount: field("amount"),
    model: field("model"),
    effort: field("effort"),
    modelName: field("model-name"),
  };
  const refuse = (refused: StartRefusal, status = 422): StartOutcome => ({
    started: false,
    values,
    refused,
    status,
  });
  const amount = dollars(values.amount);
  if (!Number.isFinite(amount) || amount <= 0)
    return refuse({
      why: "The most it may spend is a number of dollars above zero, as 20 or 12.50.",
      at: "amount",
      away: false,
    });
  if (to.left !== null && amount < centsUp(to.left) - 1e-6)
    return refuse({
      why: `${to.agent} has ${amountWords(centsUp(to.left))} of its budget left, so the most it may spend can’t be less here.`,
      at: "amount",
      away: false,
    });
  const goal: Goal | null | undefined = parseGoal(values.goal);
  if (goal === undefined)
    return refuse({
      why: "An issue is owner/repo#12, an issue file owner/repo/path/to/issue.md, either with words after it; or say what it’s for in words, up to 2,000 characters.",
      at: "goal",
      away: false,
    });
  const runsOn = postedRunsOn(form);
  if (runsOn.wrong !== null)
    return refuse({ why: `${runsOn.wrong}.`, at: "form", away: false });
  const onGithost = values.where === ON_GITHOST || values.where === "";
  const key = field("key");
  // The form asked for the key (there's none yet) and githost was chosen: it can't start without one.
  if (onGithost && key === "" && field("asked") === "1")
    return refuse({
      why: "Paste the key from Anthropic here.",
      at: "key",
      away: false,
    });
  let saved = false;
  if (onGithost && key !== "") {
    // The key is its owner's: the directory names the owner, and auth decides who may give it one.
    const found = await agentNamed(s, to.agent);
    try {
      await giveClaudeKey(s, found.ownerId, key);
      saved = true;
    } catch (e) {
      const r = claudeRefusal(e, {
        login: found.owner,
        org: found.ownerType === "Organization",
      });
      if (r === undefined) throw e;
      return r.away
        ? refuse(
            {
              why: "Anthropic didn’t answer, so the key wasn’t saved. Nothing started. Try again in a minute; what you wrote is still here.",
              at: "form",
              away: true,
            },
            503,
          )
        : refuse({ why: r.why, at: "key", away: false });
    }
  }
  const didnt = (e: HttpError): StartOutcome =>
    refuse({
      why: `${saved ? "The key is saved, but " : ""}${to.agent} didn’t start: ${e.message.replace(/\.$/, "")}.`,
      at: "form",
      away: false,
    });
  try {
    // A start takes no budget, and an agent with none runs unlimited: the budget first.
    const more = to.left === null ? amount : amount - centsUp(to.left);
    if (more > 0)
      await agentAct(s, to.agent, {
        kind: "fund",
        dollars: Math.round(more * 100) / 100,
      });
    const r = await agentAct(s, to.agent, {
      kind: "start",
      // "githost": the agent's own container, or auth's refusal saying why (no key, none here).
      runner: onGithost ? ON_GITHOST : values.where,
      goal,
      message: values.what === "" ? null : values.what,
      model: runsOn.model,
      effort: runsOn.effort,
    });
    return {
      started: true,
      session: r.session,
      where: onGithost ? ON_GITHOST : values.where,
    };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return didnt(e);
  }
}

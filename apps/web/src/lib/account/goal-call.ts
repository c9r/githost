// Answering an agent that says its goal is done, from the list it said so in (/agents, an
// organization's Agents tab): "Done", or "Not yet" with the reason it reads. One call to auth's
// POST /goal/calls, which decides who may; the page redirects back to the agent's row.
import * as GoalClient from "@githost/auth/goal-client";
import { HttpError } from "@githost/lib/http-error";
import { agentShown } from "../format";
import { formText } from "../form";
import type { Services } from "../services/request";

/** What came of an answer, for the row to say: it went, it was refused, or "Not yet" said no why. */
export type GoalCalled = "sent" | "refused" | "no-reason";

/** Whether this POST is an answer to a goal: the pages' other forms carry their own `action`. */
export const isGoalCall = (form: FormData): boolean =>
  formText(form, "action") === "goal-call";

/**
 * Sends the answer. A refusal (no longer theirs to answer, the goal gone or changed) is `refused`, said
 * on the row; anything else auth answers wrong throws.
 */
export async function callGoal(
  s: Services,
  form: FormData,
): Promise<{ readonly agent: string; readonly called: GoalCalled }> {
  const agent = formText(form, "login");
  const id = Number(formText(form, "agent"));
  const verdict = formText(form, "verdict");
  const reason = formText(form, "reason").trim();
  // The goal as the reader saw it: one set anew since then refuses the answer (409), said on the row.
  const seen = formText(form, "version");
  const version = /^\d{1,15}$/.test(seen) ? Number(seen) : null;
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    (verdict !== "done" && verdict !== "not_yet")
  )
    return { agent, called: "refused" };
  // The agent acts on the reason, so "Not yet" says why.
  if (verdict === "not_yet" && reason === "")
    return { agent, called: "no-reason" };
  try {
    await s.withSeal(async (on) => {
      s.budget.spend("auth goal call");
      return GoalClient.callGoal(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: id },
        { verdict, reason, version },
      );
    });
    return { agent, called: "sent" };
  } catch (e) {
    if (e instanceof HttpError && e.status >= 400 && e.status < 500)
      return { agent, called: "refused" };
    throw e;
  }
}

/**
 * A list page's POST and its `?answered=` (/agents, an organization's Agents tab): an answer that went
 * is a 303 back to the agent's row, opened, with `answered=`; one that didn't is the page again, saying
 * why on the row. `back` is the page's address with params, as it's open (its `before`, if any).
 */
export async function goalAnswer(
  s: Services,
  request: Request,
  url: URL,
  back: (params: Record<string, string>) => string,
): Promise<
  | { readonly redirect: string }
  | { readonly agent: string; readonly called: GoalCalled }
  | null
> {
  const before = url.searchParams.get("before");
  const at = before === null ? {} : { before };
  if (request.method !== "POST") {
    const answered = url.searchParams.get("answered");
    return answered === null ? null : { agent: answered, called: "sent" };
  }
  const form = await request.formData();
  if (!isGoalCall(form)) return null;
  const c = await callGoal(s, form);
  if (c.called !== "sent") return c;
  const owner = c.agent.slice(0, c.agent.indexOf("/"));
  return {
    redirect: `${back({ ...at, answered: c.agent })}#a-${agentShown(c.agent, owner)}`,
  };
}

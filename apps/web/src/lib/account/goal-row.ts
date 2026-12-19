// An agent's goal, acted on from its row in a list of what agents said (/agents, an organization's
// Agents tab, components/agents/GoalBeside.astro):
//
// - answering an agent that says it's done: "Done", or "Not yet" with the reason it reads (auth's
//   POST /goal/calls, one call);
// - changing its goal, or setting its next one after Done (auth's PUT /goal). A change keeps the
//   brief and the issue the goal had, which the list doesn't carry, so it reads them first (GET /goal,
//   two calls in all). A next goal is its sentence alone.
//
// auth decides who may do either. The page redirects back to the agent's row, opened.
import * as GoalClient from "@githost/auth/goal-client";
import { HttpError } from "@githost/lib/http-error";
import { agentShown } from "../format";
import { formText } from "../form";
import type { Services } from "../services/request";

/**
 * What came of an act on a goal, for its row to say: it went, it was refused, "Not yet" said no why,
 * or a goal had no words or too many.
 */
export type GoalCalled =
  | "sent"
  | "refused"
  | "no-reason"
  | "no-sentence"
  | "too-long";

/** What came of it, for whose row, with the words a refused goal had so its form keeps them. */
export interface GoalActed {
  readonly agent: string;
  readonly called: GoalCalled;
  readonly typed?: string | undefined;
}

/** How long a goal's sentence may be (auth's Goal.MAX_SENTENCE, a session's goal text). */
export const GOAL_SENTENCE_MAX = 2_000;

const accessOf = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/** The agent the form names, by id; null where it names none. */
function agentOf(form: FormData): number | null {
  const id = Number(formText(form, "agent"));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A refusal auth gives (not theirs, the goal gone or changed) said on the row; anything else throws. */
async function refusedAs<T>(
  run: () => Promise<T>,
  refused: () => GoalActed,
): Promise<GoalActed | null> {
  try {
    await run();
    return null;
  } catch (e) {
    if (e instanceof HttpError && e.status >= 400 && e.status < 500)
      return refused();
    throw e;
  }
}

/** Sends an answer: Done, or Not yet with its reason. */
async function callGoal(s: Services, form: FormData): Promise<GoalActed> {
  const agent = formText(form, "login");
  const id = agentOf(form);
  const verdict = formText(form, "verdict");
  const reason = formText(form, "reason").trim();
  // The goal as the reader saw it: one set anew since then refuses the answer (409), said on the row.
  const seen = formText(form, "version");
  const version = /^\d{1,15}$/.test(seen) ? Number(seen) : null;
  if (id === null || (verdict !== "done" && verdict !== "not_yet"))
    return { agent, called: "refused" };
  // The agent acts on the reason, so "Not yet" says why.
  if (verdict === "not_yet" && reason === "")
    return { agent, called: "no-reason" };
  const refused = await refusedAs(
    () =>
      s.withSeal(async (on) => {
        s.budget.spend("auth goal call");
        return GoalClient.callGoal(
          await accessOf(s, on),
          { accountId: id },
          // auth hears a reason with every call; "Done" is the one the button says.
          {
            verdict,
            reason: verdict === "done" && reason === "" ? "Done." : reason,
            version,
          },
        );
      }),
    () => ({ agent, called: "refused" }),
  );
  return refused ?? { agent, called: "sent" };
}

/** Sets its goal: a change keeps what the goal had besides its sentence; a next goal is the sentence alone. */
async function setGoal(s: Services, form: FormData): Promise<GoalActed> {
  const agent = formText(form, "login");
  const id = agentOf(form);
  const typed = formText(form, "sentence");
  const sentence = typed.trim().replace(/\s+/g, " ");
  const keep = formText(form, "keep") === "1";
  if (id === null) return { agent, called: "refused" };
  if (sentence === "") return { agent, called: "no-sentence", typed };
  if (sentence.length > GOAL_SENTENCE_MAX)
    return { agent, called: "too-long", typed };
  const refused = await refusedAs(
    () =>
      s.withSeal(async (on) => {
        const access = await accessOf(s, on);
        const ref = { accountId: id };
        let body = "";
        let issue = null;
        if (keep) {
          s.budget.spend("auth goal");
          const now = (await GoalClient.getGoal(access, ref)).goal;
          // A brief the reader can't read can't be kept: auth refuses whoever may set it none.
          if (now !== null && now.body === null)
            throw new HttpError({
              status: 403,
              message: "Its brief isn't yours to read",
            });
          body = now?.body ?? "";
          issue = now?.issue ?? null;
        }
        s.budget.spend("auth set goal");
        return GoalClient.setGoal(access, ref, {
          goal: { sentence, body, issue },
        });
      }),
    () => ({ agent, called: "refused", typed }),
  );
  return refused ?? { agent, called: "sent" };
}

/**
 * A list page's POST and its `?answered=` (/agents, an organization's Agents tab): an act on a goal
 * that went is a 303 back to the agent's row, opened, with `answered=`; one that didn't is the page
 * again, saying why on the row. `back` is the page's address with params, as it's open (its `before`).
 */
export async function goalAnswer(
  s: Services,
  request: Request,
  url: URL,
  back: (params: Record<string, string>) => string,
): Promise<{ readonly redirect: string } | GoalActed | null> {
  const before = url.searchParams.get("before");
  const at = before === null ? {} : { before };
  if (request.method !== "POST") {
    const answered = url.searchParams.get("answered");
    return answered === null ? null : { agent: answered, called: "sent" };
  }
  const form = await request.formData();
  const action = formText(form, "action");
  if (action !== "goal-call" && action !== "goal-set") return null;
  const c =
    action === "goal-call" ? await callGoal(s, form) : await setGoal(s, form);
  if (c.called !== "sent") return c;
  const owner = c.agent.slice(0, c.agent.indexOf("/"));
  return {
    redirect: `${back({ ...at, answered: c.agent })}#a-${agentShown(c.agent, owner)}`,
  };
}

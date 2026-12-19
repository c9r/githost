// An agent's goal, acted on from its row in a list of what agents said (/agents, an organization's
// Agents tab, components/agents/GoalBeside.astro):
//
// - answering an agent that says it's done: "Done" or "Not yet", each with a reason the agent reads
//   and the goal keeps, which auth requires (POST /goal/calls, one call);
// - changing its goal, or setting its next one after Done (auth's PUT /goal). A change keeps the
//   issue the goal had, and its brief unless the form edits it, so it reads them first (GET /goal,
//   two calls in all). A next goal is its sentence alone.
//
// auth decides who may do either. The page redirects back to the agent's row, opened.
import * as GoalClient from "@githost/auth/goal-client";
import { HttpError } from "@githost/lib/http-error";
import { agentShown } from "../format";
import { formText } from "../form";
import type { Services } from "../services/request";

/**
 * What came of an act on a goal, for its row to say: it went, it was refused, an answer said no why,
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
  /** The brief as it was written, with a change refused. */
  readonly typedBody?: string | undefined;
  /** The answer that said no why. */
  readonly verdict?: "done" | "not_yet" | undefined;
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
  // Every answer says why (auth requires it): what shows it's met, or what's missing.
  if (reason === "") return { agent, called: "no-reason", verdict };
  const refused = await refusedAs(
    () =>
      s.withSeal(async (on) => {
        s.budget.spend("auth goal call");
        return GoalClient.callGoal(
          await accessOf(s, on),
          { accountId: id },
          { verdict, reason, version },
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
  // The brief, where the form edits it (a page that read it); otherwise a change keeps it as it is.
  const written =
    formText(form, "brief") === "1" ? formText(form, "body") : null;
  const typedBody = written ?? undefined;
  if (id === null) return { agent, called: "refused" };
  if (sentence === "")
    return { agent, called: "no-sentence", typed, typedBody };
  if (sentence.length > GOAL_SENTENCE_MAX)
    return { agent, called: "too-long", typed, typedBody };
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
          body = written ?? now?.body ?? "";
          issue = now?.issue ?? null;
        }
        s.budget.spend("auth set goal");
        return GoalClient.setGoal(access, ref, {
          goal: { sentence, body, issue },
        });
      }),
    () => ({ agent, called: "refused", typed, typedBody }),
  );
  return refused ?? { agent, called: "sent" };
}

/**
 * A page's POST about a goal, and its `?answered=` (/agents, an organization's Agents tab, an agent's
 * page): one that went is a 303 to `back` with `answered=` (the page opens the goal again) and the
 * goal's place, `#a-<agent>` (a list's row) unless `at` says; one that didn't is the page again,
 * saying why beside the goal. `back` is the page's address with params, as it's open (its `before`).
 * `form` is the POST's, read once by the page (null for a GET): one about something else is null here,
 * for the page's own.
 */
export async function goalAnswer(
  s: Services,
  form: FormData | null,
  url: URL,
  back: (params: Record<string, string>) => string,
  at: (agent: string) => string = (agent) =>
    `#a-${agentShown(agent, agent.slice(0, agent.indexOf("/")))}`,
): Promise<{ readonly redirect: string } | GoalActed | null> {
  const before = url.searchParams.get("before");
  const paged = before === null ? {} : { before };
  if (form === null) {
    const answered = url.searchParams.get("answered");
    return answered === null ? null : { agent: answered, called: "sent" };
  }
  const action = formText(form, "action");
  if (action !== "goal-call" && action !== "goal-set") return null;
  const c =
    action === "goal-call" ? await callGoal(s, form) : await setGoal(s, form);
  if (c.called !== "sent") return c;
  return { redirect: `${back({ ...paged, answered: c.agent })}${at(c.agent)}` };
}

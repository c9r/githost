// An agent's goal over REST (docs/api/accounts.md, "An agent's goal"):
//
//   GET    /api/v3/users/:agent/goal           its goal, the last call on one, and may_call
//   PUT    /api/v3/users/:agent/goal           {sentence, body?, issue?}: set it anew
//   DELETE /api/v3/users/:agent/goal           clear it
//   GET    /api/v3/users/:agent/goal/history   who set, claimed and called it, newest first
//   POST   /api/v3/users/:agent/goal/claim     {evidence?, version?}: the agent says it's done
//   POST   /api/v3/users/:agent/goal/calls     {verdict, reason, version?}: its supervisor says
//
// Thin routes over auth's goal aspect at the agent's Account, on the caller's seal: the Account
// decides who may and checks the bodies. Each is the agent by login (1), the Account's route (1),
// and the people it names (1).
import type * as Goal from "@githost/auth/goal";
import * as GoalClient from "@githost/auth/goal-client";
import { namedByIds, reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { json } from "./rest-http.ts";
import { bodyOf, originOf, type RestCall } from "./rest-ops.ts";
import { access, iso, notAllowed, ref, resolve } from "./sessions-ops.ts";

type LoginOf = (id: number) => string | null;

async function loginsOf(
  call: RestCall,
  ids: readonly number[],
): Promise<LoginOf> {
  const named = await namedByIds(reads(call.env.directory), [...new Set(ids)]);
  return (id) =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? null;
}

const calledOut = (c: Goal.Called) => ({
  verdict: c.verdict,
  reason: c.reason,
  evidence: c.evidence,
  overrules: c.overrules,
});

async function viewOut(
  call: RestCall,
  view: Goal.View,
  status = 200,
): Promise<Response> {
  const { goal, lastCall } = view;
  const login = await loginsOf(call, [
    ...(goal === null ? [] : [goal.setBy]),
    ...(lastCall === null ? [] : [lastCall.by]),
  ]);
  return json(
    {
      goal:
        goal === null
          ? null
          : {
              sentence: goal.sentence,
              body: goal.body,
              issue: goal.issue,
              state: goal.state,
              state_at: iso(goal.stateAt),
              set_by: login(goal.setBy),
              set_at: iso(goal.setAt),
              version: goal.version,
              claim:
                goal.claim === null
                  ? null
                  : { at: iso(goal.claim.at), evidence: goal.claim.evidence },
            },
      last_call:
        lastCall === null
          ? null
          : {
              id: lastCall.seq,
              ...calledOut(lastCall),
              by: login(lastCall.by),
              at: iso(lastCall.at),
              version: lastCall.version,
            },
      may_call: view.mayCall,
    },
    status,
  );
}

function actOut(act: Goal.ActShown, login: LoginOf) {
  const base = {
    id: act.seq,
    event: act.kind,
    at: iso(act.at),
    by: login(act.by),
    version: act.version,
  };
  switch (act.kind) {
    case "set":
      return { ...base, goal: act.goal };
    case "claim":
      return { ...base, evidence: act.evidence };
    case "call":
      return { ...base, ...calledOut(act) };
  }
}

/** GET …/goal/history?before=&per_page=: the next page is its `Link`'s `next`. */
async function history(call: RestCall, agent: string): Promise<Response> {
  const q = call.url.searchParams;
  const numberOf = (name: string): number | null => {
    const text = q.get(name);
    if (text === null) return null;
    if (!/^\d{1,15}$/.test(text))
      throw new HttpError({
        status: 422,
        type: "invalid",
        message: name + " is a whole number",
      });
    return Number(text);
  };
  const before = numberOf("before");
  const limit = numberOf("per_page");
  const r = await resolve(call, agent, false);
  const page = await GoalClient.goalHistory(access(call, r), ref(r), {
    before,
    limit,
  });
  const login = await loginsOf(
    call,
    page.acts.map((a) => a.by),
  );
  const answer = json(page.acts.map((a) => actOut(a, login)));
  if (page.next !== null) {
    const next = new URL(call.url.pathname, originOf(call.env, call.url));
    next.searchParams.set("before", String(page.next));
    if (limit !== null) next.searchParams.set("per_page", String(limit));
    answer.headers.set("Link", "<" + next.href + '>; rel="next"');
  }
  return answer;
}

/**
 * `rest`: the path past `/goal`, as segments.
 *
 * @route GET /api/v3/users/:agent/goal
 * @route PUT /api/v3/users/:agent/goal
 * @route DELETE /api/v3/users/:agent/goal
 * @route GET /api/v3/users/:agent/goal/history
 * @route POST /api/v3/users/:agent/goal/claim
 * @route POST /api/v3/users/:agent/goal/calls
 */
async function goalRoute(
  call: RestCall,
  agent: string,
  rest: readonly string[],
): Promise<Response> {
  const m = call.request.method;
  const [what, ...more] = rest;
  if (more.length > 0) throw notFound();
  if (what === "history") {
    if (m !== "GET") throw notAllowed();
    return await history(call, agent);
  }
  if (what === undefined && m === "GET") {
    const r = await resolve(call, agent, false);
    return await viewOut(
      call,
      await GoalClient.getGoal(access(call, r), ref(r)),
    );
  }
  if (what === undefined && (m === "PUT" || m === "DELETE")) {
    const goal = m === "PUT" ? await bodyOf(call.request) : null;
    const r = await resolve(call, agent, true);
    const set = await GoalClient.setGoal(access(call, r), ref(r), { goal });
    return m === "PUT"
      ? await viewOut(call, set)
      : new Response(null, { status: 204 });
  }
  if (what === "claim" || what === "calls") {
    if (m !== "POST") throw notAllowed();
    const body = await bodyOf(call.request);
    const r = await resolve(call, agent, true);
    return what === "claim"
      ? await viewOut(
          call,
          await GoalClient.claimGoal(access(call, r), ref(r), body),
        )
      : await viewOut(
          call,
          await GoalClient.callGoal(access(call, r), ref(r), body),
          201,
        );
  }
  if (what === undefined) throw notAllowed();
  throw notFound();
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

export { goalRoute };

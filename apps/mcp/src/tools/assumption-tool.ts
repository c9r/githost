// `correct_assumption`: put right one thing an agent said it was assuming, in a sentence of your own.
// It's what the guess's page does for a person (web decisions/assumption.astro): the sentence is kept
// as a decision file of yours on the default branch (@githost/lib/assumption answerFile), the commit
// yours, and githost takes it to the agent as it does an answer to a question. A supervising agent is
// as likely to know better as a person is, and it can't use the page.
import {
  SAID_MAX,
  answerFile,
  answerPath,
  beliefKey,
  type BeliefRef,
} from "@githost/lib/assumption";
import { becauseOf } from "@githost/lib/front-matter";
import { HttpError } from "@githost/lib/http-error";
import * as AnswersClient from "@githost/repo/answers-client";
import * as CommitsClient from "@githost/repo/commits-client";
import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
import { CODE_PURPOSE } from "./code-tools.ts";
import {
  COLLAB_PURPOSE,
  S,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import { decisionPage, untilRecorded } from "./decision-tools.ts";
import {
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const NAME = "correct_assumption";

const AGENT =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const refused = (status: number, msg: string, more: object = {}): ToolResult =>
  toolResult(true, { status, error: msg, ...more }, NAME + ": " + msg);

/** A whole number from 1, or undefined. */
function count(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;
}

/** The status as this repository keeps it; undefined where it has no copy, or the caller can't read it. */
async function statusHere(
  ctx: ToolContext,
  repoId: number,
  ref: Said.Ref,
): Promise<Said.Val | undefined> {
  try {
    return await ctx.call(
      "repo",
      (token) => SaidClient.get(collab(ctx, token), repoId, ref),
      COLLAB_PURPOSE,
    );
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return undefined;
    throw e;
  }
}

const correctAssumption: Tool = {
  name: NAME,
  title: "Correct an assumption",
  description:
    "Put right one thing an agent said it was assuming, in one sentence of your own: as a person does on the guess's page. `statuses` lists what agents said here, each status with its `id` and its `assuming` list. Name the agent, the status's id, and which belief (from 1). Your sentence is kept, in your words and under your name, as a decision file on the default branch, committed as you. githost takes it to the agent, which is asked to find whose work rests on what it assumed and to tell them, and to say where it looked. Only a status that names an issue in this repository can be answered here. A belief already answered is refused: its page is returned, where you can change the answer. Returns the answer's page, where who has been told and what they said back will show.",
  inputSchema: object(
    {
      repo: S.repo,
      agent: {
        type: "string",
        description: "The agent that was assuming it, owner/name.",
      },
      status: {
        type: "integer",
        minimum: 1,
        description: "The status's `id`, from `statuses`.",
      },
      belief: {
        type: "integer",
        minimum: 1,
        description: "Which of the status's `assuming`, counting from 1.",
      },
      said: {
        type: "string",
        maxLength: SAID_MAX,
        description:
          "What's so instead, and why if it helps: one sentence, in your own words. The agent reads it as you wrote it.",
      },
    },
    ["repo", "agent", "status", "belief", "said"],
  ),
  annotations: {
    title: "Correct an assumption",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [CODE_PURPOSE],
  // The directory batch, the status, what was said to it already, the commit, and the record read
  // back at most RECORD_READS (3) times.
  bound: 7,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const agent = (str(a, "agent") ?? "").replace(/^@/, "");
    const statusId = count(a["status"]);
    const n = count(a["belief"]);
    const said = becauseOf(str(a, "said"));
    if (!AGENT.test(agent))
      return badArguments("agent is an agent's owner/name");
    if (statusId === undefined)
      return badArguments("status is a status's id, from `statuses`");
    if (n === undefined) return badArguments("belief counts from 1");
    if (said === undefined) return badArguments("said is your sentence");
    if (said.length > SAID_MAX)
      return badArguments(
        "said is at most " + String(SAID_MAX) + " characters",
      );
    const names = await resolve(ctx, r.owner, r.name, [agent]);
    if (isResult(names)) return names;
    const who = names.agents.get(agent.toLowerCase());
    if (who === undefined) return refused(404, "no agent " + agent);
    const repoId = names.repo.id;
    const ref: BeliefRef = { agent: who.login, status: statusId, n };
    const [status, answers] = await Promise.all([
      statusHere(ctx, repoId, { homeId: who.ownerId, statusId }),
      ctx.call(
        "repo",
        (token) =>
          AnswersClient.about(collab(ctx, token), repoId, [beliefKey(ref)]),
        COLLAB_PURPOSE,
      ),
    ]);
    // Answering from here shows the belief to whoever reads this repository: a status kept only in the
    // agent's home, or about another repository, is answered where it's already read.
    if (status === undefined || status.agentId !== who.id)
      return refused(
        404,
        "no status " +
          String(statusId) +
          " of " +
          who.login +
          " about work in " +
          r.owner +
          "/" +
          r.name,
      );
    if (status.removed !== null)
      return refused(
        409,
        "that status was removed, so there's nothing left to answer",
      );
    const belief = status.assuming[n - 1];
    if (belief === undefined)
      return refused(
        404,
        "status " +
          String(statusId) +
          " lists " +
          String(status.assuming.length) +
          " beliefs",
        { assuming: status.assuming },
      );
    const answered = answers[0];
    if (answered !== undefined)
      return refused(
        409,
        "that's answered already: change the answer on its page",
        {
          path: answered.path,
          page: decisionPage(ctx, names, answered.path),
        },
      );
    const { issue } = status;
    const issueFile =
      issue !== null && "path" in issue ? issue.path : undefined;
    const path = answerPath(ref, belief, issueFile);
    const done = await ctx.call("repo", (token) =>
      CommitsClient.commitFiles(collab(ctx, token), repoId, {
        message: `Answered: ${belief.length > 60 ? `${belief.slice(0, 59).trimEnd()}…` : belief}`,
        edits: [
          {
            path,
            content: answerFile(
              ref,
              belief,
              status.at,
              ctx.principal.login,
              said,
            ),
            base: null,
          },
        ],
      }),
    );
    const page = decisionPage(ctx, names, path);
    const recorded = await untilRecorded(ctx, names, path, done.blobs[path]);
    return toolResult(
      false,
      {
        path,
        assuming: belief,
        said,
        agent: who.login,
        commit: done.commit,
        page,
        recorded,
      },
      "Sent to " + who.login + ": " + page,
    );
  },
};

export { correctAssumption };

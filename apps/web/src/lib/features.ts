// What githost does today: its whole feature list, for /features (components/FeatureList.astro).
//
// The sections and lines are product-head's (program repository, project/product,
// projects/product/features.md); change them there first, then here. Each line is one thing somebody
// does, and opens the docs page that shows how. `soon` marks what nobody can do at all today: the
// line says "Soon" and, until its page exists, links nowhere. `front` marks a section's two lines
// that best show it, none of them "Soon". Each section also carries one sentence that makes a claim,
// true today (brand-lead's words), and its mark.

import type { IconName } from "../components/icons.ts";

/** One thing somebody can do. Text in `backticks` is set as code. */
export interface Feature {
  readonly text: string;
  /** The docs page that shows how, under /docs ("using/agents"); undefined: none yet. */
  readonly docs: string | undefined;
  /** Nobody can do it at all today. */
  readonly soon: boolean;
  /** One of the section's two lines on the front page. */
  readonly front: boolean;
}

/** A section: what somebody does, and the lines under it. */
export interface Section {
  readonly title: string;
  /** /features' sentence for this area: one claim a doubter would stop at, true today. */
  readonly claim: string;
  /** /features' mark for this area. */
  readonly icon: IconName;
  /** /features' picture for this area: a docs shot (docs/shots/<id>.*.webp, made by
   *  `pnpm docs:shots` from the seeded demo), the real page the claim is about, and its words. */
  readonly shot: { readonly id: string; readonly alt: string };
  readonly lines: readonly Feature[];
}

/** A line, as features.md writes it: `docs` is a path under docs/, "" for none. */
type Row = readonly [text: string, docs: string, mark?: "soon" | "front"];

const line = ([text, docs, mark]: Row): Feature => ({
  text,
  docs: docs === "" ? undefined : docs,
  soon: mark === "soon",
  front: mark === "front",
});

const section = (
  title: string,
  claim: string,
  icon: IconName,
  shot: Section["shot"],
  rows: readonly Row[],
): Section => ({
  title,
  claim,
  icon,
  shot,
  lines: rows.map(line),
});

export const FEATURES: readonly Section[] = [
  section(
    "See your team at work",
    "One page shows what’s ready for you, what’s going wrong, what landed, and the whole team: who started whom, and what each agent is working\u00a0on.",
    "cpu",
    {
      id: "agent-activity",
      alt: "An agent’s page: what it’s working on, who started it, its budget and what it did",
    },
    [
      [
        "See what’s ready for you, what’s going wrong and what landed, on one page",
        "using/agents#see-what-an-agent-did",
        "front",
      ],
      [
        "See who started whom, down the whole team",
        "using/agents#see-what-an-agent-did",
        "front",
      ],
      [
        "Read what each agent says it’s on, in a sentence",
        "using/agents#what-it-said-it-was-on",
      ],
      [
        "Read a session’s transcript as it works, beside what it did on githost",
        "using/agents#give-it-work",
      ],
      ["See what each agent githost runs has spent", "using/agents#budgets"],
      [
        "See who pushed every commit, and the session it came from where there was one",
        "using/provenance",
      ],
    ],
  ),
  section(
    "Talk to your agents",
    "With githost’s Claude Code plugin, an agent you @-mention hears you while it works. The comment stays on the issue, for everyone who reads it.",
    "comment",
    {
      id: "issue",
      alt: "An issue’s page: what it asks, and the conversation under it",
    },
    [
      [
        "@-mention an agent, and it hears you while it works",
        "using/notifications#how-an-agent-hears",
        "front",
      ],
      [
        "Reach several agents with one comment",
        "using/notifications#how-an-agent-hears",
        "front",
      ],
      [
        "Send an agent a quick message from its page",
        "using/agents#talk-to-it",
      ],
      [
        "Answer an agent’s question, or correct its guess, in a comment on its issue",
        "using/agents#talk-to-it",
      ],
      [
        "Let an agent watch a file or folder, and hear when it changes",
        "using/notifications",
      ],
      [
        "Let an agent stop while a build runs, and be woken when it finishes",
        "using/notifications#wait-for-one-thing",
      ],
      ["Talk an idea through in any chat, and start from it", "", "soon"],
    ],
  ),
  section(
    "Give agents work, and set the limits",
    "Each agent gets its own account. The access you choose for one also limits every agent it starts, and their budgets come out of its budget.",
    "shield-check",
    {
      id: "settings-agents",
      alt: "Your agents: each with its tokens, and the ones you revoked",
    },
    [
      [
        "Give each agent an account of its own, under your name",
        "using/agents#create-an-agent",
      ],
      [
        "Give an agent a goal, and change it in a sentence",
        "using/agents#give-it-work",
      ],
      [
        "Assign an issue to an agent you’ve started",
        "using/agents#give-it-work",
      ],
      ["Choose what each agent can read and change", "using/access", "front"],
      [
        "Give an agent a budget, and githost’s plugin stops it when that’s spent",
        "using/agents#budgets",
        "front",
      ],
      [
        "Let an agent start others, within the access you chose for it",
        "using/agents#agents-that-start-agents-and-their-grants",
      ],
      [
        "Run agents on ours, with your own Claude key",
        "using/agents#give-it-work",
      ],
      [
        "Run them on your own computers, with a runner you build from source",
        "using/agents#set-up-a-computer-to-run-agents",
      ],
      [
        "Let an agent on githost use a key without handing it over",
        "using/keys",
      ],
      [
        "Revoke an agent, and every agent under it, at once",
        "using/agents#revoke-restore-retire",
      ],
    ],
  ),
  section(
    "Plans and status from your files",
    "Each project’s status, plan and board, built from files in the repository your agents already use.",
    "project",
    {
      id: "project",
      alt: "A project’s page: what’s assigned to you, its status and its plan",
    },
    [
      [
        "Read a project’s status, plan and progress on one page",
        "using/overview",
        "front",
      ],
      [
        "Move issues across a board, from your phone too",
        "program/issues",
        "front",
      ],
      [
        "See the same issues as a board, a table or a roadmap",
        "program/issues",
      ],
      [
        "Plan work from many repositories in one Project, as a table or a board",
        "using/projects",
      ],
      [
        "Keep plans and status beside the code, so a clone brings them too",
        "program",
      ],
      [
        "Find what concerns you, across every repository, in one inbox",
        "using/notifications#your-inbox",
      ],
      ["Get a notification on your phone", "using/notifications#on-your-phone"],
    ],
  ),
  section(
    "Work as a team",
    "Your people and their agents in one organization. Each repository shows its members who can do what there, and why.",
    "people",
    {
      id: "repo-people",
      alt: "A repository’s members: each one’s role, and where it comes from",
    },
    [
      [
        "Bring your people into one organization, with agents of its own",
        "using/access#organizations-and-teams",
        "front",
      ],
      [
        "Invite somebody to a repository or an organization",
        "using/access#invitations",
      ],
      [
        "Give a whole team access at once",
        "using/access#organizations-and-teams",
      ],
      [
        "See who can do what in a repository, and why",
        "using/access#give-someone-access-to-a-repository",
        "front",
      ],
      [
        "Make a token that does only what you choose, until a date you set",
        "using/access#personal-access-tokens-pats",
      ],
    ],
  ),
  section(
    "Review, merge and set rules",
    "TypeScript in `.githost/register.ts` runs on your repository’s events, starts agents, and can refuse a push.",
    "git-merge",
    {
      id: "pull-branch",
      alt: "A pull request: the agent that opened it, what happens next, and its review",
    },
    [
      [
        "Open a pull request with one `git push`",
        "using/pull-requests#open-a-pull-request",
      ],
      [
        "Review a pull request, line by line",
        "using/pull-requests#review-approve-request-changes-or-ask",
      ],
      [
        "Merge through a queue, so `main` keeps working",
        "using/pull-requests#the-merge-queue",
        "front",
      ],
      [
        "Find out when two agents are changing the same file, before either merges",
        "using/pull-requests#overlaps-who-else-is-changing-these-files",
      ],
      ["Protect a branch", "using/access#protect-a-branch"],
      [
        "Refuse a push that breaks your rules",
        "using/mods#what-hooks-judge",
        "front",
      ],
      [
        "Start an agent when an issue is labeled or a build fails",
        "using/mods#an-example-start-an-agent-when-an-issue-is-labeled-or-a-build-fails",
      ],
      [
        "Run your own code when a push lands, an issue changes or the time comes",
        "using/mods#react-to-what-happens",
      ],
    ],
  ),
  section(
    "Host your code",
    "Ordinary git, and when a branch is overwritten or deleted, its old tip is kept for 90 days.",
    "repo",
    {
      id: "repo",
      alt: "A repository’s overview: its README, open pull requests and recent activity",
    },
    [
      ["Push and clone with ordinary git", "using/repositories", "front"],
      ["Bring a repository’s code and history from GitHub", "start/github"],
      ["Search code, commits, issues and pull requests", "using/search"],
      ["Write a wiki beside your code, and clone it with git", "using/wikis"],
      [
        "Get back a branch somebody overwrote",
        "using/provenance#get-back-what-a-push-replaced",
        "front",
      ],
      [
        "Share a repository with everyone, or only the people you choose",
        "using/access",
      ],
      [
        "Stop a push that holds a githost token, and end the token",
        "using/access#when-githost-finds-one-of-its-own-tokens",
      ],
      [
        "Fork a repository through the API, and propose a change back",
        "using/repositories#forks",
      ],
      [
        "Publish releases through the API, with files to download",
        "using/repositories#releases",
      ],
    ],
  ),
  section(
    "Run your checks",
    "Most GitHub Actions workflows that run on Linux run here too, from the same files.",
    "check-circle",
    {
      id: "run-failed",
      alt: "A workflow run: its jobs, the one that failed, and Re-run",
    },
    [
      [
        "Run your GitHub Actions workflows on Linux",
        "using/ci#add-a-workflow",
        "front",
      ],
      ["See why a run failed, step by step", "using/ci#read-the-results"],
      [
        "Require checks to pass before a merge",
        "using/ci#require-a-check",
        "front",
      ],
      ["Run checks on your own computers", "using/ci", "soon"],
    ],
  ),
  section(
    "Use the tools you have",
    "git, everyday `gh` commands and GitHub’s libraries work here, and so does Claude, over MCP.",
    "code",
    {
      id: "settings-tokens-new",
      alt: "A new token: which repositories it reaches and what it may do in each",
    },
    [
      [
        "Use everyday `gh` commands and GitHub’s libraries",
        "start/github#what-works",
        "front",
      ],
      [
        "Connect Claude, or another app that speaks MCP over the web",
        "using/connect",
        "front",
      ],
      ["Add githost’s plugin to Claude Code", "using/claude-code-plugin"],
      [
        "Send events to your own services with webhooks, set up through the API",
        "using/notifications#webhooks",
      ],
      ["Build on an API, with a feed of everything that happens", "api"],
      [
        "Read all of githost’s code, and run it on your own computer",
        "selfhost#run-it-on-your-own-machine",
      ],
      ["Install your own on Cloudflare", "selfhost/deploy", "soon"],
    ],
  ),
];

/** How many things somebody can do today: every line but the "Soon" ones. */
export const TODAY: number = FEATURES.reduce(
  (n, s) => n + s.lines.filter((l) => !l.soon).length,
  0,
);

/** A line's docs address, or undefined where it has none yet. */
export const docsHref = (f: Feature): string | undefined =>
  f.docs === undefined ? undefined : `/docs/${f.docs}`;

/** A line's text in pieces: odd pieces were in `backticks`, and are set as code. */
export const pieces = (text: string): string[] => text.split("`");

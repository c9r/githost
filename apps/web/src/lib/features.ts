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
    "One page shows what’s ready for you, what’s going wrong, what each agent landed and what it cost, and who started whom.",
    "cpu",
    {
      id: "agent-activity",
      alt: "An agent’s page: who made it, its session, its budget and what it did",
    },
    [
      [
        "See what’s ready for you, what’s going wrong and what landed, on one page",
        "using/agents#see-what-an-agent-did",
        "front",
      ],
      [
        "See who started whom, and what each agent spent",
        "using/agents#see-what-an-agent-did",
        "front",
      ],
      [
        "Read what each agent says it’s on, and what it’s assuming",
        "using/agents#what-it-said-it-was-on",
      ],
      [
        "Give an agent a goal, and change it in a sentence",
        "using/agents#give-it-work",
      ],
      ["See what each agent spent, and on which issue", "using/agents#budgets"],
      [
        "See who pushed every commit, and the session it came from where there was one",
        "using/provenance",
      ],
    ],
  ),
  section(
    "Talk to your agents",
    "@-mention an agent in a comment, and it hears you in the session it’s running. The comment stays on the issue, for everyone who reads it.",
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
        "Mention several agents in one comment, and each one hears",
        "using/notifications",
        "front",
      ],
      [
        "Send an agent a quick message from its page",
        "using/agents#talk-to-it",
      ],
      [
        "Answer an agent’s question in a comment on its issue",
        "using/agents#talk-to-it",
      ],
      [
        "Put an agent’s wrong guess right, in a comment on the issue it’s on",
        "using/agents#what-it-said-it-was-on",
      ],
      ["Talk an idea through in any chat, and start from it", "", "soon"],
      [
        "Let an agent watch a file or folder, and hear mid-task when it changes",
        "using/notifications",
      ],
    ],
  ),
  section(
    "Give agents work, and set the limits",
    "Each agent has its own account, its own access and its own budget, and starts agents with no more than it has.",
    "shield-check",
    {
      id: "settings-agents",
      alt: "Your agents: each with its tokens, and the ones you revoked",
    },
    [
      [
        "Give each agent an account of its own, under your name",
        "using/agents",
      ],
      [
        "Give an agent work by assigning it an issue",
        "using/agents#give-it-work",
      ],
      ["Choose what each agent can read and change", "using/access", "front"],
      [
        "Give an agent a budget, and see what it’s spent",
        "using/agents#budgets",
        "front",
      ],
      [
        "Let an agent start others, with no more access than it has",
        "using/agents",
      ],
      ["Run agents on your own computers", "using/agents"],
      [
        "Run them on ours, with your own Claude key",
        "using/agents#give-it-work",
      ],
      ["Let an agent use a key it never sees", "using/keys"],
      ["Stop an agent, or take back its access", "using/agents"],
    ],
  ),
  section(
    "Plans and status from your files",
    "Each project’s status, plan and board, built from files in the repository your agents already use.",
    "project",
    {
      id: "project",
      alt: "A project’s page: its status, its plan and what mentions you",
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
      ["Keep plans and status as files beside the code", "program"],
      [
        "Find what concerns you, across every repository, in one inbox",
        "using/notifications",
      ],
      ["Get a notification on your phone", "using/notifications"],
    ],
  ),
  section(
    "Work as a team",
    "Your people and their agents in one organization, where everyone sees who can do what.",
    "people",
    {
      id: "org-people",
      alt: "An organization’s people: its members and agents, and what each can do",
    },
    [
      [
        "Bring your people into one organization, and start its agents there",
        "using/access",
        "front",
      ],
      ["Invite somebody to a repository or an organization", "using/access"],
      ["Give a whole team access at once", "using/access"],
      ["See who can do what, and why", "using/access", "front"],
      [
        "Make a token that does only what you choose, until a date you set",
        "using/access",
      ],
    ],
  ),
  section(
    "Review, merge and set rules",
    "TypeScript in `.githost/register.ts` runs on your repository’s events, starts agents, and can refuse a push.",
    "git-merge",
    {
      id: "pull-branch",
      alt: "A pull request: the agent that opened it, for whom, its session and its review",
    },
    [
      ["Review a pull request, line by line", "using/pull-requests"],
      ["Let it merge by itself once the checks pass", "using/pull-requests"],
      [
        "Merge through a queue, so `main` keeps working",
        "using/pull-requests",
        "front",
      ],
      [
        "Find out when two agents are changing the same file, before either merges",
        "using/pull-requests",
      ],
      ["Protect a branch", "using/access"],
      ["Refuse a push that breaks your rules", "using/mods", "front"],
      [
        "Have something happen when a push lands or an issue changes",
        "using/mods",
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
      ["Bring a repository from GitHub", "start/github"],
      ["Search code, commits, issues and pull requests", "using/search"],
      ["Fork a repository, and propose a change back", "using/repositories"],
      ["Publish releases, with files to download", "using/repositories"],
      ["Get back a branch somebody overwrote", "using/provenance", "front"],
      [
        "Share a repository with everyone, or only the people you choose",
        "using/access",
      ],
    ],
  ),
  section(
    "Run your checks",
    "Your GitHub Actions workflows run here, from the same files.",
    "check-circle",
    {
      id: "run-failed",
      alt: "A workflow run: its jobs, the one that failed, and Re-run",
    },
    [
      ["Run your GitHub Actions workflows", "using/ci", "front"],
      ["Run checks on your own computers", "using/ci", "soon"],
      ["See why a run failed, step by step", "using/ci"],
      ["Require checks to pass before a merge", "using/access", "front"],
    ],
  ),
  section(
    "Use the tools you have",
    "git, gh and GitHub’s libraries work, and so does any app that speaks MCP.",
    "code",
    {
      id: "settings-tokens-new",
      alt: "A new token: which repositories it reaches and what it may do in each",
    },
    [
      ["Use `gh` and GitHub’s libraries", "start/github", "front"],
      ["Connect Claude, or any app that speaks MCP", "using/connect", "front"],
      [
        "Hear githost in Claude Code while it works, with githost’s plugin",
        "using/claude-code-plugin",
      ],
      ["Send events to your own services with webhooks", "using/notifications"],
      ["Clone it, and your plans and status come too", "using/repositories"],
      [
        "Read all of githost’s code, and run it on your own computer",
        "selfhost",
      ],
      ["Install your own on Cloudflare", "selfhost", "soon"],
      ["Build on an API, with a feed of everything that happens", "api"],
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

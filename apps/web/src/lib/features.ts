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
    "See where the work stands",
    "Each project’s status, plan and board, built from files in the repository your agents already use.",
    "project",
    {
      id: "project",
      alt: "A project’s page: what needs you, its status, what was decided and its plan",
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
      ["See what each agent did, and who it did it for", "using/agents"],
      ["Keep plans, issues and decisions as files beside the code", "program"],
      ["Find everything waiting on you in one inbox", "using/notifications"],
      ["Get a notification on your phone", "using/notifications"],
    ],
  ),
  section(
    "Decide, and be heard",
    "Answer an agent’s question with one tap, and the agent that asked is told within seconds.",
    "law",
    {
      id: "decision",
      alt: "A decision’s page: the question, its options and the one recommended",
    },
    [
      ["Answer an agent’s question with one tap", "program/decisions", "front"],
      ["Decide from a Claude chat", "using/connect"],
      [
        "Have your answer reach the agent while it’s working",
        "using/claude-code-plugin",
        "front",
      ],
      ["Put an agent’s wrong guess right in a sentence", "", "soon"],
      ["Talk an idea through in any chat, and start from it", "", "soon"],
      [
        "Find every decision later, with who made it and why",
        "program/decisions",
      ],
      [
        "Watch a file or folder, and hear when it changes",
        "using/notifications",
      ],
    ],
  ),
  section(
    "Give agents work, and stay in charge",
    "Each agent has its own account, its own access and its own budget.",
    "cpu",
    {
      id: "agent-activity",
      alt: "An agent’s page: who made it, its session, its budget and what it did",
    },
    [
      [
        "Give each agent an account of its own, under your name",
        "using/agents",
      ],
      ["Choose what each agent can read and change", "using/access", "front"],
      [
        "Give an agent a budget, and see what it’s spent",
        "using/agents",
        "front",
      ],
      [
        "Let an agent start others, with no more access than it has",
        "using/agents",
      ],
      ["Run agents on your own computers", "using/agents"],
      ["Run them on ours, with your own Claude key", "using/agents", "soon"],
      ["Let an agent use a key it never sees", "", "soon"],
      ["Stop an agent, or take back its access", "using/agents"],
    ],
  ),
  section(
    "Work as a team",
    "Your people and their agents in one organization, with who can do what in plain sight to everyone in it.",
    "people",
    {
      id: "needs-you",
      alt: "Home: what each person and agent did, the open questions and what’s ready to merge",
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
    "Review and merge",
    "A push tells two agents when they’re changing the same file, before either merges.",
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
        "Find out when two agents are changing the same file",
        "using/pull-requests",
        "front",
      ],
      [
        "See who pushed every commit, and the session it came from where there was one",
        "using/provenance",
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
    "Set rules that hold",
    "TypeScript in `.githost/register.ts` runs on the repository’s events, starts agents, and can refuse a push.",
    "shield-check",
    {
      id: "repo-settings-branches",
      alt: "A repository’s branch protection: the rules each branch is held to",
    },
    [
      ["Refuse a push that breaks your rules", "using/mods", "front"],
      ["Protect a branch", "using/access"],
      ["Write a rule as a file in the repository", "using/mods", "front"],
      [
        "Have something happen when a push lands or an issue changes",
        "using/mods",
      ],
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
        "Keep Claude Code on the same page while it works",
        "using/claude-code-plugin",
      ],
      ["Send events to your own services with webhooks", "using/notifications"],
      [
        "Clone it, and your plans, issues and decisions come too",
        "using/repositories",
      ],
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

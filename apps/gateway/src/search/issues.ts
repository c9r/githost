// Issue and pull request search's shapes: a result row (the Repo DO's own tables answer the query:
// src/search/repo.ts) and the mentions an issue's text makes. The Search DO that kept a copy of
// these documents was deleted in v0.3.0.

export interface IssueRow {
  repo: string;
  number: number;
  pull: number;
  title: string;
  body: string;
  author: string;
  state: string;
  state_reason: string | null;
  merged: number;
  draft: number;
  labels: { name: string; color: string }[];
  assignees: string[];
  comments: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  merged_at: number | null;
}

/** `@login` mentions in text, lowercased (GitHub's login characters, plus our `-<suffix>`). */
export function mentionsIn(text: string): string[] {
  const out = new Set<string>();
  for (const [, login] of text.matchAll(
    /(?:^|[^\w@/.-])@([A-Za-z0-9][A-Za-z0-9_-]{0,98})/g,
  ))
    if (login !== undefined) out.add(login.toLowerCase());
  return [...out];
}

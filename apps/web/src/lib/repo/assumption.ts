// Putting right something an agent said it was assuming. What the person says is kept as a decision
// file of theirs (docs/program/decisions.md): the belief is its heading, their sentence its answer,
// and `assumed_by:` and `status:` say whose belief it was and where it was said. So it has a page, a
// history and a place in the project like any other answer, and reaches the agent the same way.
import { BECAUSE_MAX, yamlValue } from "@githost/lib/front-matter";

/** One belief: the agent (`owner/name`), its status, and which of that status's beliefs, from 1. */
export interface BeliefRef {
  readonly agent: string;
  readonly status: number;
  readonly n: number;
}

/** The longest a person's sentence may be: what front matter keeps of a value. */
export const SAID_MAX = BECAUSE_MAX;

const AGENT =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

/** The page where `ref` is put right, in the repository its answer is kept in. */
export const assumptionPath = (repo: string, ref: BeliefRef): string =>
  `/${repo}/decisions/assumption?${new URLSearchParams({ agent: ref.agent, status: String(ref.status), belief: String(ref.n) })}`;

/** The belief an address names; undefined when it doesn't name one. */
export function beliefRefOf(q: URLSearchParams): BeliefRef | undefined {
  const agent = q.get("agent") ?? "";
  const status = q.get("status") ?? "";
  const n = q.get("belief") ?? "";
  if (
    !AGENT.test(agent) ||
    !/^[1-9]\d{0,14}$/.test(status) ||
    !/^[1-9]\d?$/.test(n)
  )
    return undefined;
  return { agent, status: Number(status), n: Number(n) };
}

/** The belief as repo's answers name it (AnswersClient.about). */
export const beliefKey = (ref: BeliefRef): string =>
  `${ref.agent.toLowerCase()}#${ref.status}.${ref.n}`;

/**
 * Where to go once it's sent: the page whose box it was written in, when the form names one here.
 * Undefined for anything that isn't a path on this site.
 */
export function backOf(v: FormDataEntryValue | null): string | undefined {
  if (typeof v !== "string" || !/^\/(?![/\\])[\x21-\x7e]*$/.test(v))
    return undefined;
  return v.includes("\\") ? undefined : v;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Where an answer to `ref` is kept: one belief, one file, so saying it twice edits the first. An issue
 * kept as a file says which project it's in (`web/issues/x.md`); otherwise it's the repository's own.
 */
export function answerPath(
  ref: BeliefRef,
  belief: string,
  issueFile: string | undefined,
): string {
  const at = issueFile === undefined ? -1 : issueFile.lastIndexOf("issues/");
  const project = at > 0 ? (issueFile ?? "").slice(0, at) : "";
  const words = belief
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
  const name = (AGENT.exec(ref.agent)?.[2] ?? "agent").toLowerCase();
  return `${project}decisions/${words === "" ? "" : `${words}-`}${name}-${ref.status}-${ref.n}.md`;
}

/** The file: the belief as the agent wrote it, and what `by` says to it, as they wrote that. */
export function answerFile(
  ref: BeliefRef,
  belief: string,
  at: number,
  by: string,
  said: string,
): string {
  return [
    "---",
    `assumed_by: ${ref.agent}`,
    `status: ${ref.status}.${ref.n}`,
    `for: ${by}`,
    `decided: ${yamlValue(oneLine(said))}`,
    "---",
    `# ${oneLine(belief)}`,
    "",
    `${ref.agent} was assuming this on ${new Date(at).toISOString().slice(0, 10)}.`,
    "",
  ].join("\n");
}

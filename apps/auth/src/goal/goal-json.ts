// The goal aspect's JSON columns, read back without casts: each reader builds its value from what it
// checked, and throws on one this aspect didn't write.
import * as Session from "../session/session.ts";
import * as Goal from "./goal.ts";

const { isRecord } = Session;
const malformed = (what: string): Error =>
  new Error("goal row: malformed " + what);

function parse(text: string, what: string): Readonly<Record<string, unknown>> {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw malformed(what);
  return value;
}

const int = (value: unknown, what: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw malformed(what);
  return value;
};
const str = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw malformed(what);
  return value;
};

function issueOf(value: unknown): Goal.Issue | null {
  if (value === null) return null;
  if (!isRecord(value)) throw malformed("issue");
  const repository = str(value.repository, "issue");
  return value.path === undefined
    ? { repository, number: int(value.number, "issue") }
    : { repository, path: str(value.path, "issue") };
}

function evidenceOf(value: unknown): Goal.Evidence[] {
  if (!Array.isArray(value)) throw malformed("evidence");
  return value.map((e: unknown) => {
    const kind = Goal.EVIDENCE_KINDS.find((k) => isRecord(e) && e.kind === k);
    if (!isRecord(e) || kind === undefined) throw malformed("evidence");
    return { kind, ref: str(e.ref, "evidence") };
  });
}

function calledOf(v: Readonly<Record<string, unknown>>): Goal.Called {
  if (v.verdict !== "done" && v.verdict !== "not_yet") throw malformed("call");
  return {
    verdict: v.verdict,
    reason: str(v.reason, "call"),
    evidence: evidenceOf(v.evidence),
    overrules: v.overrules === null ? null : int(v.overrules, "call"),
  };
}

const issue = (text: string | null): Goal.Issue | null =>
  text === null ? null : issueOf(parse(text, "issue"));

function claim(text: string | null): Goal.Claim | null {
  if (text === null) return null;
  const v = parse(text, "claim");
  return { at: int(v.at, "claim"), evidence: evidenceOf(v.evidence) };
}

function lastCall(text: string | null): Goal.LastCall | null {
  if (text === null) return null;
  const v = parse(text, "call");
  return {
    ...calledOf(v),
    seq: int(v.seq, "call"),
    by: int(v.by, "call"),
    at: int(v.at, "call"),
    version: int(v.version, "call"),
  };
}

/** What an act says, by its row's kind. */
function said(kind: Goal.Act["kind"], text: string): Goal.ActSaid {
  const v = parse(text, "act");
  if (kind === "call") return { kind, ...calledOf(v) };
  if (kind === "claim") return { kind, evidence: evidenceOf(v.evidence) };
  if (v.goal === null) return { kind, goal: null };
  if (!isRecord(v.goal)) throw malformed("act");
  return {
    kind,
    goal: {
      sentence: str(v.goal.sentence, "act"),
      body: str(v.goal.body, "act"),
      issue: issueOf(v.goal.issue),
    },
  };
}

function rest(text: string): Session.Rest {
  const v = parse(text, "rest");
  const { as, on, personOnly } = v;
  if (
    (as !== "waiting" && as !== "idle" && as !== "stalled") ||
    !Array.isArray(on) ||
    typeof personOnly !== "boolean"
  )
    throw malformed("rest");
  return {
    as,
    on: on.map((k: unknown) => str(k, "rest")),
    personOnly,
    at: int(v.at, "rest"),
    wakeAt: v.wakeAt === null ? null : int(v.wakeAt, "rest"),
    wakeMessage: v.wakeMessage === null ? null : int(v.wakeMessage, "rest"),
  };
}

export { claim, issue, lastCall, rest, said };

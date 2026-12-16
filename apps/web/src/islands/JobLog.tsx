// A job's log, step by step. The job page renders this on the server (all of it, without
// JavaScript); while the job runs it hydrates and tails the log: GET <page>/live?after=<part>
// (pages/[owner]/[repo]/actions/jobs/[id]/live.ts: same origin, session cookie) every couple of
// seconds, for the job's steps and the log's new text, until the log has ended. It holds
// LOG_HOLD_LINES at most.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ICONS } from "../components/icons";
import { lookOf } from "../components/states";
import type { CiJob } from "../lib/api";
import type { JobLogTick } from "../lib/ci/read";
import { ciState, ciWord, span } from "../lib/format";
import {
  holdLines,
  LOG_CUT,
  type LogLine,
  type LogSection,
  type Sgr,
  lines as split,
  sections,
  type Span,
} from "../lib/joblog";

interface Props {
  /** The job's page, `/<owner>/<name>/actions/jobs/<id>`: its live log and raw log are under it. */
  page: string;
  job: Pick<
    CiJob,
    "id" | "status" | "conclusion" | "steps" | "started_at" | "completed_at"
  >;
  /** The log so far (the whole log once complete). */
  text: string;
  complete: boolean;
  /** The next live part to read. */
  next: number;
  /** What to say once the log is complete, if not "Log complete." (a log that ended early). */
  endNote?: string | undefined;
  /** What a step without lines says, if not "No output." (a log that isn't served). */
  emptyNote?: string | undefined;
}

const POLL_MS = 2000;
/** Between reads while more of the log is posted already (a page opened on a long one). */
const BEHIND_MS = 250;
/** After a refusal (signed out meanwhile, or asked too often). */
const REFUSED_MS = 30_000;

/** What the log's status line says once it has ended. */
function ended(t: JobLogTick): string {
  if (t.progress === "cut") return LOG_CUT;
  const how = `The job finished: ${ciWord(ciState(t.job.status, t.job.conclusion))}.`;
  if (t.progress === "none") return `${how} It stored no log.`;
  return t.progress === "moved" ? how : `${how} Its log is complete.`;
}

function StateIcon({ state }: { state: string }) {
  const l = lookOf(state, "run");
  return (
    <span className={`state state-sm state-icon label-${l.v}`}>
      <svg
        className="octicon"
        width={12}
        height={12}
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
        focusable="false"
        dangerouslySetInnerHTML={{ __html: ICONS[l.icon] }}
      />
      <span className="sr-only">{ciWord(state)}</span>
    </span>
  );
}

/** A section's state: its step's; for the setup (no step), done once a step has started. */
function stepState(s: LogSection, jobDone: boolean, last: boolean): string {
  if (s.step !== null) return ciState(s.step.status, s.step.conclusion);
  if (!last) return "success";
  return jobDone ? "neutral" : "in_progress";
}

/** A step opens by itself when it failed or is running. */
const opensItself = (state: string) =>
  state === "failure" ||
  state === "in_progress" ||
  state === "timed_out" ||
  state === "cancelled";

function Text({ l }: { l: LogLine }) {
  if (l.spans === undefined) return <>{l.text}</>;
  return (
    <>
      {l.spans.map((x: Span, i: number) =>
        x.c !== undefined ? (
          <span key={i} className={x.c}>
            {x.text}
          </span>
        ) : (
          x.text
        ),
      )}
    </>
  );
}

/** Numbered log lines: a step's, or a later range's the job page draws below its steps. */
export function Lines({ lines }: { lines: LogLine[] }) {
  return (
    <table className="code log">
      <tbody>
        {lines.map((l) => (
          <tr
            key={l.n}
            id={`L${l.n}`}
            className={l.group === true ? "group" : (l.level ?? undefined)}
          >
            <td className="ln">
              <a href={`#L${l.n}`} aria-label={`Line ${l.n}`} tabIndex={-1}>
                {l.n}
              </a>
            </td>
            <td>
              {l.level === "error" ? (
                <span className="sr-only">Error: </span>
              ) : l.level === "warning" ? (
                <span className="sr-only">Warning: </span>
              ) : null}
              <Text l={l} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The setup has no step of its own: it runs from the job's start to its first step's. */
function setupEnd(job: Props["job"]): string | null {
  const firsts = job.steps
    .map((st) => st.started_at)
    .filter((t): t is string => t !== null && t !== "")
    .sort();
  return firsts[0] ?? job.completed_at ?? null;
}

function Section({
  s,
  state,
  job,
  open,
  onToggle,
  emptyNote,
}: {
  s: LogSection;
  state: string;
  job: Props["job"];
  open: boolean;
  onToggle: (open: boolean) => void;
  emptyNote: string;
}) {
  const time =
    state === "skipped" || state === "queued"
      ? ""
      : s.step !== null
        ? span(s.step.started_at, s.step.completed_at)
        : s.key === 0
          ? span(job.started_at, setupEnd(job))
          : "";
  return (
    <details
      className="step"
      open={open}
      onToggle={(e) => onToggle(e.currentTarget.open)}
    >
      <summary>
        <StateIcon state={state} />
        <span className="step-name">{s.title}</span>
        {time !== "" && <span className="step-time muted">{time}</span>}
      </summary>
      {s.lines.length === 0 ? (
        <p className="step-empty muted small">
          {state === "skipped"
            ? "This step was skipped."
            : emptyNote !== ""
              ? emptyNote
              : state === "in_progress" || state === "queued"
                ? "No output yet."
                : "No output."}
        </p>
      ) : (
        <div
          className="step-body"
          tabIndex={0}
          role="region"
          aria-label={`Log of ${s.title}, scrollable`}
        >
          <Lines lines={s.lines} />
        </div>
      )}
    </details>
  );
}

export default function JobLog({
  page,
  job: initialJob,
  text,
  complete: initialComplete,
  next: initialNext,
  endNote = "",
  emptyNote = "",
}: Props) {
  // A log that has ended shows its last line even when nothing ended the line.
  const first = split(
    initialComplete && text !== "" && !text.endsWith("\n") ? `${text}\n` : text,
  );
  // The lines shown, and how many older ones went to stay within LOG_HOLD_LINES.
  const [log, setLog] = useState({ lines: first.lines, dropped: 0 });
  const all = log.lines;
  // The whole log was stored before this page had read all of it: a reload shows it.
  const [moved, setMoved] = useState(false);
  const sgr = useRef<Sgr>(first.st);
  const [job, setJob] = useState(initialJob);
  const [complete, setComplete] = useState(initialComplete);
  const [note, setNote] = useState(endNote);
  const rest = useRef(first.rest);
  const next = useRef(initialNext);
  const done = job.status === "completed";
  const secs = sections(all, job.steps);
  // Which sections the reader opened or closed: their choice sticks; others follow the state.
  const [chosen, setChosen] = useState<Record<number, boolean>>({});
  // Rendered on the server (and without JavaScript) the page can't tail: it says so until hydrated.
  const [hydrated, setHydrated] = useState(false);
  // The tail follows new lines while the reader is at the bottom of the page; scrolled up, it
  // stays put and offers "Jump to latest".
  const following = useRef(true);
  const [away, setAway] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setHydrated(true);
    if (initialComplete) return;
    const atBottom = () =>
      window.innerHeight + window.scrollY >=
      document.documentElement.scrollHeight - 48;
    const onScroll = () => {
      following.current = atBottom();
      setAway(!following.current);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [initialComplete]);

  useLayoutEffect(() => {
    if (!hydrated || initialComplete || !following.current) return;
    window.scrollTo({
      top: document.documentElement.scrollHeight,
      behavior: "instant",
    });
  }, [all.length, hydrated, initialComplete]);

  const jump = () => {
    following.current = true;
    setAway(false);
    const last = root.current?.querySelectorAll("tr[id^='L']");
    const el = last?.[last.length - 1] as HTMLElement | undefined;
    window.scrollTo({
      top: document.documentElement.scrollHeight,
      behavior: "instant",
    });
    el?.querySelector("a")?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (initialComplete) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      // A log in a background tab doesn't ask.
      if (document.hidden) {
        timer = setTimeout(() => void poll(), POLL_MS);
        return;
      }
      let wait = POLL_MS;
      try {
        const res = await fetch(`${page}/live?after=${String(next.current)}`, {
          credentials: "same-origin",
          headers: { accept: "application/json" },
        });
        if (res.ok) {
          const t = (await res.json()) as JobLogTick;
          const over = t.progress !== "live";
          const got = split(
            // The end may be mid-line: what's left of it is the last line.
            rest.current + t.text + (over ? "\n" : ""),
            0,
            sgr.current,
          );
          if (over && got.lines.at(-1)?.text === "") got.lines.pop();
          rest.current = got.rest;
          sgr.current = got.st;
          next.current = t.next;
          if (got.lines.length > 0)
            setLog((prev) => {
              const base = (prev.lines.at(-1)?.n ?? 0) + 1;
              const held = holdLines(
                prev.lines.concat(
                  got.lines.map((l, k) => ({ ...l, n: base + k })),
                ),
              );
              return {
                lines: held.lines,
                dropped: prev.dropped + held.dropped,
              };
            });
          setJob(t.job);
          if (over) {
            stop = true;
            setMoved(t.progress === "moved");
            setNote(ended(t));
            setComplete(true);
          } else if (t.behind) wait = BEHIND_MS;
        } else wait = REFUSED_MS;
      } catch {
        // Offline for a moment: try again on the next tick.
      }
      if (!stop) timer = setTimeout(() => void poll(), wait);
    };
    timer = setTimeout(() => void poll(), POLL_MS);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [page, initialComplete]);

  return (
    <div className="job-log stack" ref={root}>
      <div className="job-log-bar small muted">
        <span role="status" aria-live="polite">
          {complete ? (
            note !== "" ? (
              note
            ) : (
              "Log complete."
            )
          ) : hydrated ? (
            done ? (
              "The job finished. The rest of its log is on its way."
            ) : (
              "Live: new output appears as the job runs."
            )
          ) : (
            <>
              Still running. <a href="">Reload</a> for more of its log.
            </>
          )}
        </span>
        {moved && (
          <>
            {" "}
            <a href="">Reload</a> for the rest of its log.
          </>
        )}
        {log.dropped > 0 && (
          <>
            {" "}
            {log.dropped.toLocaleString("en-US")} earlier lines aren't shown
            here.{" "}
            {complete ? (
              <>
                <a href={`${page}/logs`}>The raw log</a> has them.
              </>
            ) : (
              "The raw log has them once the job ends."
            )}
          </>
        )}
      </div>
      {secs.length === 0 ? (
        <p className="empty">
          {done
            ? "This job wrote no log."
            : "No runner has started this job yet."}
        </p>
      ) : (
        secs.map((s, i) => {
          const state = stepState(s, done, i === secs.length - 1);
          const open = chosen[s.key] ?? opensItself(state);
          return (
            <Section
              key={s.key}
              s={s}
              state={state}
              job={job}
              open={open}
              emptyNote={emptyNote}
              onToggle={(o) =>
                o !== open && setChosen((c) => ({ ...c, [s.key]: o }))
              }
            />
          );
        })
      )}
      {hydrated && !complete && away && (
        <div className="jump-latest">
          <button type="button" className="btn btn-sm" onClick={jump}>
            Jump to latest
          </button>
        </div>
      )}
    </div>
  );
}

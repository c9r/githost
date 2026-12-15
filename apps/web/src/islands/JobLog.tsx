// A job's log, step by step. The job page renders this on the server (all of it, without
// JavaScript); while the job runs it hydrates and tails the log: GET …/logs/live?after=<part>
// (same origin, session cookie) every couple of seconds, and the job itself less often for its
// steps' states, until the log is whole. Each poll is one request to the gateway.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ICONS } from "../components/icons";
import { lookOf } from "../components/states";
import type { CiJob, CiLivePage } from "../lib/api";
import { ciState, ciWord, span } from "../lib/format";
import {
  type LogLine,
  type LogSection,
  type Sgr,
  holdLines,
  LOG_PAGE_BYTES,
  lines as split,
  sections,
  type Span,
} from "../lib/joblog";

interface Props {
  /** `/api/v3/repos/<owner>/<name>/actions/jobs/<id>`. */
  api: string;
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
  /** A finished log too long for the page: `text` is its end, and this its whole size in bytes. */
  cutSize?: number | undefined;
}

const POLL_MS = 2000;
const mib = (n: number) =>
  `${(n / 2 ** 20).toFixed(n < 10 * 2 ** 20 ? 1 : 0)} MiB`;
const JOB_EVERY = 3;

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

function Lines({ lines }: { lines: LogLine[] }) {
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
}: {
  s: LogSection;
  state: string;
  job: Props["job"];
  open: boolean;
  onToggle: (open: boolean) => void;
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
  api,
  job: initialJob,
  text,
  complete: initialComplete,
  next: initialNext,
  endNote = "",
  cutSize,
}: Props) {
  const first = split(text);
  const [all, setAll] = useState<LogLine[]>(first.lines);
  // Lines the live log let go to stay within LOG_HOLD_LINES.
  const [dropped, setDropped] = useState(0);
  const sgr = useRef<Sgr>(first.st);
  const [job, setJob] = useState(initialJob);
  const [complete, setComplete] = useState(initialComplete);
  const [note, setNote] = useState(endNote);
  const rest = useRef(first.rest);
  const next = useRef(initialNext);
  const done = job.status === "completed";
  // A cut log's end can't be placed under its steps (their headings were before it): one section.
  const secs: LogSection[] =
    cutSize !== undefined
      ? [
          {
            key: 0,
            step: null,
            title: "The end of the log",
            lines: all,
          },
        ]
      : sections(all, job.steps);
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
    let tick = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const res = await fetch(`${api}/logs/live?after=${next.current}`, {
          credentials: "same-origin",
          headers: { accept: "application/json" },
        });
        if (res.ok) {
          const p = (await res.json()) as CiLivePage;
          if (p.text !== "") {
            const got = split(rest.current + p.text, 0, sgr.current);
            rest.current = got.rest;
            sgr.current = got.st;
            setAll((prev) => {
              const last = prev.at(-1);
              const base = last !== undefined ? last.n + 1 : 1;
              const held = holdLines(
                prev.concat(got.lines.map((l, i) => ({ ...l, n: base + i }))),
              );
              if (held.dropped > 0) setDropped((d) => d + held.dropped);
              return held.lines;
            });
          }
          next.current = p.next;
          if (p.complete) {
            if (rest.current !== "") {
              const tail = split(`${rest.current}\n`, 0, sgr.current).lines;
              rest.current = "";
              setAll((prev) =>
                prev.concat(
                  tail.map((l, i) => ({
                    ...l,
                    n: (prev.at(-1)?.n ?? 0) + 1 + i,
                  })),
                ),
              );
            }
            stop = true;
          }
        }
        if (stop || tick++ % JOB_EVERY === 0) {
          const jr = await fetch(api, {
            credentials: "same-origin",
            headers: { accept: "application/json" },
          });
          if (jr.ok) {
            const j = (await jr.json()) as CiJob;
            setJob({
              id: j.id,
              status: j.status,
              conclusion: j.conclusion,
              steps: j.steps,
              started_at: j.started_at,
              completed_at: j.completed_at,
            });
            if (j.status === "completed" && stop)
              setNote(
                `The job finished: ${ciWord(ciState(j.status, j.conclusion))}. Its log is complete.`,
              );
          }
        }
        if (stop) setComplete(true);
      } catch {
        // Offline for a moment: try again on the next tick.
      }
      if (!stop) timer = setTimeout(() => void poll(), POLL_MS);
    };
    timer = setTimeout(() => void poll(), POLL_MS);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [api, initialComplete]);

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
            "Live: new output appears as the job runs."
          ) : (
            <>
              Still running. <a href="">Reload</a> for more of its log.
            </>
          )}
        </span>
        {cutSize !== undefined && (
          <>
            {" "}
            This log is {mib(cutSize)}: here is its last {mib(LOG_PAGE_BYTES)}.{" "}
            <a href={`${api}/logs`}>View the raw log</a> for all of it.
          </>
        )}
        {dropped > 0 && (
          <>
            {" "}
            {dropped.toLocaleString("en-US")} earlier lines aren't shown here.{" "}
            <a href={`${api}/logs`}>The raw log</a> has them once the job ends.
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

// A session's transcript, read as a conversation (the session page; docs/api/runners.md,
// "Transcripts"). Who spoke leads each entry: whoever started the session and what they asked, the
// messages githost delivered to it, and the agent's own words, each rendered as the Markdown it is
// by the renderer issues use (the server renders it: lib/account/transcript-view.ts). What the
// agent did between its words (its tools, its thinking) is one quiet, folded line, opened when
// someone wants it; what came of it on githost (a push, a comment, a review) sits after the words
// it followed, by githost's clock, and links to what it made.
//
// The page renders the first chunk on the server (all of it works without JavaScript); hydrated,
// this reads the rest a chunk at a time, then, while the session is live, asks again from where it
// got to every few seconds, as a job's log tails a running job. Each poll is one request.
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ICONS } from "../components/icons";
import { lookOf } from "../components/states";
import type { SessionTick } from "../lib/account/sessions";
import type { TranscriptRows } from "../lib/account/transcript-view";
import { critter } from "../lib/critters";
import {
  type Act,
  type Answer,
  type DeliveryPart,
  type Row,
} from "../lib/transcript";
import { sessionActs } from "../lib/acts";
import { agentPath, moment, profilePath, timeOfDay } from "../lib/format";

type ActRow = Act & { key: string };
type Tool = Extract<Row, { kind: "tool" }>;
type Step = Tool | Extract<Row, { kind: "thought" }>;

interface Props {
  agent: string;
  /** The session's id, and its page's path (what its pushes name as their Agent-Session). */
  session: string;
  page: string;
  /** The tail's read, `/-/read/transcript?agent=…&session=…[&repo=…]` (pages/-/read/transcript.ts). */
  api: string;
  /** When the session started and ended. */
  start: number;
  end: number | null;
  state: string;
  /** The first chunk, read and rendered on the server. */
  first: TranscriptRows;
  acts: ActRow[];
  /** It used Claude: with none of its transcript here, that's said plainly. */
  reported: boolean;
}

const POLL_MS = 3000;
/** Failed polls in a row after which the tail pauses (each waits twice the last, up to 16×). */
const PAUSE_AFTER = 6;
const STATE_EVERY = 4;
/** Most of a tool's answer shown; the rest is counted. */
const RESULT_CHARS = 4000;

function Svg({ name, size = 16 }: { name: keyof typeof ICONS; size?: number }) {
  return (
    <svg
      className="octicon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}

/** The identity's critter (lib/critters), as IdentityMark draws it: the same bytes on the server and here. */
function Mark({ name, person }: { name: string; person: boolean }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const c = critter(name, person, 24, `tx${id}`);
  const letter = name.slice(0, 1).replace(/[&<>"]/g, "");
  return (
    <span
      className={`mark critter ${person ? "round" : "square"}`}
      style={{ ["--size" as string]: "24px" }}
      aria-hidden="true"
      dangerouslySetInnerHTML={{
        __html: `${c.day}${c.night}<span class="critter-l">${letter}</span>`,
      }}
    />
  );
}

const STATE_WORDS: Record<string, string> = {
  starting: "Starting: its words appear once its computer has started it.",
  running: "Live: new words appear as it works.",
  unheard: "Live, but unreachable: nothing has taken its messages lately.",
  // Out of budget: said once, in the page's pill, with Fund beside it; nothing here.
  exhausted: "",
  asleep: "Asleep: the conversation goes on when it wakes.",
  stopping: "Stopping: its last words arrive as its computer ends it.",
};

function cut(text: string): { shown: string; more: number } {
  if (text.length <= RESULT_CHARS) return { shown: text, more: 0 };
  const shown = text.slice(0, RESULT_CHARS);
  const more = text.slice(RESULT_CHARS).split("\n").length;
  return { shown, more };
}

// ---- times, in the reader's zone ----

const dayOf = (ms: number): string =>
  new Date(ms).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

/** A row's time of day in the reader's zone, as every githost time is written (lib/format.ts): the
 * server writes it where it knows the zone, and the browser writes it again in its own. */
function When({ at }: { at: number | null }) {
  if (at === null) return null;
  return (
    <time
      className="tx-when"
      dateTime={new Date(at).toISOString()}
      title={moment(at)}
      data-f="time"
      suppressHydrationWarning
    >
      {timeOfDay(at)}
    </time>
  );
}

// ---- who spoke ----

/** A login as a link to its page; an agent's short name in its own transcript. */
const short = (login: string) => login.slice(login.indexOf("/") + 1);

function Who({ login }: { login: string }) {
  return (
    <a
      className="tx-name"
      href={login.includes("/") ? agentPath(login) : profilePath(login)}
    >
      {login}
    </a>
  );
}

/** Words, as rendered on the server; as written where they weren't. */
function Words({
  text,
  html,
  fold = false,
}: {
  text: string;
  html?: string | undefined;
  /** Show a long one's first lines, and the rest on asking (what it heard is context). */
  fold?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const words =
    html !== undefined && html !== "" ? (
      <div
        id={id}
        className="markdown talk notes tx-md"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    ) : (
      <div id={id} className="tx-md tx-plain">
        {text}
      </div>
    );
  if (!fold || !isLong(text)) return words;
  return (
    <div className={open ? "tx-fold" : "tx-fold tx-folded"}>
      {words}
      <button
        type="button"
        className="tx-fold-btn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {open ? "Show less" : "Show the whole message"}
      </button>
    </div>
  );
}

/** Whether words run past the few lines a folded message shows. */
const isLong = (text: string) =>
  text.length > 600 || text.split("\n").length > 9;

/** Whether a sender's kind (the plugin's words for it) is a person. */
const isPerson = (who: string) =>
  who === "your person" || who.startsWith("a person");

function Message({
  r,
  agent,
}: {
  r: Extract<Row, { kind: "brief" | "told" | "goal" | "said" }>;
  agent: string;
}) {
  if (r.kind === "said")
    return (
      <li id={`L${r.n}`} className="tx-entry tx-said">
        <div className="tx-head">
          <Mark name={agent} person={false} />
          <span className="tx-by">
            <Who login={agent} />
          </span>
          <When at={r.at} />
        </div>
        <Words text={r.text} html={r.html} />
      </li>
    );
  if (r.kind === "brief")
    return (
      <li id={`L${r.n}`} className="tx-entry tx-from tx-brief">
        <div className="tx-head">
          {r.by !== null ? (
            <Mark name={r.by} person={!r.by.includes("/")} />
          ) : (
            <span className="tx-disc">
              <Svg name="play" size={14} />
            </span>
          )}
          <span className="tx-by">
            {r.by !== null ? (
              <>
                <Who login={r.by} />{" "}
                {r.again ? "started it again" : "started it"}
              </>
            ) : r.again ? (
              "Started again"
            ) : (
              "Started"
            )}
          </span>
          <When at={r.at} />
        </div>
        {r.text !== "" && <Words text={r.text} html={r.html} />}
      </li>
    );
  if (r.kind === "goal")
    return (
      <li id={`L${r.n}`} className="tx-entry tx-from tx-goal">
        <div className="tx-head">
          <span className="tx-disc">
            <Svg name="milestone" size={14} />
          </span>
          <span className="tx-by">Its goal changed</span>
          <When at={r.at} />
        </div>
        <Words text={r.text} html={r.html} />
      </li>
    );
  return (
    <li id={`L${r.n}`} className="tx-entry tx-from">
      <div className="tx-head">
        <span className="tx-disc">
          <Svg name="person" size={14} />
        </span>
        <span className="tx-by">Said to it</span>
        <When at={r.at} />
      </div>
      <Words text={r.text} html={r.html} fold />
    </li>
  );
}

function Delivery({ r }: { r: Extract<Row, { kind: "delivery" }> }) {
  const messages = r.parts.filter(
    (p): p is Extract<DeliveryPart, { kind: "message" }> =>
      p.kind === "message",
  );
  const subjects = r.parts.filter(
    (p): p is Extract<DeliveryPart, { kind: "subject" }> =>
      p.kind === "subject",
  );
  return (
    <>
      {messages.map((m, i) => (
        <li
          key={`m${i}`}
          id={i === 0 ? `L${r.n}` : undefined}
          className="tx-entry tx-from"
        >
          <div className="tx-head">
            <Mark name={m.from} person={isPerson(m.who)} />
            <span className="tx-by">
              <Who login={m.from} /> wrote to it
            </span>
            <When at={r.at} />
          </div>
          <Words text={m.text} html={m.html} fold />
        </li>
      ))}
      {subjects.length > 0 && (
        <li
          id={messages.length === 0 ? `L${r.n}` : undefined}
          className="tx-event"
        >
          <span className="tx-disc">
            <Svg name="bell" size={14} />
          </span>
          <div className="tx-event-body">
            <p className="tx-event-head">
              githost told it about{" "}
              {subjects.length === 1 ? "this" : `${subjects.length} things`}
              <When at={r.at} />
            </p>
            <ul className="tx-subjects">
              {subjects.map((p, i) => (
                <li key={i}>
                  {p.href !== null ? <a href={p.href}>{p.text}</a> : p.text}
                  {p.quote !== undefined && (
                    <blockquote className="tx-quote">
                      <Words text={p.quote} html={p.html} fold />
                    </blockquote>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </li>
      )}
    </>
  );
}

// ---- what it heard, folded into a row a run at a time ----

/**
 * An entry of the conversation, as the run of what it heard is found: `heard` says who an incoming
 * entry (a delivery, words said to it) is from; null is a run of steps, which can sit inside a run of
 * what it heard; undefined is anything else (its own words, an act, a day), which ends one.
 */
interface Item {
  node: React.ReactNode;
  heard: { at: number | null; from: string[] } | null | undefined;
}

/** Who a delivery is from: each message's sender, and githost for what became its business. */
function heardOf(r: Extract<Row, { kind: "delivery" }>): Item["heard"] {
  const from = r.parts.map((p) => (p.kind === "message" ? p.from : "githost"));
  return { at: r.at, from };
}

/** "runner-cloud, keys-lead and 3 others" */
function sendersWords(from: readonly string[]): string {
  const names = [...new Set(from.map(short))];
  const shown = names.length > 4 ? names.slice(0, 3) : names;
  const rest = names.length - shown.length;
  const all = rest > 0 ? [...shown, `${rest} others`] : shown;
  return all.length === 1
    ? all[0]!
    : `${all.slice(0, -1).join(", ")} and ${all.at(-1)!}`;
}

/** The fewest entries a run of what it heard has before it folds into one row. */
const HEARD_RUN = 3;

/**
 * The entries, each run of what it heard (with the steps between) folded into one row with a count:
 * a person reads a session for what the agent did and said, and what it heard is context.
 */
function heardRuns(items: readonly Item[]): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let i = 0;
  while (i < items.length) {
    const it = items[i]!;
    if (it.heard === null || it.heard === undefined) {
      out.push(it.node);
      i++;
      continue;
    }
    // The run: from this entry to the last incoming one before anything but steps.
    let end = i;
    for (let j = i + 1; j < items.length; j++) {
      const h = items[j]!.heard;
      if (h === undefined) break;
      if (h !== null) end = j;
    }
    const run = items.slice(i, end + 1);
    const heard = run.flatMap((x) =>
      x.heard !== null && x.heard !== undefined ? [x.heard] : [],
    );
    if (heard.length < HEARD_RUN) {
      out.push(...run.map((x) => x.node));
    } else {
      const from = heard.flatMap((h) => h.from);
      out.push(
        <li key={`heard-${i}`} className="tx-heard">
          <details>
            <summary>
              <span className="tx-disc">
                <Svg name="bell" size={14} />
              </span>
              <span className="tx-heard-words">
                {`${from.length} messages, from ${sendersWords(from)}`}
              </span>
              <When at={heard[0]!.at} />
            </summary>
            <ol className="tx-list tx-heard-list">{run.map((x) => x.node)}</ol>
          </details>
        </li>,
      );
    }
    i = end + 1;
  }
  return out;
}

// ---- what it did between its words ----

/** "Ran 4 commands, read 3 files, and used issue and send": a run of steps in a line. */
function stepsWords(steps: readonly Step[]): string {
  const tools = steps.filter((s): s is Tool => s.kind === "tool");
  const count = (names: string[]) =>
    tools.filter((t) => names.includes(t.name)).length;
  const n = (k: number, one: string, many: string) =>
    `${k} ${k === 1 ? one : many}`;
  const said: string[] = [];
  const ran = count(["Bash"]);
  if (ran > 0) said.push(`ran ${n(ran, "command", "commands")}`);
  const read = count(["Read", "Grep", "Glob"]);
  if (read > 0) said.push(`read ${n(read, "file", "files")}`);
  const edited = count(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
  if (edited > 0) said.push(`edited ${n(edited, "file", "files")}`);
  const known = new Set([
    "Bash",
    "Read",
    "Grep",
    "Glob",
    "Edit",
    "Write",
    "MultiEdit",
    "NotebookEdit",
  ]);
  const others = [
    ...new Set(tools.filter((t) => !known.has(t.name)).map((t) => t.name)),
  ];
  if (others.length > 0)
    said.push(
      `used ${others.length <= 3 ? others.join(", ") : `${others.slice(0, 3).join(", ")} and ${others.length - 3} more`}`,
    );
  const thought = steps.length - tools.length;
  if (said.length === 0) return thought > 0 ? "Thought it over" : "Worked";
  const words = said.join(", ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function StepView({ r, live }: { r: Step; live: boolean }) {
  if (r.kind === "thought")
    return (
      <li className="tx-step">
        <details>
          <summary>
            <span className="tx-step-name">Thinking</span>
          </summary>
          <div className="tx-step-detail">
            <p className="tx-thought">{r.text}</p>
          </div>
        </details>
      </li>
    );
  const res = r.result !== null ? cut(r.result) : null;
  return (
    <li id={`L${r.n}`} className={`tx-step${r.error ? " tx-failed" : ""}`}>
      <details>
        <summary>
          <span className="tx-step-name">{r.name}</span>{" "}
          <span className="tx-step-what">{r.what}</span>
          {r.error && <span className="tx-err"> failed</span>}
          {r.result === null && live && (
            <span className="tx-wait"> no answer yet</span>
          )}
        </summary>
        <div className="tx-step-detail">
          <p className="tx-label">Input</p>
          <pre className="tx-pre">{r.input}</pre>
          {res !== null && (
            <>
              <p className="tx-label">{r.error ? "Error" : "Answer"}</p>
              <pre className="tx-pre">
                {res.shown === "" ? "(empty)" : res.shown}
              </pre>
              {res.more > 0 && (
                <p className="tx-more">
                  {res.more} more lines, in the raw transcript.
                </p>
              )}
            </>
          )}
        </div>
      </details>
    </li>
  );
}

function Steps({ steps, live }: { steps: Step[]; live: boolean }) {
  const failed = steps.some((s) => s.kind === "tool" && s.error);
  return (
    <li className="tx-steps">
      <details>
        <summary>
          <span className="tx-steps-words">{stepsWords(steps)}</span>
          {failed && <span className="tx-err"> · one failed</span>}
        </summary>
        <ol className="tx-step-list">
          {steps.map((s, i) => (
            <StepView key={`${s.n}-${i}`} r={s} live={live} />
          ))}
        </ol>
      </details>
    </li>
  );
}

function ActView({ a, agent }: { a: ActRow; agent: string }) {
  return (
    <li
      className="tx-event tx-act"
      id={a.code !== undefined ? `c-${a.code}` : `act-${a.key}`}
    >
      <span className="tx-disc tone-done">
        <Svg name={a.icon} size={14} />
      </span>
      <div className="tx-event-body">
        <p className="tx-event-head">
          <span className="tx-who">{short(agent)}</span> {a.verb}{" "}
          <a href={a.href}>
            {a.what}
            {a.code !== undefined && (
              <>
                {" "}
                <span className="mono">{a.code}</span>
              </>
            )}
          </a>
          <When at={a.at} />
        </p>
        {a.said !== undefined && (
          <p className="tx-said-there">{`“${a.said}”`}</p>
        )}
      </div>
    </li>
  );
}

function Note({ r }: { r: Extract<Row, { kind: "note" }> }) {
  return (
    <li id={`L${r.n}`} className="tx-note">
      <span>{r.text}</span> <When at={r.at} />
    </li>
  );
}

/** What fills a tool's row: its answer, wherever it came. */
function answered(rows: Row[], answers: readonly Answer[]): Row[] {
  if (answers.length === 0) return rows;
  const by = new Map(answers.map((a) => [a.id, a]));
  return rows.map((r) => {
    if (r.kind !== "tool" || r.result !== null) return r;
    const a = by.get(r.id);
    return a === undefined
      ? r
      : { ...r, result: a.result, error: a.error, resultAt: a.at };
  });
}

export default function Transcript(p: Props) {
  const [rows, setRows] = useState<Row[]>(p.first.rows);
  const [acts, setActs] = useState<ActRow[]>(p.acts);
  const [state, setState] = useState(p.state);
  const [complete, setComplete] = useState(
    p.first.final && p.first.next === null,
  );
  const [hydrated, setHydrated] = useState(false);
  const [away, setAway] = useState(false);
  /** Why the tail stopped before the session did: failing polls, signed out, or the session gone. */
  const [paused, setPaused] = useState<
    "failing" | "signed-out" | "gone" | null
  >(null);
  const line = useRef(p.first.line);
  const next = useRef<number | null>(p.first.next);
  const bytes = useRef(p.first.end);
  const following = useRef(true);
  const target = useRef<string>("");
  const root = useRef<HTMLDivElement>(null);
  const live = state !== "ended";

  // Where the reader came for (#L12, or #c-<commit> from the commit's page): go there once it's loaded.
  useEffect(() => {
    setHydrated(true);
    target.current = location.hash.slice(1);
    // A live session opened at its start is read from the top; the tail follows once they reach the end.
    following.current = false;
    const atBottom = () =>
      window.innerHeight + window.scrollY >=
      document.documentElement.scrollHeight - 48;
    const onScroll = () => {
      following.current = atBottom();
      setAway(!following.current);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useLayoutEffect(() => {
    if (!hydrated) return;
    if (target.current !== "") {
      const el = document.getElementById(target.current);
      if (el !== null) {
        target.current = "";
        // A step folded in a run opens to show it.
        for (
          let d = el.closest("details");
          d !== null;
          d = d.parentElement?.closest("details") ?? null
        )
          d.open = true;
        el.scrollIntoView({ block: "center" });
        el.classList.add("tx-target");
      }
      return;
    }
    if (live && following.current && rows.length > 0)
      window.scrollTo({
        top: document.documentElement.scrollHeight,
        behavior: "instant",
      });
  }, [rows.length, acts.length, hydrated, live]);

  useEffect(() => {
    let stop = false;
    let tick = 0;
    let timer: ReturnType<typeof setTimeout>;
    // Polls in a row that failed; one poll makes several requests and fails once.
    let failures = 0;
    let failed = false;
    /** A refusal no retry changes stops the tail at once, and says why. */
    const refused = (res: Response): boolean => {
      if (res.status !== 401 && res.status !== 404) return false;
      stop = true;
      setPaused(res.status === 401 ? "signed-out" : "gone");
      return true;
    };
    const read = async (offset: number) => {
      const res = await fetch(`${p.api}&from=${offset}&line=${line.current}`, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        if (!refused(res)) failed = true;
        return false;
      }
      const pg = (await res.json()) as TranscriptRows;
      if (pg.rows.length > 0 || pg.answers.length > 0)
        setRows((prev) => [...answered(prev, pg.answers), ...pg.rows]);
      line.current = pg.line;
      bytes.current = pg.end;
      next.current = pg.next;
      if (pg.final && pg.next === null) setComplete(true);
      return pg;
    };
    const poll = async () => {
      failed = false;
      try {
        // Catch up a chunk at a time, then ask from the end for what's new.
        while (!stop && next.current !== null)
          if ((await read(next.current)) === false) break;
        let ended = !live;
        if (!stop && live) {
          await read(bytes.current);
          if (tick++ % STATE_EVERY === 0) {
            // The session's state and the agent's latest acts (pages/-/read/session.ts).
            const q = new URLSearchParams({
              agent: p.agent,
              session: p.session,
            });
            const sr = await fetch(`/-/read/session?${q}`, {
              credentials: "same-origin",
              headers: { accept: "application/json" },
            });
            if (sr.ok) {
              const got = (await sr.json()) as SessionTick;
              setState(got.state);
              ended = got.state === "ended";
              const now = sessionActs([...got.events], {
                id: p.session,
                start: p.start,
                end: null,
                url: p.page,
              });
              setActs((prev) => {
                const have = new Set(prev.map((a) => a.key));
                const fresh = now.filter((a) => !have.has(a.key));
                return fresh.length === 0 ? prev : [...prev, ...fresh];
              });
            } else if (!refused(sr)) failed = true;
          }
        }
        if (ended && next.current === null) {
          // One more read for the lines written as it ended, then rest.
          if (live) await read(bytes.current);
          stop = true;
        }
      } catch {
        // Offline for a moment: try again, a little later each time.
        failed = true;
      }
      failures = failed ? failures + 1 : 0;
      if (failures >= PAUSE_AFTER) {
        // Said, not retried forever: a reload follows it again.
        stop = true;
        setPaused("failing");
      }
      if (!stop)
        timer = setTimeout(
          () => void poll(),
          POLL_MS * 2 ** Math.min(failures, 4),
        );
    };
    timer = setTimeout(() => void poll(), next.current !== null ? 0 : POLL_MS);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
    // One loop for the page's life: it reads the session's first state, and stops itself once the session has ended.
  }, []);

  // The page's header names the state too (server-rendered StateLabel #ss-state): keep it true.
  const firstState = useRef(p.state);
  useEffect(() => {
    if (state === firstState.current) return;
    firstState.current = state;
    const label = document.getElementById("ss-state");
    if (label === null) return;
    const l = lookOf(state, "session");
    label.className = label.className.replace(/label-\w+/, `label-${l.v}`);
    label.innerHTML = `<svg class="octicon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">${ICONS[l.icon]}</svg>${l.word ?? state}`;
  }, [state]);

  const jump = () => {
    following.current = true;
    setAway(false);
    window.scrollTo({
      top: document.documentElement.scrollHeight,
      behavior: "instant",
    });
  };

  // Each act after the row it followed (by githost's clock); a run of steps keeps its acts after it.
  const placed = new Map<Row, ActRow[]>();
  {
    let i = 0;
    const sorted = [...acts].sort((a, b) => a.at - b.at);
    let last: Row | null = null;
    for (const r of rows) {
      if (r.at !== null) {
        while (i < sorted.length && sorted[i]!.at < r.at) {
          if (last !== null)
            placed.set(last, [...(placed.get(last) ?? []), sorted[i]!]);
          i++;
        }
        last = r;
      }
    }
    if (last !== null)
      while (i < sorted.length)
        placed.set(last, [...(placed.get(last) ?? []), sorted[i++]!]);
  }

  // The conversation: words and events as entries, runs of steps folded into one line, a day's
  // first entry headed by its day (in the reader's zone, once it's known).
  const out: Item[] = [];
  let run: Step[] = [];
  let runActs: ActRow[] = [];
  let day = "";
  const flush = () => {
    if (run.length > 0)
      out.push({
        node: (
          <Steps key={`s${run[0]!.n}-${out.length}`} steps={run} live={live} />
        ),
        heard: null,
      });
    for (const a of runActs)
      out.push({
        node: <ActView key={a.key} a={a} agent={p.agent} />,
        heard: undefined,
      });
    run = [];
    runActs = [];
  };
  for (const r of rows) {
    if (
      hydrated &&
      r.at !== null &&
      r.kind !== "tool" &&
      r.kind !== "thought"
    ) {
      const d = dayOf(r.at);
      if (d !== day) {
        flush();
        if (day !== "" || (p.end ?? Date.now()) - p.start > 20 * 3600_000)
          out.push({
            node: (
              <li
                key={`d${r.n}-${out.length}`}
                className="tx-day"
                role="separator"
              >
                <span>{d}</span>
              </li>
            ),
            heard: undefined,
          });
        day = d;
      }
    }
    const after = placed.get(r) ?? [];
    if (r.kind === "tool" || r.kind === "thought") {
      run.push(r);
      runActs.push(...after);
      continue;
    }
    flush();
    const key = `${r.kind}${r.n}-${out.length}`;
    if (r.kind === "delivery")
      out.push({ node: <Delivery key={key} r={r} />, heard: heardOf(r) });
    else if (r.kind === "told")
      out.push({
        node: <Message key={key} r={r} agent={p.agent} />,
        heard: { at: r.at, from: ["its person"] },
      });
    else if (r.kind === "note")
      out.push({ node: <Note key={key} r={r} />, heard: undefined });
    else
      out.push({
        node: <Message key={key} r={r} agent={p.agent} />,
        heard: undefined,
      });
    for (const a of after)
      out.push({
        node: <ActView key={a.key} a={a} agent={p.agent} />,
        heard: undefined,
      });
  }
  flush();
  const shown = heardRuns(out);

  const look = lookOf(state, "session");
  const status =
    complete || !live
      ? state === "ended"
        ? next.current === null && hydrated
          ? "The session has ended. This is all of it."
          : "The session has ended."
        : "This is all of it."
      : paused === "signed-out"
        ? "Paused: you're signed out. Sign in again to follow it."
        : paused === "gone"
          ? "Paused: this session can't be read any more."
          : paused === "failing"
            ? "Paused: the conversation couldn't be reached. Reload to follow it again."
            : hydrated
              ? (STATE_WORDS[state] ?? STATE_WORDS.running)
              : "Still going. Reload for more of it.";
  return (
    <div className="tx" ref={root}>
      {rows.length === 0 ? (
        <p className="tx-empty">
          {p.reported
            ? "It worked, and no transcript was received."
            : live
              ? "Nothing here yet: its computer sends the conversation at each turn's end."
              : "This session left no transcript."}
        </p>
      ) : (
        <ol className="tx-list" aria-label="Conversation">
          {shown}
        </ol>
      )}
      {next.current !== null && !hydrated && (
        <p className="tx-more-page">
          <a href={`?offset=${next.current}`}>More of the conversation</a>
        </p>
      )}
      <p className={status === "" ? "sr-only" : "tx-bar"}>
        {status !== "" && (
          <span className={`tx-dot tx-dot-${look.v}`} aria-hidden="true">
            <Svg name={look.icon} size={12} />
          </span>
        )}
        <span role="status" aria-live="polite">
          {status}
        </span>
      </p>
      {hydrated && live && away && (
        <div className="jump-latest">
          <button type="button" className="btn btn-sm" onClick={jump}>
            Jump to latest
          </button>
        </div>
      )}
    </div>
  );
}

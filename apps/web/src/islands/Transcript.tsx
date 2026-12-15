// A session's transcript, read as it goes (the session page; docs/api/runners.md, "Transcripts").
// The page renders the first page on the server (all of it works without JavaScript); hydrated, this
// reads the rest a page at a time, then, while the session is live, asks again from where it got to
// every few seconds, as the job log tails a running job. It holds HOLD_BYTES from where the page
// starts (`?offset=`), then stops reading and links the page that starts there, so the browser never
// holds more however long the session runs. Each act the session made (a push, a
// comment, a review) sits after the line it followed, by githost's clock, and links to what it made;
// the act's own page links back here (#c-<commit> for a push). Each poll is one request.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ICONS } from "../components/icons";
import { lookOf } from "../components/states";
import type { SessionTick, TranscriptChunk } from "../lib/account/sessions";
import {
  type Act,
  anchor,
  HOLD_BYTES,
  holds,
  into,
  parse,
  type Row,
} from "../lib/transcript";
import { sessionActs } from "../lib/acts";

type ActRow = Act & { key: string };

interface Props {
  agent: string;
  /** The session's id, and its page's path (what its pushes name as their Agent-Session). */
  session: string;
  page: string;
  /** The tail's read, `/-/read/transcript?agent=…&session=…` (pages/-/read/transcript.ts). */
  api: string;
  /** When the session started (the time column counts from it) and ended. */
  start: number;
  end: number | null;
  state: string;
  /** The byte the page starts at (`?offset=`), and its first page, rendered on the server. */
  offset: number;
  text: string;
  next: number | null;
  /** The byte the first page reaches: where the tail asks next once `next` is null. */
  bytes: number;
  complete: boolean;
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

const STATE_WORDS: Record<string, string> = {
  starting: "Starting: lines appear once the runner has started it.",
  running: "Live: new lines appear as the session works.",
  unheard: "Live, but unreachable: nothing has taken its messages lately.",
  // Out of budget: said once, in the page's pill, with Fund beside it; nothing here.
  exhausted: "",
  asleep: "Asleep: the transcript goes on when it wakes.",
  stopping: "Stopping: its last lines arrive as the runner ends it.",
};

function cut(text: string): { shown: string; more: number } {
  if (text.length <= RESULT_CHARS) return { shown: text, more: 0 };
  const shown = text.slice(0, RESULT_CHARS);
  const more = text.slice(RESULT_CHARS).split("\n").length;
  return { shown, more };
}

function Num({ n, first }: { n: number; first: boolean }) {
  return first ? (
    <a className="tx-n" href={`#L${n}`} aria-label={`Line ${n}`}>
      {n}
    </a>
  ) : (
    <span className="tx-n" aria-hidden="true" />
  );
}

function RowView({
  r,
  start,
  first,
}: {
  r: Row;
  start: number;
  first: boolean;
}) {
  const id = first ? `L${r.n}` : undefined;
  const time = <span className="tx-t">{into(r.at, start)}</span>;
  if (r.kind === "told")
    return (
      <li id={id} className="tx-row tx-told">
        <Num n={r.n} first={first} />
        {time}
        <div className="tx-body">
          <p className="tx-label">Message</p>
          <p className="tx-text">{r.text}</p>
        </div>
      </li>
    );
  if (r.kind === "said")
    return (
      <li id={id} className="tx-row tx-said">
        <Num n={r.n} first={first} />
        {time}
        <div className="tx-body">
          <p className="tx-text">{r.text}</p>
        </div>
      </li>
    );
  if (r.kind === "tool") {
    const res = r.result !== null ? cut(r.result) : null;
    return (
      <li id={id} className={`tx-row tx-tool${r.error ? " tx-failed" : ""}`}>
        <Num n={r.n} first={first} />
        {time}
        <details className="tx-body">
          <summary>
            <span className="tx-tool-name">{r.name}</span>{" "}
            <span className="tx-what">{r.what}</span>
            {r.error && <span className="tx-err"> failed</span>}
            {r.result === null && (
              <span className="tx-wait"> no answer yet</span>
            )}
          </summary>
          <div className="tx-detail">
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
  if (r.kind === "thought")
    return (
      <li id={id} className="tx-row tx-thought">
        <Num n={r.n} first={first} />
        {time}
        <details className="tx-body">
          <summary>Thinking</summary>
          <p className="tx-text">{r.text}</p>
        </details>
      </li>
    );
  return (
    <li id={id} className="tx-row tx-note">
      <Num n={r.n} first={first} />
      {time}
      <div className="tx-body">
        <p className="tx-text">{r.text}</p>
      </div>
    </li>
  );
}

function ActView({
  a,
  agent,
  start,
}: {
  a: ActRow;
  agent: string;
  start: number;
}) {
  return (
    <li
      className="tx-row tx-act"
      id={a.code !== undefined ? `c-${a.code}` : `act-${a.key}`}
    >
      <span className="tx-n" aria-hidden="true" />
      <span className="tx-t">{into(a.at, start)}</span>
      <p className="tx-body">
        <span className="disc tone-done" aria-hidden="true">
          <Svg name={a.icon} size={14} />
        </span>
        <span>
          <span className="tx-who">{agent}</span> {a.verb}{" "}
          <a href={a.href}>
            {a.what}
            {a.code !== undefined && (
              <>
                {" "}
                <span className="mono">{a.code}</span>
              </>
            )}
          </a>
        </span>
      </p>
    </li>
  );
}

export default function Transcript(p: Props) {
  const opened = useRef(new Map<string, Extract<Row, { kind: "tool" }>>());
  const first = useRef(parse(p.text, 1, opened.current));
  const [rows, setRows] = useState<Row[]>(first.current.rows);
  const [acts, setActs] = useState<ActRow[]>(p.acts);
  const [state, setState] = useState(p.state);
  const [complete, setComplete] = useState(p.complete);
  const [hydrated, setHydrated] = useState(false);
  const [away, setAway] = useState(false);
  /** Why the tail stopped before the session did: failing polls, signed out, or the session gone. */
  const [paused, setPaused] = useState<
    "failing" | "signed-out" | "gone" | null
  >(null);
  /** Where the tail stopped reading, once the page holds HOLD_BYTES; null while it reads on. */
  const [stoppedAt, setStoppedAt] = useState<number | null>(null);
  const rest = useRef(first.current.rest);
  const line = useRef(first.current.next);
  const next = useRef<number | null>(p.next);
  const bytes = useRef(p.bytes);
  const following = useRef(true);
  const target = useRef<string>("");
  const root = useRef<HTMLDivElement>(null);
  const live = state !== "ended";

  // Where the reader came for (#L12, or #c-<commit> from the commit's page): go there once it's loaded.
  useEffect(() => {
    setHydrated(true);
    target.current = location.hash.slice(1);
    if (target.current !== "") following.current = false;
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
    const add = (text: string) => {
      const got = parse(rest.current + text, line.current, opened.current);
      rest.current = got.rest;
      line.current = got.next;
      // A tool's answer fills its row in place: a new array so the rows render again.
      setRows((prev) => [...prev, ...got.rows]);
    };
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
      const res = await fetch(`${p.api}&from=${offset}`, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        if (!refused(res)) failed = true;
        return false;
      }
      const pg = (await res.json()) as TranscriptChunk;
      if (pg.text !== "") add(pg.text);
      bytes.current = pg.end;
      next.current = pg.next;
      if (pg.final && pg.next === null) setComplete(true);
      return pg;
    };
    /** Whether the page holds all it may: said once, with a link to what's after it. */
    const full = (): boolean => {
      const at = next.current ?? bytes.current;
      if (holds(p.offset, at)) return false;
      setStoppedAt(at);
      return true;
    };
    const poll = async () => {
      failed = false;
      try {
        // Catch up a page at a time, then ask from the end for what's new, up to HOLD_BYTES.
        while (!stop && next.current !== null && !full())
          if ((await read(next.current)) === false) break;
        let ended = !live;
        if (!stop && live) {
          if (next.current === null && !full()) await read(bytes.current);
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
        if (ended && (next.current === null || full())) {
          // One more read for the lines written as it ended, then rest.
          if (live && !full()) await read(bytes.current);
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
    const all = root.current?.querySelectorAll("a.tx-n");
    (all?.[all.length - 1] as HTMLElement | undefined)?.focus({
      preventScroll: true,
    });
  };

  const placed = anchor(rows, acts);
  const look = lookOf(state, "session");
  const status =
    complete || !live
      ? state === "ended"
        ? next.current === null && hydrated
          ? "The session has ended. Its transcript is complete."
          : "The session has ended."
        : "Transcript complete."
      : paused === "signed-out"
        ? "Paused: you're signed out. Sign in again to follow it."
        : paused === "gone"
          ? "Paused: this session can't be read any more."
          : paused === "failing"
            ? "Paused: the transcript couldn't be reached. Reload to follow it again."
            : stoppedAt !== null
              ? "Still going, past what this page holds."
              : hydrated
                ? (STATE_WORDS[state] ?? STATE_WORDS.running)
                : "Still going. Reload for more of its transcript.";
  let last = -1;
  return (
    <div className="tx" ref={root}>
      {p.offset > 0 && (
        <p className="tx-more-page">
          <a href="?">From the start of the transcript</a>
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
      {rows.length === 0 ? (
        <p className="tx-empty">
          {p.offset > 0
            ? live
              ? "Nothing after this yet."
              : "That's the end of the transcript."
            : p.turns > 0
              ? `${p.turns} ${p.turns === 1 ? "turn" : "turns"} reported, no transcript received.`
              : live
                ? "Nothing in the transcript yet: the runner sends it at each turn's end."
                : "This session left no transcript."}
        </p>
      ) : (
        <ol className="tx-rows" aria-label="Transcript">
          {rows.map((r, i) => {
            const firstOfLine = r.n !== last;
            last = r.n;
            const after = rows[i + 1]?.n !== r.n ? (placed.get(r.n) ?? []) : [];
            return [
              <RowView
                key={`${r.n}-${i}`}
                r={r}
                start={p.start}
                first={firstOfLine}
              />,
              ...after.map((a) => (
                <ActView key={a.key} a={a} agent={p.agent} start={p.start} />
              )),
            ];
          })}
        </ol>
      )}
      {stoppedAt !== null && (
        <p className="tx-more-page">
          This page holds {HOLD_BYTES >> 20} MiB of the transcript.{" "}
          <a href={`?offset=${stoppedAt}`}>Later lines</a>
        </p>
      )}
      {next.current !== null && !hydrated && (
        <p className="tx-more-page">
          <a href={`?offset=${next.current}`}>More of the transcript</a>
        </p>
      )}
      {hydrated && live && away && stoppedAt === null && (
        <div className="jump-latest">
          <button type="button" className="btn btn-sm" onClick={jump}>
            Jump to latest
          </button>
        </div>
      )}
    </div>
  );
}

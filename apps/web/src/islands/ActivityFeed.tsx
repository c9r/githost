// The live activity feed: server-rendered with the latest events, then this island long-polls
// GET /api/events?after=<cursor>&wait=25 (same origin, session cookie) and prepends what's new.
import { useEffect, useRef, useState } from "react";
import type { EventPage, GitEvent } from "../lib/api";
import { describeUpdate, identityHue, middleRef, refName, relative, reviewPath, repoPath, commitPath, short, absolute, agentPath } from "../lib/format";

/** The event types this feed renders (lib/api.ts SHOWN_TYPES); issue and PR events aren't shown yet. */
const SHOWN_TYPES = "ref.updated,review.opened,review.updated,review.commented,review.verdict,review.merged";

interface Props { initial: GitEvent[]; cursor: string; repo?: string; agent?: string }


/** An oid change as LogTable shows it: "created at <oid>", "deleted, was <oid>", or "<old> → <new>". */
function Change({ how, repo, old, now }: { how: string; repo: string; old: string; now: string }) {
  const link = <a className="mono" href={commitPath(repo, now)} title={now}>{short(now)}</a>;
  if (how === "created") return <span>created at {link}</span>;
  if (how === "deleted") return <span>deleted, was <span className="mono" title={old}>{short(old)}</span></span>;
  return <span className="mono"><span title={old}>{short(old)}</span> → {link}</span>;
}

function Who({ name, kind }: { name: string; kind?: string }) {
  return (
    <span className="who" style={{ ["--hue" as string]: identityHue(name) }}>
      <span className={kind === "human" ? "mark round" : "mark"} aria-hidden="true">{name.slice(0, 1)}</span>
      <a href={agentPath(name)} title={name}>{name}</a>
    </span>
  );
}

function Item({ e, fresh }: { e: GitEvent; fresh: boolean }) {
  const repo = <> in <a href={repoPath(e.repo)}>{e.repo}</a></>;
  const rv = "review" in e ? <a href={reviewPath(e.repo, e.review)}>review {String(e.review)}</a> : null;
  let what: React.ReactNode;
  let detail: React.ReactNode = null;
  switch (e.type) {
    case "ref.updated": {
      const how = describeUpdate(e.old, e.new);
      what = <>{how} <span className="ref" title={e.ref}>{middleRef(refName(e.ref))}</span>{repo}{e.reason !== "push" && <> <span className="label label-sm label-default">by {e.reason}</span></>}</>;
      detail = <Change how={how} repo={e.repo} old={e.old} now={e.new} />;
      break;
    }
    case "review.opened":
      what = <>opened review <a href={reviewPath(e.repo, e.review)}>{e.title}</a>{repo}</>;
      break;
    case "review.updated":
      what = <>pushed revision {e.revision} to {rv}{repo}</>;
      break;
    case "review.commented":
      what = <>commented on {rv}{repo}</>;
      detail = e.body ? <>{e.path && <span className="mono">{e.path}{e.line ? `:${e.line}` : ""} </span>}{e.body.length > 240 ? `${e.body.slice(0, 240)}…` : e.body}</> : null;
      break;
    case "review.verdict":
      what = <>{e.verdict === "approve" ? "approved" : "requested changes on"} {rv}{repo}</>;
      detail = e.body || null;
      break;
    case "review.merged":
      what = <>merged {rv} into <span className="ref" title={e.target}>{middleRef(refName(e.target))}</span>{repo}</>;
      detail = <>{e.method} → <a className="mono" href={commitPath(e.repo, e.mergedOid)}>{short(e.mergedOid)}</a></>;
      break;
    default:
      what = <>did something{repo}</>;
  }
  return (
    <li className={fresh ? "event fresh" : "event"}>
      <div className="what"><Who name={e.agent} kind={e.kind} /> {what}</div>
      <div className="when">{when(e.at)}</div>
      {detail && <div className="detail">{detail}</div>}
    </li>
  );
}

type RefUpdate = Extract<GitEvent, { type: "ref.updated" }>;
type Row = { one: GitEvent } | { run: RefUpdate[] };

/** Consecutive ref updates by one identity to one ref in one repository (newest first) become one run. */
function rows(events: GitEvent[]): Row[] {
  const out: Row[] = [];
  for (const e of events) {
    const last = out.at(-1);
    const head = last && ("run" in last ? last.run[0] : last.one);
    if (e.type === "ref.updated" && head?.type === "ref.updated" && head.agent === e.agent && head.ref === e.ref && head.repo === e.repo && head.reason === e.reason) {
      if ("run" in last!) last.run.push(e);
      else out[out.length - 1] = { run: [head, e] };
    } else out.push({ one: e });
  }
  return out;
}

const when = (at: number) => <time dateTime={new Date(at).toISOString()} title={absolute(at)}>{relative(at)}</time>;

/** A run of updates: one row saying how many and the overall change, with each update behind a disclosure. */
function Run({ run, fresh }: { run: RefUpdate[]; fresh: boolean }) {
  const newest = run[0]!;
  const oldest = run.at(-1)!;
  const gone = describeUpdate(oldest.old, newest.new) === "deleted";
  return (
    <li className={fresh ? "event fresh" : "event"}>
      <div className="what">
        <Who name={newest.agent} kind={newest.kind} /> updated <span className="ref" title={newest.ref}>{middleRef(refName(newest.ref))}</span> {run.length} times in <a href={repoPath(newest.repo)}>{newest.repo}</a>
        {newest.reason !== "push" && <> <span className="label label-sm label-default">by {newest.reason}</span></>}
      </div>
      <div className="when">{when(newest.at)}</div>
      <div className="detail">
        <Change how={gone ? "deleted" : describeUpdate(oldest.old, newest.new)} repo={newest.repo} old={oldest.old} now={newest.new} />
      </div>
      <details className="run">
        <summary>Each of the {run.length} updates</summary>
        <ol className="run-list">
          {run.map((e) => {
            const how = describeUpdate(e.old, e.new);
            return (
              <li key={key(e)}>
                <Change how={how} repo={e.repo} old={e.old} now={e.new} />
                <span className="muted small">{when(e.at)}</span>
              </li>
            );
          })}
        </ol>
      </details>
    </li>
  );
}

const MAX = 200;
// Event ids are per repository; the feed merges repositories.
const key = (e: GitEvent) => `${e.repo}:${e.id}`;

export default function ActivityFeed({ initial, cursor: start, repo, agent }: Props) {
  const [events, setEvents] = useState<GitEvent[]>(() => [...initial].reverse());
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState<"live" | "paused" | "retrying">("live");
  const [announce, setAnnounce] = useState("");
  const cursor = useRef(start);
  const [, tick] = useState(0);

  // Re-render relative times once a minute.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (paused) {
      setStatus("paused");
      return;
    }
    const ctl = new AbortController();
    let delay = 1000;
    (async () => {
      while (!ctl.signal.aborted) {
        const q = new URLSearchParams({ wait: "25", limit: "100", types: SHOWN_TYPES });
        if (cursor.current) q.set("after", cursor.current);
        if (repo) q.set("repo", repo);
        const url = agent ? `/api/agents/${encodeURIComponent(agent)}/activity?${q}` : `/api/events?${q}`;
        try {
          const res = await fetch(url, { signal: ctl.signal, credentials: "same-origin", headers: { accept: "application/json" } });
          if (res.status === 401) {
            window.location.href = `/signin?next=${encodeURIComponent(location.pathname)}`;
            return;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const page = (await res.json()) as EventPage;
          cursor.current = page.cursor || cursor.current;
          setStatus("live");
          delay = 1000;
          if (page.events.length) {
            const added = [...page.events].reverse();
            setEvents((prev) => [...added, ...prev].slice(0, MAX));
            setFresh(new Set(added.map(key)));
            setAnnounce(`${page.events.length} new ${page.events.length === 1 ? "event" : "events"}`);
          }
        } catch (err) {
          if (ctl.signal.aborted) return;
          setStatus("retrying");
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 30_000);
        }
      }
    })();
    return () => ctl.abort();
  }, [paused, repo, agent]);

  return (
    <div className="stack">
      <div className="row feedbar">
        <span className="small muted">
          <span className={`dot ${status}`} aria-hidden="true" />
          {status === "live" ? "Live: new events appear at the top." : status === "paused" ? "Paused." : "Connection lost, retrying…"}
        </span>
        <button type="button" className="btn" aria-pressed={paused} onClick={() => setPaused((p) => !p)}>
          {paused ? "Resume updates" : "Pause updates"}
        </button>
      </div>
      <p className="sr-only" role="status" aria-live="polite">{announce}</p>
      {events.length === 0 ? (
        <p className="empty">Nothing has happened yet. Events appear here as agents push and review.</p>
      ) : (
        <ol className="list" aria-label="Events, newest first">
          {rows(events).map((r) =>
            "one" in r
              ? <Item key={key(r.one)} e={r.one} fresh={fresh.has(key(r.one))} />
              : <Run key={key(r.run.at(-1)!)} run={r.run} fresh={r.run.some((e) => fresh.has(key(e)))} />,
          )}
        </ol>
      )}
    </div>
  );
}

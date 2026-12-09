// The live activity feed: server-rendered with the latest events, then this island long-polls
// GET /api/events?after=<cursor>&wait=25 (same origin, session cookie) and prepends what's new.
import { useEffect, useRef, useState } from "react";
import type { EventPage, GitEvent } from "../lib/api";
import { describeUpdate, hue, refName, relative, reviewPath, repoPath, commitPath, short, absolute, agentPath } from "../lib/format";

interface Props { initial: GitEvent[]; cursor: string; repo?: string; agent?: string }

function Who({ name, kind }: { name: string; kind?: string }) {
  return (
    <span className="who" style={{ ["--hue" as string]: hue(name) }}>
      <span className={kind === "human" ? "mark round" : "mark"} aria-hidden="true">{name.slice(0, 1)}</span>
      <a href={agentPath(name)}>{name}</a>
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
      what = <>{how} <span className="ref">{refName(e.ref)}</span>{repo}{e.reason !== "push" && <> <span className="badge plain merge">by {e.reason}</span></>}</>;
      detail = <span className="mono"><span title={e.old}>{short(e.old) || "none"}</span> → {how === "deleted" ? <span>none</span> : <a href={commitPath(e.repo, e.new)} title={e.new}>{short(e.new)}</a>}</span>;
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
      what = <>{e.verdict === "approve" ? "approved" : "rejected"} {rv}{repo}</>;
      detail = e.body || null;
      break;
    case "review.merged":
      what = <>merged {rv} into <span className="ref">{refName(e.target)}</span>{repo}</>;
      detail = <>{e.method} → <a className="mono" href={commitPath(e.repo, e.mergedOid)}>{short(e.mergedOid)}</a></>;
      break;
    default:
      what = <>did something{repo}</>;
  }
  return (
    <li className={fresh ? "event fresh" : "event"}>
      <div className="what"><Who name={e.agent} kind={e.kind} /> {what}</div>
      <div className="when"><time dateTime={new Date(e.at).toISOString()} title={absolute(e.at)}>{relative(e.at)}</time></div>
      {detail && <div className="detail">{detail}</div>}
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
        const q = new URLSearchParams({ wait: "25", limit: "100" });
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
          {events.map((e) => <Item key={key(e)} e={e} fresh={fresh.has(key(e))} />)}
        </ol>
      )}
    </div>
  );
}

// An agent's codespace, in the page (program#394, journey 1; the frames in program's project/design,
// projects/design/machines): its folder as a tree, what changed in it lately, a file read (Markdown rendered,
// an image shown, a log that tails), files put in and taken out, and shells of the person's own. The page
// (pages/agents/[...name]/codespace.astro) only places it; from arriving on, every call is the page's own
// to `/-/machine/<op>` (lib/machine.ts says what each answers), same origin. Where the page says
// "codespace", the platform says "machine": the agent's container, which is GitHub's codespace.
// The shell is islands/MachineShell.tsx, loaded only once someone opens one.
import DOMPurify from "dompurify";
import { marked } from "marked";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useLayoutEffect,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import { ICONS, type IconName } from "../components/icons";
import { bytes, relative, sessionsPath } from "../lib/format";
import {
  joinPath,
  live,
  lookOf,
  machineUrl,
  SHOW_BYTES,
  splitPath,
  TAIL_BYTES,
  type MachineChange,
  type MachineEntry,
  type MachineListing,
  type MachineRefusal,
  contentDigest,
  readChecked,
  refusalOf,
} from "../lib/machine-view";

const MachineShell = lazy(() => import("./MachineShell.tsx"));

interface Props {
  /** The agent, `owner/name`. */
  agent: string;
  /** Its name alone, as the page says it. */
  short: string;
  /** Its page. */
  back: string;
  /** Its mark, drawn for day and night (lib/critters). */
  mark: { day: string; night: string };
}

/** The machine as read on arriving: its folder and what changed in the last hour. */
interface Opened {
  readonly folder: MachineListing;
  readonly lately: readonly MachineChange[];
  readonly now: number;
}

/** An icon from githost's set, decorative: the words beside it say the thing. */
function Ico({ name }: { name: IconName }): ReactNode {
  return (
    <svg
      className="octicon"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}

/** The link that takes a file (or a folder, as .tar.gz) out: a download, recorded on the agent's stream. */
function takeHref(agent: string, path: string, dir: boolean): string {
  return dir
    ? machineUrl(agent, "tar", { path })
    : machineUrl(agent, "file", { path, take: "1" });
}

/** A folder's listing, from the machine. */
async function list(agent: string, path: string): Promise<MachineListing> {
  const res = await fetch(machineUrl(agent, "ls", { path }), {
    credentials: "same-origin",
  });
  if (!res.ok) throw new Error(await reason(res));
  return (await res.json()) as MachineListing;
}

/** What a refused call says, in its own words. */
async function reason(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json();
    const message: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "message")
        : undefined;
    if (typeof message === "string" && message !== "") return message;
  } catch {
    // Not JSON: say the status.
  }
  return res.status === 502 || res.status === 503
    ? "Its codespace didn’t answer. Try again in a minute."
    : `It answered ${String(res.status)}.`;
}

type Shown =
  | { readonly kind: "lately" }
  | { readonly kind: "file"; readonly path: string };

/** A note at the foot of the page, after a file went in. */
interface Note {
  readonly text: ReactNode;
  readonly tone: "done" | "failed";
}

/**
 * Arriving: the folder's own listing (which records the arrival on the agent's stream), then what changed
 * lately. A machine that isn't running says why, and an asleep agent's can be woken: its machine comes up,
 * the agent stays asleep, which takes about a minute.
 */
export default function Machine(props: Props): ReactNode {
  const { agent, short, back } = props;
  const [state, setState] = useState<
    | { readonly kind: "arriving" }
    | { readonly kind: "open"; readonly opened: Opened }
    | { readonly kind: "refused"; readonly refusal: MachineRefusal }
    | { readonly kind: "waking"; readonly since: number }
  >({ kind: "arriving" });
  const [tick, setTick] = useState(0);

  const arrive = useCallback(async (): Promise<MachineRefusal | Opened> => {
    const res = await fetch(machineUrl(agent, "ls"), {
      credentials: "same-origin",
    });
    if (!res.ok) {
      const { type, message } = await refusalBody(res);
      return refusalOf(res.status, type, message);
    }
    const folder = (await res.json()) as MachineListing;
    const changed = await fetch(
      machineUrl(agent, "lately", { within: "3600" }),
      { credentials: "same-origin" },
    );
    const lately = changed.ok
      ? ((await changed.json()) as { entries: MachineChange[] }).entries
      : [];
    return { folder, lately, now: Date.now() };
  }, [agent]);

  const wake = useCallback(async () => {
    // Said at once: the request is on its way, and a press that shows nothing reads as broken.
    setTick(0);
    setState({ kind: "waking", since: Date.now() });
    const res = await fetch(machineUrl(agent, "wake"), {
      method: "POST",
      credentials: "same-origin",
    }).catch(() => null);
    if (res === null)
      setState({
        kind: "refused",
        refusal: { kind: "unreachable", status: 0 },
      });
    else if (!res.ok) {
      const { type, message } = await refusalBody(res);
      setState({
        kind: "refused",
        refusal: refusalOf(res.status, type, message),
      });
    }
  }, [agent]);

  // Arriving: from the agent's page's "Wake its machine" (`?wake`), an asleep machine is woken straight away.
  useEffect(() => {
    void (async () => {
      const r = await arrive();
      if (
        !("folder" in r) &&
        r.kind === "asleep" &&
        new URLSearchParams(window.location.search).has("wake")
      ) {
        await wake();
        return;
      }
      setState(
        "folder" in r
          ? { kind: "open", opened: r }
          : { kind: "refused", refusal: r },
      );
    })();
  }, [arrive, wake]);

  // Waking: ask again every three seconds until the machine answers, saying the time passing.
  useEffect(() => {
    if (state.kind !== "waking") return;
    const t = window.setTimeout(() => {
      void (async () => {
        setTick((n) => n + 1);
        if (tick % 3 !== 2) return;
        const r = await arrive();
        if ("folder" in r) setState({ kind: "open", opened: r });
        else if (
          // Past three minutes it isn't coming: still asleep, it offers to wake it again.
          !(
            (r.kind === "asleep" || r.kind === "unreachable") &&
            Date.now() - state.since < 180_000
          )
        )
          setState({ kind: "refused", refusal: r });
      })();
    }, 1000);
    return () => window.clearTimeout(t);
  }, [state, tick, arrive]);

  if (state.kind === "open") return <Open {...props} {...state.opened} />;
  const mark = (
    <span
      className="mark critter square mc-bigmark"
      style={{ "--size": "64px" } as React.CSSProperties}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: props.mark.day + props.mark.night }}
    />
  );
  if (state.kind === "arriving")
    return (
      <div className="mc-wait" role="status">
        {mark}
        <p>Opening {short}’s codespace…</p>
      </div>
    );
  if (state.kind === "waking") {
    const secs = Math.round((Date.now() - state.since) / 1000);
    return (
      <section className="mc-wait" aria-labelledby="mc-wake-h">
        {mark}
        <h1 id="mc-wake-h">Waking {short}’s codespace</h1>
        <p>
          This takes about a minute, and {short} itself stays asleep: you get
          its folder and a shell, and {short} doesn’t start working.
        </p>
        <div
          className="mc-wbar"
          role="progressbar"
          aria-label="Waking its codespace"
          aria-valuemin={0}
          aria-valuemax={60}
          aria-valuenow={Math.min(secs, 60)}
          aria-valuetext={`${String(secs)} seconds of about a minute`}
        >
          <span
            style={{ width: `${String(Math.min(100, (secs / 60) * 100))}%` }}
          />
        </div>
        <p className="mc-meta">
          {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")} so far.{" "}
          <a href={back}>Back to {short}</a>
        </p>
      </section>
    );
  }
  const r = state.refusal;
  return (
    <section className="mc-wait" aria-labelledby="mc-refused-h">
      {mark}
      {r.kind === "asleep" && (
        <>
          <h1 id="mc-refused-h">
            {short} is asleep, and its codespace with it
          </h1>
          <p>
            Waking its codespace takes about a minute, and {short} itself stays
            asleep: you get its folder and a shell, and {short} doesn’t start
            working.
          </p>
          <div className="mc-acts">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void wake()}
            >
              Wake its codespace
            </button>
            <a className="btn" href={back}>
              Back to {short}
            </a>
          </div>
        </>
      )}
      {r.kind === "login" && (
        <>
          <h1 id="mc-refused-h">{r.line}</h1>
          <p>
            A shell there could read that login. You can still give {short}{" "}
            work, fund it or stop it from its page.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {short}
            </a>
          </div>
        </>
      )}
      {r.kind === "secrets" && (
        <>
          <h1 id="mc-refused-h">
            {short}’s codespace holds someone’s own secrets, so only they can
            open it
          </h1>
          <p>
            A shell there could read those secrets. You can still give {short}{" "}
            work, fund it or stop it from its page.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {short}
            </a>
          </div>
        </>
      )}
      {r.kind === "no-machine" && (
        <>
          <h1 id="mc-refused-h">
            {short} isn’t running, so it has no codespace
          </h1>
          <p>
            Its codespace comes with a session. Start {short} from its page, or
            try again once a session that’s starting or stopping has settled.
          </p>
          <div className="mc-acts">
            <a
              className="btn btn-primary"
              href={sessionsPath(agent, { start: "1" })}
            >
              Start a session…
            </a>
            <a className="btn" href={back}>
              Back to {short}
            </a>
          </div>
        </>
      )}
      {r.kind === "own-computer" && (
        <>
          <h1 id="mc-refused-h">
            {short} runs on a computer, not in a codespace
          </h1>
          <p>
            Its files are on the computer it was started on. githost opens only
            the codespaces it runs itself.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {short}
            </a>
          </div>
        </>
      )}
      {r.kind === "person-only" && (
        <>
          <h1 id="mc-refused-h">Only a person opens an agent’s codespace</h1>
          <p>
            Opening it is done by hand, from {short}’s page, by someone who may
            steer it.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {short}
            </a>
          </div>
        </>
      )}
      {r.kind === "not-yours" && (
        <>
          <h1 id="mc-refused-h">This codespace isn’t yours to open</h1>
          <p>
            Only the people who may steer {short} can open its codespace. Ask
            whoever runs it.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {short}
            </a>
          </div>
        </>
      )}
      {r.kind === "signed-out" && (
        <>
          <h1 id="mc-refused-h">You’re signed out</h1>
          <p>Sign in again to open {short}’s codespace.</p>
          <div className="mc-acts">
            <a
              className="btn btn-primary"
              href={`/signin?next=${encodeURIComponent(window.location.pathname)}`}
            >
              Sign in
            </a>
          </div>
        </>
      )}
      {r.kind === "unreachable" && (
        <>
          <h1 id="mc-refused-h">{short}’s codespace didn’t answer</h1>
          <p>
            Nothing in its codespace answered just now. Try again in a minute.
          </p>
          <div className="mc-acts">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setState({ kind: "arriving" });
                void (async () => {
                  const again = await arrive();
                  setState(
                    "folder" in again
                      ? { kind: "open", opened: again }
                      : { kind: "refused", refusal: again },
                  );
                })();
              }}
            >
              Try again
            </button>
            <a className="btn" href={back}>
              Back to {short}
            </a>
          </div>
        </>
      )}
    </section>
  );
}

/**
 * Markdown made safe to show: DOMPurify after marked, and only images carried in the file itself
 * (`data:`). One pointing anywhere else would load from the viewer's browser, telling that host who
 * is reading; it shows as its alt text instead.
 */
function sanitized(html: string): string {
  const keep = (node: Element): void => {
    if (node.tagName !== "IMG") return;
    const src = node.getAttribute("src") ?? "";
    if (src.startsWith("data:image/")) return;
    node.replaceWith(document.createTextNode(node.getAttribute("alt") ?? ""));
  };
  DOMPurify.addHook("afterSanitizeAttributes", keep);
  try {
    return DOMPurify.sanitize(html);
  } finally {
    DOMPurify.removeHook("afterSanitizeAttributes", keep);
  }
}

/** A refusal's body: `{message, type}`, or nothing readable. */
async function refusalBody(
  res: Response,
): Promise<{ type: string | undefined; message: string | undefined }> {
  try {
    const body: unknown = await res.json();
    if (typeof body !== "object" || body === null)
      return { type: undefined, message: undefined };
    const type: unknown = Reflect.get(body, "type");
    const message: unknown = Reflect.get(body, "message");
    return {
      type: typeof type === "string" ? type : undefined,
      message: typeof message === "string" ? message : undefined,
    };
  } catch {
    return { type: undefined, message: undefined };
  }
}

/** The machine, open: the strip, the files and the shells. */
function Open({
  agent,
  short,
  back,
  mark,
  folder,
  lately,
  now,
}: Props & Opened): ReactNode {
  const [view, setView] = useState<"files" | "shell">("files");
  // The shell beside the files (at 1440), once opened; with view "shell" it fills the page.
  const [dock, setDock] = useState(false);
  const [shellOpened, setShellOpened] = useState(false);
  const [listings, setListings] = useState<ReadonlyMap<string, MachineListing>>(
    () => new Map([["", folder]]),
  );
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [shown, setShown] = useState<Shown>({ kind: "lately" });
  const [changes, setChanges] = useState(lately);
  const [note, setNote] = useState<Note | null>(null);
  const [noteAt, setNoteAt] = useState<string | undefined>(undefined);
  // A notice sits just above the shell's bar or the docked shell, so it never covers them.
  useLayoutEffect(() => {
    if (note === null) return;
    const place = (): void => {
      const foot = document.querySelector(".mc-dockbar, .mc-dock.open");
      const top = foot?.getBoundingClientRect().top;
      setNoteAt(
        top === undefined || top >= window.innerHeight
          ? undefined
          : `${String(Math.round(window.innerHeight - top + 12))}px`,
      );
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { passive: true });
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place);
    };
  }, [note]);
  const [drag, setDrag] = useState<{
    readonly over: string;
    readonly name: string;
  } | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  const putInput = useRef<HTMLInputElement>(null);

  const openShell = useCallback((full: boolean) => {
    setShellOpened(true);
    if (full) setView("shell");
    else {
      setView("files");
      setDock(true);
    }
  }, []);

  // Ctrl+` opens and closes the shell beside the files, as the dock's bar says.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "`") {
        e.preventDefault();
        if (dock && view === "files") setDock(false);
        else openShell(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dock, view, openShell]);

  const toggle = useCallback(
    async (path: string) => {
      const next = new Set(open);
      if (next.has(path)) next.delete(path);
      else {
        next.add(path);
        if (!listings.has(path)) {
          try {
            const l = await list(agent, path);
            setListings((m) => new Map(m).set(path, l));
          } catch (e) {
            setNote({
              tone: "failed",
              text: (
                <>
                  Couldn’t open <code>{path}</code>:{" "}
                  {e instanceof Error ? e.message : String(e)}
                </>
              ),
            });
            return;
          }
        }
      }
      setOpen(next);
    },
    [agent, listings, open],
  );

  // The folder a file goes into: the one being looked at (an open file's), or the agent's folder.
  const here = shown.kind === "file" ? splitPath(shown.path).dir : "";

  const refresh = useCallback(
    async (dir: string) => {
      try {
        const l = await list(agent, dir);
        setListings((m) => new Map(m).set(dir, l));
      } catch {
        // The tree keeps what it had; the note already says what went in.
      }
    },
    [agent],
  );

  /** Put one file in `dir`: asked first when one of that name is there already. */
  const put = useCallback(
    async (file: File, dir: string) => {
      const path = joinPath(dir, file.name);
      const bytes = await file.arrayBuffer();
      const digest = await contentDigest(bytes);
      // The door checks the bytes against their digest and answers 422 `damaged` where they don't
      // match: sent again, twice at most.
      const send = async (replace: boolean): Promise<Response> => {
        let res: Response | undefined;
        for (let tries = 0; tries < 3; tries++) {
          res = await fetch(machineUrl(agent, "file", { path }), {
            method: "PUT",
            credentials: "same-origin",
            headers: {
              "content-digest": digest,
              ...(replace ? {} : { "if-none-match": "*" }),
            },
            body: bytes,
          });
          if (
            res.status !== 422 ||
            (await refusalBody(res.clone())).type !== "damaged"
          )
            return res;
        }
        return res ?? Response.error();
      };
      let res = await send(false);
      if (res.status === 412) {
        if (
          !window.confirm(
            `${path} is already in ${short}’s folder. Replace it with yours?`,
          )
        )
          return;
        res = await send(true);
      }
      if (!res.ok) {
        setNote({
          tone: "failed",
          text:
            res.status === 422 ? (
              <>
                <code>{file.name}</code> arrived damaged each time it was sent,
                so it wasn’t put in. Try again.
              </>
            ) : (
              <>Not put in: {await reason(res)}</>
            ),
        });
        return;
      }
      setFresh((f) => new Set(f).add(path));
      if (dir !== "") setOpen((o) => new Set(o).add(dir));
      await refresh(dir);
      setNote({
        tone: "done",
        text: (
          <>
            <b>Put in.</b> <code>{file.name}</code> is in{" "}
            {dir === "" ? "its folder" : <code>{`${dir}/`}</code>}, and {short}{" "}
            hasn’t been told.{" "}
            <a
              href={`${back}?${new URLSearchParams({ draft: `I put ${path} in your folder.` }).toString()}#write`}
            >
              Tell it…
            </a>
          </>
        ),
      });
    },
    [agent, back, refresh, short],
  );

  const putAll = useCallback(
    async (files: FileList | readonly File[], dir: string) => {
      for (const f of Array.from(files)) await put(f, dir);
    },
    [put],
  );

  const onDragOver = (e: DragEvent, dir: string) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    const item = e.dataTransfer.items[0];
    const name = item?.kind === "file" ? (item.getAsFile()?.name ?? "") : "";
    if (drag?.over !== dir) setDrag({ over: dir, name });
  };
  const onDrop = (e: DragEvent, dir: string) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    setDrag(null);
    void putAll(e.dataTransfer.files, dir);
  };

  const refreshLately = useCallback(async () => {
    const res = await fetch(machineUrl(agent, "lately", { within: "3600" }), {
      credentials: "same-origin",
    });
    if (res.ok)
      setChanges(((await res.json()) as { entries: MachineChange[] }).entries);
  }, [agent]);

  const showFile = (path: string) => {
    setShown({ kind: "file", path });
    setView("files");
  };

  return (
    <div
      className={`mc${view === "shell" ? " mc-shell" : ""}${shown.kind === "file" ? " mc-file-open" : ""}`}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDrag(null);
      }}
    >
      <div className="mc-strip">
        <a className="mc-back" href={back} aria-label={`Back to ${short}`}>
          <span
            className="mark critter square"
            style={{ "--size": "28px" } as React.CSSProperties}
            aria-hidden="true"
            dangerouslySetInnerHTML={{ __html: mark.day + mark.night }}
          />
          <span className="mc-name">{short}</span>
        </a>
        <span className="mc-slash" aria-hidden="true">
          /
        </span>
        <h1 className="mc-title">Its codespace</h1>
        <span className="mc-state">
          <span className="mc-dot" aria-hidden="true" />
          running
        </span>
        <div className="mc-seg" role="tablist" aria-label="Its codespace">
          <button
            type="button"
            role="tab"
            id="mc-tab-files"
            aria-selected={view === "files"}
            aria-controls="mc-files"
            onClick={() => setView("files")}
          >
            Files
          </button>
          <button
            type="button"
            role="tab"
            id="mc-tab-shell"
            aria-selected={view === "shell"}
            aria-controls="mc-shell"
            onClick={() => openShell(true)}
          >
            Shell
          </button>
        </div>
        <a className="btn btn-sm mc-leave" href={back}>
          Leave
        </a>
      </div>
      <p className="mc-note">
        You’re in {short}’s codespace. Its page keeps a line for this visit:
        that you came, whether you used the shell, and what you put in or took
        out.
      </p>

      <div
        className="mc-body"
        hidden={view !== "files"}
        id="mc-files"
        role="tabpanel"
        aria-labelledby="mc-tab-files"
      >
        <div className="mc-grid">
          <nav
            className="mc-tree"
            aria-label="Its folder"
            onDragOver={(e) => onDragOver(e, "")}
            onDrop={(e) => onDrop(e, "")}
          >
            <div className="mc-tree-h">
              <p className="mc-path">
                <span className="mono">~</span> its folder
              </p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => putInput.current?.click()}
              >
                <Ico name="upload" />
                Put a file in…
              </button>
              <input
                ref={putInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  if (e.currentTarget.files !== null)
                    void putAll(e.currentTarget.files, here);
                  e.currentTarget.value = "";
                }}
              />
            </div>
            <Tree
              agent={agent}
              dir=""
              level={1}
              listings={listings}
              open={open}
              fresh={fresh}
              current={shown.kind === "file" ? shown.path : ""}
              drop={drag?.over ?? null}
              onToggle={(p) => void toggle(p)}
              onOpen={showFile}
              onDragOver={onDragOver}
              onDrop={onDrop}
            />
            {(listings.get("")?.truncated ?? false) && (
              <p className="mc-cut">
                Its folder has more than this shows. The shell lists the rest.
              </p>
            )}
          </nav>
          <main
            className="mc-view"
            onDragOver={(e) => onDragOver(e, here)}
            onDrop={(e) => onDrop(e, here)}
          >
            {drag !== null ? (
              <div className="mc-drop" aria-hidden="true">
                {drag.name !== "" && (
                  <p className="mc-drop-file">
                    <Ico name="file" />
                    <b>{drag.name}</b>
                  </p>
                )}
                <p className="mc-drop-where">
                  Drop to put it in{" "}
                  <span className="mono">
                    {drag.over === "" ? "its folder" : `${drag.over}/`}
                  </span>
                </p>
                <p className="mc-drop-hint">
                  Move over another folder in the tree to put it there instead.
                </p>
              </div>
            ) : shown.kind === "lately" ? (
              <Lately
                agent={agent}
                short={short}
                changes={changes}
                now={now}
                onOpen={showFile}
                onRefresh={refreshLately}
              />
            ) : (
              <FileView
                key={shown.path}
                agent={agent}
                path={shown.path}
                onBack={() => setShown({ kind: "lately" })}
              />
            )}
          </main>
        </div>
      </div>

      {shellOpened ? (
        <div
          className={
            view === "shell"
              ? "mc-shellpage"
              : dock
                ? "mc-dock open"
                : "mc-dock-hidden"
          }
          id="mc-shell"
          role="tabpanel"
          aria-labelledby="mc-tab-shell"
          hidden={view === "files" && !dock}
        >
          <Suspense fallback={<p className="mc-loading">Opening a shell…</p>}>
            <MachineShell
              agent={agent}
              short={short}
              full={view === "shell"}
              onFill={() => setView("shell")}
              onBeside={() => {
                setView("files");
                setDock(true);
              }}
            />
          </Suspense>
        </div>
      ) : null}
      {view === "files" && !dock && (
        <button
          type="button"
          className="mc-dockbar"
          aria-expanded="false"
          onClick={() => openShell(false)}
        >
          <span className="mc-dock-t">
            <Ico name="terminal" />
            Shell
          </span>
          <span className="mc-dock-k">commands act as {short}</span>
          <kbd>Ctrl</kbd>
          <kbd>`</kbd>
        </button>
      )}
      {note !== null && (
        <div
          className={`mc-toast ${note.tone}`}
          role="status"
          style={
            noteAt === undefined
              ? undefined
              : ({ "--mc-toast-at": noteAt } as React.CSSProperties)
          }
        >
          {note.tone === "failed" && (
            <span className="mc-toast-i">
              <Ico name="alert" />
            </span>
          )}
          <p>{note.text}</p>
          <button
            type="button"
            className="mc-x"
            aria-label="Dismiss"
            onClick={() => setNote(null)}
          >
            <Ico name="x" />
          </button>
        </div>
      )}
    </div>
  );
}

interface TreeProps {
  agent: string;
  dir: string;
  level: number;
  listings: ReadonlyMap<string, MachineListing>;
  open: ReadonlySet<string>;
  fresh: ReadonlySet<string>;
  current: string;
  drop: string | null;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
  onDragOver: (e: DragEvent, dir: string) => void;
  onDrop: (e: DragEvent, dir: string) => void;
}

/**
 * One folder's entries, folders first, then files, each by name: a nested list of buttons, a folder's
 * saying whether it's open (the disclosure pattern; every row is one Tab stop, as a list of links is).
 */
function Tree(p: TreeProps): ReactNode {
  const listing = p.listings.get(p.dir);
  const entries = useMemo(
    () =>
      [...(listing?.entries ?? [])].sort((x, y) =>
        (x.type === "dir") === (y.type === "dir")
          ? x.name.localeCompare(y.name)
          : x.type === "dir"
            ? -1
            : 1,
      ),
    [listing],
  );
  return (
    <ul className="mc-tl" aria-label={p.level === 1 ? "Its folder" : undefined}>
      {entries.map((e) => (
        <TreeItem key={e.name} {...p} entry={e} />
      ))}
    </ul>
  );
}

function TreeItem(p: TreeProps & { entry: MachineEntry }): ReactNode {
  const { entry } = p;
  const path = joinPath(p.dir, entry.name);
  const dir = entry.type === "dir";
  const isOpen = dir && p.open.has(path);
  const icon: IconName = dir
    ? "file-directory"
    : lookOf(path) === "log"
      ? "list-unordered"
      : "file";
  return (
    <li
      className={p.drop === path ? "mc-ti drop" : "mc-ti"}
      onDragOver={dir ? (e) => p.onDragOver(e, path) : undefined}
      onDrop={dir ? (e) => p.onDrop(e, path) : undefined}
    >
      <div
        className={`mc-row${p.current === path ? " cur" : ""}`}
        style={{ "--l": p.level } as React.CSSProperties}
      >
        <button
          type="button"
          className="mc-row-open"
          aria-expanded={dir ? isOpen : undefined}
          aria-current={p.current === path ? "true" : undefined}
          onClick={() => (dir ? p.onToggle(path) : p.onOpen(path))}
        >
          <span className="mc-tw" aria-hidden="true">
            {dir ? (isOpen ? "▾" : "▸") : ""}
          </span>
          <Ico name={icon} />
          <span className="mc-tn">{entry.name}</span>
          {entry.branch !== undefined && (
            <span className="mc-tbranch mono">
              <span className="sr-only">, on branch </span>
              {entry.branch}
            </span>
          )}
          {p.fresh.has(path) && (
            <span className="mc-tfresh">just now, from you</span>
          )}
        </button>
        <a
          className="mc-take"
          href={takeHref(p.agent, path, dir)}
          download
          aria-label={`Take out ${entry.name}${dir ? ", as a .tar.gz" : ""}`}
          title="Take out"
        >
          <Ico name="download" />
        </a>
      </div>
      {isOpen && (
        <Tree
          agent={p.agent}
          dir={path}
          level={p.level + 1}
          listings={p.listings}
          open={p.open}
          fresh={p.fresh}
          current={p.current}
          drop={p.drop}
          onToggle={p.onToggle}
          onOpen={p.onOpen}
          onDragOver={p.onDragOver}
          onDrop={p.onDrop}
        />
      )}
    </li>
  );
}

/** What changed in its folder in the last hour, whoever changed it, newest first: nearly always why someone came. */
function Lately(p: {
  agent: string;
  short: string;
  changes: readonly MachineChange[];
  now: number;
  onOpen: (path: string) => void;
  onRefresh: () => Promise<void>;
}): ReactNode {
  const [at, setAt] = useState(p.now);
  const { onRefresh } = p;
  useEffect(() => {
    const t = window.setInterval(() => {
      setAt(Date.now());
      void onRefresh();
    }, 30_000);
    return () => window.clearInterval(t);
  }, [onRefresh]);
  const files = p.changes.filter((c) => c.type !== "dir");
  return (
    <section className="mc-lately" aria-labelledby="mc-lately-h">
      <h2 id="mc-lately-h">Lately</h2>
      {files.length === 0 ? (
        <p className="mc-lede">
          Nothing in {p.short}’s folder changed in the last hour. The whole
          folder is in the tree.
        </p>
      ) : (
        <>
          <p className="mc-lede">
            What changed in {p.short}’s folder in the last hour, newest first.
          </p>
          <ul className="mc-sheet mc-changes">
            {files.map((c) => {
              const { dir, name } = splitPath(c.path);
              // Only a log says it's being written: any other file just changed, perhaps by whoever is looking.
              const writing = lookOf(c.path) === "log" && live(c.mtime, at);
              return (
                <li key={c.path}>
                  <Ico
                    name={lookOf(c.path) === "log" ? "list-unordered" : "file"}
                  />
                  <button
                    type="button"
                    className="mc-cp"
                    onClick={() => p.onOpen(c.path)}
                  >
                    {dir !== "" && <span className="mc-dir">{dir}/</span>}
                    <span className="mc-fn">{name}</span>
                  </button>
                  <span className={writing ? "mc-when live" : "mc-when"}>
                    {writing ? (
                      <>
                        <span className="mc-pulse" aria-hidden="true" />
                        writing now
                      </>
                    ) : (
                      relative(c.mtime, at)
                    )}
                  </span>
                  <span className="mc-size">{bytes(c.size)}</span>
                  <a
                    className="mc-take"
                    href={takeHref(p.agent, c.path, false)}
                    download
                    aria-label={`Take out ${c.path}`}
                    title="Take out"
                  >
                    <Ico name="download" />
                  </a>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <h2 className="mc-h2">About this codespace</h2>
      <dl className="mc-facts">
        <div>
          <dt>Its folder</dt>
          <dd>
            <span className="mono">~</span>, githost’s folder for {p.short}
          </dd>
        </div>
        <div>
          <dt>Signed in to githost</dt>
          <dd>
            as {p.short}, with its own grant. Nothing of yours is in here.
          </dd>
        </div>
      </dl>
    </section>
  );
}

/** One file, shown as what it is. */
function FileView({
  agent,
  path,
  onBack,
}: {
  agent: string;
  path: string;
  onBack: () => void;
}): ReactNode {
  const look = lookOf(path);
  const { dir, name } = splitPath(path);
  const [state, setState] = useState<
    | { readonly kind: "loading" }
    | { readonly kind: "failed"; readonly why: string }
    | {
        readonly kind: "text";
        readonly text: string;
        readonly size: number;
        readonly mtime: number;
        readonly from: number;
      }
    | {
        readonly kind: "image";
        readonly url: string;
        readonly size: number;
        readonly mtime: number;
      }
  >({ kind: "loading" });
  const [source, setSource] = useState(false);
  const [following, setFollowing] = useState(true);
  const [fresh, setFresh] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);

  // The first read: the whole file up to 1 MiB, or a log's last 64 KiB.
  useEffect(() => {
    // Whether this read was given up (another file opened), checked after each wait.
    const run: { gone: boolean; url: string } = { gone: false, url: "" };
    const given = (): boolean => run.gone;
    void (async () => {
      const tail = look === "log";
      const read = await readChecked(
        machineUrl(
          agent,
          "file",
          tail
            ? { path, offset: String(-TAIL_BYTES), length: String(TAIL_BYTES) }
            : { path, offset: "0", length: String(SHOW_BYTES) },
        ),
      );
      if (given()) return;
      if (!read.ok)
        return setState({
          kind: "failed",
          why:
            read.res === undefined
              ? "It arrived damaged twice. Try opening it again."
              : await reason(read.res),
        });
      const { res, bytes } = read;
      const size = Number(res.headers.get("x-size") ?? 0);
      const mtime = Number(res.headers.get("x-mtime") ?? 0);
      if (look === "image") {
        run.url = URL.createObjectURL(
          new Blob([bytes], {
            type: path.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "",
          }),
        );
        if (!given()) setState({ kind: "image", url: run.url, size, mtime });
        return;
      }
      const text = new TextDecoder().decode(bytes);
      if (!given())
        setState({
          kind: "text",
          text,
          size,
          mtime,
          from: tail ? Math.max(0, size - TAIL_BYTES) : 0,
        });
    })();
    return () => {
      run.gone = true;
      if (run.url !== "") URL.revokeObjectURL(run.url);
    };
  }, [agent, path, look]);

  // A log follows itself: what was written since, every two seconds, while following.
  useEffect(() => {
    if (look !== "log" || state.kind !== "text" || !following) return;
    const t = window.setTimeout(() => {
      void (async () => {
        const read = await readChecked(
          machineUrl(agent, "file", {
            path,
            offset: String(state.size),
            length: String(SHOW_BYTES),
          }),
        );
        // Not there, or damaged twice: the next turn asks again from the same place.
        if (!read.ok) return setState({ ...state });
        const { res, bytes } = read;
        const size = Number(res.headers.get("x-size") ?? state.size);
        const more = new TextDecoder().decode(bytes);
        if (more === "" && size === state.size) return setState({ ...state });
        setFresh(more.split("\n").filter((l) => l !== "").length);
        setState({
          ...state,
          text: state.text + more,
          size,
          mtime: Number(res.headers.get("x-mtime") ?? state.mtime),
        });
      })();
    }, 2000);
    return () => window.clearTimeout(t);
  }, [agent, path, look, state, following]);

  // Following keeps the newest line in view; scrolling up pauses it.
  useEffect(() => {
    const el = logRef.current;
    if (look === "log" && following && el !== null)
      el.scrollTop = el.scrollHeight;
  }, [look, following, state]);

  const html = useMemo(
    () =>
      look === "markdown" && state.kind === "text" && !source
        ? sanitized(marked.parse(state.text, { async: false, gfm: true }))
        : "",
    [look, state, source],
  );
  const lines =
    state.kind === "text" && look === "log" ? state.text.split("\n") : [];
  if (lines.at(-1) === "") lines.pop();

  return (
    <section className="mc-file" aria-labelledby="mc-file-h">
      <div className="mc-fhead">
        <button
          type="button"
          className="mc-fback"
          onClick={onBack}
          aria-label="Back to Lately"
        >
          ‹
        </button>
        <h2 id="mc-file-h" className="mc-crumb mono">
          {dir !== "" && <span className="mc-dir">{dir}/</span>}
          <b>{name}</b>
        </h2>
        {state.kind !== "loading" && state.kind !== "failed" && (
          <span className="mc-fmeta">
            {look === "log" && live(state.mtime, Date.now()) ? (
              <>
                <span className="mc-pulse" aria-hidden="true" />
                being written ·{" "}
              </>
            ) : null}
            {bytes(state.size)}
            {look !== "log" && state.mtime > 0
              ? ` · changed ${relative(state.mtime)}`
              : ""}
          </span>
        )}
        {look === "markdown" && (
          <div className="mc-fseg" role="group" aria-label="Show as">
            <button
              type="button"
              aria-pressed={!source}
              onClick={() => setSource(false)}
            >
              Read
            </button>
            <button
              type="button"
              aria-pressed={source}
              onClick={() => setSource(true)}
            >
              Source
            </button>
          </div>
        )}
        {look === "log" && (
          <div className="mc-fseg" role="group" aria-label="Following">
            <button
              type="button"
              aria-pressed={following}
              onClick={() => setFollowing(true)}
            >
              Following
            </button>
            <button
              type="button"
              aria-pressed={!following}
              onClick={() => setFollowing(false)}
            >
              Pause
            </button>
          </div>
        )}
        <a
          className="btn btn-sm mc-takeout"
          href={takeHref(agent, path, false)}
          download
        >
          <Ico name="download" />
          Take out
        </a>
      </div>
      {state.kind === "loading" && (
        <p className="mc-loading">Reading {name}…</p>
      )}
      {state.kind === "failed" && (
        <p className="mc-failed">
          Couldn’t read {name}. {state.why}
        </p>
      )}
      {state.kind === "image" && (
        <img className="mc-img" src={state.url} alt={name} />
      )}
      {state.kind === "text" && look === "markdown" && !source && (
        <article
          className="markdown mc-md"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
      {state.kind === "text" && look === "log" && (
        <>
          {state.from > 0 && (
            <p className="mc-skip">
              Showing the last {bytes(state.size - state.from)}.{" "}
              <a href={takeHref(agent, path, false)} download>
                Take out the whole log
              </a>
            </p>
          )}
          <pre
            ref={logRef}
            className="mc-log"
            tabIndex={0}
            aria-label={`${name}, newest at the foot`}
            onScroll={(e) => {
              const el = e.currentTarget;
              const atFoot =
                el.scrollHeight - el.scrollTop - el.clientHeight < 24;
              if (!atFoot && following) setFollowing(false);
            }}
          >
            {lines.map((l, i) => (
              <span
                key={i}
                className={i >= lines.length - fresh ? "mc-ll fresh" : "mc-ll"}
              >
                {l}
                {"\n"}
              </span>
            ))}
          </pre>
          <p className="mc-tail">
            {following
              ? "Following new lines as they’re written"
              : "Paused. Press Following to catch up."}
          </p>
        </>
      )}
      {state.kind === "text" &&
        (look === "text" || (look === "markdown" && source)) && (
          <pre className="mc-text" tabIndex={0}>
            {state.text}
          </pre>
        )}
      {state.kind === "text" && look === "binary" && (
        <p className="mc-binary">
          {name} isn’t text. Take it out to open it on your computer.
        </p>
      )}
      {state.kind === "text" && state.size > SHOW_BYTES && look !== "log" && (
        <p className="mc-skip">
          This shows the first {bytes(SHOW_BYTES)} of {bytes(state.size)}. Take
          it out for the rest.
        </p>
      )}
    </section>
  );
}

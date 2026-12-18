// Shells of a person's own in an agent's machine (program#394, journey 1), for islands/Machine.tsx: a real
// terminal (xterm.js) on one WebSocket each to `/-/machine/shell` (lib/machine.ts), its bytes both ways as
// binary frames, a text frame `{"resize":[cols,rows]}` when the window changes. Its colors are githost's own
// tokens, read from the page, so it sits in the page in light and in dark. Every key goes to the shell, Tab
// and Esc included, so F6 is the keyboard's way out to the page; a screen reader hears output as it comes
// (xterm's screen reader mode). On a touch screen, a row of the keys a touch keyboard lacks sits under it.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ICONS, type IconName } from "../components/icons";
import { machineUrl } from "../lib/machine-view";

interface Props {
  agent: string;
  short: string;
  /** Filling the page, or beside the files. */
  full: boolean;
  onFill: () => void;
  onBeside: () => void;
}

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

/**
 * The terminal's colors, from the page's tokens: the inset surface, ink, and the syntax colors for ANSI.
 * A token is `light-dark(…)`, which only a property resolves, so each is read through a probe's `color`.
 */
function theme(el: HTMLElement): ITheme {
  const probe = document.createElement("span");
  probe.hidden = true;
  el.append(probe);
  const v = (name: string) => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color;
  };
  const colors = {
    background: v("--bg-inset"),
    foreground: v("--fg-default"),
    cursor: v("--fg-default"),
    cursorAccent: v("--bg-inset"),
    selectionBackground: v("--bg-selected"),
    black: v("--fg-default"),
    red: v("--syntax-deleted"),
    green: v("--syntax-string"),
    yellow: v("--syntax-type"),
    blue: v("--syntax-constant"),
    magenta: v("--syntax-function"),
    cyan: v("--syntax-tag"),
    white: v("--fg-muted"),
    brightBlack: v("--syntax-comment"),
    brightRed: v("--syntax-keyword"),
    brightGreen: v("--syntax-string"),
    brightYellow: v("--syntax-type"),
    brightBlue: v("--syntax-constant"),
    brightMagenta: v("--syntax-function"),
    brightCyan: v("--syntax-tag"),
    brightWhite: v("--fg-default"),
  } satisfies ITheme;
  probe.remove();
  return colors;
}

/** What each key of the touch row sends: the bytes a keyboard's key would. */
const KEYS: readonly {
  readonly label: string;
  readonly name: string;
  readonly send: string;
}[] = [
  { label: "Esc", name: "Escape", send: "\x1b" },
  { label: "Tab", name: "Tab", send: "\t" },
  { label: "Ctrl‑C", name: "Control C", send: "\x03" },
  { label: "Ctrl‑D", name: "Control D", send: "\x04" },
  { label: "↑", name: "Up", send: "\x1b[A" },
  { label: "↓", name: "Down", send: "\x1b[B" },
  { label: "←", name: "Left", send: "\x1b[D" },
  { label: "→", name: "Right", send: "\x1b[C" },
  { label: "|", name: "Pipe", send: "|" },
  { label: "~", name: "Tilde", send: "~" },
  { label: "/", name: "Slash", send: "/" },
];

export default function MachineShell({
  agent,
  short,
  full,
  onFill,
  onBeside,
}: Props): ReactNode {
  const [shells, setShells] = useState<readonly number[]>([1]);
  const [current, setCurrent] = useState(1);
  return (
    <section
      className={`mc-term${full ? " full" : ""}`}
      aria-label={`Shell in ${short}’s codespace`}
      aria-describedby="mc-term-as"
    >
      <div className="mc-term-h">
        {shells.length > 1 ? (
          <div className="mc-term-tabs" role="tablist" aria-label="Shells">
            {shells.map((n) => (
              <button
                key={n}
                type="button"
                role="tab"
                aria-selected={n === current}
                onClick={() => setCurrent(n)}
              >
                Shell {n}
              </button>
            ))}
          </div>
        ) : (
          <span className="mc-term-t mono">{short}</span>
        )}
        <span className="mc-term-size mono" id="mc-term-size" />
        <span className="mc-term-sp" />
        <button
          type="button"
          className="mc-ico"
          aria-label="Another shell"
          title="Another shell"
          onClick={() => {
            const n = Math.max(...shells) + 1;
            setShells([...shells, n]);
            setCurrent(n);
          }}
        >
          <Ico name="plus" />
        </button>
        <button
          type="button"
          className="mc-ico"
          aria-label={full ? "Back beside the files" : "Fill the page"}
          title={full ? "Back beside the files" : "Fill the page"}
          onClick={full ? onBeside : onFill}
        >
          <Ico name={full ? "screen-normal" : "screen-full"} />
        </button>
      </div>
      <p className="mc-term-as" id="mc-term-as">
        Commands here act as {short}, with its keys and secrets.
      </p>
      {shells.map((n) => (
        <Shell
          key={n}
          agent={agent}
          short={short}
          shown={n === current}
          full={full}
        />
      ))}
      <p className="mc-term-f">
        Keys go to the shell. <kbd>F6</kbd> moves you out to the page; a screen
        reader hears new output as it comes.
      </p>
    </section>
  );
}

/** One shell: its terminal and its socket, which last as long as the page does. */
function Shell({
  agent,
  short,
  shown,
  full,
}: {
  agent: string;
  short: string;
  shown: boolean;
  full: boolean;
}): ReactNode {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const sock = useRef<WebSocket | null>(null);
  const [state, setState] = useState<"opening" | "open" | "closed">("opening");

  useEffect(() => {
    const el = host.current;
    if (el === null) return;
    const mono = getComputedStyle(el).getPropertyValue("--font-mono").trim();
    const t = new Terminal({
      fontFamily: mono !== "" ? mono : "monospace",
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: false,
      cursorStyle: "block",
      scrollback: 10_000,
      screenReaderMode: true,
      theme: theme(el),
      allowProposedApi: false,
    });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(el);
    f.fit();
    term.current = t;
    fit.current = f;
    const size = () => {
      const label = document.getElementById("mc-term-size");
      if (label !== null)
        label.textContent = `${String(t.cols)} × ${String(t.rows)}`;
    };
    size();

    // F6 leaves the terminal for the page; everything else is the shell's.
    t.attachCustomKeyEventHandler((e) => {
      if (e.key === "F6" && e.type === "keydown") {
        t.blur();
        document
          .querySelector<HTMLElement>(".mc-seg [aria-selected='true']")
          ?.focus();
        return false;
      }
      return true;
    });

    const url = new URL(
      machineUrl(agent, "shell", {
        cols: String(t.cols),
        rows: String(t.rows),
      }),
      location.href,
    );
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    sock.current = ws;
    const encode = new TextEncoder();
    ws.onopen = () => {
      setState("open");
      t.focus();
    };
    ws.onmessage = (m) => {
      if (m.data instanceof ArrayBuffer) t.write(new Uint8Array(m.data));
      else if (typeof m.data === "string") t.write(m.data);
    };
    ws.onclose = () => {
      setState("closed");
      t.write("\r\n\x1b[2m[This shell has ended.]\x1b[0m\r\n");
    };
    const typed = t.onData((d) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(encode.encode(d));
    });
    const resized = t.onResize(({ cols, rows }) => {
      size();
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ resize: [cols, rows] }));
    });
    // Fitting changes the terminal's size, so it waits for the next frame rather than resizing inside
    // the observer's own callback (which WebKit reports as a loop).
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => f.fit());
    });
    observer.observe(el);
    // The page's scheme can change under it: the terminal follows.
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const recolor = () => {
      t.options.theme = theme(el);
    };
    scheme.addEventListener("change", recolor);
    return () => {
      scheme.removeEventListener("change", recolor);
      observer.disconnect();
      cancelAnimationFrame(frame);
      typed.dispose();
      resized.dispose();
      ws.close();
      t.dispose();
    };
  }, [agent]);

  useEffect(() => {
    if (shown) {
      fit.current?.fit();
      term.current?.focus();
    }
  }, [shown, full]);

  return (
    <div className="mc-shellbox" hidden={!shown}>
      {state === "opening" && (
        <p className="mc-term-state" role="status">
          Opening a shell in {short}’s codespace…
        </p>
      )}
      {state === "closed" && (
        <p className="mc-term-state" role="status">
          This shell has ended. Open another with +.
        </p>
      )}
      <div ref={host} className="mc-xterm" />
      <div
        className="mc-keys"
        role="group"
        aria-label="Keys a touch keyboard lacks"
      >
        {KEYS.map((k) => (
          <button
            key={k.label}
            type="button"
            aria-label={k.name}
            onClick={() => {
              const ws = sock.current;
              if (ws !== null && ws.readyState === WebSocket.OPEN)
                ws.send(new TextEncoder().encode(k.send));
              term.current?.focus();
            }}
          >
            {k.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// Settings › Notifications, "This device": whether this browser can take notifications, and the
// one button that turns them on (the browser's permission prompt must come from a click). It
// registers /sw.js, subscribes with the instance's key and posts the subscription to the page
// as an ordinary form, so the list below is the server's. On iOS and iPadOS, Safari pushes only
// to a web app on the Home Screen: there, and only there, one line says how (design-director).

import { useEffect, useRef, useState } from "react";

type State =
  | { kind: "checking" }
  | { kind: "unsupported" }
  | { kind: "ios-browser" }
  | { kind: "denied" }
  | { kind: "off" }
  | { kind: "on" }
  | { kind: "working" }
  | { kind: "failed"; why: string };

interface Props {
  /** The instance's VAPID public key (base64url). */
  applicationServerKey: string;
  /** Where the form posts (this page). */
  action: string;
}

const isIOS = (): boolean =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  // iPadOS asks for desktop pages: a Mac that has touch is an iPad.
  (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);

const standalone = (): boolean =>
  matchMedia("(display-mode: standalone)").matches ||
  ("standalone" in navigator && navigator.standalone === true);

/** A name the person will recognize in the list, editable before saving: "iPhone", "Mac · Safari". */
export function deviceName(ua: string, touch: boolean): string {
  const device = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua) || (ua.includes("Macintosh") && touch)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : ua.includes("Macintosh")
          ? "Mac"
          : ua.includes("Windows")
            ? "Windows"
            : ua.includes("CrOS")
              ? "Chromebook"
              : "Linux";
  if (device === "iPhone" || device === "iPad") return device;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "";
  return browser !== "" ? `${device} · ${browser}` : device;
}

function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const s = atob(
    b64url.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (b64url.length % 4)) % 4),
  );
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export default function ThisDevice({ applicationServerKey, action }: Props) {
  const [state, setState] = useState<State>({ kind: "checking" });
  const [name, setName] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const sub = useRef<HTMLInputElement>(null);
  const zone = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setName(deviceName(navigator.userAgent, navigator.maxTouchPoints > 1));
    void (async () => {
      if (
        !("serviceWorker" in navigator) ||
        !("PushManager" in window) ||
        !("Notification" in window)
      ) {
        setState(
          isIOS() && !standalone()
            ? { kind: "ios-browser" }
            : { kind: "unsupported" },
        );
        return;
      }
      if (Notification.permission === "denied")
        return setState({ kind: "denied" });
      const reg = await navigator.serviceWorker.getRegistration("/");
      const has =
        reg !== undefined ? await reg.pushManager.getSubscription() : null;
      setState(
        has !== null && Notification.permission === "granted"
          ? { kind: "on" }
          : { kind: "off" },
      );
    })();
  }, []);

  async function turnOn() {
    setState({ kind: "working" });
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted")
        return setState(
          permission === "denied" ? { kind: "denied" } : { kind: "off" },
        );
      const reg = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
      });
      await navigator.serviceWorker.ready;
      const s =
        (await reg.pushManager.getSubscription()) ??
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: keyBytes(applicationServerKey),
        }));
      if (
        sub.current === null ||
        zone.current === null ||
        form.current === null
      )
        return;
      sub.current.value = JSON.stringify(s.toJSON());
      zone.current.value = Intl.DateTimeFormat().resolvedOptions().timeZone;
      form.current.requestSubmit();
    } catch (e) {
      setState({
        kind: "failed",
        why: e instanceof Error ? e.message : String(e),
      });
    }
  }

  switch (state.kind) {
    case "checking":
      return (
        <p className="set-row-d" aria-live="polite">
          Checking this browser…
        </p>
      );
    case "unsupported":
      return (
        <p className="set-row-d">
          This browser can't show notifications from websites. Your other
          devices still can.
        </p>
      );
    case "ios-browser":
      return (
        <p className="set-row-d">
          To get notifications on this{" "}
          {/iPad/.test(navigator.userAgent) || navigator.maxTouchPoints > 1
            ? "iPad"
            : "iPhone"}
          , add githost to your Home Screen: Share › Add to Home Screen.
        </p>
      );
    case "denied":
      return (
        <p className="set-row-d">
          Notifications are blocked for githost in this browser. Allow them in
          the browser's site settings, then come back here.
        </p>
      );
    case "on":
      return (
        <p className="set-row-d">
          This device gets your notifications. It's in the list below.
        </p>
      );
    default:
      return (
        <form ref={form} method="post" action={action} className="device-on">
          <input type="hidden" name="action" value="subscribe" />
          <input ref={sub} type="hidden" name="subscription" />
          <input ref={zone} type="hidden" name="zone" />
          <div className="field">
            <label htmlFor="device-name">Name this device</label>
            <input
              id="device-name"
              name="name"
              type="text"
              required
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="off"
            />
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void turnOn()}
            disabled={state.kind === "working"}
          >
            {state.kind === "working" ? "Turning on…" : "Turn on notifications"}
          </button>
          {state.kind === "failed" && (
            <p className="set-row-d" role="alert">
              That didn't work: {state.why}
            </p>
          )}
        </form>
      );
  }
}

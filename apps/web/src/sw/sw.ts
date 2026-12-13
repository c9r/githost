// githost's service worker, served at /sw.js (scope /): it shows a push as a notification and
// opens the subject when one is chosen. Nothing else: no caching, no offline pages, so a page is
// always the server's. The push is the gateway's WirePush (apps/gateway/src/push/channel.ts).
// Built by stripping its types (astro.config.ts), so it uses only erasable TypeScript.

// A classic script (module service workers aren't in every browser githost serves), so no
// import or export: the worker's global, narrowed to what it is here.
function isServiceWorker(g: object): g is ServiceWorkerGlobalScope {
  return "registration" in g && "clients" in g && "skipWaiting" in g;
}
const scope: object = globalThis;
if (!isServiceWorker(scope))
  throw new Error("sw.js runs only as a service worker");
const sw = scope;

interface WirePush {
  v: 1;
  title: string;
  body: string;
  url: string;
  tag: string;
  thread: number;
}

function wireOf(data: PushMessageData | null): WirePush | undefined {
  if (data === null) return undefined;
  try {
    const v: unknown = data.json();
    if (typeof v !== "object" || v === null) return undefined;
    const w = v as Partial<WirePush>;
    return typeof w.title === "string" &&
      typeof w.body === "string" &&
      typeof w.url === "string" &&
      typeof w.tag === "string"
      ? {
          v: 1,
          title: w.title,
          body: w.body,
          url: w.url,
          tag: w.tag,
          thread: w.thread ?? 0,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Only githost's own pages: a push's link is a path, resolved here and kept on this origin. */
function sameOrigin(url: string): string {
  const u = new URL(url, sw.location.origin);
  return u.origin === sw.location.origin
    ? u.href
    : sw.location.origin + "/notifications";
}

sw.addEventListener("install", () => {
  void sw.skipWaiting();
});
sw.addEventListener("activate", (e) => {
  e.waitUntil(sw.clients.claim());
});

sw.addEventListener("push", (e) => {
  const w = wireOf(e.data);
  // Every push shows a notification (userVisibleOnly): one that can't be read says where to look.
  const title = w?.title ?? "githost";
  e.waitUntil(
    sw.registration.showNotification(title, {
      body: w?.body ?? "New notifications",
      // A newer push for the subject replaces this one in the tray, as the Topic did in transit.
      tag: w?.tag ?? "githost",
      icon: "/icon-day-192.png",
      badge: "/badge-96.png",
      data: { url: w?.url ?? "/notifications" },
      lang: "en-US",
    }),
  );
});

sw.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const data: unknown = e.notification.data;
  const path =
    typeof data === "object" &&
    data !== null &&
    "url" in data &&
    typeof data.url === "string"
      ? data.url
      : "/notifications";
  const url = sameOrigin(path);
  e.waitUntil(
    (async () => {
      // A githost window already open goes to the subject; otherwise a new one opens.
      const open = await sw.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const c of open)
        if (new URL(c.url).origin === sw.location.origin) {
          const w = await c.focus();
          await w.navigate(url);
          return;
        }
      await sw.clients.openWindow(url);
    })(),
  );
});

// The browser renewed the subscription (keys or endpoint changed): tell githost, which keeps the
// device's name and quiet hours (PUT replaces by the old endpoint).
sw.addEventListener("pushsubscriptionchange", (e) => {
  const ev = e as Event & {
    oldSubscription?: PushSubscription | null;
    newSubscription?: PushSubscription | null;
    waitUntil(p: Promise<unknown>): void;
  };
  ev.waitUntil(
    (async () => {
      const key = ev.oldSubscription?.options.applicationServerKey ?? null;
      const sub =
        ev.newSubscription ??
        (key !== null
          ? await sw.registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: key,
            })
          : null);
      if (sub === null) return;
      await fetch("/settings/notifications/renew", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          old: ev.oldSubscription?.endpoint ?? null,
          subscription: sub.toJSON(),
        }),
      });
    })(),
  );
});

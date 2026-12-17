// A shell's WebSocket relayed through the object that holds it (machine-door.ts's ShellPipe; auth's
// session-ops relays the same way): both ends accepted here, so an open shell keeps the object, and so its
// Container, up (a socket only passed through doesn't), and its end is seen.
import type {
  CloseEvent,
  MessageEvent,
  WebSocket as WorkersWebSocket,
} from "@cloudflare/workers-types";

const isSocket = (v: unknown): v is WorkersWebSocket =>
  typeof v === "object" &&
  v !== null &&
  typeof Reflect.get(v, "accept") === "function";

/** Relay `door`, the container's end, to a new pair whose client end is answered. */
function pipeShell(
  door: unknown,
  on: { readonly touch: () => void; readonly ended: () => void },
): Response {
  if (!isSocket(door)) return new Response("no socket", { status: 502 });
  door.accept();
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  server.accept();
  let open = true;
  const end = (code: number, reason: string): void => {
    if (!open) return;
    open = false;
    on.ended();
    const shown = code === 1005 || code === 1006 ? 1000 : code;
    for (const ws of [door, server])
      try {
        ws.close(shown, reason);
      } catch {
        // Already closed.
      }
  };
  server.addEventListener("message", (event: MessageEvent) => {
    on.touch();
    try {
      door.send(event.data as string | ArrayBuffer);
    } catch {
      end(1011, "the machine went away");
    }
  });
  door.addEventListener("message", (event: MessageEvent) => {
    try {
      server.send(event.data as string | ArrayBuffer);
    } catch {
      end(1000, "closed");
    }
  });
  server.addEventListener("close", (e: CloseEvent) => end(e.code, e.reason));
  door.addEventListener("close", (e: CloseEvent) => end(e.code, e.reason));
  server.addEventListener("error", () => end(1011, "error"));
  door.addEventListener("error", () => end(1011, "the machine went away"));
  return new Response(null, { status: 101, webSocket: client });
}

export { pipeShell };

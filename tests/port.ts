// The port a --serve test run starts the host on. Many agents share this machine, so a fixed
// default port collides: without PORT a free one is picked (`listenFree`); with PORT, a port
// that's already taken stops the run before serve starts rather than testing someone else's host.
// Node built-ins only.
import { createServer, type AddressInfo, type Server } from "node:net";

export async function servePort(
  given: string = process.env.PORT ?? "",
): Promise<number> {
  const held = await holdPort(given);
  await held.release();
  return held.port;
}

/** Where picked ports come from: below every system's ephemeral range (Linux's starts at 32768, macOS's at 49152). */
const PICK_FROM = 20000;
const PICK_BELOW = 32768;

/**
 * Listens on a free port below the ephemeral range, and says which. The OS's own pick (listen on
 * 0) comes from the range it also gives outgoing connections their source ports from, so a port
 * picked that way and let go is soon some connection's, and on a busy machine the serve that binds
 * it a few seconds later finds it in use. Nothing takes a port from below that range unasked.
 */
export async function listenFree(srv: Server): Promise<number> {
  for (let tries = 0; tries < 64; tries++) {
    const port =
      PICK_FROM + Math.floor(Math.random() * (PICK_BELOW - PICK_FROM));
    const taken = await new Promise<boolean>((resolve, reject) => {
      const failed = (e: NodeJS.ErrnoException): void => {
        if (e.code === "EADDRINUSE" || e.code === "EACCES") resolve(true);
        else reject(e);
      };
      srv.once("error", failed);
      srv.listen(port, "127.0.0.1", () => {
        srv.off("error", failed);
        resolve(false);
      });
    });
    if (!taken) return port;
  }
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  return (srv.address() as AddressInfo).port;
}

/**
 * The port, kept listening until `release`: a free port that is let go at once is anyone's
 * again: before the run's serve binds it, another process's listen(0) can take it, and whatever
 * it is then answers the run's requests.
 */
export async function holdPort(
  given: string = process.env.PORT ?? "",
): Promise<{ port: number; release: () => Promise<void> }> {
  // Connections to a held port are closed at once: nothing is served from it.
  const srv = createServer((s) => s.destroy());
  try {
    if (given === "") await listenFree(srv);
    else
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(Number(given), "127.0.0.1", () => resolve());
      });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    console.error(
      e.code === "EADDRINUSE"
        ? `error: PORT=${given} is already in use on 127.0.0.1 (another host?): pick a free port or leave PORT unset`
        : `error: can't listen on 127.0.0.1:${given !== "" ? given : 0}: ${e.message}`,
    );
    process.exit(2);
  }
  const { port } = srv.address() as AddressInfo;
  return {
    port,
    release: () => new Promise<void>((r) => srv.close(() => r())),
  };
}

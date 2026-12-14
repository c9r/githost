// The port a --serve test run starts the host on. Many agents share this machine, so a fixed
// default port collides: without PORT the OS picks a free one (listen on 0); with PORT, a port
// that's already taken stops the run before serve starts rather than testing someone else's host.
// Node built-ins only.
import { createServer, type AddressInfo } from "node:net";

export async function servePort(
  given: string = process.env.PORT ?? "",
): Promise<number> {
  const held = await holdPort(given);
  await held.release();
  return held.port;
}

/**
 * The port, kept listening until `release`: a free port that is let go at once is anyone's
 * again, and while a run waits (for a serve slot, minutes under load) another process's
 * listen(0) can take it, and whatever it is then answers the run's requests.
 */
export async function holdPort(
  given: string = process.env.PORT ?? "",
): Promise<{ port: number; release: () => Promise<void> }> {
  // Connections to a held port are closed at once: nothing is served from it.
  const srv = createServer((s) => s.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(given !== "" ? Number(given) : 0, "127.0.0.1", () =>
        resolve(),
      );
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

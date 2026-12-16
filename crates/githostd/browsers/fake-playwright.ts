// A stand-in for playwright-core's cli.js in browsers.test.ts: `install --list` prints the folders
// named in $FAKE_BROWSERS (comma-separated, as Playwright lays them out), and `run-server --port N`
// answers every WebSocket upgrade with 101 and then the path and browser it was asked for, so a test
// sees what the door passed through.
import { createServer } from "node:http";

const [command, ...rest] = process.argv.slice(2);
if (command === "install") {
  console.log("Playwright version: 1.66.0\n  Browsers:");
  for (const b of (process.env.FAKE_BROWSERS ?? "").split(",").filter(Boolean))
    console.log(`    /opt/fake/ms-playwright/${b}`);
} else if (command === "run-server") {
  const port = Number(rest[rest.indexOf("--port") + 1]);
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    socket.end(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" +
        `inner ${req.url ?? ""} ${String(req.headers["x-playwright-browser"] ?? "")} ${req.headers.host ?? ""}`,
    );
  });
  server.listen(port, "127.0.0.1");
}

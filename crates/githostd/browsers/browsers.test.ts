// browsers.ts's door to Playwright's server: a browser the image has passes through to the server,
// one it lacks is refused with what to do. Run by githostd's `cargo test` (tests/browsers.rs).
import { spawn, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { after, before, describe, it } from "node:test";

const here = new URL(".", import.meta.url).pathname;

/** browsers.ts on its own ports, with Playwright faked to have `installed`. */
async function door(base: number, installed: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [here + "browsers.ts"], {
    env: {
      PATH: process.env.PATH,
      GITHOST_PLAYWRIGHT_CLI: here + "fake-playwright.ts",
      GITHOST_CHROME: "/bin/false",
      GITHOST_BROWSER_PORT: String(base),
      GITHOST_PLAYWRIGHT_PORT: String(base + 1),
      GITHOST_PLAYWRIGHT_INNER_PORT: String(base + 2),
      FAKE_BROWSERS: installed,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  await new Promise<void>((ready, fail) => {
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      said += d;
      if (said.includes("Playwright at")) ready();
    });
    child.on("close", () => fail(new Error("browsers.ts ended:\n" + said)));
  });
  return child;
}

/** A raw upgrade request to `port`, and all that came back. */
function upgrade(
  port: number,
  path: string,
  browser?: string,
): Promise<string> {
  return new Promise((done, fail) => {
    const s = connect(port, "127.0.0.1", () =>
      s.write(
        `GET ${path} HTTP/1.1\r\nHost: localhost:${String(port)}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          (browser === undefined
            ? ""
            : `x-playwright-browser: ${browser}\r\n`) +
          "\r\n",
      ),
    );
    let got = "";
    s.setEncoding("utf8").on("data", (d: string) => (got += d));
    s.on("close", () => done(got)).on("error", fail);
  });
}

void describe("the standard image (Chrome only)", () => {
  let child: ChildProcess;
  const base = 17_700 + (process.pid % 500) * 4;
  before(
    async () =>
      (child = await door(base, "chromium_headless_shell-1259,ffmpeg-1013")),
  );
  after(() => child.kill("SIGTERM"));

  void it("passes Chrome through to Playwright's server, with its path and the server's Host", async () => {
    const got = await upgrade(base + 1, "/?x=1", "chromium");
    assert.match(got, /^HTTP\/1.1 101/);
    assert.match(
      got,
      new RegExp(`inner /\\?x=1 chromium 127.0.0.1:${String(base + 2)}$`),
    );
  });

  void it("takes a connection that names no browser as Chrome", async () => {
    assert.match(await upgrade(base + 1, "/"), /^HTTP\/1.1 101/);
  });

  void it("refuses WebKit, pointing at the web image", async () => {
    const got = await upgrade(base + 1, "/", "webkit");
    assert.match(got, /^HTTP\/1.1 501/);
    assert.match(got, /image "web"/);
  });

  void it("refuses a browser named in the query too", async () => {
    assert.match(
      await upgrade(base + 1, "/?browser=firefox"),
      /^HTTP\/1.1 501[^]*firefox isn't/,
    );
  });
});

void describe("the web image (Chrome and WebKit)", () => {
  let child: ChildProcess;
  const base = 17_700 + (process.pid % 500) * 4 + 2_000;
  before(
    async () =>
      (child = await door(
        base,
        "chromium_headless_shell-1259,ffmpeg-1013,webkit-2405",
      )),
  );
  after(() => child.kill("SIGTERM"));

  void it("passes WebKit through", async () => {
    assert.match(
      await upgrade(base + 1, "/", "webkit"),
      /^HTTP\/1.1 101[^]*inner \/ webkit/,
    );
  });
});

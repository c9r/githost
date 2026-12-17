// What git's Worker says inside a fetch's packfile section, read by a real git client: the keepalive
// (an empty band-1 packet, apps/git/src/protocol.ts KEEPALIVE) before the pack's first byte and
// between its parts, and band 3 when the pack is cut short. The Worker's tests pin the bytes it
// writes (apps/git/test/protocol.test.ts); this holds those same bytes against git itself, served
// from a stand-in for githost.ai over smart HTTP in protocol v2, so nothing here starts the system.
import { ok, rejects, strictEqual } from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const tmp = mkdtempSync(
  join(process.env.TMPDIR ?? tmpdir(), "system-sideband-"),
);
const enc = new TextEncoder();

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 << 20,
    // Nothing of the developer's git or proxy settings between git and the stand-in on localhost.
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
    },
  });
  return stdout;
}

function pkt(body: Uint8Array | string): Uint8Array {
  const b = typeof body === "string" ? enc.encode(body) : body;
  const out = new Uint8Array(4 + b.length);
  out.set(enc.encode((4 + b.length).toString(16).padStart(4, "0")));
  out.set(b, 4);
  return out;
}

function band(n: 1 | 2 | 3, b: Uint8Array): Uint8Array {
  return pkt(new Uint8Array([n, ...b]));
}

/** As the Worker frames a pack's bytes: band 1, at most side-band-64k's 65515 a packet. */
function framed(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < b.length; at += 65515)
    out.push(band(1, b.subarray(at, at + 65515)));
  return out;
}

const KEEPALIVE = enc.encode("0005\x01");
const FLUSH = enc.encode("0000");

/** The first line a clone waiting for its cover hears (git-routes.ts waitLines). */
const WAITING = "githost: building one pack for this repository's clones";

/** As waitLines writes them: the first line, then a count every few seconds, between keepalives. */
function waiting(): Uint8Array[] {
  return [
    band(2, enc.encode(WAITING + "\n")),
    KEEPALIVE,
    band(2, enc.encode(WAITING + ", 5 s so far\r")),
    KEEPALIVE,
  ];
}

/** A clone with --progress in protocol `version`, strict and at HEAD. → what git said. */
async function cloneLoud(version: "0" | "2", dir: string): Promise<string> {
  const { stderr } = await run(
    "git",
    ["-c", `protocol.version=${version}`, "clone", "--progress", url, dir],
    {
      cwd: tmp,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );
  strictEqual((await git(dir, "rev-parse", "HEAD")).trim(), head);
  await git(dir, "fsck", "--strict");
  return stderr;
}

/** A repository of a few commits, and the whole pack a clone of it gets. */
let head = "";
let pack = new Uint8Array(0);
/** What the fetch answers, for the case each test sets. */
let answer: () => Uint8Array[] = () => [];
/** What a protocol v0 fetch answers (git-upload-pack, after the wants and `done`), for the case. */
let answerV0: () => Uint8Array[] = () => [];
let server: Server | undefined;
let url = "";

before(async () => {
  const src = join(tmp, "src");
  await git(tmp, "init", "-q", "-b", "main", src);
  for (let n = 0; n < 5; n++) {
    // Enough bytes that the pack spans more than one band-1 packet.
    writeFileSync(
      join(src, `f${String(n)}.txt`),
      randomBytes(60_000).toString("hex"),
    );
    await git(src, "add", ".");
    await git(
      src,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "-m",
      `c${String(n)}`,
    );
  }
  head = (await git(src, "rev-parse", "HEAD")).trim();
  const built = await new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      "git",
      ["pack-objects", "--revs", "--stdout", "-q"],
      { cwd: src, encoding: "buffer", maxBuffer: 64 << 20 },
      (e, stdout) => (e === null ? resolve(stdout) : reject(e)),
    );
    child.stdin?.end("main\n");
  });
  pack = new Uint8Array(built);
  ok(pack.length > 2 * 65515, `a pack of ${String(pack.length)} bytes`);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("latin1");
        const v2 = String(req.headers["git-protocol"] ?? "").includes(
          "version=2",
        );
        if (req.method === "GET" && !v2) {
          res.writeHead(200, {
            "Content-Type": "application/x-git-upload-pack-advertisement",
          });
          res.write(pkt("# service=git-upload-pack\n"));
          res.write(FLUSH);
          res.write(
            pkt(
              `${head} HEAD\0multi_ack_detailed side-band-64k ofs-delta symref=HEAD:refs/heads/main agent=git/sideband-test\n`,
            ),
          );
          res.write(pkt(`${head} refs/heads/main\n`));
          res.end(FLUSH);
          return;
        }
        if (req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "application/x-git-upload-pack-advertisement",
          });
          for (const line of [
            "version 2\n",
            "agent=git/sideband-test\n",
            "ls-refs\n",
            "fetch\n",
          ])
            res.write(pkt(line));
          res.end(FLUSH);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/x-git-upload-pack-result",
        });
        if (body.includes("command=ls-refs")) {
          res.write(pkt(`${head} HEAD symref-target:refs/heads/main\n`));
          res.write(pkt(`${head} refs/heads/main\n`));
          res.end(FLUSH);
          return;
        }
        if (!body.includes("command=")) {
          for (const piece of answerV0()) {
            res.write(piece);
            await new Promise((r) => setTimeout(r, 20));
          }
          res.end();
          return;
        }
        // command=fetch: the packfile section, a pause between its pieces as between a pack's parts.
        for (const piece of answer()) {
          res.write(piece);
          await new Promise((r) => setTimeout(r, 20));
        }
        res.end();
      })();
    });
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  const address = server.address();
  ok(address !== null && typeof address === "object");
  url = `http://127.0.0.1:${String(address.port)}/r.git`;
});

after(() => {
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

void describe("git reads the Worker's packfile section", () => {
  void it("clones through keepalives before the pack and between its parts, -q", async () => {
    const half = pack.length >> 1;
    answer = () => [
      pkt("packfile\n"),
      KEEPALIVE,
      KEEPALIVE,
      ...framed(pack.subarray(0, half)),
      KEEPALIVE,
      KEEPALIVE,
      ...framed(pack.subarray(half)),
      FLUSH,
    ];
    const dir = join(tmp, "kept");
    await git(tmp, "-c", "protocol.version=2", "clone", "-q", url, dir);
    strictEqual((await git(dir, "rev-parse", "HEAD")).trim(), head);
    await git(dir, "fsck", "--strict");
  });

  void it("clones through the lines a clone waiting for its pack hears, --progress", async () => {
    answer = () => [pkt("packfile\n"), ...waiting(), ...framed(pack), FLUSH];
    const stderr = await cloneLoud("2", join(tmp, "waited"));
    ok(stderr.includes("remote: " + WAITING), stderr);
    ok(stderr.includes("5 s so far"), stderr);
  });

  void it("clones through the waiting lines after the NAK in protocol v0, --progress", async () => {
    // v0 has no packfile header: the side-band starts after the last ACK or NAK, so that's where the
    // waiting lines go (protocol.ts `opened`); before it, git reads pkt-lines of the negotiation.
    answerV0 = () => [pkt("NAK\n"), ...waiting(), ...framed(pack), FLUSH];
    const stderr = await cloneLoud("0", join(tmp, "waited-v0"));
    ok(stderr.includes("remote: " + WAITING), stderr);
  });

  void it("refuses a clone in protocol v0 whose waiting lines come before the NAK", async () => {
    answerV0 = () => [...waiting(), pkt("NAK\n"), ...framed(pack), FLUSH];
    await rejects(cloneLoud("0", join(tmp, "early-v0")));
  });

  void it("stops with the Worker's words when the pack is cut short", async () => {
    const half = pack.length >> 1;
    answer = () => [
      pkt("packfile\n"),
      ...framed(pack.subarray(0, half)),
      band(
        3,
        enc.encode(
          "githost: the pack was cut short (the engine couldn't build the pack: out of disk); fetch again\n",
        ),
      ),
    ];
    const dir = join(tmp, "cut");
    await rejects(
      git(tmp, "-c", "protocol.version=2", "clone", "-q", url, dir),
      (e: unknown) => {
        const stderr = String(Reflect.get(Object(e), "stderr"));
        ok(
          stderr.includes(
            "the pack was cut short (the engine couldn't build the pack: out of disk)",
          ),
          stderr,
        );
        return true;
      },
    );
  });
});

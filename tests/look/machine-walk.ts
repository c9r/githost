// A signed-in walk of an agent's codespace page, the whole way to a real githostd door (branch
// look/machine-page only: apps/engine/src/container-stand-in.ts says what stands in for the Container).
//   cargo build -p githostd --example door --locked && node scripts/look.ts --walk tests/look/machine-walk.ts
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import type { Walk } from "../../scripts/look.ts";

const ROOT = join(import.meta.dirname, "../..");
const DOOR = 7791;
const NAME = "pack-soak";
const AGENT = `harbor/${NAME}`;
const VIEWS = [
  [1440, "light"],
  [1440, "dark"],
  [390, "light"],
  [390, "dark"],
] as const;

interface Seen {
  method: string;
  path: string;
  digest: string | undefined;
  status: number;
  answered: string | undefined;
}
const seen: Seen[] = [];
const spoil = { puts: 0, gets: 0 };
let sleep = false;
let door: ChildProcess | undefined;
let starts = 0;

/** A made-up agent's folder: notes, a log being written, a repository it works in. */
function folder(): string {
  const at = join(mkdtempSync(join(tmpdir(), "codespace-")), NAME);
  mkdirSync(join(at, "logs"), { recursive: true });
  writeFileSync(
    join(at, "NOTES.md"),
    [
      "# Pack soak",
      "",
      "Repacking `harbor/host` every ten minutes for a day, to see whether the pack count stays flat.",
      "",
      "## Where it stands",
      "",
      "- [x] Baseline: **41 packs**, 212 MB",
      "- [x] First pass: 3 packs, 148 MB",
      "- [ ] Twelve hours without growth",
      "",
      "| Pass | Packs | Size |",
      "| --- | ---: | ---: |",
      "| 1 | 3 | 148 MB |",
      "| 2 | 3 | 148 MB |",
      "| 3 | 4 | 149 MB |",
      "",
      "Next: compare the delta depth of pass 3 with the baseline, in `logs/repack.log`.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(at, "logs/repack.log"),
    Array.from(
      { length: 60 },
      (_, i) =>
        `pass ${String(1 + Math.floor(i / 20))} step ${String(i % 20)}  ${String(140 + i)} MB read, 3 packs\n`,
    ).join(""),
  );
  const repo = join(at, "host");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "# host\n\nharbor's host.\n");
  writeFileSync(
    join(repo, "src/repack.ts"),
    "export const everyMs = 10 * 60_000;\n",
  );
  const git = (...a: string[]) =>
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=pack-soak",
      "-c",
      "user.email=pack-soak@example.com",
      ...a,
    ]);
  git("init", "-q", "-b", "soak/ten-minutes");
  git("add", ".");
  git("commit", "-q", "-m", "Repack every ten minutes");
  writeFileSync(
    join(repo, "src/repack.ts"),
    "export const everyMs = 5 * 60_000;\n",
  );
  return at;
}

/** The container's side on 7790: starts the door, says when to sleep, and passes calls on, damaged when asked. */
function host(at: string): http.Server {
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      if (url === "/stand-in/next") {
        res.end(JSON.stringify({ sleep }));
        // Asleep, its codespace is down: a wake has to start it again, slowly, as a Container does.
        if (sleep) door?.kill();
        sleep = false;
        return;
      }
      if (url === "/stand-in/start") {
        starts++;
        door?.kill();
        const { key } = JSON.parse(body.toString()) as { key: string };
        setTimeout(
          () => {
            door = spawn(
              join(ROOT, "target/debug/examples/door"),
              [at, String(DOOR)],
              {
                env: { ...process.env, GITHOSTD_DOOR_KEY: key, PS1: "$ " },
                stdio: "inherit",
              },
            );
            setTimeout(() => res.end("{}"), 500);
            // A wake is as slow as a Container's, so the page that waits for one is seen.
          },
          starts > 1 ? 30_000 : 300,
        );
        return;
      }
      const file = url.startsWith("/file");
      if (file && req.method === "PUT" && spoil.puts > 0 && body.length > 0) {
        spoil.puts--;
        body = Buffer.from(body);
        body[0] = (body[0] ?? 0) ^ 1;
      }
      const headers = { ...req.headers };
      delete headers["transfer-encoding"];
      if (req.method === "PUT") headers["content-length"] = String(body.length);
      const up = http.request(
        {
          host: "127.0.0.1",
          port: DOOR,
          method: req.method,
          path: url,
          headers,
        },
        (r) => {
          const got: Buffer[] = [];
          r.on("data", (c: Buffer) => got.push(c));
          r.on("end", () => {
            let out = Buffer.concat(got);
            const one = (v: string | string[] | undefined) =>
              Array.isArray(v) ? v[0] : v;
            seen.push({
              method: req.method ?? "",
              path: url,
              digest: one(req.headers["content-digest"]),
              status: r.statusCode ?? 0,
              answered: one(r.headers["content-digest"]),
            });
            if (
              file &&
              req.method === "GET" &&
              spoil.gets > 0 &&
              out.length > 0
            ) {
              spoil.gets--;
              out = Buffer.from(out);
              out[0] = (out[0] ?? 0) ^ 1;
            }
            const h = { ...r.headers };
            delete h["transfer-encoding"];
            h["content-length"] = String(out.length);
            res.writeHead(r.statusCode ?? 502, h);
            res.end(out);
          });
        },
      );
      up.on("error", (e) => {
        res.writeHead(502);
        res.end(String(e));
      });
      up.end(body);
    });
  });
  server.on("upgrade", (req, socket, head) => {
    const up = net.connect(DOOR, "127.0.0.1", () => {
      const lines = [`GET ${req.url ?? "/"} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        lines.push(
          `${req.rawHeaders[i] ?? ""}: ${req.rawHeaders[i + 1] ?? ""}`,
        );
      up.write(lines.join("\r\n") + "\r\n\r\n");
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  server.listen(7790, "127.0.0.1");
  return server;
}

export default async function walk({
  page,
  context,
  base,
  seed,
  shot,
  check,
}: Walk): Promise<void> {
  execFileSync(
    "cargo",
    ["build", "-q", "-p", "githostd", "--example", "door", "--locked"],
    { cwd: ROOT, stdio: "inherit" },
  );
  const at = folder();
  const server = host(at);
  const log = setInterval(() => {
    appendFileSync(
      join(at, "logs/repack.log"),
      `pass 4 step ${String(Math.floor(Date.now() / 1000) % 1000)}  149 MB read, 3 packs\n`,
    );
  }, 1500);
  const api = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<any> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    if (!r.ok)
      throw new Error(
        `${method} ${path} ${String(r.status)} ${t.slice(0, 300)}`,
      );
    return t === "" ? null : JSON.parse(t);
  };
  const state = async (): Promise<string> => {
    const list = await api("GET", `/api/v3/users/${AGENT}/sessions`);
    const all = Array.isArray(list) ? list : (list.sessions ?? []);
    return String(all[0]?.state);
  };
  const until = async (
    what: string,
    f: () => Promise<boolean>,
    secs = 60,
  ): Promise<boolean> => {
    for (let i = 0; i < secs; i++) {
      if (await f().catch(() => false)) return true;
      await page.waitForTimeout(1000);
    }
    check(what, false);
    return false;
  };
  const room = `${base}/agents/${AGENT}/codespace`;
  const open = async (p: Page = page) => {
    await p.goto(room);
    await p.getByRole("heading", { name: "Lately" }).waitFor();
  };
  const file = async (name: string) => {
    await page.getByRole("button", { name }).first().click();
  };
  /** The same state at each width and theme, arrived at afresh each time. */
  const each = async (name: string, act: () => Promise<void>, full = false) => {
    for (const [width, theme] of VIEWS) {
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.emulateMedia({ colorScheme: theme });
      try {
        await act();
        await page.waitForTimeout(600);
        const wide = Number(
          await page.evaluate("document.documentElement.scrollWidth"),
        );
        check(
          `${name} at ${String(width)} in ${theme} fits`,
          wide <= width,
          wide <= width ? undefined : wide,
        );
      } catch (e) {
        check(
          `${name} at ${String(width)} in ${theme}`,
          false,
          String(e).slice(0, 400),
        );
      }
      await shot(`${name}.${String(width)}.${theme}`, full);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  try {
    // An agent of mara's in githost's own container, on a made-up key the local stand-in takes.
    await api("PUT", "/api/v3/orgs/harbor/claude-key", {
      key: "sk-ant-stand-in-for-a-look",
    });
    await api("POST", "/api/v3/orgs/harbor/agents", {
      name: NAME,
      display_name: "Pack soak",
      grant: {
        permissions: {
          contents: "write",
          issues: "write",
          pull_requests: "write",
        },
        repositories: ["harbor/host"],
        budget_usd: 20,
      },
    });
    await api("POST", `/api/v3/users/${AGENT}/sessions`, {});
    if (
      !(await until(
        "its session runs in a container",
        async () => (await state()) === "running",
        90,
      ))
    )
      return;
    check("its session runs in a container", true);

    await each(
      "agent",
      async () => {
        await page.goto(`${base}/agents/${AGENT}`);
        await page.getByRole("link", { name: "Open its codespace" }).waitFor();
      },
      true,
    );
    await page.getByRole("link", { name: "Open its codespace" }).click();
    await page.getByRole("heading", { name: "Lately" }).waitFor();
    check(
      "the agent's page opens its codespace",
      page.url() === room,
      page.url(),
    );

    await each("open", () => open());
    await each("notes", async () => {
      await open();
      await file("NOTES.md");
      await page.locator(".mc-md").waitFor();
    });
    await each("log", async () => {
      await open();
      await page.getByRole("button", { name: "logs" }).first().click();
      await file("repack.log");
      await page.locator(".mc-log").waitFor();
      const before = (await page.locator(".mc-log").innerText()).length;
      await page.waitForTimeout(5000);
      check(
        "the log follows",
        (await page.locator(".mc-log").innerText()).length > before,
      );
    });

    // A read: its digest arrives the whole way; damaged once it's read again, damaged twice it's said.
    const read = (p: Page) =>
      p.waitForResponse(
        (r) =>
          r.url().includes("/-/machine/file") && r.url().includes("NOTES.md"),
      );
    await open();
    const want = `sha-256=:${createHash("sha256")
      .update(readFileSync(join(at, "NOTES.md")))
      .digest("base64")}:`;
    const first = read(page);
    await file("NOTES.md");
    const got = (await first).headers()["content-digest"];
    check(
      "a read's digest reaches the page, and is the file's",
      got === want,
      got,
    );
    const reads = () =>
      seen.filter((s) => s.method === "GET" && s.path.includes("NOTES.md"))
        .length;
    await open();
    let n = reads();
    spoil.gets = 1;
    await file("NOTES.md");
    await page.locator(".mc-md").waitFor();
    check(
      "a read damaged once is read again, and shown whole",
      reads() - n === 2 &&
        (await page.locator(".mc-md h1").innerText()) === "Pack soak",
      reads() - n,
    );
    await open();
    n = reads();
    spoil.gets = 2;
    await file("NOTES.md");
    await page.getByText("arrived damaged twice").waitFor();
    check(
      "a read damaged twice is said, not shown",
      reads() - n === 2 && (await page.locator(".mc-md").count()) === 0,
      reads() - n,
    );
    await shot("read-damaged.1440.light");
    spoil.gets = 0;

    // A write: damaged on its way to the door, refused there, sent again by the page.
    const put = async (name: string, text: string) => {
      await page.locator("input[type=file]").setInputFiles({
        name,
        mimeType: "text/plain",
        buffer: Buffer.from(text),
      });
    };
    const puts = (name: string) =>
      seen.filter((s) => s.method === "PUT" && s.path.includes(name));
    const answers: number[] = [];
    page.on("response", (r) => {
      if (r.request().method() === "PUT" && r.url().includes("/-/machine/file"))
        answers.push(r.status());
    });
    await open();
    spoil.puts = 1;
    await put("limits.txt", "window 10\ndepth 50\n");
    await page.getByText("Put in.").waitFor();
    check(
      "every upload reached the door with its digest",
      puts("limits").length > 0 &&
        puts("limits").every((p) => p.digest?.startsWith("sha-256=:") === true),
      puts("limits"),
    );
    check(
      "a damaged upload is refused 422 at the door and at the page, then sent again and kept",
      puts("limits").length === 2 &&
        puts("limits")[0]?.status === 422 &&
        answers[0] === 422 &&
        (answers[1] ?? 0) < 300,
      { door: puts("limits").map((p) => p.status), page: answers },
    );
    check(
      "what was kept is what was sent",
      readFileSync(join(at, "limits.txt"), "utf8") === "window 10\ndepth 50\n",
    );
    await open();
    spoil.puts = 3;
    await put("never.txt", "x\n");
    await page.getByText("arrived damaged").waitFor();
    check(
      "an upload damaged three times is said, and nothing is kept",
      !existsSync(join(at, "never.txt")),
      puts("never").map((p) => p.status),
    );
    await shot("put-damaged.1440.light");
    spoil.puts = 0;
    let k = 0;
    await each("put", async () => {
      await open();
      await put(`window-${String(++k)}.txt`, "window 10\n");
      await page.getByText("Put in.").waitFor();
    });
    await open();
    await put("told.txt", "x\n");
    await page.getByRole("link", { name: "Tell it…" }).click();
    await page.waitForURL(/draft=/);
    const draft = await page
      .locator("textarea")
      .evaluateAll((all) =>
        all.map((t) => (t as { value?: string }).value ?? ""),
      );
    check(
      "Tell it… opens the write box with the words in it",
      draft.includes("I put told.txt in your folder."),
      draft,
    );
    await shot("tell.1440.light");
    await open();
    const take = page.waitForEvent("download");
    await page
      .getByRole("link", { name: "Take out NOTES.md" })
      .click({ force: true });
    const path = await (await take).path().catch(() => "");
    check(
      "a file comes out whole",
      path !== "" &&
        readFileSync(path, "utf8") ===
          readFileSync(join(at, "NOTES.md"), "utf8"),
    );

    // A shell, full and beside a file.
    const type = async () => {
      await page.locator(".xterm-rows").waitFor();
      await page.waitForTimeout(1500);
      await page.keyboard.type(
        "git -C host status --short --branch && ls logs\n",
        { delay: 10 },
      );
      await page.waitForTimeout(1200);
    };
    await each("shell", async () => {
      await open();
      await page.getByRole("tab", { name: "Shell" }).click();
      await type();
      check(
        "the shell says whom it acts as, and answers",
        (await page.locator(".mc-term-as").innerText()).includes(
          `act as ${NAME}`,
        ) &&
          (await page.locator(".xterm-rows").innerText()).includes(
            "soak/ten-minutes",
          ),
      );
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await open();
    await file("NOTES.md");
    await page.locator(".mc-dockbar").click();
    await type();
    const foot = Number(
      await page.evaluate(
        "document.querySelector('.mc-dock.open').getBoundingClientRect().bottom",
      ),
    );
    check("the shell beside the files is in sight", foot <= 900, foot);
    const top = Number(
      await page.evaluate(
        "document.querySelector('.mc-dock.open').getBoundingClientRect().top",
      ),
    );
    check("and leaves the file in sight above it", top >= 450, top);
    await shot("dock.1440.light");
    await each(
      "stream",
      async () => {
        await page.goto(`${base}/agents/${AGENT}`);
        await page.waitForTimeout(800);
      },
      true,
    );
    check(
      "the visit is on the agent's page",
      /codespace/i.test(await page.locator("main").innerText()),
      (await page.locator("main").innerText())
        .split("\n")
        .filter((l) => /codespace|visit/i.test(l)),
    );

    // Asleep, and woken: the container starts again, with a new key, and the agent stays asleep.
    sleep = true;
    if (
      await until("it falls asleep", async () => (await state()) === "asleep")
    ) {
      await page.waitForTimeout(2000);
      await each("asleep", async () => {
        await page.goto(room);
        await page
          .getByRole("button", { name: "Wake its codespace" })
          .waitFor();
      });
      const was = starts;
      await page.getByRole("button", { name: "Wake its codespace" }).click();
      const waking = page.getByRole("heading", { name: /^Waking / });
      const told = await waking
        .waitFor({ timeout: 300 })
        .then(() => true)
        .catch(() => false);
      check("it says it's waking as soon as it's pressed", told);
      for (const [width, theme] of VIEWS) {
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(1000);
        await shot(`waking.${String(width)}.${theme}`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      check("it says it's waking while it waits", (await waking.count()) === 1);
      await page
        .getByRole("heading", { name: "Lately" })
        .waitFor({ timeout: 90_000 });
      check(
        "woken, its codespace opens and it stays asleep",
        starts === was + 1 && (await state()) === "asleep",
        { starts: starts - was, state: await state() },
      );
      await shot("woken.1440.light");
    }

    // Who it doesn't open for, and what each is told.
    const other = `${base}/agents/harbor/pack-upkeep`;
    await page.goto(other);
    check(
      "an agent on someone's computer has no way in",
      (await page.getByRole("link", { name: "Open its codespace" }).count()) ===
        0,
    );
    await each("own-computer", async () => {
      await page.goto(`${other}/codespace`);
      await page.getByRole("heading", { name: /runs on a computer/ }).waitFor();
    });
    await open();
    await context.clearCookies();
    await page.goto(room);
    await page.waitForTimeout(1500);
    await shot("signed-out.1440.light");
    console.log("note  signed out, it's at " + page.url().replace(base, ""));
  } finally {
    clearInterval(log);
    door?.kill();
    server.close();
    server.closeAllConnections();
    console.log("note  door calls " + JSON.stringify(seen.slice(-6)));
  }
}

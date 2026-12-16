// The code stream's subrequest audit (charter: every Worker invocation makes a small, fixed
// number of subrequests; production enforces it, local development doesn't). Every request this
// file makes to a code-stream route (the git transport, /api code reads, /api/v3 contents, git
// data, commits, compare, archives, readme, releases and assets, forks) reads the gateway's
// counter, x-githost-subrequests: a missing header fails. The most seen per route is held to a
// fixed ceiling in CEILINGS, measured at the worst cases below, and a route with no ceiling
// fails, so a new route has to be audited. Why each count is fixed: the table in the program
// repository, projects/code/notebooks/budget-audit.md. Modelled on tests/api/ci.ts' audit.
//
// Git requests are made by real git; their headers come from GIT_TRACE_CURL. A streamed clone's
// R2 reads happen while the body streams, after the header is set: those are bounded by
// construction (MAX_STREAM_PACKS gets), not by this count.
// Called from run.ts with its helpers.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, type Helpers, type Principal } from "./types.ts";

interface TreePage {
  entries: unknown[];
  truncated: boolean;
  total: number | null;
}
interface Blob {
  size: number;
  content: string | null;
}
interface V3Tree {
  sha: string;
  tree: { path: string; sha: string }[];
}
interface Release {
  id: number;
}
interface Upload {
  id: number;
  parts: number;
  parts_url: string;
  complete_url: string;
}
interface Asset {
  id: number;
}
interface Fork {
  full_name: string;
}
interface Branch {
  name: string;
  commit: { sha: string };
  protected: boolean;
  _links: { self: string };
}
interface RefLog {
  agent: string;
  ref: string;
  old: string;
  new: string;
}
interface Message {
  message?: string;
}
/** What `traced` leaves of a git command: its exit code, output, and each request's [route, count]. */
interface Traced {
  code: number | string;
  stdout: string;
  stderr: string;
  seen: [string, number][];
}

export async function run(t: Helpers) {
  const {
    check,
    eq,
    ok,
    call,
    git,
    sh,
    tmp,
    mk,
    bearer,
    basic,
    remote,
    BASE,
    R,
  } = t;
  const expect: Helpers["expect"] = t.expect; // an assertion function must be called through an annotated name
  const alice = await mk("bud-alice"); // writer
  const rita = await mk("bud-rita"); // reader, forks
  const repo = `bud-${R}`;
  await ok("POST", "/api/repos", {
    body: { name: repo, writers: [alice.name], readers: [rita.name] },
  });
  const A = `/api/repos/${repo}`;
  const V = (r = repo) =>
    `/api/v3/repos/${r.includes("/") ? r : `acceptance/${r}`}`;

  // ---- the counter, per route ----
  const costs = new Map<string, number>();
  const routeOf = (method: string, path: string) => {
    const [route = "", query] = path.split("?");
    return `${method} ${decodeURIComponent(route)
      .replace(/^\/api\/v3\/repos\/[^/]+\/[^/]+/, "{v3}")
      .replace(/^\/api\/repos\/[^/]+/, "{api}")
      .replace(
        /^\/[^/]+\/[^/]+\/releases\/download\/.*/,
        "{web}/releases/download/{tag}/{name}",
      )
      .replace(/\/(compare)\/.+/, "/$1/{basehead}")
      .replace(
        /\/(tarball|zipball|commits|contents|blame|readme|git\/trees|git\/blobs|git\/matching-refs\/tags|git\/refs\/tags|git\/refs\/heads|git\/ref\/tags|releases\/tags|branches)\/.+/,
        "/$1/{x}",
      )
      .replace(/\/archive\/.+\.(tar\.gz|zip)$/, "/archive/{ref}.$1")
      .replace(
        /\/\d+(?=\/|$)/g,
        "/{n}",
      )}${/[?&]service=/.test(path) ? `?${query}` : ""}`;
  };
  const cost = (method: string, path: string, res: { headers: Headers }) => {
    const h = res.headers.get("x-githost-subrequests");
    expect(
      h !== null && /^\d+$/.test(h),
      `${method} ${path}: no x-githost-subrequests header`,
    );
    const k = routeOf(method, path);
    costs.set(k, Math.max(costs.get(k) ?? 0, Number(h)));
    return Number(h);
  };
  const get = async (
    path: string,
    who: Principal = rita,
    headers: Record<string, string> = {},
  ) => {
    const res = await fetch(BASE + path, {
      headers: { authorization: bearer(who), ...headers },
    });
    const body = Buffer.from(await res.arrayBuffer());
    expect(
      res.status < 400,
      `GET ${path} → ${res.status} ${body.toString().slice(0, 200)}`,
    );
    cost("GET", path, res);
    return {
      res,
      body,
      json: <T = unknown>(): T => JSON.parse(body.toString()) as T,
    };
  };
  const send = async <T = unknown>(
    method: string,
    path: string,
    who: Principal,
    body?: unknown,
    want?: number,
  ) => {
    const r = await call<T>(method, path, {
      auth: bearer(who),
      ...(Buffer.isBuffer(body)
        ? { raw: body as Buffer<ArrayBuffer> }
        : { body }),
    });
    if (want !== undefined)
      expect(
        r.status === want,
        `${method} ${path} → ${r.status} ${r.text.slice(0, 300)}, want ${want}`,
      );
    cost(method, path, r);
    return r;
  };

  // Git through real git: every HTTP request it makes, with its counter (GIT_TRACE_CURL).
  const gitEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@x",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@x",
  };
  let traces = 0;
  const servedBy = new Set<string>(); // upload-pack's x-githost-path: "stream" (stored packs) or "engine"
  const traced = (cwd: string, args: string[], suffix = "") =>
    new Promise<Traced>((resolve) => {
      const trace = join(tmp, `bud-trace-${traces++}`);
      execFile(
        "git",
        args,
        {
          cwd,
          maxBuffer: 64 << 20,
          env: {
            ...process.env,
            ...gitEnv,
            GIT_TRACE_CURL: trace,
            GIT_TRACE_CURL_NO_DATA: "1",
          },
        },
        (err, stdout, stderr) => {
          let req: [method: string, path: string] | null = null;
          let headed = true;
          const seen: [string, number][] = [];
          for (const l of readFileSync(trace, "utf8").split("\n")) {
            const [, sentMethod, sentPath] =
              /=> Send header: (GET|POST) (\S+) HTTP/.exec(l) ?? [];
            if (sentMethod !== undefined && sentPath !== undefined) {
              expect(
                headed,
                `git ${args[0]}: ${req?.join(" ")}: no x-githost-subrequests header`,
              );
              req = [sentMethod, sentPath];
              headed = false;
            }
            const via = /<= Recv header: x-githost-path: (\S+)/i.exec(l)?.[1];
            if (via !== undefined) servedBy.add(via);
            const h = /<= Recv header: x-githost-subrequests: (\d+)/i.exec(
              l,
            )?.[1];
            if (h !== undefined && req !== null && !headed) {
              headed = true;
              const [method, path] = req;
              const k =
                routeOf(
                  method,
                  path.replace(
                    /^\/[^?]*?(?=\/(info\/refs|git-upload-pack|git-receive-pack))/,
                    "{git}",
                  ),
                ) + (method === "POST" ? suffix : "");
              costs.set(k, Math.max(costs.get(k) ?? 0, Number(h)));
              seen.push([k, Number(h)]);
            }
          }
          expect(
            headed,
            `git ${args[0]}: ${req?.join(" ")}: no x-githost-subrequests header`,
          );
          rmSync(trace, { force: true });
          resolve({
            code: err !== null ? (err.code ?? 1) : 0,
            stdout,
            stderr,
            seen,
          });
        },
      );
    });
  const tgit = async (cwd: string | { suffix: string }, ...args: string[]) => {
    // A leading { suffix } names a case within a route (e.g. a push that opens a review).
    const suffix = typeof cwd === "object" ? cwd.suffix : "";
    if (typeof cwd === "object") cwd = args.shift()!;
    const r = await traced(cwd, args, suffix);
    // BUD_DEBUG=1: each git command's requests and counts.
    if ((process.env.BUD_DEBUG ?? "") !== "")
      console.log(
        `DEBUG git ${args
          .filter((a) => !a.startsWith("http"))
          .join(" ")
          .slice(
            0,
            80,
          )}: ${r.seen.map(([k, n]) => `${k.split(" ")[1]}=${n}`).join(" ")}`,
      );
    expect(r.code === 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r;
  };
  const url = (r: string, a: Principal) => remote(r, a);

  // ---- worst-case history (real git) ----
  const w = join(tmp, "bud");
  await git(tmp, "init", "-q", "-b", "main", w);
  const put = (p: string, s: string) => {
    mkdirSync(join(w, p, ".."), { recursive: true });
    writeFileSync(join(w, p), s);
  };
  const commit = async (msg: string, email?: string) => {
    await git(w, "add", "-A");
    await git(
      w,
      "commit",
      "-qm",
      msg,
      ...(email !== undefined ? [`--author=T <${email}>`] : []),
    );
    return git(w, "rev-parse", "HEAD");
  };
  // A wide, deep tree: 1001 entries in one directory (one past v3 contents' 1,000), 2000 more nested 5 deep.
  for (let i = 0; i < 1000; i++)
    put(`wide/f${String(i).padStart(4, "0")}.txt`, `${i}\n`);
  put("wide/zz-over.txt", "one past 1,000\n");
  for (let i = 0; i < 2000; i++)
    put(`deep/a${i % 10}/b${i % 7}/c${i % 5}/d${i % 3}/f${i}.txt`, `${i}\n`);
  // Text just under the highlight cap (128 KiB), just over, and over the inline blob cap (1 MiB).
  put(
    "src/near-cap.ts",
    "export const x: number = 1; // a line of TypeScript\n"
      .repeat(2400)
      .slice(0, 127 * 1024),
  );
  put("src/over-cap.ts", "export const y = 2;\n".repeat(8000));
  put("big.txt", "0123456789abcdef\n".repeat(96 * 1024));
  // A README with many links and images (each resolved against the tree in the engine).
  put(
    "README.md",
    `# Budget\n\n${Array.from({ length: 400 }, (_, i) => `- [file ${i}](wide/f${String(i).padStart(4, "0")}.txt) ![img ${i}](deep/a${i % 10}/x${i}.png)`).join("\n")}\n`,
  );
  put(
    "h.txt",
    Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n") + "\n",
  );
  // A README past the 512 KiB the engine renders.
  put("long/README.md", "A long README line of words.\n".repeat(20_000));
  const base = await commit("wide and deep");
  // The 600 commits below go in through one `git fast-import`: committed one at a time (add, commit,
  // rev-parse) they took about 4 minutes, most of the forks part
  // (program projects/platform/issues/ci-test-times-out-under-load.md).
  const ident = /^(.*) (\d+) ([+-]\d{4})$/.exec(
    (await git(w, "var", "GIT_COMMITTER_IDENT")).trim(),
  );
  if (ident === null)
    throw new Error("git var GIT_COMMITTER_IDENT: no identity");
  const [, me = "", at0 = "0", tz = "+0000"] = ident;
  const byDefault = (await git(w, "var", "GIT_AUTHOR_IDENT"))
    .trim()
    .replace(/ \d+ [+-]\d{4}$/, "");
  let at = Number(at0);
  const stream: string[] = [];
  const data = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  /** One commit on `ref`; `from` only for a branch's first commit in the stream. */
  const add = (
    ref: string,
    msg: string,
    files: [string, string][],
    author?: string,
    from?: string,
  ) => {
    at++;
    const who = author !== undefined ? `T <${author}>` : byDefault;
    stream.push(
      `commit ${ref}\n`,
      `author ${who} ${at} ${tz}\n`,
      `committer ${me} ${at} ${tz}\n`,
      data(`${msg}\n`),
      from !== undefined ? `from ${from}\n` : "",
      ...files.map(([p, c]) => `M 100644 inline ${p}\n${data(c)}`),
      "\n",
    );
  };
  // History: 300 commits, each changing a different line of h.txt (a long blame and history).
  let h = readFileSync(join(w, "h.txt"), "utf8");
  for (let i = 0; i < 300; i++) {
    const lines = h.split("\n");
    lines[i] = `line ${i} changed in commit ${i}`;
    h = lines.join("\n");
    // Half the authors are githost's own address for alice: blame and branches look up accounts.
    add(
      "refs/heads/main",
      `h: change line ${i}`,
      [["h.txt", h]],
      i % 2 !== 0 ? `${alice.name}@githost` : undefined,
      i === 0 ? base : undefined,
    );
  }
  // A branch 300 commits ahead with 400 files changed (past compare's 250 commits and 300 files).
  for (let i = 0; i < 300; i++)
    add(
      "refs/heads/wide-change",
      `wide-change ${i}`,
      i < 100
        ? Array.from({ length: 4 }, (_, j): [string, string] => [
            `wide/f${String(i * 4 + j).padStart(4, "0")}.txt`,
            `changed ${i}.${j}\n`,
          ])
        : [["progress.txt", `${i}\n`]],
      `${alice.name}@githost`,
      i === 0 ? base : undefined,
    );
  await new Promise<void>((resolve, reject) => {
    const p = execFile("git", ["fast-import", "--quiet"], { cwd: w }, (e) =>
      e !== null ? reject(e) : resolve(),
    );
    p.stdin!.end(stream.join(""));
  });
  await git(w, "reset", "-q", "--hard", "main");
  // 1000 branches and 1000 tags (many refs for info/refs, ls-refs and the tag lists).
  const refLines: string[] = [];
  for (let i = 0; i < 1000; i++)
    refLines.push(
      `create refs/heads/many/b${i} ${base}`,
      `create refs/tags/t${i} ${base}`,
    );
  await new Promise<void>((resolve, reject) => {
    const p = execFile("git", ["update-ref", "--stdin"], { cwd: w }, (e) =>
      e !== null ? reject(e) : resolve(),
    );
    p.stdin!.end(refLines.join("\n") + "\n");
  });

  await check(
    "budget: git transport at many refs, a large push, many packs, clones and fetches",
    async () => {
      await tgit(w, "push", "-q", url(repo, alice), "main", "wide-change");
      await tgit(
        w,
        "push",
        "-q",
        url(repo, alice),
        "refs/heads/many/*:refs/heads/many/*",
        "refs/tags/*:refs/tags/*",
      );
      // A large push: 40 MiB that doesn't compress (one pack, streamed to the engine).
      const big = Buffer.alloc(40 << 20);
      for (let i = 0; i < big.length; i += 4)
        big.writeUInt32LE((Math.imul(i, 2654435761) ^ (i >>> 7)) >>> 0, i);
      writeFileSync(join(w, "blob.bin"), big);
      await commit("a large binary");
      await tgit(w, "push", "-q", url(repo, alice), "main");
      await git(w, "rm", "-q", "blob.bin");
      await commit("drop the binary");
      // Many packs: eight more pushes, one pack each (the streamed clone reads ≤ MAX_STREAM_PACKS).
      for (let i = 0; i < 8; i++) {
        put(`packs/p${i}.txt`, `${i}\n`);
        await commit(`pack ${i}`);
        await tgit(w, "push", "-q", url(repo, alice), "main");
      }
      const c1 = join(tmp, "bud-c1");
      await tgit(tmp, "clone", "-q", "--no-checkout", url(repo, rita), c1);
      await tgit(
        tmp,
        "-c",
        "protocol.version=0",
        "clone",
        "-q",
        "--no-checkout",
        "--bare",
        url(repo, rita),
        join(tmp, "bud-c0"),
      );
      await tgit(
        tmp,
        "clone",
        "-q",
        "--no-checkout",
        "--depth",
        "1",
        url(repo, rita),
        join(tmp, "bud-c2"),
      );
      put("packs/late.txt", "late\n");
      await commit("late");
      await tgit(w, "push", "-q", url(repo, alice), "main");
      await tgit(c1, "fetch", "-q", "origin");
      await tgit(w, "ls-remote", url(repo, rita));
      await tgit(w, "-c", "protocol.version=0", "ls-remote", url(repo, rita));
      // One review ref (20, and 21 refused, in the next check).
      put("review.txt", "r\n");
      await commit("for review");
      await tgit(
        { suffix: " (one refs/for ref)" },
        w,
        "push",
        "-q",
        url(repo, alice),
        "HEAD:refs/for/main%topic=budget",
      );
      await git(w, "reset", "-q", "--hard", "HEAD~1");
      // Exactly MAX_STREAM_PACKS (8) packs: a clone streams them (8 R2 gets after the header).
      const s8 = join(tmp, "bud-s8");
      await git(tmp, "init", "-q", "-b", "main", s8);
      await ok("POST", "/api/repos", {
        body: {
          name: `${repo}-s`,
          writers: [alice.name],
          readers: [rita.name],
        },
      });
      for (let i = 0; i < 8; i++) {
        writeFileSync(join(s8, `p${i}.txt`), `${i}\n`.repeat(1000));
        await git(s8, "add", ".");
        await git(s8, "commit", "-qm", `pack ${i}`);
        await tgit(s8, "push", "-q", url(`${repo}-s`, alice), "main");
      }
      await tgit(
        tmp,
        "clone",
        "-q",
        "--no-checkout",
        url(`${repo}-s`, rita),
        join(tmp, "bud-c8"),
      );
      // Both of upload-pack's paths ran: stored packs streamed (full clones; pushes past 8 packs
      // repack) and the engine (shallow clones, fetches with haves).
      expect(
        servedBy.has("stream") && servedBy.has("engine"),
        `upload-pack served by ${[...servedBy].join(",")}, want stream and engine`,
      );
      for (const d of ["bud-c1", "bud-c0", "bud-c2", "bud-c8", "bud-s8"])
        rmSync(join(tmp, d), { recursive: true, force: true });
    },
  );

  await check(
    "budget: one push to 20 refs/for refs opens 20 reviews within the ceiling; 21 are refused whole; ref-only pushes stay flat",
    async () => {
      // The audit found 8 + 3 per refs/for ref (11, 14, 17; the 4th review refused past 16);
      // collab-engine's #40 caps a push at 20 and opens them in one call.
      const open = async () =>
        (
          await ok<{ topic?: string }[]>(
            "GET",
            `${A}/pulls?state=open&per_page=100`,
          )
        ).filter((r) => /multi/.test(r.topic ?? "")).length;
      put("multi.txt", "m\n");
      await commit("multi-review");
      const refs = (p: string, n: number) =>
        Array.from(
          { length: n },
          (_, i) => `HEAD:refs/for/main%topic=${p}-${i}`,
        );
      const before = await open();
      await tgit(
        { suffix: " (20 refs/for refs)" },
        w,
        "push",
        "-q",
        url(repo, alice),
        ...refs("multi", 20),
      );
      eq((await open()) - before, 20, "20 reviews opened");
      const r21 = await traced(
        w,
        ["push", "-q", url(repo, alice), ...refs("multi21", 21)],
        " (21 refs/for refs)",
      );
      expect(r21.code !== 0, "21 review refs refused");
      eq((await open()) - before, 20, "nothing opened by the refused push");
      await git(w, "reset", "-q", "--hard", "HEAD~1");
      // Ref updates alone (no pack): at most 6 for 1 ref and for 50 (5 when the Repo DO still has
      // the pusher's org facts from the last minute, repo.ts access()).
      for (const n of [1, 50]) {
        const r = await tgit(
          { suffix: " (refs only)" },
          w,
          "push",
          "-q",
          url(repo, alice),
          ...Array.from(
            { length: n },
            (_, i) => `${base}:refs/heads/flat-${n}-${i}`,
          ),
        );
        const posts = r.seen
          .filter(([k]) => k.startsWith("POST"))
          .map(([, c]) => c);
        expect(
          posts.length === 1 && posts[0]! <= 6,
          `ref-only push of ${n}: got ${JSON.stringify(posts)}, want [≤6]`,
        );
      }
    },
  );

  await check(
    "budget: /api code reads at the worst cases (wide tree, long history, 300-commit compare, big blobs, archives, README)",
    async () => {
      await get(`${A}/tree?ref=main&recursive=1`);
      const wide = (await get(`${A}/tree?ref=main&path=wide`)).json<TreePage>();
      eq(
        [wide.entries.length, wide.truncated, wide.total],
        [1001, false, 1001],
        "/tree of a 1,001-entry directory",
      );
      // #103: a limit (the web tree page asks for 1,000) truncates and counts; recursive truncates.
      const ten = (
        await get(`${A}/tree?ref=main&path=wide&limit=10`)
      ).json<TreePage>();
      eq(
        [ten.entries.length, ten.truncated, ten.total],
        [10, true, 1001],
        "/tree?limit=10 of 1,001 entries",
      );
      const rec = (
        await get(`${A}/tree?ref=main&recursive=1&limit=50`)
      ).json<TreePage>();
      eq(
        [rec.entries.length, rec.truncated, rec.total],
        [50, true, null],
        "/tree?recursive=1&limit=50",
      );
      // #104: past INLINE, the engine sends only the head and the whole size (x-githost-size).
      const bb = (await get(`${A}/blob?ref=main&path=big.txt`)).json<Blob>();
      eq(
        [bb.size, bb.content],
        [17 * 96 * 1024, null],
        "/blob of a 1.6 MB file: its size, no content",
      );
      await get(`${A}/blob?ref=main&path=src%2Fnear-cap.ts`);
      eq(
        (await get(`${A}/raw?ref=main&path=big.txt`)).body.length,
        17 * 96 * 1024,
        "/raw streams the whole file",
      );
      await get(`${A}/highlight?ref=main&path=src%2Fnear-cap.ts`);
      await get(`${A}/highlight?ref=main&path=src%2Fover-cap.ts`);
      await get(`${A}/readme?ref=main`);
      await get(`${A}/blame?ref=main&path=h.txt`);
      await get(`${A}/blame?ref=main&path=h.txt`); // cached
      await get(`${A}/commits?ref=main&limit=100`);
      await get(`${A}/commits?ref=main&path=h.txt&limit=100`);
      await get(`${A}/commits?ref=main&path=wide%2Ff0001.txt&limit=100`); // sparse: scans far for few hits
      await get(`${A}/compare?base=main&head=wide-change&hl=1`);
      await get(`${A}/compare?base=main&head=wide-change&page=2`);
      // Branches: 1000+ branches, ahead/behind of a 300-commit branch, tip authors with accounts,
      // the open pull request from wide-change; a full page, a deep page and the last.
      await ok("POST", `${A}/pulls`, {
        auth: bearer(alice),
        body: { title: "Wide change", head: "wide-change", base: "main" },
      });
      await get(`${A}/branches?per_page=100`);
      await get(`${A}/branches?per_page=100&page=5`);
      await get(`${A}/branches?per_page=100&page=11`);
      for (const ext of ["tar.gz", "zip"]) {
        await get(`${A}/archive/main.${ext}`); // built by the engine
        const st = await get(`${A}/archive/main.${ext}`); // stored: re-sliced, content-length kept (#104)
        eq(
          Number(st.res.headers.get("content-length")),
          st.body.length,
          `stored ${ext}: content-length is the body's length`,
        );
      }
    },
  );

  await check(
    "budget: /api/v3 contents, git data, commits, compare, archives, blame and readme at the worst cases",
    async () => {
      await get(`${V()}/contents/`);
      // #103: GitHub lists at most 1,000 entries of a directory; the headers say so and where to go.
      const cw = await get(`${V()}/contents/wide`);
      eq(
        [
          cw.json<unknown[]>().length,
          cw.res.headers.get("x-githost-truncated"),
          /\/git\/trees\/[0-9a-f]{40}>; rel="tree"/.test(
            cw.res.headers.get("link") ?? "",
          ),
        ],
        [1000, "1000 of 1001 entries", true],
        "v3 contents of 1,001 entries",
      );
      await get(`${V()}/contents/big.txt`);
      await get(`${V()}/contents/big.txt`, rita, {
        accept: "application/vnd.github.raw+json",
      });
      const tree = (
        await get(`${V()}/git/trees/main?recursive=1`)
      ).json<V3Tree>();
      await get(
        `${V()}/git/blobs/${tree.tree.find((e) => e.path === "big.txt")!.sha}`,
      );
      await get(`${V()}/commits?sha=main&per_page=100`);
      await get(`${V()}/commits?path=h.txt&per_page=100&page=3`);
      await get(
        `${V()}/commits/${await git(w, "rev-parse", "wide-change~250")}`,
      );
      await get(`${V()}/compare/main...wide-change?per_page=250`);
      await get(`${V()}/compare/main...wide-change?per_page=100&page=3`);
      await get(`${V()}/tarball/main`);
      await get(`${V()}/zipball/wide-change`);
      await get(`${V()}/blame/h.txt?ref=main`);
      await get(`${V()}/readme`);
      // Past the caps, said as GitHub says it (Link headers) or, where GitHub says nothing, in
      // x-githost-truncated. The first commit changes over 3,000 files: 300 at first, Link to
      // pages of 100 up to 3,000, stats over every file.
      const first = await get(`${V()}/commits/${base}`);
      const fc = first.json<{
        files: unknown[];
        stats: { additions: number };
      }>();
      eq(
        [
          fc.files.length,
          fc.stats.additions > 3000,
          /per_page=100&page=4>; rel="next"/.test(
            first.res.headers.get("link") ?? "",
          ),
          /per_page=100&page=30>; rel="last"/.test(
            first.res.headers.get("link") ?? "",
          ),
          /^3000 of 30\d\d files listed$/.test(
            first.res.headers.get("x-githost-truncated") ?? "",
          ),
          // The first page has nothing before it.
          /rel="(prev|first)"/.test(first.res.headers.get("link") ?? ""),
        ],
        [300, true, true, true, true, false],
        `commit past 300 files ${first.res.headers.get("link")} ${first.res.headers.get("x-githost-truncated")}`,
      );
      // A commit with fewer files than a first answer holds has no pages: no Link.
      const small = await get(`${V()}/commits/wide-change`);
      eq(small.res.headers.get("link"), null, "a small commit has no Link");
      const p30 = await get(`${V()}/commits/${base}?per_page=100&page=30`);
      const p31 = await get(`${V()}/commits/${base}?per_page=100&page=31`);
      eq(
        [
          p30.json<{ files: unknown[] }>().files.length,
          /rel="next"/.test(p30.res.headers.get("link") ?? ""),
          p31.json<{ files: unknown[] }>().files.length,
          p30.json<{ stats: unknown }>().stats,
        ],
        [100, false, 0, fc.stats],
        "commit files paged to GitHub's 3,000",
      );
      const wide = await get(`${V()}/compare/main...wide-change?per_page=1`);
      eq(
        wide.res.headers.get("x-githost-truncated"),
        "300 of 401 files listed",
        "compare past 300 files",
      );
      const long = await get(`${V()}/readme/long`, rita, {
        accept: "application/vnd.github.html+json",
      });
      eq(
        [
          long.res.headers.get("x-githost-truncated"),
          long.body.toString().includes("longer than githost renders"),
        ],
        ["the first 512 KiB rendered", true],
        "README past 512 KiB",
      );
      // Revalidation: content-addressed reads answer 304 before the engine (auth + state; auth
      // alone for objects named by sha), never more than their 200.
      const blob = tree.tree.find((e) => e.path === "big.txt")!.sha;
      for (const [p, h] of [
        [`${V()}/contents/wide`, {}],
        [
          `${V()}/contents/big.txt`,
          { accept: "application/vnd.github.raw+json" },
        ],
        [`${V()}/git/trees/main?recursive=1`, {}],
        [`${V()}/git/trees/${tree.sha}?recursive=1`, {}],
        [`${V()}/git/blobs/${blob}`, {}],
        [`${V()}/commits/${await git(w, "rev-parse", "wide-change~250")}`, {}],
        [`${V()}/compare/main...wide-change?per_page=250`, {}],
        [`${V()}/readme`, {}],
      ] as [string, Record<string, string>][]) {
        const first = await get(p, rita, h);
        const etag = first.res.headers.get("etag");
        expect(etag !== null && etag !== "", `${p}: no ETag`);
        const res = await fetch(BASE + p, {
          headers: { authorization: bearer(rita), ...h, "if-none-match": etag },
        });
        await res.arrayBuffer();
        expect(res.status === 304, `${p}: revalidation ${res.status}`);
        const n = cost("GET 304", p, res);
        expect(
          n <= Number(first.res.headers.get("x-githost-subrequests")),
          `${p}: 304 costs ${n}, more than its 200`,
        );
      }
    },
  );

  await check(
    "budget: releases with 1000 assets, a multipart asset, tags at 1000 refs",
    async () => {
      await get(`${V()}/tags?per_page=100&page=5`);
      await get(`${V()}/git/refs/tags`);
      await get(`${V()}/git/matching-refs/tags/t9`);
      const rel = (
        await send<Release>(
          "POST",
          `${V()}/releases`,
          alice,
          {
            tag_name: "v1.0",
            target_commitish: "main",
            name: "One",
            body: `# One\n\n${"- a [link](https://example.com) and **bold** text\n".repeat(2000)}`,
          },
          201,
        )
      ).json;
      const PART = 5 << 20;
      const s = (
        await send<Upload>(
          "POST",
          `${V()}/releases/${rel.id}/assets/uploads?name=big.bin&size=${2 * PART + 1}&part_size=${PART}`,
          alice,
          undefined,
          201,
        )
      ).json;
      const parts: unknown[] = [];
      for (let n = 1; n <= s.parts; n++)
        parts.push(
          (
            await send(
              "PUT",
              s.parts_url.replace("{part_number}", String(n)).replace(BASE, ""),
              alice,
              Buffer.alloc(n < 3 ? PART : 1, n),
              200,
            )
          ).json,
        );
      await send(
        "POST",
        s.complete_url.replace(BASE, ""),
        alice,
        { parts },
        200,
      );
      // Up to MAX_ASSETS (1000) with the multipart one, 20 at a time; the 1001st is refused.
      for (let i = 0; i < 999; i += 20)
        await Promise.all(
          Array.from({ length: Math.min(20, 999 - i) }, (_, j) =>
            send(
              "POST",
              `${V()}/releases/${rel.id}/assets?name=a${i + j}.txt`,
              alice,
              Buffer.from(`asset ${i + j}\n`),
              201,
            ),
          ),
        );
      const over = await call(
        "POST",
        `${V()}/releases/${rel.id}/assets?name=over.txt`,
        { auth: bearer(alice), raw: Buffer.from("x") },
      );
      expect(over.status >= 400, `asset 1001: ${over.status}`);
      cost("POST", `${V()}/releases/${rel.id}/assets`, over);
      const assets = (
        await get(`${V()}/releases/${rel.id}/assets?per_page=100&page=10`)
      ).json<Asset[]>();
      await get(`${V()}/releases?per_page=100`);
      await get(`${V()}/releases/latest`);
      await get(`${V()}/releases/tags/v1.0`);
      await get(`${V()}/releases/${rel.id}`);
      // Notes rendered by the engine (html+json): one engine call per response, whatever the page.
      const HTML = { accept: "application/vnd.github.html+json" };
      for (let i = 0; i < 30; i++)
        await send(
          "POST",
          `${V()}/releases`,
          alice,
          {
            tag_name: `r${i}`,
            target_commitish: "main",
            body: `## Release ${i}\n\n${"text ".repeat(20000)}\n\n${Array.from({ length: 30 }, (_, j) => `#${j + 1} @${alice.name} @nobody${j}`).join(" ")} ${base.slice(0, 7)} ${base}`,
          },
          201,
        );
      await get(`${V()}/releases?per_page=100`, rita, HTML);
      await get(`${V()}/releases/latest`, rita, HTML);
      await get(`${V()}/releases/tags/v1.0`, rita, HTML);
      await get(`${V()}/releases/${rel.id}`, rita, HTML);
      // The Tags page's route: 1000+ tags sorted by commit time, a page of 100 with their releases.
      await get(`${A}/tags?per_page=100`);
      await get(`${A}/tags?per_page=100&page=11`);
      await get(`${V()}/releases/assets/${s.id}`, rita, {
        accept: "application/octet-stream",
      });
      await get(
        `${V()}/releases/assets/${must(assets[0], "page 10's first asset").id}`,
      );
      const dl = await fetch(
        `${BASE}/acceptance/${repo}/releases/download/v1.0/big.bin`,
        { headers: { authorization: basic(rita) } },
      );
      await dl.arrayBuffer();
      cost("GET", `/acceptance/${repo}/releases/download/v1.0/big.bin`, dl);
      await send(
        "PATCH",
        `${V()}/releases/assets/${must(assets[0], "page 10's first asset").id}`,
        alice,
        { label: "L" },
        200,
      );
      await send(
        "DELETE",
        `${V()}/releases/assets/${must(assets[1], "page 10's second asset").id}`,
        alice,
        undefined,
        204,
      );
      await send(
        "PATCH",
        `${V()}/releases/${rel.id}`,
        alice,
        { body: "notes" },
        200,
      );
      await send("DELETE", `${V()}/releases/${rel.id}`, alice, undefined, 204); // ~1000 assets: one batched delete
    },
  );

  await check(
    "budget: forks (create, list at 20 forks, merge-upstream adopting 300 commits)",
    async () => {
      // The fork starts at main~300, so merge-upstream brings 300 commits through the engine (adopt).
      const old = await git(w, "rev-parse", "main~300");
      const forkers: Principal[] = [];
      for (let i = 0; i < 20; i++) forkers.push(await mk(`bud-fk${i}`));
      await ok("POST", "/api/repos", {
        body: {
          name: `${repo}-p`,
          writers: [alice.name],
          readers: forkers.map((x) => x.name),
        },
      });
      await tgit(
        w,
        "push",
        "-q",
        url(`${repo}-p`, alice),
        `${old}:refs/heads/main`,
      );
      const [forker, ...others] = forkers;
      if (forker === undefined) throw new Error("no forkers made");
      const f = (
        await send<Fork>(
          "POST",
          `${V(`${repo}-p`)}/forks`,
          forker,
          { name: `${repo}-f` },
          202,
        )
      ).json;
      for (const [j, other] of others.entries())
        await send(
          "POST",
          `${V(`${repo}-p`)}/forks`,
          other,
          { name: `${repo}-f${j + 1}` },
          202,
        );
      await get(`${V(`${repo}-p`)}/forks?per_page=100`, alice);
      await tgit(
        w,
        "push",
        "-q",
        url(`${repo}-p`, alice),
        "main:refs/heads/main",
      );
      await send(
        "POST",
        `${V(f.full_name)}/merge-upstream`,
        forker,
        { branch: "main" },
        200,
      );
      await send(
        "POST",
        `${V(f.full_name)}/merge-upstream`,
        forker,
        { branch: "main" },
        200,
      ); // up to date
    },
  );

  await check(
    "budget: v3 branches (list at many refs, one, protected) and ref deletion (gh pr merge --delete-branch)",
    async () => {
      // `repo` has the many refs of the git transport check; the list pages over them.
      const page = (await get(`${V()}/branches?per_page=100`)).json<Branch[]>();
      expect(
        page.length > 0 && page.some((b) => b.name === "main"),
        `branches: ${JSON.stringify(page).slice(0, 200)}`,
      );
      expect(
        page.every(
          (b) =>
            /^[0-9a-f]{40}$/.test(b.commit.sha) &&
            typeof b.protected === "boolean",
        ),
        "branch shape",
      );
      const B = `${repo}-br`;
      const scoped = await mk("bud-scoped"); // a writer limited to refs/heads/scoped/**
      await ok("POST", "/api/repos", {
        body: {
          name: B,
          writers: [
            alice.name,
            { name: scoped.name, refs: ["refs/heads/scoped/**"] },
          ],
          readers: [rita.name],
        },
      });
      const logLen = async () =>
        (await ok<RefLog[]>("GET", `/acceptance/repos/${B}/log`)).length;
      const bw = join(tmp, "bud-branches");
      await git(tmp, "init", "-q", "-b", "main", bw);
      writeFileSync(join(bw, "f"), "f\n");
      await git(bw, "add", ".");
      await git(bw, "commit", "-qm", "f");
      const tip = await git(bw, "rev-parse", "HEAD");
      await tgit(
        bw,
        "push",
        "-q",
        url(B, alice),
        "HEAD:refs/heads/main",
        "HEAD:refs/heads/feat/x",
        "HEAD:refs/heads/keep",
      );
      await ok("PUT", `/api/repos/${B}/protected`, {
        body: { patterns: ["keep"] },
      }); // after the push: a direct push couldn't create it
      const one = (await get(`${V(B)}/branches/feat/x`)).json<Branch>();
      eq(
        [
          one.name,
          one.commit.sha,
          one.protected,
          one._links.self.endsWith("/branches/feat%2Fx"),
        ],
        ["feat/x", tip, false, true],
        "one branch",
      );
      eq(
        (await get(`${V(B)}/branches/keep`)).json<Branch>().protected,
        true,
        "protected branch",
      );
      const names = (await get(`${V(B)}/branches`))
        .json<Branch[]>()
        .map((b) => b.name);
      eq(names, ["feat/x", "keep", "main"], "branches by name");
      eq(
        (await get(`${V(B)}/branches?protected=true`))
          .json<Branch[]>()
          .map((b) => b.name),
        ["keep"],
        "protected=true",
      );
      // Deletion: readers refused; a writer deletes (as gh sends it, the slash encoded); then it's gone.
      const before = await logLen();
      const reader = await call("DELETE", `${V(B)}/git/refs/heads%2Ffeat%2Fx`, {
        auth: bearer(rita),
      });
      expect(
        reader.status === 403 || reader.status === 404,
        `reader delete: ${reader.status}`,
      );
      const outOfScope = await call(
        "DELETE",
        `${V(B)}/git/refs/heads%2Ffeat%2Fx`,
        { auth: bearer(scoped) },
      );
      expect(
        outOfScope.status === 403 || outOfScope.status === 404,
        `scoped writer, another branch: ${outOfScope.status} ${outOfScope.text}`,
      );
      eq(await logLen(), before, "refused deletions log nothing");
      await send(
        "DELETE",
        `${V(B)}/git/refs/heads%2Ffeat%2Fx`,
        alice,
        undefined,
        204,
      );
      await send(
        "DELETE",
        `${V(B)}/git/refs/heads/feat/x`,
        alice,
        undefined,
        422,
      );
      const gone = await call("GET", `${V(B)}/branches/feat%2Fx`, {
        auth: bearer(rita),
      });
      eq(gone.status, 404, "deleted branch");
      const log = await ok<RefLog[]>("GET", `/acceptance/repos/${B}/log`);
      eq(
        [log.at(-1)!.agent, log.at(-1)!.ref, log.at(-1)!.old, log.at(-1)!.new],
        [alice.name, "refs/heads/feat/x", tip, "0".repeat(40)],
        "acceptance log",
      );
      // Branch protection holds over REST as over git: no deleting a protected branch.
      const kept = await send<Message>(
        "DELETE",
        `${V(B)}/git/refs/heads/keep`,
        alice,
        undefined,
        422,
      );
      eq(await logLen(), before + 1, "only the allowed deletion was logged");
      eq(
        kept.json.message,
        "Cannot delete this protected branch",
        `protected delete (as git push :keep is refused): ${kept.text}`,
      );
      const pushDelete = await sh(
        "git",
        ["push", url(B, alice), ":refs/heads/keep"],
        bw,
      );
      expect(pushDelete.code !== 0, "git push :keep is refused too");
      eq(
        (await get(`${V(B)}/branches/keep`)).json<Branch>().commit.sha,
        tip,
        "protected branch still there",
      );
      // Deletion of a protected branch needs the rule's allow_deletions, for everyone (bypass actors
      // and admins included, docs/api/repositories.md "Branch protection"): with it, the REST delete goes through.
      await ok("PUT", `${V(B)}/branches/keep/protection`, {
        body: {
          required_status_checks: null,
          enforce_admins: false,
          required_pull_request_reviews: null,
          restrictions: null,
          allow_deletions: true,
        },
      });
      await send(
        "DELETE",
        `${V(B)}/git/refs/heads/keep`,
        alice,
        undefined,
        204,
      );
      eq(
        (await ok<RefLog[]>("GET", `/acceptance/repos/${B}/log`)).at(-1),
        {
          agent: alice.name,
          ref: "refs/heads/keep",
          old: tip,
          new: "0".repeat(40),
        },
        "logged",
      );
      eq(
        (await call("GET", `${V(B)}/branches/keep`, { auth: bearer(rita) }))
          .status,
        404,
        "allowed deletion of a protected branch",
      );
    },
  );

  await check(
    "budget: every code-stream route within its audited ceiling",
    async () => {
      const table = [...costs].sort(([a], [b]) => a.localeCompare(b));
      console.log(
        `code subrequests (most seen per route):\n${table.map(([k, n]) => `  ${String(n).padStart(2)}  ${k}`).join("\n")}`,
      );
      for (const [k, n] of table) {
        const ceiling = CEILINGS[k];
        expect(
          ceiling !== undefined && n <= ceiling,
          `${k}: ${n} subrequests, ceiling ${ceiling ?? "none: audit the route"}`,
        );
      }
    },
  );
}

// Each route's fixed ceiling: what it was measured at, at the worst cases above. Why each is
// fixed: projects/code/notebooks/budget-audit.md (program repository). A route not listed fails.
// The git transport: `{git}` is /<owner>/<repo>(.git). A streamed clone's R2 reads (≤ 8) come
// after the header and aren't in these counts (see the table).
const CEILINGS: Record<string, number> = {
  "GET {git}/info/refs?service=git-upload-pack": 3,
  "GET {git}/info/refs?service=git-receive-pack": 4, // + the engine prewarm (src/prewarm.ts), at most once a minute per repository
  "POST {git}/git-upload-pack": 5,
  // 5 with or without a pack (the live packs ride on the authorizing Repo DO call): the engine adopts a stored pack lazily (no commit call); flat in
  // refs (2000 in one push) and bytes (40 MiB).
  "POST {git}/git-receive-pack": 5,
  "POST {git}/git-receive-pack (refs only)": 5,
  // A push's reviews: titles in one engine call, all opened in one Repo DO call (collab-engine's
  // #40, after this audit found 8 + 3 per refs/for ref); at most 20 refs/for refs, refused whole past that.
  "POST {git}/git-receive-pack (one refs/for ref)": 11,
  "POST {git}/git-receive-pack (20 refs/for refs)": 11,
  "POST {git}/git-receive-pack (21 refs/for refs)": 11,
  // /api code reads (docs/api/pulls.md, "Code").
  "GET {api}/tree": 5,
  "GET {api}/blob": 5,
  "GET {api}/raw": 5,
  "GET {api}/highlight": 5,
  "GET {api}/readme": 5,
  // Blame: + 1 Repo DO call joining provenance over the distinct commits shown (≤2000).
  "GET {api}/blame": 7,
  "GET {api}/branches": 7,
  "GET {api}/tags": 6,
  "GET {api}/commits": 6,
  "GET {api}/compare": 6,
  "GET {api}/archive/{ref}.tar.gz": 6,
  "GET {api}/archive/{ref}.zip": 6,
  // /api/v3 code reads.
  "GET {v3}/contents/": 5,
  "GET {v3}/contents/{x}": 5,
  "GET {v3}/git/trees/{x}": 5,
  "GET {v3}/git/blobs/{x}": 5,
  "GET {v3}/commits": 7,
  "GET {v3}/commits/{x}": 7,
  "GET {v3}/compare/{basehead}": 7,
  "GET {v3}/blame/{x}": 6,
  // 304s: auth 3 + Repo state 1, no engine; objects by sha need no state.
  "GET 304 {v3}/contents/{x}": 4,
  "GET 304 {v3}/git/trees/{x}": 4,
  "GET 304 {v3}/git/blobs/{x}": 3,
  "GET 304 {v3}/commits/{x}": 4,
  "GET 304 {v3}/compare/{basehead}": 4,
  "GET 304 {v3}/readme": 4,
  "GET {v3}/tarball/{x}": 6,
  "GET {v3}/zipball/{x}": 6,
  "GET {v3}/readme": 7,
  "GET {v3}/readme/{x}": 7,
  // Tags, releases and assets.
  "GET {v3}/tags": 4,
  "GET {v3}/git/refs/tags": 4,
  "GET {v3}/git/matching-refs/tags/{x}": 4,
  "POST {v3}/releases": 6, // html+json: + Repo linkFacts (issue numbers, packs), D1 accounts, engine (render and resolve ids).
  "GET {v3}/releases": 7,
  "GET {v3}/releases/latest": 7,
  "GET {v3}/releases/tags/{x}": 7,
  "GET {v3}/releases/{n}": 7,
  "PATCH {v3}/releases/{n}": 6,
  "DELETE {v3}/releases/{n}": 5,
  "GET {v3}/releases/{n}/assets": 4,
  "POST {v3}/releases/{n}/assets": 6,
  "POST {v3}/releases/{n}/assets/uploads": 6,
  "PUT {v3}/releases/assets/{n}/parts/{n}": 5,
  "POST {v3}/releases/assets/{n}/complete": 7,
  "GET {v3}/releases/assets/{n}": 5,
  "PATCH {v3}/releases/assets/{n}": 5,
  "DELETE {v3}/releases/assets/{n}": 5,
  "GET {web}/releases/download/{tag}/{name}": 5,
  // Branches and ref deletion (code/branches.ts): auth 3 + Repo state 1; a deletion + the Repo update 1.
  "GET {v3}/branches": 4,
  "GET {v3}/branches/{x}": 4,
  "DELETE {v3}/git/refs/heads/{x}": 5,
  // Forks.
  "POST {v3}/forks": 9, // + the D1 directory's settle after the fork's Repo DO
  "GET {v3}/forks": 4,
  "POST {v3}/merge-upstream": 11,
};

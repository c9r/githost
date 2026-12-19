---
title: Building locally
description: "For contributors: what the install and the first build do, how long they take, and the per-user cache that lets a new checkout reuse built engine and runner binaries."
order: 2
---

# Building locally

`pnpm install --frozen-lockfile` installs the JavaScript dependencies and fetches the Rust crates. It never compiles. When another of your checkouts has already built the engine and runner from the same Rust sources, the install copies them from the bin cache (below). Otherwise it leaves them for the first build.

`pnpm build`, or the first `pnpm serve:system`, builds whatever is missing:

- the native engine and CI runner (Rust, release profile with thin LTO);
- the WebAssembly (`wire.wasm`, `commit.wasm`);
- the Workers, the web UI (Astro) among them.

They build in parallel. The engine and runner are almost all of the time: about 2½–4 minutes from a cold start on a laptop-class machine. Everything else finishes underneath them. `GITHOST_SKIP_PREBUILD=1` makes the install skip even the copy.

`pnpm test` runs every package's own tests, with no cargo. The Rust tests are `pnpm test:rust` (`cargo test --workspace`). Run them when you change `crates/`, `Cargo.toml` or `Cargo.lock`. They compile the whole workspace's test profile, which the bin cache doesn't hold.

## Reusing built binaries across checkouts

Most commits don't touch the Rust sources, so a fresh clone would otherwise compile identical binaries again. The build keeps the engine and runner it compiles in a per-user cache, and a later checkout of the same Rust sources copies them instead of running cargo. When several checkouts miss the same sources at once, one compiles and the others wait for it, however long it takes. While building, it rewrites its lock every 30 seconds. A lock that stays silent for five minutes, because its builder was killed or hung, is taken over:

- **Where:** `$XDG_CACHE_HOME/githost/bin` if `XDG_CACHE_HOME` is set, else `~/Library/Caches/githost/bin` on macOS, `%LOCALAPPDATA%\githost\bin` on Windows, and `~/.cache/githost/bin` elsewhere. Each entry is about 33 MB for the pair. The four most recently used entries of each binary are kept, and entries unused for a week are removed.
- **When it's used:** an entry is keyed by the source hash of the binary's inputs (`Cargo.toml`, `Cargo.lock`, `.cargo/` and the crate's sources), the host triple and the compiler. Serve checks the hash the binary reports before starting it. A build with flags the hash doesn't cover (`RUSTFLAGS`, `CARGO_PROFILE_*` and the like) neither reads nor fills the cache.
- **What fills it:** only your own builds. Nothing is ever downloaded into it. The build creates the directory readable only by you. It won't use the directory, or any binary in it, if it's owned by another user or writable by group or others, and then it compiles as usual.
- **Turning it off:** `GITHOST_BIN_CACHE=off pnpm install --frozen-lockfile` (also for `pnpm serve:system` and `node scripts/build.ts`). `GITHOST_BIN_CACHE=<dir>` puts it in another directory you own, which keeps the 40 newest entries. Several checkouts on one machine, such as a team of agents working as one user, can share one directory that way.

To force a full native build, turn the cache off, or delete the cache directory.

## Test serves share the machine

A test suite that starts a serve (the api, web, gh, battery, signin, billing, serve and upgrade suites) first takes one of `GITHOST_SERVE_SLOTS` slots (default 12) kept beside the binary cache. It holds the slot until it exits, so at most twelve suites serve at once across every checkout that shares the cache. A suite that has to wait logs `serve slots: waiting for one of 12 …` once a minute. Set `GITHOST_SERVE_SLOTS=0` to run without the cap, or a larger number on a machine with room for more. `pnpm serve:system` never waits for a slot.

## What a serve logs

A request that succeeds logs nothing, in the gateway or the engine, except an MCP client's handshake and tool list, which log what the client advertised. Failures, refusals and maintenance jobs (a repack, a reclaim) log a line. For measuring, `GITHOST_ENGINE_TIMINGS=1` makes the engine time each step of a push (receive, check, store), each upload part and each search index run. `GITHOST_COUNT_SUBREQUESTS=1` makes `pnpm serve:system` count each request's subrequests, which `tests/system/subrequests.ts` compares with what its route declares.

## What the gate runs

`node scripts/gate.ts` (`pnpm gate:quick`) checks your change and no more, in a couple of minutes on an ordinary day. Landing a branch and opening a pull request run the same thing. It compares with `GATE_BASE`, otherwise `origin/main`, and counts what you haven't committed. `node scripts/check.ts --list` shows what it would run.

- **Format and lint** of the files you touched, and **types** of the packages they're in and of the packages that import them.
- **The tests that bear on it** (`scripts/bearing.ts`). For each file you changed, that's the test files nearest to it by imports, and those named for its part of the code: `apps/repo/src/merge/` has `merge.test.ts` and `merge-path.test.ts`. A file that more than 12 test files are equally near to is a shared helper, so only the tests named for it run, and the output says so.
- A change to styles, words or docs runs no tests.
- **Where a miss would reach stored data, or stop everyone's build, a little more:** `apps/repo` brings its alarm budgets and its export's list of tables, a migration brings the queries run on the real schema, and `crates/` brings clippy and the crate's own tests.
- The Workers' config checks run when config changes.

It can't see a test that reaches your change over HTTP without importing it, and it runs none of the suites that serve githost. So main can go red on something your change did. That's expected: every suite runs on main each night, and on the tip now and then, and a red there is fixed on main. If your change is mainly about one of those suites, run it yourself: `node scripts/gate.ts --only billing`.

On githost, `.github/workflows/gate.yml` runs this on a pull request; typecheck, lint and format on the merged result in the merge queue; and on a push to main, typecheck, lint and format whole, and the unit tests that bear on what it pushed, 20 files at most (`scripts/affected.ts`). A red on main lists the commits since that run, in its summary.

`--all` runs every suite, as the nightly run on main does. `--only a,b` runs the suites it names.

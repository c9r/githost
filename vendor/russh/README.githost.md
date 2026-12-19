# russh 0.66.2, with one change of githost's

This is [russh](https://github.com/warp-tech/russh) 0.66.2 as published on crates.io (Apache-2.0,
by Pierre-Étienne Meunier and its contributors), with one change. The workspace's `Cargo.toml`
patches it in for crates.io's (`[patch.crates-io]`). The crate's examples, tests, benches and
dev-dependencies are left out; its `src` is otherwise as released. (`README.md` beside this one is
russh's own.)

## The change

`githost.patch` has it whole, in two files:

- `server::Handler::global_request(name, payload, session) -> bool`: a handler for a global
  request russh doesn't know. Its default answers false, which is what russh did before.
- `server/encrypted.rs` calls it for any global request it has no arm for. It sends
  REQUEST_SUCCESS or REQUEST_FAILURE, if the client wanted a reply.

## Why

githostd's tunnel (crates/githostd/src/tunnel.rs) is the SSH server that `gh codespace ssh` and `cp`
reach through Dev Tunnels. gh's client (`microsoft/dev-tunnels` go/tunnels) sends the global request
`RefreshPorts` and fails unless it's answered true. Released russh answers every request it doesn't
know with failure, and offers no hook to answer it otherwise. Upstream's main branch is the same, as
of 2026-12-17.

## What would let it go

An upstream russh release with a hook like this one. Then the workspace drops the patch and this
folder, and tunnel.rs's `global_request` moves to whatever upstream calls it.

Sending this change upstream as a pull request on GitHub is publishing outside the owner's accounts,
which is a reserved call. It's left for the owner to decide.

To move to a later russh meanwhile: take its crate from crates.io, apply `githost.patch`, and
trim `Cargo.toml` as this one is (no `[[example]]`, `[[test]]`, `[[bench]]` or dev-dependencies;
`_bench` kept as an empty feature).

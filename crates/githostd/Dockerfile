# An agent's container: githostd, Claude Code as Anthropic publishes it, githost's plugin, and what
# people expect on a machine they develop on: gh, Node with pnpm, Python, and Rust with the wasm
# target. githost starts one per agent (apps/engine). Built from the repository root.
#
# Toolchains are in the image, not the home: the home is saved at every sleep and put back at every
# wake, so a toolchain there would cost each of those; here it costs nothing after the image is pulled.
# An agent can still add its own (rustup, cargo install, npm -g): it owns /usr/local/rustup and
# /usr/local/cargo, and what it adds there lasts until the container sleeps.
#
# The container is the agent's and nobody else's, so it's the boundary: inside, the agent may do as it
# likes, `sudo apt-get install` included. Nothing of lasting value is in here. The runner's
# credential and the person's Claude key are added outside, by whatever answers GITHOST_GATEWAY.
# What's under the agent's home is kept when the container sleeps; the rest is this image again.
# The devcontainer base the `devcontainer` stage adds githost's layer to (below); images.yml builds one
# of these per common base, with BASE pinned by digest.
ARG BASE=mcr.microsoft.com/devcontainers/base:latest
# Claude Code's version, pinned, so an image is one version of it; it never updates itself in here.
ARG CLAUDE_CODE=2.1.348

FROM rust:1.98-slim-trixie AS rust

# githostd is built on bookworm's glibc (2.36), older than any devcontainer base's, so the one binary
# runs on this image and on each of theirs.
FROM rust:1.98-slim-bookworm AS build
WORKDIR /src
# Only what the binary is built from, so its image's tag (scripts/selfhost/images.ts hashes what's
# copied here) moves when, and only when, one of those changes: its crate and the workspace crates it
# depends on, whole. The workspace's other members are their manifests alone, each given an empty
# lib.rs and main.rs, so cargo loads the workspace and the lockfile is unchanged (--locked); nothing
# builds them. A member added to the workspace fails this build until it's named here.
COPY Cargo.toml Cargo.lock ./
COPY crates/engine/Cargo.toml crates/engine/Cargo.toml
COPY crates/runner/Cargo.toml crates/runner/Cargo.toml
COPY crates/workflow/Cargo.toml crates/workflow/Cargo.toml
COPY crates/githostd crates/githostd
COPY crates/wire crates/wire
COPY crates/commit crates/commit
COPY crates/source-hash.rs crates/source-hash.rs
RUN for c in crates/*/; do [ -d "$c/src" ] || { mkdir "$c/src" && : > "$c/src/lib.rs" && echo 'fn main() {}' > "$c/src/main.rs"; }; done
RUN cargo build --release --locked -p githostd

FROM node:24-trixie-slim AS agent
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash bubblewrap build-essential ca-certificates curl git jq less openssh-client pkg-config \
      procps python3 python3-pip python3-pytest python3-venv ripgrep socat sudo tini unzip xz-utils \
 && rm -rf /var/lib/apt/lists/*
# GitHub's CLI, from GitHub's own repository (Debian's lags): the first thing people and agents reach
# for, and GH_TOKEN saved as a key reaches it through githost's door.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/* && gh --version
# ...signed in to githost as the session's agent, with git's own credential for it, asked at each call
# (gh.sh): ahead of /usr/bin/gh on PATH.
COPY --chmod=0755 crates/githostd/gh.sh /usr/local/bin/gh
# Headless Chrome for web work, from Playwright at the workspace catalog's version, with the
# libraries it needs; browsers.ts serves it on loopback, a browser per connection (githostd starts
# it). Playwright's protocol changes between minor versions, so a session is told this one. WebKit is
# the `web` image's (below).
ARG PLAYWRIGHT=1.66.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/githost/browsers/ms-playwright \
    GITHOSTD_BROWSERS=/opt/githost/browsers/browsers.ts \
    GITHOST_BROWSER=ws://127.0.0.1:7700/chromium \
    GITHOST_PLAYWRIGHT=ws://127.0.0.1:7701/ \
    GITHOST_PLAYWRIGHT_VERSION=${PLAYWRIGHT}
RUN mkdir -p /opt/githost/browsers && cd /opt/githost/browsers \
 && npm install --no-save --no-audit --no-fund playwright-core@${PLAYWRIGHT} \
 && node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* && npm cache clean --force
COPY crates/githostd/browsers/browsers.ts /opt/githost/browsers/browsers.ts
ARG CLAUDE_CODE
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE} && npm cache clean --force && claude --version
# The agent is an ordinary user, as on a person's machine, who may become root.
RUN userdel -r node && useradd -m -u 1000 -s /bin/bash agent \
 && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent && chmod 0440 /etc/sudoers.d/agent
# Rust as the official image lays it out (rustup's minimal profile at RUSTUP_HOME and CARGO_HOME), with what a Rust workspace's checks use: clippy, rustfmt, and the
# wasm32 target Workers' Rust compiles to. The agent owns both, so rustup and cargo install need no sudo.
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
COPY --from=rust --chown=agent:agent /usr/local/rustup /usr/local/rustup
COPY --from=rust --chown=agent:agent /usr/local/cargo /usr/local/cargo
USER agent
RUN rustup component add clippy rustfmt && rustup target add wasm32-unknown-unknown \
 && rm -rf /usr/local/rustup/downloads/* /usr/local/rustup/tmp/* && cargo --version
USER root
# A login shell (Claude Code snapshots one) has /etc/profile's PATH, which Debian sets afresh.
RUN printf '%s\n' 'export RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo' \
      'case ":$PATH:" in *:/usr/local/cargo/bin:*) ;; *) PATH=/usr/local/cargo/bin:$PATH ;; esac' \
      > /etc/profile.d/rust.sh
# pnpm, pinned as githost's package.json pins it, so a checkout installs without fetching a package
# manager first.
RUN npm install -g pnpm@12.29.0 && npm cache clean --force && pnpm --version
COPY --from=build /src/target/release/githostd /usr/local/bin/githostd
COPY plugins/githost /opt/githost/plugin
# Trusts the certificate of githost's key door when the container has one (trust-intercept.sh).
COPY --chmod=0755 crates/githostd/trust-intercept.sh /usr/local/bin/githost-trust-intercept
USER agent
ENV HOME=/home/agent USER=agent LOGNAME=agent SHELL=/bin/bash LANG=C.UTF-8 GITHOSTD_PLUGIN_DIR=/opt/githost/plugin
WORKDIR /home/agent
# pnpm's store under ~/.cache, which githostd doesn't save: node_modules isn't saved either, so a wake
# installs again whatever it does, and a store kept (most of a gigabyte for githost) would be put back
# from R2 at every wake to save a download about as long (program projects/runner/notebooks/box.md).
RUN pnpm config set --global store-dir /home/agent/.cache/pnpm/store # paths-ok: the image's own user
# tini: githostd isn't written to be process 1, which must reap every orphan the agent leaves.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/githost-trust-intercept", "/usr/local/bin/githostd", "container"]

# The `web` image: this one and WebKit, Safari's engine, which Playwright's server gives as it gives
# Chrome. Its libraries are ~770 MB and cost every cold start tens of seconds, so only an agent started
# with image "web" has them (lib's agent-image.ts; program projects/runner/notebooks/kit.md).
FROM agent AS web
USER root
RUN cd /opt/githost/browsers && node node_modules/playwright-core/cli.js install --with-deps webkit \
 && rm -rf /var/lib/apt/lists/*
USER agent

# Claude Code alone, for the devcontainer images: npm installs its native binary, which needs no Node
# to run, so a base without Node gets it too.
FROM node:24-trixie-slim AS claude
ARG CLAUDE_CODE
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE} && npm cache clean --force

# A devcontainer base (Microsoft's `mcr.microsoft.com/devcontainers/{base,typescript-node,python,rust,
# go}`) with githost's layer: githostd, Claude Code, githost's plugin, gh and its wrapper, tini and
# the trust script. A codespace whose devcontainer.json names one of these bases starts on it
# (program projects/runner/notebooks/devcontainer.md). The base's own `vscode` user (uid 1000, sudo)
# is the agent, as its `remoteUser`; where a base names its uid 1000 otherwise (typescript-node's
# `node`), it's renamed, so every base has one layout: `vscode`, HOME /home/vscode. No browsers: they're our own image's, too large for every base.
FROM ${BASE} AS devcontainer
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl git socat sudo tini \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/* && gh --version \
 && if ! id vscode > /dev/null 2>&1; then \
      old="$(id -nu 1000)" && usermod -l vscode -d /home/vscode -m "$old" && groupmod -n vscode "$old"; \
    fi \
 && echo 'vscode ALL=(root) NOPASSWD:ALL' > /etc/sudoers.d/githost-vscode && chmod 0440 /etc/sudoers.d/githost-vscode \
 && test "$(id -u vscode)" = 1000
COPY --chmod=0755 crates/githostd/gh.sh /usr/local/bin/gh
COPY --from=claude /usr/local/lib/node_modules/@anthropic-ai/claude-code /opt/githost/claude-code
RUN ln -sf /opt/githost/claude-code/bin/claude.exe /usr/local/bin/claude && claude --version
COPY --from=build /src/target/release/githostd /usr/local/bin/githostd
COPY plugins/githost /opt/githost/plugin
COPY --chmod=0755 crates/githostd/trust-intercept.sh /usr/local/bin/githost-trust-intercept
# githostd's glibc is the base's: a symbol it lacks fails the build here, not the codespace's start.
RUN ! ldd /usr/local/bin/githostd 2>&1 | grep 'not found'
USER vscode
ENV HOME=/home/vscode USER=vscode LOGNAME=vscode SHELL=/bin/bash LANG=C.UTF-8 GITHOSTD_PLUGIN_DIR=/opt/githost/plugin
WORKDIR /home/vscode
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/githost-trust-intercept", "/usr/local/bin/githostd", "container"]
CMD []

# What's built without a target is everyone's.
FROM agent

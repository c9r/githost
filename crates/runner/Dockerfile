# The image a job runs in: one Container each, its own, started by the engine's JobDomain
# (apps/engine/src/job-domain.ts). Built from the repository root.
# crates/runner/tests/image.sh builds it and runs real workflows in it.
FROM rust:1.98-slim-bookworm AS build
# How many compilers at once (all the machine's, unless told).
ARG CARGO_BUILD_JOBS
WORKDIR /src
# Only what the binary is built from, so its image's tag (scripts/selfhost/images.ts hashes what's
# copied here) moves when, and only when, one of those changes: its crate and the workspace crates it
# depends on, whole. The workspace's other members are their manifests alone, each given an empty
# lib.rs and main.rs, so cargo loads the workspace and the lockfile is unchanged (--locked); nothing
# builds them. vendor/russh, which the workspace patches in, is its manifest alone too. A member added
# to the workspace, or a patch, fails this build until it is named here.
COPY Cargo.toml Cargo.lock ./
COPY crates/engine/Cargo.toml crates/engine/Cargo.toml
COPY crates/commit/Cargo.toml crates/commit/Cargo.toml
COPY crates/githostd/Cargo.toml crates/githostd/Cargo.toml
COPY crates/runner crates/runner
COPY crates/wire crates/wire
COPY crates/workflow crates/workflow
COPY crates/source-hash.rs crates/source-hash.rs
COPY vendor/russh/Cargo.toml vendor/russh/Cargo.toml
RUN for c in crates/*/ vendor/*/; do [ -d "$c/src" ] || { mkdir "$c/src" && : > "$c/src/lib.rs" && echo 'fn main() {}' > "$c/src/main.rs"; }; done
RUN cargo build --release --locked -p githost-job-runner

FROM node:24-bookworm-slim AS node

# Node for a job's container that is Alpine, with the libraries Alpine doesn't come with.
FROM node:24-alpine AS node-musl
RUN apk add --no-cache patchelf && mkdir /node \
 && cp /usr/local/bin/node /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /node/ \
 && patchelf --set-rpath '$ORIGIN' /node/node

# The Ubuntu that GitHub's ubuntu-latest is: setup actions pick what they download by the system's
# name and version, so an image of another system runs fewer of them.
FROM ubuntu:24.04
# What jobs commonly expect on a runner: git (the checkout builtin leaves a .git jobs can use),
# curl, jq, Python, a compiler toolchain's basics, the archivers setup actions unpack with, Node and
# gh (both below). No sandbox: the Container is the job's alone (docs/using/ci.md, Isolation).
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash git git-lfs openssh-client ca-certificates curl wget gnupg jq \
      build-essential pkg-config libssl-dev python3 python3-dev python3-pip python3-venv \
      zip unzip xz-utils zstd bzip2 file rsync procps lsb-release tzdata sudo tini \
      docker.io docker-buildx docker-compose-v2 \
 && mkdir -p /data && chmod 0711 /data
# Node runs JavaScript actions, and is the job's own until a setup action installs another. 24 is
# what GitHub's runners run them with.
COPY --from=node /usr/local/bin/ /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules/ /usr/local/lib/node_modules/
# Docker, above, is for services, container: and Docker actions, and for steps that use it themselves
# (dockerd.rs starts it when it's first used).
COPY --from=node-musl /node/ /opt/githost/node-musl/
# Rust's own installer, under each name it answers to. Jobs bring their toolchain, as their project
# asks for it: `rustup toolchain install`, or a rust-toolchain.toml the first cargo reads.
COPY --from=build /usr/local/cargo/bin/rustup /usr/local/bin/rustup
RUN for p in cargo cargo-clippy cargo-fmt clippy-driver rustc rustdoc rustfmt; do ln -s rustup "/usr/local/bin/$p"; done
# What a browser needs of the system, and fonts for most of the world's writing: installing these takes
# root, and a browser itself doesn't. The list is Playwright's for Chromium on Ubuntu 24.04.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
      libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 \
      libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 xvfb \
      fonts-liberation fonts-noto-color-emoji fonts-wqy-zenhei
# Who a job is: GitHub's `runner`, with its id, who may sudo without a password, and where setup
# actions put tools. The package lists stay, because workflows install packages without updating them
# first. /home/runner is the runner's to make (exec.rs, RUNNER_HOME).
RUN useradd --uid 1001 --user-group --no-create-home --home-dir /home/runner --shell /bin/bash runner \
 && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner && chmod 0440 /etc/sudoers.d/runner \
 && install -d -o runner -g runner /opt/hostedtoolcache
# GitHub's CLI, as on GitHub's runners: the version and checksums tests/gh/fetch-gh.ts pins, which is
# the one the host is tested against. Move both together.
RUN set -eu; v=2.107.0; arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) sum=3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270 ;; \
      arm64) sum=2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f ;; \
      *) echo "no pinned gh for $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 2 -o /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v$v/gh_${v}_linux_$arch.tar.gz"; \
    echo "$sum  /tmp/gh.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gh.tar.gz -C /usr/local --strip-components=1 "gh_${v}_linux_$arch/bin/gh"; \
    rm /tmp/gh.tar.gz; gh --version
COPY --from=build /src/target/release/githost-job-runner /usr/local/bin/githost-job-runner
# Trusts the certificate of githost's key door when a job uses a saved key (crates/githostd/trust-intercept.sh).
COPY --chmod=0755 crates/githostd/trust-intercept.sh /usr/local/bin/githost-trust-intercept
EXPOSE 8080
ENV GITHOST_RUNNER_ISOLATION=job
# GITHOST_RUNNER_SECRET, which the runner's own door takes, comes with the start (runner-start.ts),
# made for this one job. The credential its reports need is added on their way out, so it's never in here.
ENV GITHOST_GATEWAY=http://gateway.internal
# Which of GitHub's images this stands for; some setup actions pick their downloads by it.
ENV ImageOS=ubuntu24
# tini is process 1, as on a machine with an init: it reaps every orphan a job leaves, which the runner
# doesn't, so a process a job kills is gone, not a zombie that `kill -0` still finds.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/githost-trust-intercept", "/usr/local/bin/githost-job-runner", "--listen", "0.0.0.0:8080", "--data", "/data", "--gateway", "http://gateway.internal"]

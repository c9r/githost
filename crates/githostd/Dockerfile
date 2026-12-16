# An agent's container: githostd, Claude Code as Anthropic publishes it, githost's plugin, and what
# people expect on a machine they develop on. githost starts one per agent (apps/engine). Built
# from the repository root.
#
# The container is the agent's and nobody else's, so it's the boundary: inside, the agent may do as it
# likes, `sudo apt-get install` included. Nothing of lasting value is in here. The runner's
# credential and the person's Claude key are added outside, by whatever answers GITHOST_GATEWAY.
# What's under the agent's home is kept when the container sleeps; the rest is this image again.
FROM rust:1.98-slim-trixie AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p githostd

FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash build-essential ca-certificates curl git jq less openssh-client pkg-config procps \
      python3 python3-pip python3-venv ripgrep sudo tini unzip xz-utils \
 && rm -rf /var/lib/apt/lists/*
# Pinned, so an image is one version of Claude Code; it never updates itself in here.
RUN npm install -g @anthropic-ai/claude-code@2.1.348 && npm cache clean --force && claude --version
# The agent is an ordinary user, as on a person's machine, who may become root.
RUN userdel -r node && useradd -m -u 1000 -s /bin/bash agent \
 && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent && chmod 0440 /etc/sudoers.d/agent
COPY --from=build /src/target/release/githostd /usr/local/bin/githostd
COPY plugins/githost /opt/githost/plugin
# Trusts the certificate of githost's key door when the container has one (trust-intercept.sh).
COPY --chmod=0755 crates/githostd/trust-intercept.sh /usr/local/bin/githost-trust-intercept
USER agent
ENV HOME=/home/agent USER=agent LOGNAME=agent SHELL=/bin/bash LANG=C.UTF-8 GITHOSTD_PLUGIN_DIR=/opt/githost/plugin
WORKDIR /home/agent
# tini: githostd isn't written to be process 1, which must reap every orphan the agent leaves.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/githost-trust-intercept", "/usr/local/bin/githostd", "container"]

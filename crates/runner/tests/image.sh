#!/bin/sh
# Build the runner's image and run its own tests in it: workflows as people bring them from GitHub,
# and jobs that try the runner's files. Needs Docker and the internet. From the repository root:
#   sh crates/runner/tests/image.sh
set -eu
jobs="${CARGO_BUILD_JOBS:-2}"
docker build -q -t githost-runner-tools --build-arg "CARGO_BUILD_JOBS=$jobs" -f crates/runner/Dockerfile .
docker build -t githost-runner-test --build-arg "CARGO_BUILD_JOBS=$jobs" -f crates/runner/tests/Dockerfile .
# bubblewrap makes namespaces, which Docker's own profile refuses and Cloudflare's Containers allow.
docker run --rm --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined \
  githost-runner-test --ignored --nocapture --test-threads=1 "$@"

#!/bin/sh
# Build the runner's image and run its own tests in it: workflows as people bring them from GitHub.
# Needs Docker and the internet. From the repository root:
#   sh crates/runner/tests/image.sh
set -eu
jobs="${CARGO_BUILD_JOBS:-2}"
docker build -q -t githost-job-runner-tools --build-arg "CARGO_BUILD_JOBS=$jobs" -f crates/runner/Dockerfile .
docker build -t githost-job-runner-test --build-arg "CARGO_BUILD_JOBS=$jobs" -f crates/runner/tests/Dockerfile .
# Jobs run Docker in it, which Docker's own profile refuses and Cloudflare's Containers allow.
# Docker keeps its images on a disk of their own, since it can't stack its layers on another Docker's.
docker run --rm --privileged -v /var/lib/docker \
  githost-job-runner-test --ignored --nocapture --test-threads=1 "$@"

#!/bin/sh
# gh, signed in to githost as the session's agent, the way git already is. The image puts this ahead of
# GitHub's own gh on PATH.
#
# gh takes a host other than github.com as GitHub Enterprise: its token from GH_ENTERPRISE_TOKEN, its
# API at <host>/api/v3 and <host>/api/graphql, which githost serves. The token is the one git's
# credential helper hands out for githost (githostd's, per session), asked again at every call, so a
# renewed credential is never stale here and nothing is written to disk. GH_HOST makes githost the
# host gh means outside a clone that names another, unless a GitHub token is saved as a key; a clone of
# github.com still goes to GitHub. Whatever the session set itself is left as it is. The token is in
# gh's own environment only: this script's shell is replaced by gh, and the session's is untouched.
if [ -n "${GITHOST_URL:-}" ] && [ -z "${GH_ENTERPRISE_TOKEN:-}" ]; then
  scheme=${GITHOST_URL%%://*}
  host=${GITHOST_URL#*://}
  host=${host%%/*}
  token=$(printf 'protocol=%s\nhost=%s\n\n' "$scheme" "$host" |
    GIT_TERMINAL_PROMPT=0 git credential fill 2>/dev/null | sed -n 's/^password=//p')
  if [ -n "$token" ]; then
    GH_ENTERPRISE_TOKEN=$token
    export GH_ENTERPRISE_TOKEN
    # A GitHub token saved as a key (GH_TOKEN) says the session means GitHub: its default stays.
    if [ -z "${GH_HOST:-}" ] && [ -z "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ]; then
      GH_HOST=$host
      export GH_HOST
    fi
  fi
fi
exec /usr/bin/gh "$@"

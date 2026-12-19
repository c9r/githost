# githost: the environment of a `gh codespace ssh` session (githostd's tunnel_sshd.rs).
[ -n "${GITHOST_SSH_ENV-}" ] && [ -r "$GITHOST_SSH_ENV" ] && . "$GITHOST_SSH_ENV"

# The backup Container: one scheduled backup of the instance, then it exits (scripts/backup-scheduled.ts;
# the engine's BackupDomain starts it, every 6 hours and on an administrator's start). The same image
# restores one (scripts/restore-run.ts, which the engine's RestoreDomain starts in its place). Node runs
# backup.ts as it is, with no build step and no dependencies beyond Node itself. Built from the
# repository root.
#
# It holds no credential at all: its requests to the instance and to the backup bucket leave through
# its Durable Object's egress (the engine's BackupEgress), which signs the one and holds the binding to
# the other. Its environment carries only where to send them.
FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/githost
COPY scripts/backup.ts scripts/backup-projects.ts scripts/backup-upload.ts scripts/backup-scheduled.ts scripts/restore-run.ts scripts/env.ts ./scripts/
# Shared with the engine: the report's shape, imported for its types only, so Node strips it, but
# copied all the same so the image's tag changes with it (scripts/selfhost/images.ts hashes what's
# copied); and RFC 9530's Content-Digest, which the uploads state and read.
COPY packages/lib/src/backup-run.ts packages/lib/src/restore-run.ts packages/lib/src/content-digest.ts ./packages/lib/src/
# The scratch folder: a whole copy of the instance while a run lasts, removed at its end.
RUN mkdir -p /backup && chown node:node /backup
USER node
ENV BACKUP_DIR=/backup NODE_ENV=production
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "scripts/backup-scheduled.ts"]

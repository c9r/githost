# The backup Container: one scheduled backup of the instance, then it exits (scripts/backup-scheduled.ts;
# the engine's BackupDomain starts it, daily and on an administrator's POST /now). Node runs
# backup.ts as it is, with no build step and no dependencies beyond Node itself. Built from the
# repository root.
#
# It holds no githost credential: its requests to the instance leave through its Durable Object's
# egress, which signs them. Its environment carries only where to send them and the backup bucket's
# own token, which can write backups and nothing else.
FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/githost
COPY scripts/backup.ts scripts/backup-upload.ts scripts/backup-scheduled.ts scripts/env.ts ./scripts/
# The scratch folder: a whole copy of the instance while a run lasts, removed at its end.
RUN mkdir -p /backup && chown node:node /backup
USER node
ENV BACKUP_DIR=/backup NODE_ENV=production
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "scripts/backup-scheduled.ts"]

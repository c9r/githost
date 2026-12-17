-- RunnerQueue aspect "runner-queue" v8: the lowest mark its container's free disk has been told past
-- (disk-ops.ts): 0 none, 1 under 15%, 2 under 5%. Each is told once on the way down, and forgotten only
-- once there's clearly room again, so a disk hovering at a mark isn't told every minute.
ALTER TABLE runner ADD COLUMN disk_told INTEGER NOT NULL DEFAULT 0;

-- Account aspect "session" v10 (src/session/session-ops.ts sessionMoved): the session's Remote Control
-- link (https://claude.ai/code/…) as its runner last said it; null while it has none. Shown only to
-- the person whose Claude login it runs on (session-ops.ts withLink).
ALTER TABLE Session ADD COLUMN remoteControlUrl TEXT;

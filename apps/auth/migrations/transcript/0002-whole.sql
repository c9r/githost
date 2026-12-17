-- A session's transcript whole, as one R2 object (program#390): assembled from its parts on the
-- Account's queue a fixed window at a time (src/transcript/transcript-ops.ts stepWhole), an R2
-- multipart upload when it's longer than one window, so a download is one R2 get however long the
-- transcript is.
CREATE TABLE TranscriptWhole (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  -- The bytes it holds: the transcript's from keptFrom to upTo, as they were when it was asked for.
  keptFrom INTEGER NOT NULL,
  upTo INTEGER NOT NULL,
  objectKey TEXT NOT NULL,
  -- The multipart upload, once its first part is put; null for one put.
  uploadId TEXT,
  -- Bytes put so far, from keptFrom, and each part's etag in order (JSON).
  done INTEGER NOT NULL DEFAULT 0,
  etags TEXT NOT NULL DEFAULT '[]',
  askedAt INTEGER NOT NULL,
  -- When it was complete; null while it's assembled.
  readyAt INTEGER,
  -- Why it couldn't be: a part gone from R2 under it. Asking again starts over.
  failed TEXT,
  -- A download link's key, as its SHA-256 (hex), and until when it opens it: what MCP hands an
  -- agent to save the transcript to a file without its token (transcript-ops.ts linkWhole).
  linkHash TEXT,
  linkUntil INTEGER,
  PRIMARY KEY (accountId, session)
) WITHOUT ROWID;

-- The assembly's wake mark: a row while the one transcript/whole message is queued.
CREATE TABLE TranscriptWholeMark (
  accountId INTEGER PRIMARY KEY,
  markedAt INTEGER NOT NULL
);

---
title: "The CI runner's endpoints"
description: "For contributors: the internal endpoints githost's own CI runner calls, for checkout, runs, logs, artifacts and summaries."
order: 3
---

# The CI runner's endpoints

This page is for whoever works on githost's CI. Callers use the GitHub-shaped endpoints in
[Actions, checks and statuses](../api/ci.md); what follows is the other side, which only githost's
own runner can reach.

`/internal/ci/*`, behind `x-githost-secret`, is the side of the contract that githost's own runner calls; nothing else can call it. It covers read-only upload-pack for checkout (`/internal/ci/git/:owner/:repo`), run registration, job updates and log parts (each answered `{"cancel"}`), and whole logs. Live parts are stored at `ci/live/<key>/<job>/<n>` in R2 (expired after 7 days by a lifecycle rule), whole logs at `ci/<key>/logs/<job>` (`<key>` is the repository's storage key, `r<id>`). A run whose runner reports nothing for 10 minutes is ended by the repository's alarm: its unfinished jobs fail (or end `cancelled` if a cancel was asked for).

Artifacts and summaries, each call at most 3 subrequests whatever the size:
- `POST /internal/ci/artifacts/:owner/:repo/:job_id` `{"name", "size", "digest", "retentionDays", "overwrite"}` → 201 `{"artifactId", "uploadId", "partSize", "url", "expiresAt"}`, starting an R2 multipart upload at `ci/r<id>/artifacts/<id>.zip` (the repository's storage key). `uploadId` is opaque: it carries the R2 key and upload id with a MAC binding them to this repository, artifact and job, so parts, complete and abort make no Repo DO call; echo it unchanged. 409 `{"error"}` if the name is taken in this attempt (without `overwrite`), the run holds 500 artifacts, or the job isn't in the run's current attempt; 400 for a bad name or size.
- `PUT …/:job_id/:artifact_id/parts/:n` with `x-githost-upload-id` and a body of at most `partSize` (64 MiB) bytes → `{"partNumber", "etag"}`. All parts but the last are `partSize` long; the runner sends them one request at a time.
- `POST …/:job_id/:artifact_id/complete` `{"uploadId", "parts": [{"partNumber", "etag"}]}` → `{"id", "size"}`. The stored size must equal the declared one (else 400, and nothing is kept). With `overwrite`, older artifacts of that name in the run are deleted now.
- `POST …/:job_id/:artifact_id/abort` `{"uploadId"}` → `{"ok": true}`.
- `GET /internal/ci/artifacts/:owner/:repo/runs/:run_id` → `{"artifacts": [{"id", "name", "size", "digest"}]}`: per name, the newest of any attempt, for download-artifact.
- `GET /internal/ci/artifacts/:owner/:repo/zip/:id` → the zip, streamed.
- `PUT /internal/ci/summaries/:owner/:repo/:job_id` (markdown, at most 1 MiB, content-length required) → 201; stored at `ci/r<id>/summaries/<job>`.

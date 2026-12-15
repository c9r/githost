# The engine's contract fixtures

One file per route (src/engine.ts): `{ route, request, response }`, where `request.head` is a framed
body's JSON head and `request.body` names the bytes after it. Callers' tests (repo) replay the
requests against their fakes and check they send these shapes; the engine's own tests answer them.

The grants are placeholders (`v2.fixture.<purpose>`) until @githost/lib's claims land
(plat-record, proposal/plat-record/lib); then they're re-sealed with lib's test key, with real digests.

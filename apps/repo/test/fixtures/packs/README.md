# The pack aspect's git fixtures

One file per call git makes on repo (src/packs/packs.ts): `{ call, request, response }`. A framed
request is `{head, body}`; an NDJSON answer is its lines in order, with the raw bytes that follow
named in a string. git's tests replay them against a fake RepoService (plat-d1); repo's own tests
answer them.

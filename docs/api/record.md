# The Record API has moved

This page was one reference for everything githost keeps beside the code. It's now one page per
subject, and each section moved with it (code comments that cite
`docs/api/record.md "<section>"` find it here):

- Provenance: [api/provenance.md](provenance.md#provenance)
- Attaching a session: [api/provenance.md](provenance.md#attaching-a-session)
- Merges carry sessions: [api/provenance.md](provenance.md#merges-carry-sessions)
- Valid session URLs: [api/provenance.md](provenance.md#valid-session-urls)
- Where it shows: [api/provenance.md](provenance.md#where-it-shows)
- Projects, statuses and plans (ours; GitHub has none): [api/projects.md](projects.md)
- GET /api/repos/:owner/:repo/projects[?under=<path>][&after=<path>]: [api/projects.md](projects.md#get-apireposownerrepoprojectsunderpathafterpath)
- GET /api/repos/:owner/:repo/projects?path=<path>: [api/projects.md](projects.md#get-apireposownerrepoprojectspathpath)
- POST /api/repos/:owner/:repo/projects: [api/projects.md](projects.md#post-apireposownerrepoprojects)
- GET /api/repos/:owner/:repo/record: [api/projects.md](projects.md#get-apireposownerreporecordprojectpathbrieftrue)
- Issue schemas: GET /api/repos/:owner/:repo/issues/schema[?project=<path>]: [api/issues.md](issues.md#issue-schemas-get-apireposownerrepoissuesschemaprojectpath)
- The board: [api/issues.md](issues.md#the-board)
- Value counts: GET /api/repos/:owner/:repo/issues/counts[?project=<path>]: [api/issues.md](issues.md#value-counts-get-apireposownerrepoissuescountsprojectpath)
- Comments on an issue file: [api/issues.md](issues.md#comments-on-an-issue-file)
- Reading and writing issues: [api/issues.md](issues.md#reading-and-writing-issues)
- Numbers for issue files: [api/issues.md](issues.md#numbers-for-issue-files)
- Decisions in files: [api/decisions.md](decisions.md#decisions-in-files)
- Decisions asked of you: GET /api/user/decisions?state=open&per_page=30&page=1: [api/decisions.md](decisions.md#decisions-asked-of-you-get-apiuserdecisionsstateopenper_page30page1)
- Overlaps: who else is changing these files (ours; GitHub has none): [api/overlaps.md](overlaps.md#overlaps-who-else-is-changing-these-files-ours-github-has-none)
- GET /api/v3/repos/{owner}/{repo}/overlaps?ref=<branch|ref>&path=<path>&per_page=50: [api/overlaps.md](overlaps.md#get-apiv3reposownerrepooverlapsrefbranchrefpathpathper_page50)
- Watches: hear when someone else changes a path (ours; GitHub has none): [api/overlaps.md](overlaps.md#watches-hear-when-someone-else-changes-a-path-ours-github-has-none)
- PUT /api/v3/repos/{owner}/{repo}/watches/{id}: [api/overlaps.md](overlaps.md#put-apiv3reposownerrepowatchesid)
- DELETE /api/v3/repos/{owner}/{repo}/watches/{id}: [api/overlaps.md](overlaps.md#delete-apiv3reposownerrepowatchesid)
- GET /api/v3/repos/{owner}/{repo}/watches[/{id}]: [api/overlaps.md](overlaps.md#get-apiv3reposownerrepowatchesid)
- GET /api/v3/user/watches?per_page=&page=: [api/overlaps.md](overlaps.md#get-apiv3userwatchesper_pagepage)
- Read markers: what you last saw (ours): [api/overlaps.md](overlaps.md#read-markers-what-you-last-saw-ours)
- Delegation (/api/v3/repos/{owner}/{repo}/decisions, a githost extension): [api/decisions.md](decisions.md#delegation-apiv3reposownerrepodecisions-a-githost-extension)

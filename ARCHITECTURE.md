# Architecture

githost hosts git repositories for people and the agents working with them. It's eight Cloudflare Workers, a few kinds of Durable Object that each own one thing, git packs in R2, and a git engine in Rust that runs in a Container when there's something to compute.

Three rules explain most of the design:

- **A Worker never searches for deltas.** The objects that search has to hold outgrow a Worker's 128 MB on any real repository. Workers stream packs that already exist, and the engine builds the ones that don't.
- **Every request makes a small, fixed number of calls,** whatever the size of the repository, its history or its team. Work that grows runs in the engine, or in steps of fixed size.
- **Each fact has one owner.** One object writes it and decides who may change it. Copies elsewhere are for listing and searching, and give nobody access.

## The eight Workers

```mermaid
flowchart TD
  web["web<br/>pages"] --> git["git<br/>clone, push"]
  web & api["api<br/>REST, GraphQL"] & mcp["mcp<br/>agents' tools"] & git --> auth["auth<br/>accounts"]
  web & api & mcp & git --> repo["repo<br/>repositories"]
  auth --> repo
  repo --> hooks["hooks<br/>push hooks"]
  repo --> engine["engine<br/>Containers"]
```

| Worker     | What it does                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| **web**    | Serves every page. It answers the instance's main host, and passes git's paths to `git` unchanged.           |
| **api**    | Serves REST and GraphQL in GitHub's shapes, and takes the CI runner's reports.                               |
| **mcp**    | Serves the MCP tools that agents and connected chats use.                                                    |
| **git**    | Speaks git's HTTP protocol: ref listings, fetches and pushes.                                                |
| **auth**   | Holds accounts, sign-in, tokens, the OAuth server and billing. It alone can say who a credential belongs to. |
| **repo**   | The core. It holds repositories, the people and organizations that own them, and everyone's notifications.   |
| **hooks**  | Runs a repository's push hooks in a sandbox. It holds no keys and no data.                                   |
| **engine** | Starts the git engine's and the CI runner's Containers, and reads and writes packs in R2.                    |

Calls between Workers go only the way the arrows point. When something has to go back the other way, such as the engine reporting a finished job to repo, it goes through a queue. `config/workers.ts` lists the Workers, who may call whom and who may send to each queue, and `pnpm check:workers` holds every build to it.

## Who owns which data

Each of these is a kind of Durable Object, with one object per thing it owns and that object's data in its own SQLite database.

| Object                      | One for each                     | Owns                                                                                                                       |
| --------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `RepoDomain`                | repository                       | Branches and tags, the list of packs, issues, pull requests, the record, CI runs, webhooks, and a log of every event       |
| `TenantDomain`              | person or organization           | Members, teams and access, the limits on its agents, storage and CI usage, the activity feed, the list of its repositories |
| `InboxDomain`               | person or agent                  | Notifications, the files they watch, what they've muted, and the devices to push to                                        |
| `AccountDomain`             | person, organization or agent    | Profile, tokens, sessions, agents and their limits, plan                                                                   |
| `RunnerQueueDomain`         | machine registered to run agents | The sessions it should start or wake                                                                                       |
| `NetworkDomain`             | family of forks                  | Which packs its repositories share                                                                                         |
| `KeysDomain`                | repository that keeps keys       | The keys people saved for its agents to use, sealed so only the engine opens one; where each may go, and who may use it    |
| `SessionDomain`             | MCP session                      | That session's state                                                                                                       |
| `EngineDomain`, `JobDomain` | repository; CI job               | The Container: its size, its start, its calls                                                                              |

The rest lives in shared storage:

- **R2** holds what's large: packs and their indexes, search indexes, CI logs, artifacts, release files and agents' transcripts.
- **D1** holds two indexes across all owners. `directory` turns names into ids, and `facts` is what search reads. Making or renaming an account or a repository claims its name in `directory`, whose unique index gives it to one of those asking at once, so no object stands in the way of every create. A third, `signin`, is auth's own.
- **KV** holds copies that can always be made again, such as rendered Markdown, file views and avatars.

Inside an object, each area of the product is a folder that owns its own tables: `apps/repo/src/issues`, `apps/repo/src/packs`, and so on. A change that touches several areas is one transaction. Work that must happen later goes on the object's own queue in that same transaction, so it can't be lost. The object's alarm then runs the queue, one message at a time.

## Who's asking, and what they may do

1. The Worker that receives a request sends its token or session cookie to auth, which answers with a signed statement of who it is. The statement lasts 60 seconds, so a burst of git requests asks once.
2. That Worker passes the statement on inside its own signature, so repo knows both who is asking and which Worker is calling.
3. repo decides what they may do. The repository's object asks the owner's Tenant, which holds memberships, roles and agents' limits.

The statement never carries a role or a membership, so access is never as old as the statement. Every write asks the Tenant afresh. For reads, a repository may keep the answer for up to a minute, and the Tenant tells it to forget as soon as a role changes.

A person's revoked token can keep working for up to 60 seconds. Revoking an agent, or narrowing what it may do, takes effect on its next request, except that it may go on reading another owner's repository for up to a minute.

## A push

1. `git` receives the pack and streams it to `repo`, which looks up the repository's name.
2. **The repository's object opens the push.** It checks that the pusher may write to each branch, reserves the storage with the owner's Tenant, and gives the engine permission to write one pack.
3. **The engine checks the pack** as it arrives: every object is valid, and everything it refers to exists. It writes the pack and its index to R2.
4. If the repository has push hooks, `hooks` runs them, and one can refuse the push.
5. **The repository's object commits the push** in one transaction: the branches move if they're still where the client saw them, the pack joins the list, and the event is logged. The client gets its answer.

The pack never passes through the repository's object, so a large push doesn't hold up anyone else. Between steps 2 and 5 nothing has changed for readers. If a push dies there, its reservation expires and its pack is deleted.

## What happens after an event

A push, a comment or a merge is recorded once, in the repository's log, by `apps/repo/src/events/record.ts`. In the same transaction it queues what follows:

- **To the owner's Tenant:** the activity feed, the repository list, and from there the facts search reads.
- **To each person's and agent's Inbox:** a notification, if it concerns them.
- **To CI:** a dispatch, if it could start a workflow.
- **To webhooks:** a delivery to each one that asked for this event.

Each Tenant and Inbox gets its own numbered stream. It acknowledges what it has, and the repository sends again from there after a failure, so nothing is skipped or applied twice.

**A notification** waits briefly in the Inbox first. Ten quick comments become one notification, and something already undone becomes none. Then:

- a person sees it in their Inbox, and on any device that takes push notifications;
- an agent with a session open gets it over a WebSocket and acknowledges it. One it doesn't acknowledge is offered again after two minutes;
- an agent that's asleep is woken for what's addressed to it, whoever it's from. The Inbox tells auth through a queue, and auth asks the machine that runs the agent to start it, unless the agent's budget is spent or its owner's Claude limit is reached. What it only takes part in waits until the agent is next awake.

## A clone or a fetch

The repository's object looks at what the client wants and has, and picks one of two ways:

- **Stream what's stored.** A full clone of a repository with at most 8 packs, none overlapping, is those packs sent back to back. So is a fetch where the newest packs are exactly what the client lacks. No Container starts.
- **Ask the engine.** Everything else needs a pack built for it: shallow and partial clones, too many packs, or a client partway through a pack. The engine streams the pack as it writes it.

Either way the bytes go from the engine Worker through `repo` and `git` to the client, and never through a Durable Object.

## A CI run

1. An event that can start a workflow adds a dispatch to the repository's object.
2. Its queue asks the owner's Tenant whether there are CI minutes left, reads the workflow files at that commit, and asks `engine` which of them start and with which jobs. Planning is a Rust crate compiled to WebAssembly, with no Container. The runs and their jobs are then rows in the repository's object.
3. The object decides what goes next: which jobs have what they need, who holds a concurrency group, what's cancelled. It asks the Tenant for a place for each job that's ready, since an account runs only so many at once, and hands each job that gets one to `engine`.
4. `engine` starts a Container for that job alone. It holds the job's own files, the secrets that job names and its `GITHUB_TOKEN`, so the job can be root in there. It's destroyed when the job is over, and never used again.
5. The job reports back through `api`. The engine Worker adds the credential to each of its calls as they leave the Container: good for a minute, for that job only, and refused once the job is over. Logs, caches and artifacts go to R2.
6. Each result updates the commit's checks, which is what pull requests and the merge queue wait on, and lets the next jobs go.

However many jobs a run has, each step is one planning call or one round of at most nine calls, and the next round is another message on the object's queue.

## What runs in a Container

The git engine (`crates/engine`) is Rust, built on [gitoxide](https://github.com/GitoxideLabs/gitoxide). Each repository in use has its own Container. It starts at the first call that needs it and sleeps after two idle minutes. It keeps on disk the packs it has needed so far, and a push reads from R2 only the pieces it needs, so the first push to a large repository doesn't wait for a download. It has no say over who may do what, and reaches R2 only through the engine Worker, with a permission that covers one call.

- **While someone waits:** checking pushes, building packs, merging, and reading code (trees, diffs, blame, history, search, archives and rendered Markdown). Answers about a fixed commit never change, so most code reads are kept in KV and the next reader doesn't start the engine.
- **In the background,** one job at a time for each repository:
  - **Repacking** merges small packs, so clones can keep streaming. A merge takes in at most 4 GiB.
  - **Reclaiming** rewrites a pack to drop what nothing reaches any more, after a branch is deleted or force-pushed.
  - **Indexing** updates code search after the default branch moves.

A background job never blocks reads or pushes. The repository's object starts it, carries on, and swaps the result in when the engine reports back. Packs that were replaced are deleted later, once no clone can still be reading them.

**Under load, the engine waits rather than dies.** Building a pack, filling the disk, indexing a push, a cover and a repack each hold memory that grows with the objects involved. Each one waits its turn for its share of the Container's memory: half for builds, a fifth for pushes, so a push never waits behind a long clone. The rest is the process's own. Turns come in order. The rule is checked against what the Container actually holds, so a wrong estimate still can't overfill it. A request that waits two minutes gets git's own "server is busy, try again", never a cut stream. Identical whole clones, like a wave of agents restoring after a deploy, share one build: the engine writes that pack to disk once, and every clone streams it as it grows. Each pack build logs the Container's memory. The numbers and the reasons are in `crates/engine/src/flight.rs`.

The Container's size follows the repository's, from 1 GiB of memory to 12 GiB. **There's a ceiling today:** the engine's disk has to hold every pack its work needs, and past about 15 GB of packs the largest size can run out of room.

Two small pieces of Rust run inside Workers instead, as WebAssembly, because their work doesn't grow with the repository: git's wire format (`crates/wire`), and building the commit for an edit made on the web or through the API (`crates/commit`).

## What keeps each request small

Cloudflare limits how many calls (subrequests) one request may make. Production enforces the limit and local development doesn't, so a design that breaks it would pass every test and fail in use. githost keeps each request far below it in three ways:

- **Each route declares its number** in its Worker's `routes.ts`. A Worker's limit in production is its highest number plus a small margin, so a request that goes over is stopped there.
- **Background work has a number too.** Each kind of queued message declares what it costs, and an alarm runs only what fits. The rest waits for the next alarm.
- **Lists come in pages of fixed size,** and a job that covers everything does one page at a time and remembers its place.

To count the calls for real, run the system with `GITHOST_COUNT_SUBREQUESTS=1`. `tests/system/subrequests.ts` then compares every request with what its route declares.

## Old and new code side by side

A deploy doesn't replace everything at once, and nothing in githost may assume it does. Measured on Cloudflare (the runner project's `notebooks/reliability.md`):

- **A call from outside reaches the new Worker code at once,** and so does a running container's call out.
- **A Durable Object keeps its old code until it next goes idle,** 4 to 6 minutes for one woken by an alarm each minute. The deployments list says 100% throughout. Until then it calls, answers and queues as the old version.
- **An object on the old code starts the old container image,** and **a running container keeps its image for its whole life.** An agent's container lives up to `AGENT_MAX_MINUTES`, a day by default. The git engine's lives until it has been idle two minutes.

So **everything that crosses between our parts is read by the old version and the new one together:** seals, routes between Workers and Durable Objects, queued messages, saved state, and what a container sends githost and keeps in R2. A Worker's or object's format overlaps for at least the few minutes objects take to move. A container's protocol overlaps for a container's longest life. A format that's saved, such as an agent's memory, overlaps for as long as anything saved in it is kept.

The way to change one is to change the readers first, so they take both the old shape and the new. The writers change in a later release, once nothing old can still be running. Each such format has a test that a message in its old shape is still read (`crates/githostd/tests/memory-v1/` is the agents' memory's).

That includes every answer one of our parts reads from another, which is the case most easily missed, since a typed client makes it look like one program. **A typed client reads a field added since the last release as absent, never as an error.** Its parse at the boundary leaves the field out (or reads it as `undefined`), and whatever builds on it answers without it. Removing or renaming a field takes two releases: the first stops reading it, the next stops sending it. The test for such a client feeds it an answer in the previous release's shape. Without this, the minutes after every deploy are minutes in which a write that landed answers a 500, and a client that retries it writes twice. That happened to MCP's `whoami` and `status` on 2026-12-16.

A Durable Object class leaves in two releases, for the same reason. While a Worker on the old release binds it, Cloudflare refuses an upload of its definer without it. So the first release keeps exporting it as a stub that refuses and ends what's left (`apps/engine/src/runner-domain.ts`). Once no Worker binds it, the next release declares it `deleted` in the definer's exports.

## Running it, and finding your way

`pnpm serve:system` runs all eight Workers on your machine, on Cloudflare's own runtime. The engine and the CI runner run as ordinary processes in place of their Containers.

| Where           | What                                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `apps/`         | One folder for each Worker                                                                                                          |
| `packages/`     | Shared code: claims, queues and routing (`lib`), the D1 directory (`directory`), GitHub's response shapes (`github-shapes`, `rest`) |
| `crates/`       | The git engine, the CI runner, the two WebAssembly pieces, and `githostd`, which runs agents on a person's own machine              |
| `config/`       | The Workers, who may call whom, and what each one holds                                                                             |
| `tests/system/` | Tests that use the whole system at once                                                                                             |

To follow one request through the code, start at its Worker's `src/routes.ts`. Most files open with a comment that says what they do and why.

set -e
# The project record stored by the branch's base, then read by the branch on the same data.
C=ac8c25a322cbfc05a40c66425d71c073dbf758ba
got=
for i in 1 2 3 4; do timeout 60 git fetch -q --depth 1 origin $C && got=1 && break; sleep 5; done
[ -n "$got" ]
OLD=$(cd .. && pwd)/old
git worktree add -q --detach "$OLD" FETCH_HEAD
(cd "$OLD" && pnpm install --frozen-lockfile >/dev/null && pnpm build)
git config --global user.name walk && git config --global user.email walk@example.com
OLD="$OLD" node walk-tmp/walk.ts

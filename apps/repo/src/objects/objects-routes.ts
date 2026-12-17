// The objects aspect's routes within the repository's object `r<repoId>`: GitHub's git database
// writes (objects-ops.ts), on the caller's seal.
import {
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

const OBJECTS_ROUTES: readonly Route[] = [
  {
    aspect: "objects",
    method: "POST",
    path: "/objects",
    accepts: [principal, job, service(FRONTS, "collab")],
    subrequests: 11,
    summary:
      "One git object made from its parts, {object, api} (Objects.Ask), kept 7 days unless something comes to point at it: 201 Objects.Made. contents:write on no ref in particular. 422 what it names isn't there, or the repository holds too many unused ones; 403 the plan; 409 its storage was being rewritten. can() 1, the Tenant's reserve 1, the directory's login ≤1, the engine's make 1 per try (≤2), when the engine finds a githost token the refusal's owner login and leaked-queue send (2: repo/leaked.ts), and in a fork, when it names an object by id, each repository it borrows packs from asked whether the writer reads it (forks/lend ≤4; more is a 422 before any is asked).",
  },
  {
    aspect: "objects",
    method: "POST",
    path: "/objects/ref",
    accepts: [principal, job, service(FRONTS, "collab")],
    subrequests: 11,
    summary:
      'A ref pointed at an object stored already, {ref, oid, create, force}, judged and applied as a push of it: 200 Objects.Pointed. 422 "Reference already exists", "Reference does not exist", "Object does not exist" (also for a commit this repository has no ref to), "Update is not a fast forward", or why the push would be refused; 403 can()\'s or the plan\'s; 409 it kept moving. can() 1, then per try (≤2) the engine\'s reach 1 and receive-pack 1, the Tenant\'s reserve 1 and the hooks ≤2.',
  },
];

export { OBJECTS_ROUTES };

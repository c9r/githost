// POST /api/runner/secrets: the codespace secrets an agent's container start gets (program
// projects/keys/notebooks/codespace-secrets.md, "Which apply to an agent's start"), on the engine's claim for
// that container alone, as the engine asks it in ContainerDomain's options().
//
// The agent, the person it answers to (P), its goal's repository (R) and Remote Control come only from auth,
// at the agent's owner (POST /runner/start-secrets, which reads the agent: 1), never from the engine or the
// container. Then R from the directory (1), and R's Repo (1): R counts only if the agent may write it as it
// stands. Then the keys objects of P (user secrets), of R's owner when it's an organization, and of R (1
// each), on api's own `codespaces-start` claim for the agent. At most 6.
//
// GitHub's precedence: a repository's secret over an organization's over a user's, each name once. A secret
// with "where it may go" carries no box: its value goes only through the key door, never in the environment.
// Each box is answered with the scope it's sealed for, which the engine names when it opens it.
//
// Assumed for cs-1: whether R is private isn't read (the directory doesn't keep it), so an organization's
// "private" secrets don't apply. That fails toward fewer secrets, never more.
import * as RunnerClient from "@githost/auth/runner-client";
import type * as Runner from "@githost/auth/runner";
import { reads, repoByName } from "@githost/directory/read";
import * as Codespaces from "@githost/repo/codespaces";
import * as CodespacesClient from "@githost/repo/codespaces-client";
import * as CodespacesRepo from "@githost/repo/codespaces-repo-client";
import type * as KeyPlace from "@githost/lib/key-place";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";

type Level = "user" | "organization" | "repository";

/** One secret as a start gets it. */
interface StartSecret {
  readonly name: string;
  readonly level: Level;
  /** The keys object it's kept in, `r<id>` or `a<id>`: what its box is sealed for. */
  readonly scope: string;
  /** Sealed to the engine; null when it has a place. */
  readonly box: string | null;
  /** cs-1: named, never made; the engine leaves such a secret out. */
  readonly standIn: {
    readonly secret: string;
    readonly where: KeyPlace.Place;
  } | null;
}

interface StartSecretsAnswer {
  readonly secrets: readonly StartSecret[];
  readonly more: boolean;
  /** Its Remote Control is on, as auth read it at the agent: the engine leaves Anthropic's two names out. */
  readonly remoteControl: boolean;
}

interface SecretsCall {
  readonly env: Bindings;
  readonly access: {
    readonly AccountDomain: Bindings["AccountDomain"];
    readonly token: string;
  };
  readonly ref: { readonly accountId: number };
}

/** Each level's answer, a name once, the nearer level first. */
function merged(
  levels: readonly {
    readonly level: Level;
    readonly scope: Codespaces.Scope;
    readonly answer: Codespaces.StartAnswer;
  }[],
): StartSecret[] {
  const out = new Map<string, StartSecret>();
  for (const { level, scope, answer } of levels)
    for (const s of answer.secrets) {
      if (out.has(s.name)) continue;
      const name = Codespaces.scopeName(scope);
      out.set(s.name, {
        name: s.name,
        level,
        scope: name,
        box: s.place === null ? s.box : null,
        standIn:
          s.place === null
            ? null
            : { secret: name + ":" + s.name, where: s.place },
      });
    }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function startSecrets(call: SecretsCall): Promise<StartSecretsAnswer> {
  const { env } = call;
  const start: Runner.StartSecrets = await RunnerClient.startSecrets(
    call.access,
    call.ref,
  );
  const [owner, name, ...rest] = (start.repo ?? "").split("/");
  const named =
    owner !== undefined && name !== undefined && rest.length === 0
      ? await repoByName(reads(env.directory), owner, name)
      : undefined;
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "codespaces-start",
      acting: { kind: "for", id: start.agentId },
      rid: crypto.randomUUID(),
    },
    Date.now(),
  );
  const keys: CodespacesClient.Access = { KeysDomain: env.KeysDomain, token };
  // A goal can name any repository. Its secrets, and its organization's, go only to an agent that may write
  // it as it stands, as GitHub gives them only to codespaces of those with write access (rev-auth).
  const repo =
    named !== undefined &&
    (
      await CodespacesRepo.mayWrite(
        { RepoDomain: env.RepoDomain, token },
        named.id,
        { ownerId: start.ownerId, chain: start.chain },
      )
    ).may
      ? named
      : undefined;
  const query: Codespaces.StartQuery = {
    repoId: repo?.id ?? null,
    private: false,
    // A person's own secrets say which of their agents use them (access.md §5); the agent is auth's word.
    agentId: start.agentId,
  };
  const scopes: { level: Level; scope: Codespaces.Scope }[] = [];
  if (repo !== undefined) {
    scopes.push({
      level: "repository",
      scope: { kind: "repository", repoId: repo.id },
    });
    if (repo.ownerType === "Organization")
      scopes.push({
        level: "organization",
        scope: { kind: "account", accountId: repo.ownerId },
      });
  }
  // The person's own: with no repository, only those set for every repository ("all").
  scopes.push({
    level: "user",
    scope: { kind: "account", accountId: start.personId },
  });
  const answers = await Promise.all(
    scopes.map(async ({ level, scope }) => ({
      level,
      scope,
      answer: await CodespacesClient.forStart(keys, scope, query),
    })),
  );
  return {
    secrets: merged(answers),
    more: false,
    remoteControl: start.remoteControl,
  };
}

export type { StartSecret, StartSecretsAnswer };
export { startSecrets };

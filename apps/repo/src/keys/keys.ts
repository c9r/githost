// The keys Domain's types: the keys people save for a repository (later, for an account), where each may
// go, and which agents may use it (program projects/keys/notebooks/where-a-key-lives.md). An agent gets
// the use of a key and never the key. One object for each repository that has keys, `r<repoId>`, apart
// from the repository's own, so a program's requests never wait behind a push.
import type {
  SqlStorage,
  DurableObjectStorage,
} from "@cloudflare/workers-types";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as KnownKeys from "@githost/lib/known-keys";
import type * as Audit from "@githost/lib/audit";
import type { OpenedClaims } from "@githost/lib/claims";
import type { Env } from "../cloudflare.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import type { Shared } from "./shared.ts";

/** Most keys one repository keeps, as GitHub's secrets. */
const MAX_KEYS = 100;
/** Most agents one key is given to. */
const MAX_USERS = 100;
/** Rows a page of an export's givings or record of use, and at most a restore's page. */
const EXPORT_PAGE = 500;
/** A key's value, at most, in characters: it travels in one header. */
const MAX_VALUE = 8 * 1024;
/** Most keys one agent is told of as it starts. */
const MAX_HELD = 32;
/** What a key is for, in a person's sentence: at most, in characters. */
const MAX_ABOUT = 200;
/** How many of a key's agents the list names; the key's own page has them all. */
const LISTED_USERS = 3;
/** Where requests on a person's Claude credential already go, by a way of their own: it's a Codespaces secret. */
const CLAUDE_HOST = "api.anthropic.com";

/** A key's object: the repository that has it. */
interface KeysRef {
  readonly repoId: number;
}

/** Its object's name, which is also the first part of its keys' ids (lib's key-place.ts). */
const keysName = (ref: KeysRef): string => "r" + String(ref.repoId);

interface KeyRef {
  readonly number: number;
}

interface KeyDef extends KeyRef {
  readonly name: string;
  /** What it's for, as a person wrote it; "" when nobody did. */
  readonly about: string;
  /** Sealed to the engine: nothing in this Worker opens it. */
  readonly box: string;
  readonly place: KeyPlace.Place;
  readonly shape: KnownKeys.Shape;
  /** Whose value it is: the person or agent that saved it, or last gave its value again. */
  readonly savedBy: number;
  readonly savedAt: number;
  /**
   * An agent saved it: its home, its owner's Tenant, which keeps who is above it. Such a key is given only by
   * its saver, only to agents below it, never to workflows or the mirror; each use asks again that the user is
   * still below it. Null: a person saved it, and only people give it or give its value again.
   */
  readonly saverHome: number | null;
}

interface KeyVal extends KeyDef {
  readonly version: number;
  readonly changedBy: number;
  readonly changedAt: number;
  /**
   * A key restored from a backup: the key id its box was sealed under, in the repository the backup was
   * taken of (migrations/keys/0010-sealed-as.sql). Undefined for a key saved here.
   */
  readonly sealedAs: string | undefined;
}

interface UserRef extends KeyRef {
  readonly agentId: number;
  /**
   * 0: given by whoever may give the key (a person, or for a key an agent saved, that agent; `givenBy` says
   * who). Else the agent that passed its own use on, which nothing does yet.
   */
  readonly fromId: number;
}

interface UserVal extends UserRef {
  /** The agent's owner, whose Tenant holds its grant. */
  readonly ownerId: number;
  readonly givenBy: number;
  readonly givenAt: number;
  /** When the use ends; null: when it's taken away. */
  readonly until: number | null;
  readonly mayPassOn: boolean;
}

/** An agent that may use a key, as its page shows it. */
interface UserView {
  readonly agentId: number;
  readonly ownerId: number;
  readonly fromId: number | null;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  readonly mayPassOn: boolean;
  /** When it last sent a request with the key; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

/** A key one agent was given, for a list of all it has: where it goes, and who gave it when. */
interface KeyGiven {
  /** The key's id. */
  readonly key: string;
  readonly number: number;
  readonly name: string;
  readonly hosts: readonly string[];
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  /** When the agent last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

/** A key as people see it: never the key, nor its box. */
interface KeyView {
  /** `r12.7`. */
  readonly id: string;
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly where: KeyPlace.Place;
  /** Up with every change: a change names the one it was made from. */
  readonly version: number;
  readonly savedBy: number;
  /** Whether `savedBy` is a person or an agent (Def's saverHome): an agent's key is given only below it. */
  readonly savedByKind: SaverKind;
  readonly savedAt: number;
  /** Who last changed where it may go, or the key itself, and when. */
  readonly changedBy: number;
  readonly changedAt: number;
  /** When anyone last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
  readonly users: readonly UserView[];
  /** Given to the repository's workflows; null: no CI job may use it. */
  readonly workflows: WorkflowsView | null;
  /** Given to the repository's mirror; null: the mirror may not push with it. */
  readonly mirror: MirrorView | null;
  /** The last use of it that ended, whoever has it now; null: none has. */
  readonly taken: TakenView | null;
  /**
   * Came back with the repository from a backup and not saved again since (program#364): it opens only on
   * the githost it was saved on, so a person told so can save it again if its uses are refused.
   */
  readonly restored: boolean;
}

/**
 * A use that ended: an agent's, the workflows' or the mirror's, `by` whom (null: nobody, as when the repository changed hands,
 * `why`) and `at` when. From the audit log, which keeps it.
 */
interface TakenView {
  readonly who:
    | { readonly kind: "agent"; readonly id: number }
    | { readonly kind: "workflows" }
    | { readonly kind: "mirror" };
  readonly by: number | null;
  readonly at: number;
  readonly why: "repository-transferred" | null;
}

/**
 * A key given to the repository's workflows: a trusted plan's CI job may use it, whatever branch its workflow
 * is on. A person gives it on purpose, as they give an agent its use.
 */
interface WorkflowsView {
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  /** When a job last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

/**
 * A key given to the repository's mirror: githost's own push of it to GitHub (mirror/) may use it, through the
 * engine's key door. A person gives it on purpose, as they give an agent its use; until it's taken away.
 */
interface MirrorView {
  readonly givenBy: number;
  readonly givenAt: number;
  /** When the mirror last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

/** Who saved a key, as people see it. */
type SaverKind = "person" | "agent";

/** A key in the list. */
interface KeyRow {
  readonly id: string;
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly where: KeyPlace.Place;
  readonly savedBy: number;
  readonly savedByKind: SaverKind;
  /** As a key's view has it: a change by name names it. */
  readonly version: number;
  readonly lastUsedAt: number | null;
  /** The first LISTED_USERS it was given to, and how many there are in all. */
  readonly users: readonly UserView[];
  readonly userCount: number;
  readonly workflows: WorkflowsView | null;
  readonly mirror: MirrorView | null;
}

/** GET /keys: every key here, by name. */
interface KeysAnswer {
  /** False on an instance that was given nothing to seal a key with: it can keep none. */
  readonly canSave: boolean;
  readonly keys: readonly KeyRow[];
}

/** Whose the repository is, as Repo holds it: with every write from there, and by itself at a transfer. */
interface KeysOwner {
  /** Its payer, whose Tenant says what an agent may do there. */
  readonly tenantId: number;
  /** How many times it has changed hands (Repo.Val's). */
  readonly generation: number;
}

/**
 * Every write from Repo says who makes it, as their seal had it, for the entry written with it
 * (migrations/keys/0003-audit.sql): the claim it comes on names them by id alone.
 */
/** PUT /owner, from Repo at each transfer, with the act that did it. */
interface MovedBody extends KeysOwner {
  readonly cause: Audit.Cause | null;
}

/** DELETE /, from Repo's purge, with the act that did it. */
interface PurgeBody {
  readonly cause: Audit.Cause | null;
}

interface KeysWrite extends KeysOwner {
  readonly actor: Audit.Actor;
}

/** POST /keys, from Repo. */
interface SaveBody extends KeysWrite {
  readonly name: string;
  readonly about: string;
  readonly value: string;
  readonly where: KeyPlace.Place;
  /** Given to the repository's workflows in the same write: never an agent's key. */
  readonly workflows: boolean;
  /**
   * An agent saving: it has seen that the value looks like another service's key than `where` reaches, and
   * means it (looks-elsewhere). A person's own save isn't asked.
   */
  readonly sure: boolean;
}

/** PUT /keys/:number, from Repo: what's to be different; null for what isn't. */
interface ChangeBody extends KeysWrite {
  /**
   * The key's version that whoever asks was looking at. Required: a change made from an older one could
   * put back what someone narrowed meanwhile, with neither of them knowing.
   */
  readonly version: number;
  readonly about: string | null;
  readonly value: string | null;
  readonly where: KeyPlace.Place | null;
  /** As a save's, for an agent giving the value again. */
  readonly sure: boolean;
  /**
   * The caller holds the admin role here, as Repo's can() said: a person who does may change a key an agent
   * saved, as those above the agent may. An agent never counts as one for this.
   */
  readonly admin: boolean;
}

/** PUT /keys/:number/workflows, from Repo. */
interface WorkflowsBody extends KeysWrite {
  readonly until: number | null;
}

/** PUT /keys/:number/mirror, from Repo: who gives it is the write's actor, and when is now. */
type MirrorBody = KeysWrite;

/** PUT /keys/:number/users/:agentId, from Repo. */
interface GiveBody extends KeysWrite {
  readonly ownerId: number;
  readonly until: number | null;
  /** As a change's: a person who administers the repository gives a key whose agent has retired. */
  readonly admin: boolean;
}

/** A request that would carry a key: each header it was found in. */
interface Use extends KeyPlace.Request {
  /** The key's id. */
  readonly key: string;
}

/**
 * A person told of an ask (Repo's askFor), by id and their login as it was then. `chain`: they answer for the agent,
 * so the agent may hear it was them; false for a saver who doesn't, whom the agent never learns of (rev-auth: an
 * agent's ask mustn't probe which keys a repository has, or who saved them).
 */
interface Told {
  readonly id: number;
  readonly login: string;
  readonly chain: boolean;
}

/**
 * An agent's ask for a key it lacks: the name, where it would go, and why, in its words. `told`: the people its
 * Notifications line went to, at most MAX_TOLD.
 */
interface Ask {
  readonly id: number;
  readonly agentId: number;
  readonly ownerId: number;
  readonly name: string;
  readonly place: KeyPlace.Place;
  readonly why: string;
  readonly askedAt: number;
  readonly told: readonly Told[];
}

/**
 * POST /asks's answer: the ask; whether the agent had it open already (then nobody is told again); and who saved a
 * key of that name here, when a person did, the first to ask (an agent's key is given only by that agent).
 */
interface Asked {
  readonly ask: Ask;
  readonly again: boolean;
  readonly saver: number | null;
}

/** PUT /asks/:id's answer: the key as given, and the ask it answered, gone now. */
interface Answered {
  readonly key: KeyView;
  readonly ask: Ask;
}

/** POST /asks, from Repo for the agent its claim is for. */
interface AskBody {
  readonly ownerId: number;
  readonly name: string;
  readonly where: KeyPlace.Place;
  readonly why: string;
}

/**
 * PUT /asks/:id, from Repo for a person: give the agent the key it asked for. With `value`, a key of that name
 * is saved first at `where`, required, in the same write; without, the one saved already is given.
 */
interface AnswerBody extends KeysWrite {
  readonly value: string | null;
  readonly where: KeyPlace.Place | null;
  readonly until: number | null;
  /** The person has seen that the value looks like another service's key than `where` reaches, and means it. */
  readonly sure: boolean;
  /** As a give's: the key saved under the ask's name may be one whose agent has retired. */
  readonly admin: boolean;
}

/**
 * An ask as a person reads it. `usual`: the service githost knows by the asked name, and the hosts its keys go
 * to; null for a name it doesn't know. `usualHosts`: every asked host is one of those, compared whole (never a
 * prefix or suffix, so api.stripe.com.example.net isn't Stripe's). Where it's false, an answer should start
 * from the usual hosts and say the agent asked for others; where there's no `usual`, show each asked host plainly.
 */
interface AskView extends Ask {
  readonly usual: {
    readonly service: string;
    readonly hosts: readonly string[];
  } | null;
  readonly usualHosts: boolean;
}

/** GET /asks. */
interface AsksAnswer {
  readonly asks: readonly AskView[];
}

/** Most open asks a repository keeps: one more is refused until one is answered or declined. */
const MAX_ASKS = 20;
/** Most one agent may have open in a repository, so one can't crowd out the rest. */
const MAX_AGENT_ASKS = 3;
/** Most people an ask's line goes to: a fixed number of calls, whatever the chain (key-asks.md). */
const MAX_TOLD = 2;

/** Who asked to use a key: an agent, a CI job by its id, or the repository's mirror by the repository's. */
interface UsedBy {
  readonly kind: "agent" | "job" | "mirror";
  readonly id: number;
}

/** One use to write in the record: `why` null for one sent, else what the refusal said. */
interface UseRecord {
  readonly number: number;
  readonly by: UsedBy;
  readonly host: string;
  readonly call: string;
  readonly why: string | null;
}

/**
 * The record of use, a row an hour for each who, host and call: how many were sent and refused, and when
 * the last was. `call`: the place's name for it, or the method alone; never the path, which can carry a
 * credential of its own.
 */
interface Used {
  readonly by: UsedBy;
  readonly hour: number;
  readonly host: string;
  readonly call: string;
  readonly sent: number;
  readonly refused: number;
  readonly lastAt: number;
  readonly lastSentAt: number | null;
  readonly why: string | null;
}

/** GET /keys/:number/uses: latest first. `after`: ask again with ?after= for the next page; null at the end. */
interface UsedAnswer {
  readonly uses: readonly Used[];
  readonly after: string | null;
}

/** A CI job's run, as Repo adds it to the record: its id and its number in the repository. */
interface UsedRun {
  readonly id: number;
  readonly number: number;
}

/** The record as Repo answers it: each job's row with its run (null: an agent's, or a run that's gone). */
interface RunsUsedAnswer {
  readonly uses: readonly (Used & { readonly run: UsedRun | null })[];
  readonly after: string | null;
}

/** Rows in one page of the record. */
const USED_PAGE = 100;
/** How long the record keeps a row: 90 days. */
const KEEP_USED_MS = 90 * 24 * 3_600_000;

/** Most uses one question asks about: the requests of a container's that wait on it together. */
const MAX_USES = 32;

/** POST /use, from the engine: the agent is the claim's, and every key this repository's. */
interface UseBody {
  /** 1 to MAX_USES. */
  readonly uses: readonly Use[];
}

/** POST /use for a CI job, on the engine's `job-key` claim: whose uses these are, by the job's id. */
interface JobUseBody extends UseBody {
  readonly job: number;
}

/**
 * POST /use for the repository's mirror, on the engine's `mirror-key` claim (anonymous): `mirror` is the id of the
 * repository whose mirror asks. Only this object's own keys given to the mirror are answered, and only when
 * `mirror` is this object's repository.
 */
interface MirrorUseBody extends UseBody {
  readonly mirror: number;
}

/**
 * GET /mirror/:name, from Repo's mirror: the key `name` as a stand-in takes it, and who gave it to the mirror;
 * both null unless a key of that name is here and given to the mirror now.
 */
interface MirrorKeyAnswer {
  readonly key: KeyHeld | null;
  readonly givenBy: number | null;
}

/**
 * PUT /jobs/:jobId, from Repo's ci/pump as it starts a trusted plan's job: the names of the secrets the
 * job's workflow uses (null: all of them), the names among those that are the workflow's own secrets, and
 * when the job must be over (its time limit).
 */
interface JobBody {
  readonly names: readonly string[] | null;
  readonly secrets: readonly string[];
  readonly endsAt: number;
}

/**
 * What a job may use, for its container's stand-ins: at most MAX_HELD keys. `shadowed`: names that are a
 * saved key here and a workflow secret too, where the workflow secret is what the job gets, so its log can
 * say so.
 */
interface JobAnswer {
  readonly keys: readonly KeyHeld[];
  readonly shadowed: readonly string[];
}

/**
 * May this agent's request carry this key now, and the key, sealed to the engine. Each is judged by
 * itself, whatever came of those asked with it. A refusal's `message` is for whoever reads the program's output.
 */
type UseVerdict =
  | {
      readonly may: true;
      readonly box: string;
      /** What the box is bound to, so the engine can open it (key-place.ts boxContext). */
      readonly where: Pick<KeyPlace.Place, "hosts" | "headers">;
      /**
       * The key id the box was sealed under, when that isn't the key's own: a key restored from a backup
       * (KeyVal's sealedAs). Absent for a key saved here.
       */
      readonly sealedAs?: string;
    }
  | { readonly may: false; readonly message: string };

/** POST /use's answer: one for each use, in the order they were asked. */
interface UseAnswer {
  readonly answers: readonly UseVerdict[];
}

/**
 * A key as a repository's export carries it (program#364), its box still sealed to the engine: nothing
 * opens it on the way out or in. `Who` is an account: its id in the keys object, its login (null when the
 * directory has none) in Repo's export and in a backup, since ids aren't the same on the instance a backup
 * is restored onto.
 */
interface ExportedKey<Who> {
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly box: string;
  readonly place: KeyPlace.Place;
  readonly shape: KnownKeys.Shape;
  readonly version: number;
  readonly savedBy: Who;
  readonly savedAt: number;
  readonly changedBy: Who;
  readonly changedAt: number;
  readonly sentDespite: string | null;
  /**
   * Restored itself, and not saved again since: its box opens only under the repository it was first
   * saved in, so a restore of this export leaves it out (the owner saves it again).
   */
  readonly restored: boolean;
  /**
   * Saved by an agent (Def's saverHome): given only below it, and never to workflows or a mirror. Its home
   * isn't carried, so a restore of this export leaves it out rather than bring it back as a person's.
   */
  readonly byAgent: boolean;
  /** Given to the repository's workflows; null when it isn't. */
  readonly workflows: {
    readonly givenBy: Who;
    readonly givenAt: number;
    readonly until: number | null;
  } | null;
}

/** An agent's use of a key, as an export carries it: `from` null when a person gave it. */
interface ExportedUser<Who> {
  readonly number: number;
  readonly agent: Who;
  readonly from: Who | null;
  readonly owner: Who;
  readonly givenBy: Who;
  readonly givenAt: number;
  readonly until: number | null;
  readonly mayPassOn: boolean;
}

/** A row of the record of use, as an export carries it: a job by its id, which the restored CI keeps. */
interface ExportedUse<Who> extends Omit<Used, "by"> {
  readonly number: number;
  readonly by:
    | { readonly kind: "agent"; readonly id: Who }
    | { readonly kind: "job"; readonly id: number };
}

/** GET /export/keys: every key, by number. */
interface ExportedKeys<Who> {
  readonly keys: readonly ExportedKey<Who>[];
}

/** GET /export/users and /export/used: a page, and where the next starts; null after the last. */
interface ExportedPage<Row> {
  readonly rows: readonly Row[];
  readonly next: string | null;
}

/**
 * POST /restore/keys, from Repo's restore: the keys of the export of repository `source`, which each box
 * was sealed under (`r<source>.<number>`). Repo takes `source` from the restore's own manifest.
 */
interface RestoreKeysBody extends KeysWrite {
  readonly source: number;
  readonly keys: readonly ExportedKey<number>[];
}

/** POST /restore/users: givings of keys restored here, each agent one this instance has. */
interface RestoreUsersBody extends KeysWrite {
  readonly users: readonly ExportedUser<number>[];
}

/** POST /restore/used: the record of use of keys restored here. */
interface RestoreUsedBody {
  readonly used: readonly ExportedUse<number>[];
}

/** What a restore page wrote, and what it left out because it named a key not restored here. */
interface RestoredAnswer {
  readonly restored: number;
  readonly skipped: number;
}

/** A key an agent may use, for the engine to put a stand-in in its container as it starts. */
interface KeyHeld {
  /** Its id. */
  readonly key: string;
  /** The variable its programs look for. */
  readonly name: string;
  readonly shape: KnownKeys.Shape;
  readonly hosts: readonly string[];
}

/**
 * GET /held: the keys the claim's agent may use now. None for an agent that may use none, whatever the
 * reason. `more`: it has been given others, past MAX_HELD, that it isn't told of.
 */
interface KeysHeldAnswer {
  readonly keys: readonly KeyHeld[];
  readonly more: boolean;
}

interface KeysContext {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly ref: KeysRef;
  /** The questions to a Tenant about an agent that are being asked now, one for all who wait. */
  readonly standings: Shared<Reach.KeyStanding>;
}

interface KeysContextAccess {
  readonly context: KeysContext;
  readonly opened: OpenedClaims | undefined;
}

export type {
  TakenView,
  RunsUsedAnswer,
  UsedRun,
  WorkflowsBody,
  WorkflowsView,
  MirrorBody,
  MirrorKeyAnswer,
  MirrorUseBody,
  MirrorView,
  AnswerBody,
  Answered,
  Ask,
  AskBody,
  Asked,
  AsksAnswer,
  AskView,
  Told,
  ChangeBody,
  GiveBody,
  SaverKind,
  KeyDef as Def,
  KeyGiven as Given,
  KeyHeld as Held,
  KeysHeldAnswer as HeldAnswer,
  KeyRef as Ref,
  KeyRow as Row,
  KeyVal as Val,
  KeyView as View,
  KeysAnswer as Answer,
  KeysContext as Context,
  KeysContextAccess as ContextAccess,
  KeysOwner as Owner,
  MovedBody,
  PurgeBody,
  KeysWrite as Write,
  KeysRef as Home,
  SaveBody,
  Use,
  UseAnswer,
  UseBody,
  JobAnswer,
  JobBody,
  JobUseBody,
  UseVerdict,
  ExportedKey,
  ExportedKeys,
  ExportedPage,
  ExportedUse,
  ExportedUser,
  RestoreKeysBody,
  RestoreUsedBody,
  RestoreUsersBody,
  RestoredAnswer,
  Used,
  UsedAnswer,
  UsedBy,
  UseRecord,
  UserRef,
  UserVal,
  UserView,
};
export {
  EXPORT_PAGE,
  CLAUDE_HOST,
  MAX_AGENT_ASKS,
  MAX_ASKS,
  MAX_TOLD,
  KEEP_USED_MS,
  USED_PAGE,
  LISTED_USERS,
  MAX_ABOUT,
  MAX_HELD,
  MAX_KEYS,
  MAX_USERS,
  MAX_USES,
  MAX_VALUE,
  keysName,
};

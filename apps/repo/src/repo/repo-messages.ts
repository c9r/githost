// The Repo Domain's message union and its parsers. Every aspect's `<aspect>/<action>` messages join
// the union here, with its receiver and policies: a type without a policy doesn't compile
// (Queue.Policies). And the request bodies the composing routes read, parsed once at the edge: a
// body this deploy can't read is a 400 contract error, never a guess.
import * as Acts from "../acts/acts.ts";
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import type * as AgentWork from "../agent-work/agent-work.ts";
import * as AuditActor from "../audit/audit-actor.ts";
import * as CiActor from "../ci/ci-actor.ts";
import * as DecisionsActor from "../decisions/decisions-actor.ts";
import * as RecordActor from "../record/record-actor.ts";
import * as IssuesActor from "../issues/issues-actor.ts";
import * as ProjectItemsOps from "../project-items/project-items-ops.ts";
import * as MergeActor from "../merge/merge-actor.ts";
import * as MergeQueueActor from "../merge-queue/merge-queue-actor.ts";
import * as NotifyActor from "../notify/notify-actor.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as ProtectionActor from "../protection/protection-actor.ts";
import * as ProvenanceActor from "../provenance/provenance-actor.ts";
import * as PullsActor from "../pulls/pulls-actor.ts";
import * as ReleasesActor from "../releases/releases-actor.ts";
import * as RefsActor from "../refs/refs-actor.ts";
import * as ObjectsActor from "../objects/objects-actor.ts";
import * as ReplicationActor from "../replication/replication-actor.ts";
import * as StoredActor from "../stored/stored-actor.ts";
import * as WatchesActor from "../watches/watches-actor.ts";
import * as OverlapActor from "../overlap/overlap-actor.ts";
import * as OverlapsActor from "../overlaps/overlaps-actor.ts";
import * as ForksActor from "../forks/forks-actor.ts";
import * as WikiActor from "../wiki/wiki-actor.ts";
import * as ExportActor from "../export/export-actor.ts";
import * as ImportsActor from "../imports/imports-actor.ts";
import * as WebhooksActor from "../webhooks/webhooks-actor.ts";
import * as PushHooksActor from "../pushhooks/pushhooks-actor.ts";
import * as RetentionActor from "../retention/retention-actor.ts";
import type * as Forks from "../forks/forks.ts";
import { MAX_LENT_PACKS, MAX_REFS_PAGE } from "../forks/forks.ts";
import { ownerOf } from "../network/network.ts";
import * as RepoActor from "./repo-actor.ts";
import type * as Repo from "./repo.ts";
import type * as RepoSql from "./repo-sql.ts";

/** Every aspect's messages. Aspects add theirs to the union and to `receive` and `policies`. */
type RepoDomainMessage =
  | RepoActor.Message
  | AuditActor.Message
  | StoredActor.Message
  | RefsActor.Message
  | ObjectsActor.Message
  | IssuesActor.Message
  | ProjectItemsOps.Message
  | PullsActor.Message
  | NotifyActor.Message
  | ReplicationActor.Message
  | PacksActor.Message
  | MergeActor.Message
  | MergeQueueActor.Message
  | DecisionsActor.Message
  | RecordActor.Message
  | ProtectionActor.Message
  | ReleasesActor.Message
  | WatchesActor.Message
  | OverlapActor.Message
  | OverlapsActor.Message
  | ProvenanceActor.Message
  | CiActor.Message
  | ForksActor.Message
  | WikiActor.Message
  | ImportsActor.Message
  | WebhooksActor.Message
  | PushHooksActor.Message
  | ExportActor.Message
  | RetentionActor.Message;

/** A message type's aspect: the part before its slash. */
type AspectOf<T extends string> = T extends `${infer A}/${string}` ? A : never;

async function receiveRepoDomainMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: RepoDomainMessage,
): Promise<void> {
  if (PacksActor.isPacksMessage(message))
    return PacksActor.receive(access, message);
  // Typed as the union's aspects, so one left out of the switch doesn't compile; each aspect's own
  // receiver is exhaustive over its types.
  const aspect = message.type.slice(
    0,
    Math.max(0, message.type.indexOf("/")),
  ) as AspectOf<typeof message.type>;
  switch (aspect) {
    case "repo":
      return RepoActor.receive(access, message as RepoActor.Message);
    case "audit":
      return AuditActor.receive(access, message as AuditActor.Message);
    case "stored":
      return StoredActor.receive(access, message as StoredActor.Message);
    case "refs":
      return RefsActor.receive(access, message as RefsActor.Message);
    case "objects":
      return ObjectsActor.receive(access, message as ObjectsActor.Message);
    case "issues":
      return IssuesActor.receive(access, message as IssuesActor.Message);
    case "project-items":
      return ProjectItemsOps.receive(
        access,
        message as ProjectItemsOps.Message,
      );
    case "pulls":
      return PullsActor.receive(access, message as PullsActor.Message);
    case "notify":
      return NotifyActor.receive(access, message as NotifyActor.Message);
    case "replication":
      return ReplicationActor.receive(
        access,
        message as ReplicationActor.Message,
      );
    case "merge":
      return MergeActor.receive(access, message as MergeActor.Message);
    case "merge-queue":
      return MergeQueueActor.receive(
        access,
        message as MergeQueueActor.Message,
      );
    case "decisions":
      return DecisionsActor.receive(access, message as DecisionsActor.Message);
    case "record":
      return RecordActor.receive(access, message as RecordActor.Message);
    case "protection":
      return ProtectionActor.receive(
        access,
        message as ProtectionActor.Message,
      );
    case "watches":
      return WatchesActor.receive(access, message as WatchesActor.Message);
    case "overlap":
      return OverlapActor.receive(access, message as OverlapActor.Message);
    case "overlaps":
      return OverlapsActor.receive(access, message as OverlapsActor.Message);
    case "ci":
      return CiActor.receive(access, message as CiActor.Message);
    case "releases":
      return ReleasesActor.receive(access, message as ReleasesActor.Message);
    case "forks":
      return ForksActor.receive(access, message as ForksActor.Message);
    case "wiki":
      return WikiActor.receive(access, message as WikiActor.Message);
    case "imports":
      return ImportsActor.receive(access, message as ImportsActor.Message);
    case "webhooks":
      return WebhooksActor.receive(access, message as WebhooksActor.Message);
    case "pushhooks":
      return PushHooksActor.receive(access, message as PushHooksActor.Message);
    case "export":
      return ExportActor.receive(access, message as ExportActor.Message);
    case "retention":
      return RetentionActor.receive(access, message as RetentionActor.Message);
    case "provenance":
      return ProvenanceActor.receive(
        access,
        message as ProvenanceActor.Message,
      );
    default:
      return Queue.unknownMessage(aspect, message.type);
  }
}

const repoDomainPolicies: Queue.Policies<RepoDomainMessage> = {
  ...RepoActor.policies,
  ...AuditActor.policies,
  ...StoredActor.policies,
  ...RefsActor.policies,
  ...ObjectsActor.policies,
  ...IssuesActor.policies,
  ...ProjectItemsOps.policies,
  ...PullsActor.policies,
  ...NotifyActor.policies,
  ...ReplicationActor.policies,
  ...MergeActor.policies,
  ...MergeQueueActor.policies,
  ...DecisionsActor.policies,
  ...RecordActor.policies,
  ...PacksActor.policies,
  ...ProtectionActor.policies,
  ...ReleasesActor.policies,
  ...WatchesActor.policies,
  ...OverlapActor.policies,
  ...OverlapsActor.policies,
  ...ProvenanceActor.policies,
  ...CiActor.policies,
  ...ForksActor.policies,
  ...WikiActor.policies,
  ...ImportsActor.policies,
  ...WebhooksActor.policies,
  ...PushHooksActor.policies,
  ...ExportActor.policies,
  ...RetentionActor.policies,
};

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const VISIBILITIES: readonly Repo.Visibility[] = [
  "public",
  "private",
  "internal",
];

const isVisibility = (v: unknown): v is Repo.Visibility =>
  typeof v === "string" && (VISIBILITIES as readonly string[]).includes(v);

const int = (v: unknown, field: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0
    ? v
    : contract(field + " must be a positive integer");

const str = (v: unknown, field: string): string =>
  typeof v === "string" ? v : contract(field + " must be a string");

const optStr = (v: unknown, field: string): string | undefined =>
  v === undefined ? undefined : str(v, field);

const nullableStr = (v: unknown, field: string): string | null | undefined =>
  v === undefined ? undefined : v === null ? null : str(v, field);

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `s`'s characters as a reader counts them (an emoji is one), counting no further than `upTo`. */
function characters(s: string, upTo: number): number {
  const each = graphemes.segment(s)[Symbol.iterator]();
  let n = 0;
  while (n < upTo && each.next().done !== true) n++;
  return n;
}

/** A description's characters at most, as GitHub's. */
const MAX_DESCRIPTION = 350;

/** A repository's description: a 422 past MAX_DESCRIPTION characters, as GitHub answers it. */
function description(v: unknown): string | null | undefined {
  const d = nullableStr(v, "description");
  if (
    typeof d === "string" &&
    characters(d, MAX_DESCRIPTION + 1) > MAX_DESCRIPTION
  )
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "description: at most " + String(MAX_DESCRIPTION) + " characters",
    });
  return d;
}

/** POST /'s body: the repository's defining fields, and the slot's reservation when a create made one. */
interface RepoConstruct {
  readonly def: RepoSql.Insert;
  /** The payer's reservation of the slot: construction settles it. */
  readonly reservationId: string | null;
  /** A fork's part (RepoService's fork): its network, borrowed packs and first refs; else null. */
  readonly fork: Forks.Init | null;
  /** Who made it, for a fork's ref_log rows; Acts.nobody otherwise. */
  readonly act: Acts.Def;
  /** The agents that made it, whom the payer's Tenant makes its admins (creator.ts); none for a person. */
  readonly makers: readonly number[];
  /** The act that makes it, for the audit log. */
  readonly cause: Audit.Cause | null;
  /** The site administrator who made it to restore a backup into (creator.ts); null otherwise. */
  readonly restorer: number | null;
}

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** A fork's part of construction, or 400. */
function parseForkInit(v: unknown): Forks.Init {
  if (!isRecord(v)) return contract("fork must be an object");
  const refs = v["refs"];
  const packs = v["packs"];
  const after = v["after"];
  if (
    !Array.isArray(refs) ||
    // A page, and the default branch wherever it sorts.
    refs.length > MAX_REFS_PAGE + 1 ||
    !refs.every(
      (r) =>
        isRecord(r) &&
        typeof r["name"] === "string" &&
        typeof r["oid"] === "string" &&
        OID.test(r["oid"]) &&
        (r["peeled"] === null ||
          (typeof r["peeled"] === "string" && OID.test(r["peeled"]))),
    )
  )
    return contract("fork.refs must be at most 1001 {name, oid, peeled}");
  if (!isLentPacks(packs))
    return contract(
      "fork.packs must be at most 1000 {key, objects, bytes, duplicates, stray}",
    );
  if (after !== null && typeof after !== "string")
    return contract("fork.after must be a ref name or null");
  return {
    networkId: int(v["networkId"], "fork.networkId"),
    refs: refs as Forks.Ref[],
    after,
    packs,
  };
}

/** At most MAX_LENT_PACKS {key, objects, bytes, duplicates, stray}, each key under some repository's prefix. */
function isLentPacks(v: unknown): v is Forks.Pack[] {
  return (
    Array.isArray(v) &&
    v.length <= MAX_LENT_PACKS &&
    v.every(
      (p) =>
        isRecord(p) &&
        typeof p["key"] === "string" &&
        ownerOf(p["key"]) !== undefined &&
        Number.isSafeInteger(p["objects"]) &&
        Number.isSafeInteger(p["bytes"]) &&
        Number.isSafeInteger(p["duplicates"]) &&
        typeof p["stray"] === "boolean",
    )
  );
}

/** Who makes it (acts.ts): a fork's refs are theirs. Absent: nobody githost names. */
const parseAct = (v: unknown): Acts.Def =>
  v === undefined
    ? Acts.nobody
    : (Acts.parse(v) ?? contract("act must be an act"));

function parseConstruct(body: unknown): RepoConstruct {
  if (!isRecord(body)) return contract("Body must be an object");
  const reservationId = body["reservationId"];
  if (
    reservationId !== undefined &&
    reservationId !== null &&
    typeof reservationId !== "string"
  )
    return contract("reservationId must be a string");
  return {
    def: parseDef(body),
    reservationId: reservationId ?? null,
    fork: body["fork"] === undefined ? null : parseForkInit(body["fork"]),
    act: parseAct(body["act"]),
    makers: body["makers"] === undefined ? [] : parseMakers(body["makers"]),
    cause: Audit.parseCause(body["cause"]),
    restorer:
      body["restorer"] === undefined ? null : int(body["restorer"], "restorer"),
  };
}

function parseMakers(v: unknown): readonly number[] {
  if (!Array.isArray(v)) return contract("makers must be account ids");
  return v.map((id: unknown) => int(id, "makers"));
}

function parseDef(body: Record<string, unknown>): RepoSql.Insert {
  const visibility = body["visibility"];
  if (!isVisibility(visibility))
    return contract("visibility must be public, private or internal");
  return {
    repoId: int(body["repoId"], "repoId"),
    ownerId: int(body["ownerId"], "ownerId"),
    tenantId: int(body["tenantId"], "tenantId"),
    name: str(body["name"], "name"),
    visibility,
    defaultBranch: optStr(body["defaultBranch"], "defaultBranch"),
    description: description(body["description"]),
    homepage: nullableStr(body["homepage"], "homepage"),
    settings: parseSettings(body["settings"]),
    parentId:
      body["parentId"] === undefined || body["parentId"] === null
        ? null
        : int(body["parentId"], "parentId"),
    wikiOf:
      body["wikiOf"] === undefined || body["wikiOf"] === null
        ? null
        : int(body["wikiOf"], "wikiOf"),
  };
}

/** RepoService's `POST /repos`: a new repository, and who owns it. */
interface RepoCreate {
  readonly ownerId: number;
  readonly name: string;
  readonly visibility: Repo.Visibility;
  readonly description: string | null;
  readonly homepage: string | null;
  readonly settings: Partial<Repo.Settings> | undefined;
}

function parseCreate(body: unknown): RepoCreate {
  if (!isRecord(body)) return contract("Body must be an object");
  const owner = body["owner"];
  if (!isRecord(owner)) return contract("owner must be {id}");
  const visibility = body["visibility"] ?? "public";
  if (!isVisibility(visibility))
    return contract("visibility must be public, private or internal");
  return {
    ownerId: int(owner["id"], "owner.id"),
    name: str(body["name"], "name"),
    visibility,
    description: description(body["description"]) ?? null,
    homepage: nullableStr(body["homepage"], "homepage") ?? null,
    settings: parseSettings(body["settings"]),
  };
}

const SETTINGS: readonly (keyof Repo.Settings)[] = [
  "hasIssues",
  "hasProjects",
  "hasWiki",
  "archived",
  "allowMergeCommit",
  "allowSquashMerge",
  "allowRebaseMerge",
  "allowAutoMerge",
  "deleteBranchOnMerge",
  "publicStatuses",
  "secretScanningPushProtection",
];

/** A body's `settings`: the ones given, each a boolean; undefined without any. */
function parseSettings(raw: unknown): Partial<Repo.Settings> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return contract("settings must be an object");
  const settings: Partial<Record<keyof Repo.Settings, boolean>> = {};
  for (const key of SETTINGS) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== "boolean")
      return contract(`settings.${key} must be a boolean`);
    settings[key] = v;
  }
  return settings;
}

/** PATCH /'s body. Unknown fields are ignored (tolerant readers). */
function parseEdit(body: unknown): Repo.Edit {
  if (!isRecord(body)) return contract("Body must be an object");
  const visibility = body["visibility"];
  if (visibility !== undefined && !isVisibility(visibility))
    return contract("visibility must be public, private or internal");
  return {
    name: optStr(body["name"], "name"),
    description: description(body["description"]),
    homepage: nullableStr(body["homepage"], "homepage"),
    defaultBranch: optStr(body["defaultBranch"], "defaultBranch"),
    visibility,
    settings: parseSettings(body["settings"]),
  };
}

/** POST /transfer's body. */
function parseTransfer(body: unknown): Repo.Transfer {
  if (!isRecord(body)) return contract("Body must be an object");
  const reason = body["reason"];
  if (reason !== "user" && reason !== "retire")
    return contract("reason must be user or retire");
  return {
    from: int(body["from"], "from"),
    to: int(body["to"], "to"),
    toTenant: int(body["toTenant"], "toTenant"),
    generation: int(body["generation"], "generation"),
    reason,
  };
}

/** POST /hand-back's body. */
function parseHandBack(body: unknown): AgentWork.HandBackBody {
  if (!isRecord(body)) return contract("Body must be an object");
  const to = body["to"];
  if (!isRecord(to)) return contract("to must be {accountId, ownerId}");
  const toOwner = to["ownerId"];
  const chain = to["chain"];
  if (!Array.isArray(chain) || chain.length > 64)
    return contract("to.chain must be the creator's chain of account ids");
  return {
    agentId: int(body["agentId"], "agentId"),
    ownerId: int(body["ownerId"], "ownerId"),
    to: {
      accountId: int(to["accountId"], "to.accountId"),
      ownerId: toOwner === null ? null : int(toOwner, "to.ownerId"),
      chain: chain.map((id: unknown) => int(id, "to.chain")),
    },
  };
}

export type { RepoDomainMessage as Message };
export {
  parseHandBack,
  isLentPacks,
  receiveRepoDomainMessage as receive,
  repoDomainPolicies as policies,
  parseConstruct,
  parseCreate,
  parseEdit,
  parseTransfer,
};

// The tool table (program design/mcp.md, "Tools: what each maps onto"): which tools each kind of
// credential sees, as the gateway's mcp.ts chose them. An agent's token, or a person's own token:
// the agents' tools, then a supervisor's. A person's connector: its own tools, and the view tools
// when its client draws views. Only tools whose clients exist are registered; the rest are added
// group by group as repo's and auth's routes land (design/mcp.md, "Order"), in the gateway's order.
import {
  ackDelivery,
  notifications,
  readNotification,
  receipts,
  send,
  takeDelivery,
  waitingDelivery,
  watches,
} from "./inbox-tools.ts";
import {
  comment,
  deleteComment,
  editComment,
  issue,
  issues,
  openIssue,
  updateIssue,
} from "./issue-tools.ts";
import { cancelMerge, mergePullRequest } from "./merge-tools.ts";
import {
  openPullRequest,
  pullRequest,
  reviewPullRequest,
  updatePullRequest,
} from "./pull-tools.ts";
import { programStatus, project, record, recordReads } from "./record-tool.ts";
import { createRepository, repos } from "./repos-tool.ts";
import { timeline } from "./timeline-tool.ts";
import { answerGoal, goalDone, setGoal } from "./goal-tools.ts";
import { reportUsage, session, whoami } from "./session-tools.ts";
import { appendTranscript, beginSession, endSession } from "./machine-tools.ts";
import {
  agent,
  agents,
  budget,
  fund,
  setBudget,
  renewAgent,
  retireAgent,
  reassign,
  adopt,
  setGrant,
  removeFolder,
  startAgent,
  cancelSession,
  suspendAgent,
  unsuspendAgent,
  transcript,
} from "./supervisor-tools.ts";
import { removeStatus, status, statusSince, statuses } from "./status-tools.ts";
import { turnEnd, turnRest } from "./goal-check-tools.ts";
import type { Tool } from "./tool.ts";
import {
  compare,
  listTree,
  log,
  pullFiles,
  readFile,
  search,
} from "./code-tools.ts";
import { archivedRefs, removeArchived } from "./archived-tools.ts";
import { commitFiles } from "./commit-tools.ts";
import { saveWikiPage, wikiPages } from "./wiki-tools.ts";
import { board, promote, schema } from "./board-tools.ts";
import { overlaps } from "./overlap-tool.ts";
import { showOpen, showProject, viewMarkSeen } from "./view-tools.ts";
import { unwatch, watch } from "./watch-tools.ts";
import {
  projectAddField,
  projectAddItem,
  projectArchived,
  projectSaveView,
  projectSetItem,
  projectView,
  projects,
} from "./projects-tools.ts";
import { personSend, restartAgent } from "./connector-tools.ts";

/** The agents' tools that are ported, in the gateway's AGENT_TOOLS order. */
const AGENT_TOOLS: readonly Tool[] = [
  status,
  removeStatus,
  issues,
  issue,
  openIssue,
  updateIssue,
  comment,
  editComment,
  deleteComment,
  repos,
  createRepository,
  record,
  project,
  readFile,
  listTree,
  log,
  compare,
  search,
  commitFiles,
  saveWikiPage,
  wikiPages,
  archivedRefs,
  removeArchived,
  board,
  schema,
  promote,
  projects,
  projectView,
  projectArchived,
  projectAddField,
  projectAddItem,
  projectSetItem,
  projectSaveView,
  overlaps,
  pullRequest,
  pullFiles,
  openPullRequest,
  updatePullRequest,
  reviewPullRequest,
  mergePullRequest,
  cancelMerge,
  watch,
  unwatch,
  watches,
  notifications,
  readNotification,
  takeDelivery,
  waitingDelivery,
  ackDelivery,
  send,
  receipts,
  session,
  whoami,
  reportUsage,
  statusSince,
  beginSession,
  endSession,
  appendTranscript,
  turnEnd,
  turnRest,
];

/** A supervisor's tools, in the gateway's SUPERVISOR_TOOLS order (supervise.ts). */
const SUPERVISOR_TOOLS: readonly Tool[] = [
  startAgent,
  agents,
  agent,
  statuses,
  timeline,
  setGoal,
  goalDone,
  answerGoal,
  cancelSession,
  suspendAgent,
  unsuspendAgent,
  removeFolder,
  setGrant,
  renewAgent,
  retireAgent,
  reassign,
  adopt,
  transcript,
  budget,
  fund,
  setBudget,
];

/**
 * What a person's own connection sees: the record, then their agents (program#379): how each
 * stands and what it said, talking to it, answering on an issue, and restarting one that stopped.
 */
const CONNECTOR_TOOLS: readonly Tool[] = [
  repos,
  programStatus,
  recordReads,
  project,
  board,
  projects,
  projectView,
  search,
  issue,
  comment,
  agents,
  agent,
  statuses,
  timeline,
  personSend,
  receipts,
  restartAgent,
];

/** The views' tools: listed only to a person's connection whose client draws views. */
const VIEW_TOOLS: readonly Tool[] = [showOpen, showProject, viewMarkSeen];

/**
 * Every registered tool, once each: what the table's own test walks. `record`, `send` and
 * `start_agent` are each two tools of one name, an agent's and a connection's: no caller is listed
 * both.
 */
const ALL_TOOLS: readonly Tool[] = [
  ...new Set([
    ...AGENT_TOOLS,
    ...SUPERVISOR_TOOLS,
    ...CONNECTOR_TOOLS,
    ...VIEW_TOOLS,
  ]),
];

/** The tools a caller sees: a connector's own (and the views' when it draws them), or the agents'. */
function toolsFor(connector: boolean, views: boolean): readonly Tool[] {
  if (!connector) return [...AGENT_TOOLS, ...SUPERVISOR_TOOLS];
  return views ? [...CONNECTOR_TOOLS, ...VIEW_TOOLS] : CONNECTOR_TOOLS;
}

/**
 * What a person's connection may call without seeing it: githost's Claude Code plugin, signed in as
 * them, takes what their own agents said to them (githost#287). Listed to no connector, so a chat
 * app's list is what it was; one that called them would only read the person's own deliveries.
 */
const PLUGIN_ONLY: readonly Tool[] = [
  takeDelivery,
  waitingDelivery,
  ackDelivery,
];

/** The tools a caller may call: what it sees, and for a connector the plugin's unlisted ones. */
function callableBy(connector: boolean, views: boolean): readonly Tool[] {
  const seen = toolsFor(connector, views);
  return connector ? [...seen, ...PLUGIN_ONLY] : seen;
}

/** A tool as tools/list describes it. */
interface ToolDescription {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: Readonly<Record<string, boolean | string>>;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

function describe(t: Tool): ToolDescription {
  // A view's tool names its page under both keys (hosts read one or the other); an app-only one
  // is hidden from the model.
  const page = t.resource;
  const meta =
    page === undefined
      ? undefined
      : t.view === "show"
        ? { ui: { resourceUri: page }, "ui/resourceUri": page }
        : t.view === "app"
          ? { ui: { resourceUri: page, visibility: ["app"] } }
          : undefined;
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
    ...(meta === undefined ? {} : { _meta: meta }),
  };
}

export type { ToolDescription };
export {
  AGENT_TOOLS,
  ALL_TOOLS,
  CONNECTOR_TOOLS,
  SUPERVISOR_TOOLS,
  PLUGIN_ONLY,
  VIEW_TOOLS,
  callableBy,
  describe,
  toolsFor,
};

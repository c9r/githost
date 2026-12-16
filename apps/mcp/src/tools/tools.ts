// The tool table (program design/mcp.md, "Tools: what each maps onto"): which tools each kind of
// credential sees, as the gateway's mcp.ts chose them. An agent's token, or a person's own token:
// the agents' tools, then a supervisor's. A person's connector: its own tools, and the view tools
// when its client draws views. Only tools whose clients exist are registered; the rest are added
// group by group as repo's and auth's routes land (design/mcp.md, "Order"), in the gateway's order.
import { DECISION_VIEW } from "../ui/ui.ts";
import {
  ackDelivery,
  notifications,
  readNotification,
  receipts,
  send,
  takeDelivery,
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
import { reportUsage, session, whoami } from "./session-tools.ts";
import {
  agent,
  agents,
  budget,
  fund,
  setBudget,
  renewAgent,
  retireAgent,
  reassign,
  setGoal,
  setGrant,
  startAgent,
  stopAgent,
  transcript,
} from "./supervisor-tools.ts";
import { removeStatus, status, statusSince, statuses } from "./status-tools.ts";
import type { Tool } from "./tool.ts";
import {
  compare,
  listTree,
  log,
  pullFiles,
  readFile,
  search,
} from "./code-tools.ts";
import { commitFiles } from "./commit-tools.ts";
import { board, promote, schema } from "./board-tools.ts";
import { overlaps } from "./overlap-tool.ts";
import {
  askDecision,
  chatDecide,
  decide,
  decision,
  recordReportedDecision,
  tellAboutDecision,
  replyToDecision,
} from "./decision-tools.ts";
import {
  showDecision,
  showForYou,
  showProject,
  viewDecide,
  viewMarkSeen,
} from "./view-tools.ts";
import { unwatch, watch } from "./watch-tools.ts";
import { correctAssumption } from "./assumption-tool.ts";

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
  board,
  schema,
  promote,
  overlaps,
  decision,
  askDecision,
  decide,
  recordReportedDecision,
  tellAboutDecision,
  replyToDecision,
  correctAssumption,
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
  ackDelivery,
  send,
  receipts,
  session,
  whoami,
  reportUsage,
  statusSince,
];

/** A supervisor's tools, in the gateway's SUPERVISOR_TOOLS order (supervise.ts). */
const SUPERVISOR_TOOLS: readonly Tool[] = [
  startAgent,
  agents,
  agent,
  statuses,
  timeline,
  setGoal,
  stopAgent,
  setGrant,
  renewAgent,
  retireAgent,
  reassign,
  transcript,
  budget,
  fund,
  setBudget,
];

/** What a person's own connection sees, in the gateway's CONNECTOR_TOOLS order. */
const CONNECTOR_TOOLS: readonly Tool[] = [
  repos,
  programStatus,
  recordReads,
  project,
  board,
  decision,
  search,
  chatDecide,
];

/** The views' tools: listed only to a person's connection whose client draws views. */
const VIEW_TOOLS: readonly Tool[] = [
  showDecision,
  viewDecide,
  showForYou,
  showProject,
  viewMarkSeen,
];

/**
 * Every registered tool, once each: what the table's own test walks. `record` and `decide` are each
 * two tools of one name, an agent's and a connection's: no caller is listed both.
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
  const page = t.resource ?? DECISION_VIEW;
  const meta =
    t.view === "show"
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
  VIEW_TOOLS,
  describe,
  toolsFor,
};

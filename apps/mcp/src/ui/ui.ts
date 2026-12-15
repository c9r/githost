// The MCP Apps views' pages (program design/mcp.md, "Views (MCP Apps)"): three ui:// resources,
// each one self-contained page that views/build.ts bundles. Static, the same for everyone, and
// listed only to a person's connection whose client draws views. Moved as they were: the mime, and
// a CSP that lets a view fetch nothing itself (everything comes from its tool's result or the
// host's tools/call).
import decisionView from "../views/decision.html";
import forYouView from "../views/for-you.html";
import projectView from "../views/project.html";

const DECISION_VIEW = "ui://githost/decision";
const FOR_YOU_VIEW = "ui://githost/for-you";
const PROJECT_VIEW = "ui://githost/project";

/** The MCP Apps page type. */
const VIEW_MIME = "text/html;profile=mcp-app";

/** The view fetches nothing itself. */
const VIEW_META = {
  ui: {
    csp: { connectDomains: [], resourceDomains: [] },
    prefersBorder: false,
  },
} as const;

/** A view as resources/list names it. */
interface ViewResource {
  readonly uri: string;
  readonly name: string;
  readonly title: string;
  readonly mimeType: typeof VIEW_MIME;
  readonly _meta: typeof VIEW_META;
}

interface View extends ViewResource {
  /** The built page. */
  readonly text: string;
}

const view = (
  uri: string,
  name: string,
  title: string,
  text: string,
): View => ({
  uri,
  name,
  title,
  mimeType: VIEW_MIME,
  _meta: VIEW_META,
  text,
});

const VIEWS: readonly View[] = [
  view(DECISION_VIEW, "decision", "A decision", decisionView),
  view(FOR_YOU_VIEW, "for-you", "What needs you", forYouView),
  view(PROJECT_VIEW, "project", "A project", projectView),
];

/** resources/list's entries: each view without its page. */
function viewResources(): ViewResource[] {
  return VIEWS.map(({ uri, name, title, mimeType, _meta }) => ({
    uri,
    name,
    title,
    mimeType,
    _meta,
  }));
}

/** The view at `uri`, if it is one. */
function viewAt(uri: string): View | undefined {
  return VIEWS.find((v) => v.uri === uri);
}

export type { View, ViewResource };
export {
  DECISION_VIEW,
  FOR_YOU_VIEW,
  PROJECT_VIEW,
  VIEW_META,
  VIEW_MIME,
  viewAt,
  viewResources,
};

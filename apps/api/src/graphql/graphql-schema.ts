// The static schema POST /api/graphql serves (graphql-ops.ts): main's (apps/gateway/src/api/graphql/
// schema.ts), a subset of GitHub's in its names and shapes, sized to what gh sends (tests/gh/
// catalog.json). Fields githost has no data for (projects, issue types, sub-issues, reactions'
// users) answer with GitHub's empty values, so gh's fixed queries validate and render.
import { buildSchema } from "graphql";

export const SDL = /* GraphQL */ `
scalar DateTime
scalar URI
scalar GitObjectID
scalar HTML
scalar Date

type Query {
  repository(owner: String!, name: String!, followRenames: Boolean = true): Repository
  viewer: User!
  node(id: ID!): Node
  "An account by login: null, with a NOT_FOUND error, for none (gh asks user and organization at once)."
  user(login: String!): User
  organization(login: String!): Organization
  "An account by login, as the owner of repositories: null, with a NOT_FOUND error, for none."
  repositoryOwner(login: String!): RepositoryOwner
  "An issue's or a pull request's URL on this host."
  resource(url: URI!): UniformResourceLocatable
  "Issues and pull requests of the one repository the query's repo: qualifier names, newest update first."
  search(query: String!, type: SearchType!, first: Int, after: String, last: Int, before: String): SearchResultItemConnection!
}

enum SearchType { ISSUE }
union SearchResultItem = Issue | PullRequest
type SearchResultItemEdge { cursor: String!, node: SearchResultItem }
type SearchResultItemConnection { nodes: [SearchResultItem], edges: [SearchResultItemEdge], issueCount: Int!, pageInfo: PageInfo! }

interface UniformResourceLocatable { resourcePath: URI!, url: URI! }

type Mutation {
  createRepository(input: CreateRepositoryInput!): CreateRepositoryPayload
  createIssue(input: CreateIssueInput!): CreateIssuePayload
  addComment(input: AddCommentInput!): AddCommentPayload
  closeIssue(input: CloseIssueInput!): CloseIssuePayload
  reopenIssue(input: ReopenIssueInput!): ReopenIssuePayload
  closePullRequest(input: ClosePullRequestInput!): ClosePullRequestPayload
  createPullRequest(input: CreatePullRequestInput!): CreatePullRequestPayload
  addPullRequestReview(input: AddPullRequestReviewInput!): AddPullRequestReviewPayload
  mergePullRequest(input: MergePullRequestInput!): MergePullRequestPayload
  updatePullRequestBranch(input: UpdatePullRequestBranchInput!): UpdatePullRequestBranchPayload
  enablePullRequestAutoMerge(input: EnablePullRequestAutoMergeInput!): EnablePullRequestAutoMergePayload
  disablePullRequestAutoMerge(input: DisablePullRequestAutoMergeInput!): DisablePullRequestAutoMergePayload
  enqueuePullRequest(input: EnqueuePullRequestInput!): EnqueuePullRequestPayload
  dequeuePullRequest(input: DequeuePullRequestInput!): DequeuePullRequestPayload
  updateIssue(input: UpdateIssueInput!): UpdateIssuePayload
  addBlockedBy(input: AddBlockedByInput!): AddBlockedByPayload
  removeBlockedBy(input: RemoveBlockedByInput!): RemoveBlockedByPayload
  addSubIssue(input: AddSubIssueInput!): AddSubIssuePayload
  removeSubIssue(input: RemoveSubIssueInput!): RemoveSubIssuePayload
  reprioritizeSubIssue(input: ReprioritizeSubIssueInput!): ReprioritizeSubIssuePayload
  updateIssueIssueType(input: UpdateIssueIssueTypeInput!): UpdateIssueIssueTypePayload
  updateIssueComment(input: UpdateIssueCommentInput!): UpdateIssueCommentPayload
  deleteIssueComment(input: DeleteIssueCommentInput!): DeleteIssueCommentPayload
  addLabelsToLabelable(input: AddLabelsToLabelableInput!): AddLabelsToLabelablePayload
  lockLockable(input: LockLockableInput!): LockLockablePayload
  unlockLockable(input: UnlockLockableInput!): UnlockLockablePayload
  removeLabelsFromLabelable(input: RemoveLabelsFromLabelableInput!): RemoveLabelsFromLabelablePayload
  replaceActorsForAssignable(input: ReplaceActorsForAssignableInput!): ReplaceActorsForAssignablePayload
  reopenPullRequest(input: ReopenPullRequestInput!): ReopenPullRequestPayload
  convertPullRequestToDraft(input: ConvertPullRequestToDraftInput!): ConvertPullRequestToDraftPayload
  markPullRequestReadyForReview(input: MarkPullRequestReadyForReviewInput!): MarkPullRequestReadyForReviewPayload
  updatePullRequest(input: UpdatePullRequestInput!): UpdatePullRequestPayload
  requestReviewsByLogin(input: RequestReviewsByLoginInput!): RequestReviewsByLoginPayload
  createProjectV2(input: CreateProjectV2Input!): CreateProjectV2Payload
  updateProjectV2(input: UpdateProjectV2Input!): UpdateProjectV2Payload
  deleteProjectV2(input: DeleteProjectV2Input!): DeleteProjectV2Payload
  copyProjectV2(input: CopyProjectV2Input!): CopyProjectV2Payload
  markProjectV2AsTemplate(input: MarkProjectV2AsTemplateInput!): MarkProjectV2AsTemplatePayload
  unmarkProjectV2AsTemplate(input: UnmarkProjectV2AsTemplateInput!): UnmarkProjectV2AsTemplatePayload
  convertProjectV2DraftIssueItemToIssue(input: ConvertProjectV2DraftIssueItemToIssueInput!): ConvertProjectV2DraftIssueItemToIssuePayload
  createProjectV2Field(input: CreateProjectV2FieldInput!): CreateProjectV2FieldPayload
  updateProjectV2Field(input: UpdateProjectV2FieldInput!): UpdateProjectV2FieldPayload
  deleteProjectV2Field(input: DeleteProjectV2FieldInput!): DeleteProjectV2FieldPayload
  createProjectV2View(input: CreateProjectV2ViewInput!): CreateProjectV2ViewPayload
  updateProjectV2View(input: UpdateProjectV2ViewInput!): UpdateProjectV2ViewPayload
  deleteProjectV2View(input: DeleteProjectV2ViewInput!): DeleteProjectV2ViewPayload
  "githost's: moves a view among the Project's tabs, as updateProjectV2ItemPosition moves an item (afterId null: first)."
  updateProjectV2ViewPosition(input: UpdateProjectV2ViewPositionInput!): UpdateProjectV2ViewPositionPayload
  updateProjectV2Collaborators(input: UpdateProjectV2CollaboratorsInput!): UpdateProjectV2CollaboratorsPayload
  addProjectV2ItemById(input: AddProjectV2ItemByIdInput!): AddProjectV2ItemByIdPayload
  addProjectV2DraftIssue(input: AddProjectV2DraftIssueInput!): AddProjectV2DraftIssuePayload
  updateProjectV2DraftIssue(input: UpdateProjectV2DraftIssueInput!): UpdateProjectV2DraftIssuePayload
  updateProjectV2ItemFieldValue(input: UpdateProjectV2ItemFieldValueInput!): UpdateProjectV2ItemFieldValuePayload
  clearProjectV2ItemFieldValue(input: ClearProjectV2ItemFieldValueInput!): ClearProjectV2ItemFieldValuePayload
  updateProjectV2ItemPosition(input: UpdateProjectV2ItemPositionInput!): UpdateProjectV2ItemPositionPayload
  deleteProjectV2Item(input: DeleteProjectV2ItemInput!): DeleteProjectV2ItemPayload
  archiveProjectV2Item(input: ArchiveProjectV2ItemInput!): ArchiveProjectV2ItemPayload
  unarchiveProjectV2Item(input: UnarchiveProjectV2ItemInput!): UnarchiveProjectV2ItemPayload
  linkProjectV2ToRepository(input: LinkProjectV2ToRepositoryInput!): LinkProjectV2ToRepositoryPayload
  unlinkProjectV2FromRepository(input: UnlinkProjectV2FromRepositoryInput!): UnlinkProjectV2FromRepositoryPayload
}

input CreateProjectV2Input { ownerId: ID!, title: String!, repositoryId: ID, teamId: ID, clientMutationId: String }
type CreateProjectV2Payload { projectV2: ProjectV2, clientMutationId: String }
input UpdateProjectV2Input { projectId: ID!, title: String, shortDescription: String, readme: String, public: Boolean, closed: Boolean, clientMutationId: String }
type UpdateProjectV2Payload { projectV2: ProjectV2, clientMutationId: String }
input DeleteProjectV2Input { projectId: ID!, clientMutationId: String }
type DeleteProjectV2Payload { projectV2: ProjectV2, clientMutationId: String }
input CopyProjectV2Input { projectId: ID!, ownerId: ID!, title: String!, includeDraftIssues: Boolean = false, clientMutationId: String }
type CopyProjectV2Payload { projectV2: ProjectV2, clientMutationId: String }
input MarkProjectV2AsTemplateInput { projectId: ID!, clientMutationId: String }
type MarkProjectV2AsTemplatePayload { projectV2: ProjectV2, clientMutationId: String }
input UnmarkProjectV2AsTemplateInput { projectId: ID!, clientMutationId: String }
type UnmarkProjectV2AsTemplatePayload { projectV2: ProjectV2, clientMutationId: String }
input ConvertProjectV2DraftIssueItemToIssueInput { itemId: ID!, repositoryId: ID!, clientMutationId: String }
type ConvertProjectV2DraftIssueItemToIssuePayload { item: ProjectV2Item, clientMutationId: String }
input ProjectV2SingleSelectFieldOptionInput { name: String!, color: ProjectV2SingleSelectFieldOptionColor!, description: String, id: String }
input ProjectV2Iteration { title: String!, startDate: Date!, duration: Int!, id: String }
input ProjectV2IterationFieldConfigurationInput { startDate: Date!, duration: Int!, iterations: [ProjectV2Iteration!]! }
input CreateProjectV2FieldInput { projectId: ID!, name: String!, dataType: ProjectV2CustomFieldType!, singleSelectOptions: [ProjectV2SingleSelectFieldOptionInput!], iterationConfiguration: ProjectV2IterationFieldConfigurationInput, clientMutationId: String }
type CreateProjectV2FieldPayload { projectV2Field: ProjectV2FieldConfiguration, clientMutationId: String }
input UpdateProjectV2FieldInput { fieldId: ID!, name: String, singleSelectOptions: [ProjectV2SingleSelectFieldOptionInput!], iterationConfiguration: ProjectV2IterationFieldConfigurationInput, clientMutationId: String }
type UpdateProjectV2FieldPayload { projectV2Field: ProjectV2FieldConfiguration, clientMutationId: String }
input DeleteProjectV2FieldInput { fieldId: ID!, clientMutationId: String }
type DeleteProjectV2FieldPayload { projectV2Field: ProjectV2FieldConfiguration, clientMutationId: String }
input CreateProjectV2ViewInput { projectId: ID!, name: String!, layout: ProjectV2ViewLayout!, configuration: ProjectV2ViewConfigurationInput, clientMutationId: String }
type CreateProjectV2ViewPayload { projectV2View: ProjectV2View, clientMutationId: String }
input UpdateProjectV2ViewInput { viewId: ID!, name: String, layout: ProjectV2ViewLayout, filter: String, configuration: ProjectV2ViewConfigurationInput, clientMutationId: String }
type UpdateProjectV2ViewPayload { projectV2View: ProjectV2View, clientMutationId: String }
input DeleteProjectV2ViewInput { viewId: ID!, clientMutationId: String }
enum ProjectV2Roles { ADMIN NONE READER WRITER }
input ProjectV2Collaborator { userId: ID, teamId: ID, role: ProjectV2Roles! }
input UpdateProjectV2CollaboratorsInput { projectId: ID!, collaborators: [ProjectV2Collaborator!]!, clientMutationId: String }
union ProjectV2Actor = User | Team | Bot
type ProjectV2ActorEdge { cursor: String!, node: ProjectV2Actor }
type ProjectV2ActorConnection { edges: [ProjectV2ActorEdge], nodes: [ProjectV2Actor], pageInfo: PageInfo!, totalCount: Int! }
type UpdateProjectV2CollaboratorsPayload { collaborators(first: Int, after: String, last: Int, before: String): ProjectV2ActorConnection, clientMutationId: String }
type DeleteProjectV2ViewPayload { projectV2View: ProjectV2View, clientMutationId: String }
input UpdateProjectV2ViewPositionInput { projectId: ID!, viewId: ID!, afterId: ID, clientMutationId: String }
type UpdateProjectV2ViewPositionPayload { projectV2View: ProjectV2View, clientMutationId: String }
input AddProjectV2ItemByIdInput { projectId: ID!, contentId: ID!, clientMutationId: String }
type AddProjectV2ItemByIdPayload { item: ProjectV2Item, clientMutationId: String }
input AddProjectV2DraftIssueInput { projectId: ID!, title: String!, body: String, assigneeIds: [ID!], clientMutationId: String }
type AddProjectV2DraftIssuePayload { projectItem: ProjectV2Item, clientMutationId: String }
input UpdateProjectV2DraftIssueInput { draftIssueId: ID!, title: String, body: String, assigneeIds: [ID!], clientMutationId: String }
type UpdateProjectV2DraftIssuePayload { draftIssue: DraftIssue, clientMutationId: String }
input ProjectV2FieldValue { text: String, number: Float, date: Date, singleSelectOptionId: String, iterationId: String }
input UpdateProjectV2ItemFieldValueInput { projectId: ID!, itemId: ID!, fieldId: ID!, value: ProjectV2FieldValue!, clientMutationId: String }
type UpdateProjectV2ItemFieldValuePayload { projectV2Item: ProjectV2Item, clientMutationId: String }
input ClearProjectV2ItemFieldValueInput { projectId: ID!, itemId: ID!, fieldId: ID!, clientMutationId: String }
type ClearProjectV2ItemFieldValuePayload { projectV2Item: ProjectV2Item, clientMutationId: String }
input UpdateProjectV2ItemPositionInput { projectId: ID!, itemId: ID!, afterId: ID, clientMutationId: String }
type UpdateProjectV2ItemPositionPayload { items(first: Int, after: String, last: Int, before: String): ProjectV2ItemConnection, clientMutationId: String }
input DeleteProjectV2ItemInput { projectId: ID!, itemId: ID!, clientMutationId: String }
type DeleteProjectV2ItemPayload { deletedItemId: ID, clientMutationId: String }
input ArchiveProjectV2ItemInput { projectId: ID!, itemId: ID!, clientMutationId: String }
type ArchiveProjectV2ItemPayload { item: ProjectV2Item, clientMutationId: String }
input UnarchiveProjectV2ItemInput { projectId: ID!, itemId: ID!, clientMutationId: String }
type UnarchiveProjectV2ItemPayload { item: ProjectV2Item, clientMutationId: String }
input LinkProjectV2ToRepositoryInput { projectId: ID!, repositoryId: ID!, clientMutationId: String }
type LinkProjectV2ToRepositoryPayload { repository: Repository, clientMutationId: String }
input UnlinkProjectV2FromRepositoryInput { projectId: ID!, repositoryId: ID!, clientMutationId: String }
type UnlinkProjectV2FromRepositoryPayload { repository: Repository, clientMutationId: String }

interface Node { id: ID! }

interface Actor {
  login: String!
  avatarUrl(size: Int): URI!
  url: URI!
  resourcePath: URI!
}

interface RepositoryOwner {
  id: ID!
  login: String!
  avatarUrl(size: Int): URI!
  url: URI!
  resourcePath: URI!
  repositories(first: Int, after: String, last: Int, before: String, privacy: RepositoryPrivacy, isFork: Boolean, ownerAffiliations: [RepositoryAffiliation], orderBy: RepositoryOrder): RepositoryConnection!
}

enum RepositoryPrivacy { PUBLIC PRIVATE }
enum RepositoryAffiliation { OWNER COLLABORATOR ORGANIZATION_MEMBER }
enum RepositoryOrderField { CREATED_AT UPDATED_AT PUSHED_AT NAME STARGAZERS }
input RepositoryOrder { field: RepositoryOrderField!, direction: OrderDirection! }
type RepositoryEdge { cursor: String!, node: Repository }
type RepositoryConnection { nodes: [Repository], edges: [RepositoryEdge], totalCount: Int!, pageInfo: PageInfo! }

type User implements Node & Actor & RepositoryOwner & ProjectV2Owner {
  id: ID!
  databaseId: Int
  login: String!
  name: String
  avatarUrl(size: Int): URI!
  url: URI!
  resourcePath: URI!
  repositories(first: Int, after: String, last: Int, before: String, privacy: RepositoryPrivacy, isFork: Boolean, ownerAffiliations: [RepositoryAffiliation], orderBy: RepositoryOrder): RepositoryConnection!
  projectV2(number: Int!): ProjectV2
  projectsV2(first: Int, after: String, last: Int, before: String, query: String, orderBy: ProjectV2Order, minPermissionLevel: ProjectV2PermissionLevel = READ): ProjectV2Connection!
}

type Bot implements Node & Actor & RepositoryOwner {
  id: ID!
  databaseId: Int
  login: String!
  "githost: who this agent acts for (REST's agent_owner), as kept when it acted; null where not kept."
  agentOwner: Actor
  avatarUrl(size: Int): URI!
  url: URI!
  resourcePath: URI!
  "An agent owns none: what it makes is its owner's."
  repositories(first: Int, after: String, last: Int, before: String, privacy: RepositoryPrivacy, isFork: Boolean, ownerAffiliations: [RepositoryAffiliation], orderBy: RepositoryOrder): RepositoryConnection!
}

type Organization implements Node & Actor & RepositoryOwner & ProjectV2Owner {
  id: ID!
  databaseId: Int
  login: String!
  name: String
  avatarUrl(size: Int): URI!
  url: URI!
  resourcePath: URI!
  repositories(first: Int, after: String, last: Int, before: String, privacy: RepositoryPrivacy, isFork: Boolean, ownerAffiliations: [RepositoryAffiliation], orderBy: RepositoryOrder): RepositoryConnection!
  projectV2(number: Int!): ProjectV2
  projectsV2(first: Int, after: String, last: Int, before: String, query: String, orderBy: ProjectV2Order, minPermissionLevel: ProjectV2PermissionLevel = READ): ProjectV2Connection!
  "githost: whether the viewer may make Projects here (an org's members may)."
  viewerCanCreateProjects: Boolean!
}

type Team implements Node {
  id: ID!
  name: String!
  slug: String!
  organization: Organization!
}

type PageInfo {
  hasNextPage: Boolean!
  hasPreviousPage: Boolean!
  startCursor: String
  endCursor: String
}

enum RepositoryVisibility { PRIVATE PUBLIC INTERNAL }
enum RepositoryPermission { ADMIN MAINTAIN WRITE TRIAGE READ }

type Ref implements Node {
  id: ID!
  name: String!
  prefix: String!
  "The rule that protects it: asked of a pull request's baseRef."
  branchProtectionRule: BranchProtectionRule
  "This branch, as the base, compared with another of the repository's branches."
  compare(headRef: String!): Comparison
}
type BranchProtectionRule { requiresStrictStatusChecks: Boolean!, requiredApprovingReviewCount: Int }

enum ComparisonStatus { DIVERGED AHEAD BEHIND IDENTICAL }
type Comparison { aheadBy: Int!, behindBy: Int!, status: ComparisonStatus! }

type Repository implements Node {
  mergeQueue(branch: String): MergeQueue
  "The Projects linked to it that the caller may see."
  projectsV2(first: Int, after: String, last: Int, before: String, query: String, orderBy: ProjectV2Order, minPermissionLevel: ProjectV2PermissionLevel = READ): ProjectV2Connection!
  id: ID!
  databaseId: Int
  name: String!
  nameWithOwner: String!
  owner: RepositoryOwner!
  description: String
  url: URI!
  sshUrl: String!
  isPrivate: Boolean!
  isFork: Boolean!
  isArchived: Boolean!
  visibility: RepositoryVisibility!
  hasIssuesEnabled: Boolean!
  hasWikiEnabled: Boolean!
  hasProjectsEnabled: Boolean!
  viewerPermission: RepositoryPermission
  defaultBranchRef: Ref
  parent: Repository
  mergeCommitAllowed: Boolean!
  rebaseMergeAllowed: Boolean!
  squashMergeAllowed: Boolean!
  createdAt: DateTime!
  pushedAt: DateTime
  updatedAt: DateTime!
  issue(number: Int!): Issue
  pullRequest(number: Int!): PullRequest
  issueOrPullRequest(number: Int!): IssueOrPullRequest
  issues(first: Int, after: String, last: Int, before: String, orderBy: IssueOrder, states: [IssueState!], labels: [String!], filterBy: IssueFilters): IssueConnection!
  pullRequests(first: Int, after: String, last: Int, before: String, orderBy: IssueOrder, states: [PullRequestState!], labels: [String!], headRefName: String, baseRefName: String): PullRequestConnection!
  labels(first: Int, after: String, last: Int, before: String, orderBy: LabelOrder, query: String): LabelConnection
  "Who may be assigned: its people with triage or more, by login (gh on an Enterprise host asks it)."
  assignableUsers(first: Int, after: String, last: Int, before: String, query: String): UserConnection!
  milestones(first: Int, after: String, last: Int, before: String, states: [MilestoneState!]): MilestoneConnection
  "Newest first (CREATED_AT DESC): drafts only to a writer."
  releases(first: Int, after: String, last: Int, before: String, orderBy: ReleaseOrder): ReleaseConnection!
  release(tagName: String!): Release
  latestRelease: Release
}

enum ReleaseOrderField { CREATED_AT NAME }
input ReleaseOrder { field: ReleaseOrderField!, direction: OrderDirection! }
type Release implements Node {
  id: ID!
  databaseId: Int
  name: String
  tagName: String!
  description: String
  isDraft: Boolean!
  isPrerelease: Boolean!
  isLatest: Boolean!
  createdAt: DateTime!
  publishedAt: DateTime
  url: URI!
  resourcePath: URI!
}
type ReleaseEdge { cursor: String!, node: Release }
type ReleaseConnection { nodes: [Release], edges: [ReleaseEdge], totalCount: Int!, pageInfo: PageInfo! }

union IssueOrPullRequest = Issue | PullRequest

enum IssueState { OPEN CLOSED }
enum IssueStateReason { COMPLETED NOT_PLANNED REOPENED DUPLICATE }
enum IssueClosedStateReason { COMPLETED NOT_PLANNED DUPLICATE }
enum PullRequestState { OPEN CLOSED MERGED }
enum IssueOrderField { CREATED_AT UPDATED_AT COMMENTS }
enum OrderDirection { ASC DESC }
input IssueOrder { field: IssueOrderField!, direction: OrderDirection! }
input IssueFilters {
  assignee: String
  createdBy: String
  mentioned: String
  labels: [String!]
  milestone: String
  states: [IssueState!]
  since: DateTime
  viewerSubscribed: Boolean
}

enum CommentAuthorAssociation { MEMBER OWNER MANNEQUIN COLLABORATOR CONTRIBUTOR FIRST_TIME_CONTRIBUTOR FIRST_TIMER NONE }
enum ReactionContent { THUMBS_UP THUMBS_DOWN LAUGH HOORAY CONFUSED HEART ROCKET EYES }

type ReactingUserConnection { totalCount: Int! }
type ReactionGroup {
  content: ReactionContent!
  users(first: Int, after: String, last: Int, before: String): ReactingUserConnection!
  viewerHasReacted: Boolean!
}

type Label implements Node {
  id: ID!
  name: String!
  description: String
  color: String!
}
type LabelConnection { nodes: [Label], totalCount: Int!, pageInfo: PageInfo! }
enum LabelOrderField { NAME CREATED_AT }
input LabelOrder { field: LabelOrderField!, direction: OrderDirection! }

type Milestone implements Node {
  id: ID!
  number: Int!
  title: String!
  description: String
  dueOn: DateTime
  state: String!
  url: URI!
}

type UserConnection { nodes: [User], totalCount: Int!, pageInfo: PageInfo! }
enum MilestoneState { OPEN CLOSED }
type MilestoneConnection { nodes: [Milestone], totalCount: Int!, pageInfo: PageInfo! }
union Assignee = User | Bot | Organization
type AssigneeConnection { nodes: [Assignee], totalCount: Int!, pageInfo: PageInfo! }

type IssueType implements Node { id: ID!, name: String!, description: String, color: String!, isEnabled: Boolean! }
type IssueDependenciesSummary { blockedBy: Int!, blocking: Int!, totalBlockedBy: Int!, totalBlocking: Int! }
enum IssueDependencyOrderField { CREATED_AT DEPENDENCY_ADDED_AT }
input IssueDependencyOrder { direction: OrderDirection!, field: IssueDependencyOrderField! }
type SubIssuesSummary { total: Int!, completed: Int!, percentCompleted: Int! }

# ---- Projects (GitHub's Projects v2: docs.github.com/graphql, ProjectV2 and its parts) ----
interface ProjectV2Owner {
  id: ID!
  projectV2(number: Int!): ProjectV2
  projectsV2(first: Int, after: String, last: Int, before: String, query: String, orderBy: ProjectV2Order, minPermissionLevel: ProjectV2PermissionLevel = READ): ProjectV2Connection!
}
enum ProjectV2PermissionLevel { READ WRITE ADMIN }
enum ProjectV2OrderField { TITLE NUMBER UPDATED_AT CREATED_AT }
input ProjectV2Order { field: ProjectV2OrderField!, direction: OrderDirection! }
type ProjectV2 implements Node & Closable & Updatable {
  id: ID!
  databaseId: Int
  fullDatabaseId: String
  number: Int!
  title: String!
  shortDescription: String
  readme: String
  public: Boolean!
  closed: Boolean!
  closedAt: DateTime
  createdAt: DateTime!
  updatedAt: DateTime!
  template: Boolean!
  url: URI!
  resourcePath: URI!
  owner: ProjectV2Owner!
  creator: Actor
  viewerCanUpdate: Boolean!
  viewerCanClose: Boolean!
  viewerCanReopen: Boolean!
  field(name: String!): ProjectV2FieldConfiguration
  fields(first: Int, after: String, last: Int, before: String, orderBy: ProjectV2FieldOrder): ProjectV2FieldConfigurationConnection!
  items(first: Int, after: String, last: Int, before: String, archivedStates: [ProjectV2ItemArchivedState!] = [NOT_ARCHIVED], orderBy: ProjectV2ItemOrder, query: String = ""): ProjectV2ItemConnection!
  view(number: Int!): ProjectV2View
  views(first: Int, after: String, last: Int, before: String, orderBy: ProjectV2ViewOrder = {field: POSITION, direction: ASC}): ProjectV2ViewConnection!
  workflow(number: Int!): ProjectV2Workflow
  workflows(first: Int, after: String, last: Int, before: String, orderBy: ProjectV2WorkflowOrder = {field: NAME, direction: ASC}): ProjectV2WorkflowConnection!
}
enum ProjectV2WorkflowsOrderField { CREATED_AT NAME NUMBER UPDATED_AT }
input ProjectV2WorkflowOrder { field: ProjectV2WorkflowsOrderField!, direction: OrderDirection! }
type ProjectV2Workflow implements Node {
  id: ID!
  databaseId: Int
  fullDatabaseId: String
  number: Int!
  name: String!
  enabled: Boolean!
  createdAt: DateTime!
  updatedAt: DateTime!
  project: ProjectV2!
}
type ProjectV2WorkflowEdge { cursor: String!, node: ProjectV2Workflow }
type ProjectV2WorkflowConnection { nodes: [ProjectV2Workflow], edges: [ProjectV2WorkflowEdge], totalCount: Int!, pageInfo: PageInfo! }
enum ProjectV2ViewLayout { BOARD_LAYOUT ROADMAP_LAYOUT TABLE_LAYOUT }
enum ProjectV2ViewOrderField { CREATED_AT NAME POSITION }
input ProjectV2ViewOrder { field: ProjectV2ViewOrderField!, direction: OrderDirection! }
type ProjectV2SortByField { field: ProjectV2FieldConfiguration!, direction: OrderDirection! }
type ProjectV2SortByFieldEdge { cursor: String!, node: ProjectV2SortByField }
type ProjectV2SortByFieldConnection { nodes: [ProjectV2SortByField], edges: [ProjectV2SortByFieldEdge], totalCount: Int!, pageInfo: PageInfo! }
type ProjectV2ViewConfiguration { visibleFields(first: Int, after: String, last: Int, before: String): ProjectV2FieldConfigurationConnection! }
"""
GitHub's visibleFieldIds, and what GitHub's view keeps that its API can't set: grouping, columns
and sort under the names ProjectV2View reads them by, and githost's slice, sums, roadmap and board
columns. Each omitted leaves it (create: the layout's default); [] clears a list, null the slice.
"""
input ProjectV2ViewConfigurationInput {
  visibleFieldIds: [ID!]
  groupByFieldIds: [ID!]
  verticalGroupByFieldIds: [ID!]
  sortByFields: [ProjectV2SortByFieldInput!]
  sliceByFieldId: ID
  fieldSums: ProjectV2FieldSumsInput
  roadmap: ProjectV2RoadmapInput
  columns: ProjectV2ColumnsInput
}
input ProjectV2SortByFieldInput { fieldId: ID!, direction: OrderDirection! }
"A group head's sums: these number fields' totals, and the item count when count is true."
input ProjectV2FieldSumsInput { fieldIds: [ID!]!, count: Boolean! }
type ProjectV2FieldSums { fields: [ProjectV2FieldConfiguration!]!, count: Boolean! }
enum ProjectV2RoadmapZoom { MONTH QUARTER YEAR }
enum ProjectV2RoadmapMarkerKind { ITERATION MILESTONE DATE }
"A roadmap's settings: its start and target fields (date or iteration), zoom and marker lines (a field for ITERATION and DATE)."
input ProjectV2RoadmapInput { startFieldId: ID, targetFieldId: ID, zoom: ProjectV2RoadmapZoom!, markers: [ProjectV2RoadmapMarkerInput!] }
input ProjectV2RoadmapMarkerInput { kind: ProjectV2RoadmapMarkerKind!, fieldId: ID }
type ProjectV2RoadmapMarker { kind: ProjectV2RoadmapMarkerKind!, field: ProjectV2FieldConfiguration }
type ProjectV2Roadmap { startField: ProjectV2FieldConfiguration, targetField: ProjectV2FieldConfiguration, zoom: ProjectV2RoadmapZoom!, markers: [ProjectV2RoadmapMarker!]! }
"A board's columns: advisory limits by option id, and the columns hidden (none: the No <field> column)."
input ProjectV2ColumnsInput { limits: [ProjectV2ColumnLimitInput!], hidden: [String!] }
input ProjectV2ColumnLimitInput { optionId: String!, limit: Int! }
type ProjectV2ColumnLimit { optionId: String!, limit: Int! }
type ProjectV2Columns { limits: [ProjectV2ColumnLimit!]!, hidden: [String!]! }
type ProjectV2View implements Node {
  id: ID!
  databaseId: Int
  fullDatabaseId: String
  number: Int!
  name: String!
  layout: ProjectV2ViewLayout!
  filter: String
  createdAt: DateTime!
  updatedAt: DateTime!
  project: ProjectV2!
  configuration: ProjectV2ViewConfiguration!
  fields(first: Int, after: String, last: Int, before: String, orderBy: ProjectV2FieldOrder = {field: POSITION, direction: ASC}): ProjectV2FieldConfigurationConnection
  groupByFields(first: Int, after: String, last: Int, before: String, orderBy: ProjectV2FieldOrder = {field: POSITION, direction: ASC}): ProjectV2FieldConfigurationConnection
  verticalGroupByFields(first: Int, after: String, last: Int, before: String, orderBy: ProjectV2FieldOrder = {field: POSITION, direction: ASC}): ProjectV2FieldConfigurationConnection
  sortByFields(first: Int, after: String, last: Int, before: String): ProjectV2SortByFieldConnection
  "githost's: the field it's sliced by, or null."
  sliceByField: ProjectV2FieldConfiguration
  "githost's: what its group heads sum."
  fieldSums: ProjectV2FieldSums!
  "githost's: a roadmap's settings (any layout keeps them)."
  roadmap: ProjectV2Roadmap!
  "githost's: a board's column limits and hidden columns."
  columns: ProjectV2Columns!
}
type ProjectV2ViewEdge { cursor: String!, node: ProjectV2View }
type ProjectV2ViewConnection { nodes: [ProjectV2View], edges: [ProjectV2ViewEdge], totalCount: Int!, pageInfo: PageInfo! }
interface Closable { closed: Boolean!, closedAt: DateTime, viewerCanClose: Boolean!, viewerCanReopen: Boolean! }
interface Updatable { viewerCanUpdate: Boolean! }
type ProjectV2Edge { cursor: String!, node: ProjectV2 }
type ProjectV2Connection { nodes: [ProjectV2], edges: [ProjectV2Edge], totalCount: Int!, pageInfo: PageInfo! }
enum ProjectV2FieldOrderField { POSITION CREATED_AT NAME }
input ProjectV2FieldOrder { field: ProjectV2FieldOrderField!, direction: OrderDirection }
enum ProjectV2ItemOrderField { POSITION }
input ProjectV2ItemOrder { field: ProjectV2ItemOrderField!, direction: OrderDirection! }
enum ProjectV2ItemArchivedState { ARCHIVED NOT_ARCHIVED }
enum ProjectV2ItemType { DRAFT_ISSUE ISSUE PULL_REQUEST REDACTED }
enum ProjectV2FieldType { ASSIGNEES CLOSED CREATED DATE ISSUE_TYPE ITERATION LABELS LINKED_PULL_REQUESTS MILESTONE MULTI_SELECT NUMBER PARENT_ISSUE REPOSITORY REVIEWERS SINGLE_SELECT SUB_ISSUES_PROGRESS TEXT TITLE TRACKED_BY TRACKS UPDATED }
enum ProjectV2CustomFieldType { DATE ITERATION MULTI_SELECT NUMBER SINGLE_SELECT TEXT }
enum ProjectV2SingleSelectFieldOptionColor { BLUE GRAY GREEN ORANGE PINK PURPLE RED YELLOW }
interface ProjectV2FieldCommon {
  id: ID!
  databaseId: Int
  name: String!
  dataType: ProjectV2FieldType!
  project: ProjectV2!
  createdAt: DateTime!
  updatedAt: DateTime!
}
type ProjectV2Field implements Node & ProjectV2FieldCommon {
  id: ID!
  databaseId: Int
  name: String!
  dataType: ProjectV2FieldType!
  project: ProjectV2!
  createdAt: DateTime!
  updatedAt: DateTime!
}
type ProjectV2SingleSelectFieldOption { id: String!, name: String!, nameHTML: String!, color: ProjectV2SingleSelectFieldOptionColor!, description: String!, descriptionHTML: String! }
type ProjectV2SingleSelectField implements Node & ProjectV2FieldCommon {
  id: ID!
  databaseId: Int
  name: String!
  dataType: ProjectV2FieldType!
  project: ProjectV2!
  createdAt: DateTime!
  updatedAt: DateTime!
  options(names: [String!]): [ProjectV2SingleSelectFieldOption!]!
}
type ProjectV2IterationFieldIteration { id: String!, title: String!, titleHTML: String!, startDate: Date!, duration: Int! }
type ProjectV2IterationFieldConfiguration { duration: Int!, startDay: Int!, iterations: [ProjectV2IterationFieldIteration!]!, completedIterations: [ProjectV2IterationFieldIteration!]! }
type ProjectV2IterationField implements Node & ProjectV2FieldCommon {
  id: ID!
  databaseId: Int
  name: String!
  dataType: ProjectV2FieldType!
  project: ProjectV2!
  createdAt: DateTime!
  updatedAt: DateTime!
  configuration: ProjectV2IterationFieldConfiguration!
}
union ProjectV2FieldConfiguration = ProjectV2Field | ProjectV2IterationField | ProjectV2SingleSelectField
type ProjectV2FieldConfigurationEdge { cursor: String!, node: ProjectV2FieldConfiguration }
type ProjectV2FieldConfigurationConnection { nodes: [ProjectV2FieldConfiguration], edges: [ProjectV2FieldConfigurationEdge], totalCount: Int!, pageInfo: PageInfo! }

type DraftIssue implements Node {
  id: ID!
  title: String!
  body: String!
  bodyText: String!
  createdAt: DateTime!
  updatedAt: DateTime!
  creator: Actor
  assignees(first: Int, after: String, last: Int, before: String): UserConnection!
}
union ProjectV2ItemContent = DraftIssue | Issue | PullRequest
type ProjectV2Item implements Node {
  id: ID!
  databaseId: Int
  fullDatabaseId: String
  type: ProjectV2ItemType!
  isArchived: Boolean!
  createdAt: DateTime!
  updatedAt: DateTime!
  creator: Actor
  project: ProjectV2!
  content: ProjectV2ItemContent
  fieldValueByName(name: String!): ProjectV2ItemFieldValue
  fieldValues(first: Int, after: String, last: Int, before: String): ProjectV2ItemFieldValueConnection!
}
type ProjectV2ItemEdge { cursor: String!, node: ProjectV2Item }
type ProjectV2ItemConnection { nodes: [ProjectV2Item], edges: [ProjectV2ItemEdge], totalCount: Int!, pageInfo: PageInfo! }

type ProjectV2ItemFieldTextValue implements Node { id: ID!, text: String, field: ProjectV2FieldConfiguration!, item: ProjectV2Item!, createdAt: DateTime!, updatedAt: DateTime! }
type ProjectV2ItemFieldNumberValue implements Node { id: ID!, number: Float, field: ProjectV2FieldConfiguration!, item: ProjectV2Item!, createdAt: DateTime!, updatedAt: DateTime! }
type ProjectV2ItemFieldDateValue implements Node { id: ID!, date: Date, field: ProjectV2FieldConfiguration!, item: ProjectV2Item!, createdAt: DateTime!, updatedAt: DateTime! }
type ProjectV2ItemFieldSingleSelectValue implements Node { id: ID!, optionId: String, name: String, nameHTML: String, color: ProjectV2SingleSelectFieldOptionColor!, description: String, descriptionHTML: String, field: ProjectV2FieldConfiguration!, item: ProjectV2Item!, createdAt: DateTime!, updatedAt: DateTime! }
type ProjectV2ItemFieldIterationValue implements Node { id: ID!, iterationId: String!, title: String!, titleHTML: String!, startDate: Date!, duration: Int!, field: ProjectV2FieldConfiguration!, item: ProjectV2Item!, createdAt: DateTime!, updatedAt: DateTime! }
type ProjectV2ItemFieldLabelValue { labels(first: Int, after: String, last: Int, before: String): LabelConnection, field: ProjectV2FieldConfiguration! }
type ProjectV2ItemFieldUserValue { users(first: Int, after: String, last: Int, before: String): UserConnection, field: ProjectV2FieldConfiguration! }
type ProjectV2ItemFieldMilestoneValue { milestone: Milestone, field: ProjectV2FieldConfiguration! }
type ProjectV2ItemFieldRepositoryValue { repository: Repository, field: ProjectV2FieldConfiguration! }
type ProjectV2ItemFieldPullRequestValue { pullRequests(first: Int, after: String, last: Int, before: String): PullRequestConnection, field: ProjectV2FieldConfiguration! }
type ProjectV2ItemFieldReviewerValue { reviewers(first: Int, after: String, last: Int, before: String): RequestedReviewerConnection, field: ProjectV2FieldConfiguration! }
union ProjectV2ItemFieldValue = ProjectV2ItemFieldDateValue | ProjectV2ItemFieldIterationValue | ProjectV2ItemFieldLabelValue | ProjectV2ItemFieldMilestoneValue | ProjectV2ItemFieldNumberValue | ProjectV2ItemFieldPullRequestValue | ProjectV2ItemFieldRepositoryValue | ProjectV2ItemFieldReviewerValue | ProjectV2ItemFieldSingleSelectValue | ProjectV2ItemFieldTextValue | ProjectV2ItemFieldUserValue
type ProjectV2ItemFieldValueEdge { cursor: String!, node: ProjectV2ItemFieldValue }
type ProjectV2ItemFieldValueConnection { nodes: [ProjectV2ItemFieldValue], edges: [ProjectV2ItemFieldValueEdge], totalCount: Int!, pageInfo: PageInfo! }


type IssueComment implements Node {
  id: ID!
  databaseId: Int
  author: Actor
  authorAssociation: CommentAuthorAssociation!
  body: String!
  bodyText: String!
  createdAt: DateTime!
  updatedAt: DateTime!
  includesCreatedEdit: Boolean!
  isMinimized: Boolean!
  minimizedReason: String
  reactionGroups: [ReactionGroup!]
  url: URI!
  viewerDidAuthor: Boolean!
}
type IssueCommentEdge { cursor: String!, node: IssueComment }
type IssueCommentConnection { nodes: [IssueComment], edges: [IssueCommentEdge], totalCount: Int!, pageInfo: PageInfo! }

type Issue implements Node & UniformResourceLocatable & Lockable {
  resourcePath: URI!
  id: ID!
  databaseId: Int
  fullDatabaseId: String
  number: Int!
  title: String!
  body: String!
  url: URI!
  state: IssueState!
  stateReason: IssueStateReason
  closed: Boolean!
  closedAt: DateTime
  createdAt: DateTime!
  updatedAt: DateTime!
  author: Actor
  authorAssociation: CommentAuthorAssociation!
  locked: Boolean!
  activeLockReason: LockReason
  repository: Repository!
  milestone: Milestone
  assignees(first: Int, after: String, last: Int, before: String): UserConnection!
  assignedActors(first: Int, after: String, last: Int, before: String): AssigneeConnection!
  labels(first: Int, after: String, last: Int, before: String): LabelConnection
  comments(first: Int, after: String, last: Int, before: String): IssueCommentConnection!
  reactionGroups: [ReactionGroup!]
  issueType: IssueType
  parent: Issue
  subIssues(first: Int, after: String, last: Int, before: String): IssueConnection!
  subIssuesSummary: SubIssuesSummary!
  blockedBy(first: Int, after: String, last: Int, before: String, orderBy: IssueDependencyOrder = {field: DEPENDENCY_ADDED_AT, direction: DESC}): IssueConnection!
  blocking(first: Int, after: String, last: Int, before: String, orderBy: IssueDependencyOrder = {field: DEPENDENCY_ADDED_AT, direction: DESC}): IssueConnection!
  issueDependenciesSummary: IssueDependenciesSummary!
  projectItems(first: Int, after: String, last: Int, before: String, includeArchived: Boolean = true): ProjectV2ItemConnection!
  viewerDidAuthor: Boolean!
}
type IssueEdge { cursor: String!, node: Issue }
type IssueConnection { nodes: [Issue], edges: [IssueEdge], totalCount: Int!, pageInfo: PageInfo! }

enum MergeableState { MERGEABLE CONFLICTING UNKNOWN }
enum MergeStateStatus { BEHIND BLOCKED CLEAN DIRTY DRAFT HAS_HOOKS UNKNOWN UNSTABLE }
enum PullRequestMergeMethod { MERGE SQUASH REBASE }
enum PullRequestReviewState { PENDING COMMENTED APPROVED CHANGES_REQUESTED DISMISSED }
enum PullRequestReviewEvent { COMMENT APPROVE REQUEST_CHANGES DISMISS }

type AutoMergeRequest {
  authorEmail: String
  commitBody: String
  commitHeadline: String
  mergeMethod: PullRequestMergeMethod!
  enabledAt: DateTime
  enabledBy: Actor
  pullRequest: PullRequest!
}

union RequestedReviewer = User | Bot | Team
type RequestedReviewerConnection { nodes: [RequestedReviewer], totalCount: Int!, pageInfo: PageInfo! }
type ReviewRequest implements Node { id: ID!, requestedReviewer: RequestedReviewer, asCodeOwner: Boolean! }
type ReviewRequestConnection { nodes: [ReviewRequest], totalCount: Int!, pageInfo: PageInfo! }

type PullRequestReview implements Node {
  id: ID!
  databaseId: Int
  author: Actor
  authorAssociation: CommentAuthorAssociation!
  body: String!
  state: PullRequestReviewState!
  submittedAt: DateTime
  createdAt: DateTime!
  commit: Commit
  includesCreatedEdit: Boolean!
  reactionGroups: [ReactionGroup!]
  url: URI!
  "githost: who delegated the decision this review answered, in order (REST's delegated_by); empty when made directly."
  delegatedBy: [Actor!]!
}
type PullRequestReviewConnection { nodes: [PullRequestReview], totalCount: Int!, pageInfo: PageInfo! }

enum StatusState { EXPECTED ERROR FAILURE PENDING SUCCESS }
enum CheckStatusState { REQUESTED QUEUED IN_PROGRESS COMPLETED WAITING PENDING }
"A check run's conclusion once it has one, else its status."
enum CheckRunState { ACTION_REQUIRED CANCELLED COMPLETED FAILURE IN_PROGRESS NEUTRAL PENDING QUEUED SKIPPED STALE STARTUP_FAILURE SUCCESS TIMED_OUT WAITING }
enum CheckConclusionState { ACTION_REQUIRED TIMED_OUT CANCELLED FAILURE SUCCESS NEUTRAL SKIPPED STARTUP_FAILURE STALE }

type Workflow implements Node { id: ID!, name: String! }
type WorkflowRun implements Node {
  id: ID!
  databaseId: Int
  event: String!
  runNumber: Int!
  url: URI!
  workflow: Workflow!
}
type CheckSuite implements Node { id: ID!, workflowRun: WorkflowRun }

type CheckRun implements Node {
  id: ID!
  databaseId: Int
  name: String!
  status: CheckStatusState!
  conclusion: CheckConclusionState
  startedAt: DateTime
  completedAt: DateTime
  detailsUrl: URI
  checkSuite: CheckSuite!
  isRequired(pullRequestId: ID, pullRequestNumber: Int): Boolean!
}
type StatusContext implements Node {
  id: ID!
  context: String!
  state: StatusState!
  targetUrl: URI
  description: String
  createdAt: DateTime!
  isRequired(pullRequestId: ID, pullRequestNumber: Int): Boolean!
}
union StatusCheckRollupContext = CheckRun | StatusContext
type CheckRunCountByState { state: CheckRunState!, count: Int! }
type StatusContextCountByState { state: StatusState!, count: Int! }
type StatusCheckRollupContextConnection {
  nodes: [StatusCheckRollupContext]
  totalCount: Int!
  pageInfo: PageInfo!
  checkRunCount: Int!
  checkRunCountsByState: [CheckRunCountByState!]
  statusContextCount: Int!
  statusContextCountsByState: [StatusContextCountByState!]
}
type StatusCheckRollup implements Node {
  id: ID!
  state: StatusState!
  contexts(first: Int, after: String, last: Int, before: String): StatusCheckRollupContextConnection!
}

type Commit implements Node {
  id: ID!
  oid: GitObjectID!
  abbreviatedOid: String!
  url: URI!
  statusCheckRollup: StatusCheckRollup
  "Answered on a pull request's commits (its list of at most 250)."
  message: String!
  messageHeadline: String!
  messageBody: String!
  committedDate: DateTime!
  authoredDate: DateTime!
  author: GitActor
  committer: GitActor
  "Its author, then each Co-authored-by trailer's."
  authors(first: Int, after: String, last: Int, before: String): GitActorConnection!
}
type GitActor { name: String, email: String, date: DateTime, user: User, avatarUrl(size: Int): URI! }
type GitActorEdge { cursor: String!, node: GitActor }
type GitActorConnection { nodes: [GitActor], edges: [GitActorEdge], totalCount: Int!, pageInfo: PageInfo! }
type PullRequestCommit implements Node { id: ID!, commit: Commit!, url: URI! }
type PullRequestCommitConnection { nodes: [PullRequestCommit], totalCount: Int, pageInfo: PageInfo! }

type PullRequest implements Node & UniformResourceLocatable & Lockable {
  resourcePath: URI!
  id: ID!
  databaseId: Int
  fullDatabaseId: String
  number: Int!
  title: String!
  body: String!
  url: URI!
  state: PullRequestState!
  closed: Boolean!
  merged: Boolean!
  mergedAt: DateTime
  mergedBy: Actor
  closedAt: DateTime
  createdAt: DateTime!
  updatedAt: DateTime!
  author: Actor
  authorAssociation: CommentAuthorAssociation!
  locked: Boolean!
  activeLockReason: LockReason
  repository: Repository!
  milestone: Milestone
  assignees(first: Int, after: String, last: Int, before: String): UserConnection!
  assignedActors(first: Int, after: String, last: Int, before: String): AssigneeConnection!
  labels(first: Int, after: String, last: Int, before: String): LabelConnection
  comments(first: Int, after: String, last: Int, before: String): IssueCommentConnection!
  reactionGroups: [ReactionGroup!]
  projectItems(first: Int, after: String, last: Int, before: String, includeArchived: Boolean = true): ProjectV2ItemConnection!
  viewerDidAuthor: Boolean!
  isDraft: Boolean!
  maintainerCanModify: Boolean!
  baseRef: Ref
  baseRefName: String!
  headRefName: String!
  headRefOid: GitObjectID!
  baseRefOid: GitObjectID!
  isCrossRepository: Boolean!
  headRepository: Repository
  headRepositoryOwner: RepositoryOwner
  mergeable: MergeableState!
  mergeStateStatus: MergeStateStatus!
  isInMergeQueue: Boolean!
  isMergeQueueEnabled: Boolean!
  mergeQueue: MergeQueue
  mergeQueueEntry: MergeQueueEntry
  additions: Int
  deletions: Int
  changedFiles: Int
  autoMergeRequest: AutoMergeRequest
  reviewDecision: PullRequestReviewDecision
  commits(first: Int, after: String, last: Int, before: String): PullRequestCommitConnection!
  reviewRequests(first: Int, after: String, last: Int, before: String): ReviewRequestConnection
  reviews(first: Int, after: String, last: Int, before: String): PullRequestReviewConnection
  latestReviews(first: Int, after: String, last: Int, before: String): PullRequestReviewConnection
  "Its head against its merge base with its base: at most 3,000."
  files(first: Int, after: String, last: Int, before: String): PullRequestChangedFileConnection
}
enum PatchStatus { ADDED CHANGED COPIED DELETED MODIFIED RENAMED }
type PullRequestChangedFile { path: String!, additions: Int!, deletions: Int!, changeType: PatchStatus! }
type PullRequestChangedFileEdge { cursor: String!, node: PullRequestChangedFile }
type PullRequestChangedFileConnection { nodes: [PullRequestChangedFile], edges: [PullRequestChangedFileEdge], totalCount: Int!, pageInfo: PageInfo! }
enum PullRequestReviewDecision { CHANGES_REQUESTED APPROVED REVIEW_REQUIRED }
type PullRequestEdge { cursor: String!, node: PullRequest }
type PullRequestConnection { nodes: [PullRequest], edges: [PullRequestEdge], totalCount: Int!, pageInfo: PageInfo! }

input CreateRepositoryInput {
  name: String!
  ownerId: ID
  description: String
  visibility: RepositoryVisibility!
  template: Boolean
  homepageUrl: URI
  hasWikiEnabled: Boolean
  hasIssuesEnabled: Boolean
  teamId: ID
  clientMutationId: String
}
type CreateRepositoryPayload { clientMutationId: String, repository: Repository }

input CreateIssueInput {
  repositoryId: ID!
  title: String!
  body: String
  assigneeIds: [ID!]
  milestoneId: ID
  labelIds: [ID!]
  projectIds: [ID!]
  issueTypeId: ID
  issueTemplate: String
  clientMutationId: String
}
type CreateIssuePayload { clientMutationId: String, issue: Issue }

input AddCommentInput { subjectId: ID!, body: String!, clientMutationId: String }
type AddCommentPayload { clientMutationId: String, commentEdge: IssueCommentEdge, subject: Node }

input CloseIssueInput { issueId: ID!, stateReason: IssueClosedStateReason, duplicateIssueId: ID, clientMutationId: String }
type CloseIssuePayload { clientMutationId: String, issue: Issue }
input ReopenIssueInput { issueId: ID!, clientMutationId: String }
type ReopenIssuePayload { clientMutationId: String, issue: Issue }
input UpdateIssueInput {
  id: ID!
  title: String
  body: String
  assigneeIds: [ID!]
  milestoneId: ID
  labelIds: [ID!]
  state: IssueState
  projectIds: [ID!]
  issueTypeId: ID
  clientMutationId: String
}
type UpdateIssuePayload { clientMutationId: String, issue: Issue }
input AddBlockedByInput { issueId: ID!, blockingIssueId: ID!, clientMutationId: String }
type AddBlockedByPayload { blockingIssue: Issue, clientMutationId: String, issue: Issue }
input RemoveBlockedByInput { issueId: ID!, blockingIssueId: ID!, clientMutationId: String }
type RemoveBlockedByPayload { blockingIssue: Issue, clientMutationId: String, issue: Issue }
input AddSubIssueInput { issueId: ID!, subIssueId: ID, subIssueUrl: String, replaceParent: Boolean, clientMutationId: String }
type AddSubIssuePayload { clientMutationId: String, issue: Issue, subIssue: Issue }
input RemoveSubIssueInput { issueId: ID!, subIssueId: ID!, clientMutationId: String }
type RemoveSubIssuePayload { clientMutationId: String, issue: Issue, subIssue: Issue }
input ReprioritizeSubIssueInput { issueId: ID!, subIssueId: ID!, afterId: ID, beforeId: ID, clientMutationId: String }
type ReprioritizeSubIssuePayload { clientMutationId: String, issue: Issue }
input UpdateIssueIssueTypeInput { issueId: ID!, issueTypeId: ID, clientMutationId: String }
type UpdateIssueIssueTypePayload { clientMutationId: String, issue: Issue }
input UpdateIssueCommentInput { id: ID!, body: String!, clientMutationId: String }
type UpdateIssueCommentPayload { clientMutationId: String, issueComment: IssueComment }
input DeleteIssueCommentInput { id: ID!, clientMutationId: String }
type DeleteIssueCommentPayload { clientMutationId: String }
enum LockReason { OFF_TOPIC TOO_HEATED RESOLVED SPAM }
interface Lockable { activeLockReason: LockReason, locked: Boolean! }
input LockLockableInput { lockableId: ID!, lockReason: LockReason, clientMutationId: String }
type LockLockablePayload { clientMutationId: String, lockedRecord: Lockable }
input UnlockLockableInput { lockableId: ID!, clientMutationId: String }
type UnlockLockablePayload { clientMutationId: String, unlockedRecord: Lockable }
union Labelable = Issue | PullRequest
union Assignable = Issue | PullRequest
input AddLabelsToLabelableInput { labelableId: ID!, labelIds: [ID!]!, clientMutationId: String }
type AddLabelsToLabelablePayload { clientMutationId: String, labelable: Labelable }
input RemoveLabelsFromLabelableInput { labelableId: ID!, labelIds: [ID!]!, clientMutationId: String }
type RemoveLabelsFromLabelablePayload { clientMutationId: String, labelable: Labelable }
input ReplaceActorsForAssignableInput { assignableId: ID!, actorIds: [ID!], actorLogins: [String!], clientMutationId: String }
type ReplaceActorsForAssignablePayload { clientMutationId: String, assignable: Assignable }
input ReopenPullRequestInput { pullRequestId: ID!, clientMutationId: String }
type ReopenPullRequestPayload { clientMutationId: String, pullRequest: PullRequest }
input ConvertPullRequestToDraftInput { pullRequestId: ID!, clientMutationId: String }
type ConvertPullRequestToDraftPayload { clientMutationId: String, pullRequest: PullRequest }
input MarkPullRequestReadyForReviewInput { pullRequestId: ID!, clientMutationId: String }
type MarkPullRequestReadyForReviewPayload { clientMutationId: String, pullRequest: PullRequest }
enum PullRequestUpdateState { OPEN CLOSED }
input UpdatePullRequestInput {
  pullRequestId: ID!
  baseRefName: String
  title: String
  body: String
  state: PullRequestUpdateState
  maintainerCanModify: Boolean
  assigneeIds: [ID!]
  milestoneId: ID
  labelIds: [ID!]
  projectIds: [ID!]
  clientMutationId: String
}
type UpdatePullRequestPayload { clientMutationId: String, pullRequest: PullRequest }
input RequestReviewsByLoginInput {
  pullRequestId: ID!
  userLogins: [String!]
  botLogins: [String!]
  teamSlugs: [String!]
  union: Boolean
  clientMutationId: String
}
type RequestReviewsByLoginPayload { clientMutationId: String, pullRequest: PullRequest }

input ClosePullRequestInput { pullRequestId: ID!, clientMutationId: String }
type ClosePullRequestPayload { clientMutationId: String, pullRequest: PullRequest }

input CreatePullRequestInput {
  repositoryId: ID!
  baseRefName: String!
  headRefName: String!
  headRepositoryId: ID
  title: String!
  body: String
  maintainerCanModify: Boolean
  draft: Boolean
  clientMutationId: String
}
type CreatePullRequestPayload { clientMutationId: String, pullRequest: PullRequest }

input DraftPullRequestReviewComment { path: String!, position: Int!, body: String! }
input DraftPullRequestReviewThread { path: String!, line: Int!, side: String, startLine: Int, startSide: String, body: String! }
input AddPullRequestReviewInput {
  pullRequestId: ID!
  commitOID: GitObjectID
  body: String
  event: PullRequestReviewEvent
  comments: [DraftPullRequestReviewComment]
  threads: [DraftPullRequestReviewThread]
  clientMutationId: String
}
type AddPullRequestReviewPayload { clientMutationId: String, pullRequestReview: PullRequestReview }

input MergePullRequestInput {
  pullRequestId: ID!
  commitHeadline: String
  commitBody: String
  expectedHeadOid: GitObjectID
  mergeMethod: PullRequestMergeMethod = MERGE
  authorEmail: String
  clientMutationId: String
}
type MergePullRequestPayload { clientMutationId: String, pullRequest: PullRequest }

enum PullRequestBranchUpdateMethod { MERGE REBASE }
input UpdatePullRequestBranchInput {
  pullRequestId: ID!
  expectedHeadOid: GitObjectID
  updateMethod: PullRequestBranchUpdateMethod = MERGE
  clientMutationId: String
}
type UpdatePullRequestBranchPayload { clientMutationId: String, pullRequest: PullRequest }

input EnablePullRequestAutoMergeInput {
  pullRequestId: ID!
  commitHeadline: String
  commitBody: String
  mergeMethod: PullRequestMergeMethod = MERGE
  authorEmail: String
  expectedHeadOid: GitObjectID
  clientMutationId: String
}
type EnablePullRequestAutoMergePayload { clientMutationId: String, pullRequest: PullRequest }
input DisablePullRequestAutoMergeInput { pullRequestId: ID!, clientMutationId: String }
type DisablePullRequestAutoMergePayload { clientMutationId: String, pullRequest: PullRequest }
input EnqueuePullRequestInput { pullRequestId: ID!, expectedHeadOid: GitObjectID, jump: Boolean, clientMutationId: String }
type EnqueuePullRequestPayload { clientMutationId: String, mergeQueueEntry: MergeQueueEntry }
input DequeuePullRequestInput { id: ID!, clientMutationId: String }
type DequeuePullRequestPayload { clientMutationId: String, mergeQueueEntry: MergeQueueEntry }

enum MergeQueueEntryState { AWAITING_CHECKS LOCKED MERGEABLE QUEUED UNMERGEABLE }
enum MergeQueueMergingStrategy { ALLGREEN HEADGREEN }
type MergeQueueConfiguration {
  checkResponseTimeout: Int
  maximumEntriesToBuild: Int
  maximumEntriesToMerge: Int
  mergeMethod: PullRequestMergeMethod
  mergingStrategy: MergeQueueMergingStrategy
  minimumEntriesToMerge: Int
  minimumEntriesToMergeWaitTime: Int
}
type MergeQueue implements Node {
  id: ID!
  configuration: MergeQueueConfiguration
  entries(first: Int, after: String, last: Int, before: String): MergeQueueEntryConnection!
  nextEntryEstimatedTimeToMerge: Int
  repository: Repository
  resourcePath: URI!
  url: URI!
}
type MergeQueueEntry implements Node {
  id: ID!
  baseCommit: Commit
  enqueuedAt: DateTime!
  enqueuer: Actor!
  estimatedTimeToMerge: Int
  headCommit: Commit
  jump: Boolean!
  mergeQueue: MergeQueue
  position: Int!
  pullRequest: PullRequest
  solo: Boolean!
  state: MergeQueueEntryState!
}
type MergeQueueEntryConnection { nodes: [MergeQueueEntry], totalCount: Int!, pageInfo: PageInfo! }
`;

export const schema = buildSchema(SDL);

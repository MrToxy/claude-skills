const FIELDS = new Set(
  `query on include skip if true false null String Int Boolean ID first last after before number size orderBy states itemTypes
  pageInfo hasNextPage hasPreviousPage endCursor startCursor nodes edges node totalCount __typename id databaseId fullDatabaseId
  repository owner name pullRequest issue stack entries position title body bodyText bodyHTML url state isDraft createdAt updatedAt closedAt mergedAt submittedAt publishedAt
  headRefName headRefOid baseRefName baseRefOid mergeable mergeStateStatus reviewDecision additions deletions changedFiles locked merged isCrossRepository
  author login avatarUrl User Bot Mannequin Organization participants assignees labels color description
  reviewThreads comments reviews latestReviews latestOpinionatedReviews reviewRequests isResolved isOutdated isCollapsed isMinimized minimizedReason viewerCanResolve viewerCanUnresolve viewerCanReply viewerCanUpdate viewerCanDelete viewerDidAuthor
  path line startLine originalLine originalStartLine diffSide startDiffSide subjectType diffHunk position originalPosition outdated replyTo pullRequestReview authorAssociation reactionGroups content reactors users
  commits commit oid abbreviatedOid message messageHeadline committedDate authoredDate statusCheckRollup contexts status context checkSuites checkSuite checkRuns checkRun CheckRun StatusContext conclusion detailsUrl targetUrl startedAt completedAt isRequired pullRequestNumber
  app slug logoUrl workflowRun workflow runNumber event databaseId
  timelineItems HeadRefForcePushedEvent HEAD_REF_FORCE_PUSHED_EVENT beforeCommit afterCommit files viewerViewedState autoMergeRequest enabledAt mergeMethod mergeQueueEntry`.split(/\s+/),
);

export const findGraphqlProblem = ({ query, values, slug }: { query: string; values: Record<string, string[]>; slug: string }) => {
  const text = query.replace(/\s+/g, " ").trim();
  const shape = /^query ?\w* ?\(([^{}]*)\) ?\{ ?repository\(owner: ?\$owner, ?name: ?\$(repo|name)\) ?(\{.*\}) ?\}$/.exec(text);
  if (shape == null) return "only a query of one repository(owner: $owner, name: $repo) is allowed";
  const [, , nameKey, body] = shape;
  if (!checkIsOneBlock(body)) return "only one repository per query is allowed";
  if (values.owner?.length !== 1 || values[nameKey]?.length !== 1 || `${values.owner[0]}/${values[nameKey][0]}`.toLowerCase() !== slug) return `the query is not about ${slug}`;
  if (/["#&@](?!include|skip)/.test(body)) return "strings and comments are not allowed in the query";
  const nested = /\b(repository|owner|name) ?[({]/.exec(body);
  if (nested != null) return `${nested[1]} may not be followed further`;
  const unknown = (body.replace(/\$\w+/g, "").match(/[A-Za-z_]\w*/g) ?? []).find((word) => !FIELDS.has(word));
  return unknown == null ? null : `the field ${unknown} is not allowed`;
};

const checkIsOneBlock = (body: string) => {
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "{") depth++;
    if (body[i] === "}") depth--;
    if (depth === 0) return i === body.length - 1;
  }
  return false;
};

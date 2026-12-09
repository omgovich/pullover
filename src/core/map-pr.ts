import { compareIso } from '@core/threads'
import type {
  CiStatus,
  MergeableState,
  PullRequest,
  Review,
  ReviewDecision,
  ReviewState,
  SearchBucket,
  ThreadComment,
} from '@shared/types'

interface CommitNode {
  committedDate: string
  /** Optional so fixtures that predate it keep compiling; `DETAILS_QUERY` always asks for it. */
  checkSuites?: { nodes: Array<{ createdAt: string; push: { id: string } | null } | null> } | null
  /** Optional so fixtures that predate it keep compiling; `DETAILS_QUERY` always asks for it. */
  actionsSuites?: { nodes: Array<{ conclusion: string | null } | null> } | null
  statusCheckRollup: { state: string } | null
}

interface ActorNode {
  __typename?: string
  login: string
  avatarUrl?: string
}

interface CommentNode {
  author: ActorNode | null
  createdAt: string
  bodyText: string
}

export interface PullRequestNode {
  id: string
  number: number
  title: string
  url: string
  isDraft: boolean
  createdAt: string
  updatedAt: string
  additions: number
  deletions: number
  headRefName: string
  baseRefName: string
  /** Optional so fixtures that predate it keep compiling; `DETAILS_QUERY` always asks for it. */
  isCrossRepository?: boolean
  stackEntry: { position: number; stack: { id: string; size: number } | null } | null
  reviewDecision: ReviewDecision
  mergeable: MergeableState
  /** Optional so fixtures that predate it keep compiling; `DETAILS_QUERY` always asks for it. */
  mergeStateStatus?: string
  autoMergeRequest: { enabledAt: string } | null
  isInMergeQueue: boolean
  bodyText: string
  author: ActorNode | null
  /** Optional so fixtures that predate it keep compiling; `DETAILS_QUERY` always asks for it. */
  authorAssociation?: string
  /** `viewerPermission` is optional so fixtures that predate it keep compiling; `DETAILS_QUERY` always asks for it. */
  repository: { nameWithOwner: string; viewerPermission?: string | null }
  reviews: {
    nodes: Array<{
      author: ActorNode | null
      state: ReviewState
      submittedAt: string
      bodyText?: string
    } | null>
  }
  reviewThreads: {
    nodes: Array<{
      id: string
      isResolved: boolean
      comments: {
        nodes: Array<CommentNode | null>
      }
    } | null>
  }
  comments: {
    nodes: Array<CommentNode | null>
  }
  commits: {
    nodes: Array<{ commit: CommitNode } | null>
  }
  /** Optional so fixtures that predate it keep compiling; `DETAILS_QUERY` always asks for it. */
  reviewRequests?: { totalCount: number }
  /** Review-requested and ready-for-review events only; see `DETAILS_QUERY`. */
  timelineItems: {
    nodes: Array<{
      __typename: string
      createdAt: string
      /** Only a `User` reviewer carries a login — a team or a bot has none.
          Absent entirely on a ready-for-review event. */
      requestedReviewer?: { login?: string } | null
    } | null>
  }
}

/**
 * Whether `text` @-mentions `login`. Case-insensitive. GitHub logins allow
 * hyphens, which aren't word characters, so a plain `\b` boundary would also
 * match unrelated logins like `@vlad-2` — this requires no login-legal
 * character on either side instead.
 */
export function mentionsUser(text: string, login: string): boolean {
  const escaped = login.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(?<![A-Za-z0-9-])@${escaped}(?![A-Za-z0-9-])`, 'i')
  return pattern.test(text)
}

function flattenComments(nodes: Array<CommentNode | null>): ThreadComment[] {
  return nodes.flatMap((comment) =>
    comment?.author
      ? [
          {
            authorLogin: comment.author.login,
            createdAt: comment.createdAt,
            bodyText: comment.bodyText,
            authorIsBot: comment.author.__typename === 'Bot',
          },
        ]
      : [],
  )
}

function latestIso(dates: string[]): string | null {
  if (dates.length === 0) return null
  return dates.reduce((latest, d) => (compareIso(d, latest) > 0 ? d : latest))
}

function computeMentionsAt(
  node: PullRequestNode,
  conversationComments: ThreadComment[],
  reviewThreadComments: ThreadComment[],
  reviews: Review[],
  myLogin: string,
): string[] {
  const candidates: string[] = []

  for (const c of [...conversationComments, ...reviewThreadComments]) {
    if (c.authorLogin !== myLogin && mentionsUser(c.bodyText, myLogin)) {
      candidates.push(c.createdAt)
    }
  }

  // A mention can also be submitted as a review body ("@vlad take another
  // look"), not just a conversation or thread comment.
  for (const r of reviews) {
    if (r.authorLogin !== myLogin && mentionsUser(r.bodyText ?? '', myLogin)) {
      candidates.push(r.submittedAt)
    }
  }

  if (node.author?.login !== myLogin && mentionsUser(node.bodyText, myLogin)) {
    candidates.push(node.createdAt)
  }

  // Sorted, because the classifier reads both ends: the newest decides
  // whether a mention still stands, the oldest unanswered one since when.
  return candidates.sort(compareIso)
}

type RequestEvent = { createdAt: string; requestedReviewer?: { login?: string } | null }

function reviewRequests(node: PullRequestNode): RequestEvent[] {
  return node.timelineItems.nodes.flatMap((event) =>
    event !== null && event.__typename === 'ReviewRequestedEvent' ? [event] : [],
  )
}

/**
 * When the user was last asked to review, or null if nothing suggests they
 * were. A request naming a teammate must not restart this user's clock, so
 * only requests naming them count — falling back to one naming nobody, since
 * a team or bot request is why GitHub matched this PR at all.
 */
function computeReviewRequestedAt(node: PullRequestNode, myLogin: string): string | null {
  const named = computeNamedReviewRequestAt(node, myLogin)
  if (named !== null) return named
  return latestIso(
    reviewRequests(node).flatMap((e) =>
      e.requestedReviewer?.login === undefined ? [e.createdAt] : [],
    ),
  )
}

function computeNamedReviewRequestAt(node: PullRequestNode, myLogin: string): string | null {
  return latestIso(
    reviewRequests(node).flatMap((e) =>
      e.requestedReviewer?.login === myLogin ? [e.createdAt] : [],
    ),
  )
}

function computeReadyForReviewAt(node: PullRequestNode): string | null {
  return latestIso(
    node.timelineItems.nodes.flatMap((event) =>
      event !== null && event.__typename === 'ReadyForReviewEvent' ? [event.createdAt] : [],
    ),
  )
}

export function mapCiStatus(state: string | null | undefined): CiStatus {
  switch (state) {
    case 'SUCCESS':
      return 'success'
    case 'FAILURE':
    case 'ERROR':
      return 'failure'
    case 'PENDING':
    case 'EXPECTED':
      return 'pending'
    default:
      return 'none'
  }
}

/**
 * When the commit reached GitHub. Its own date can predate the push by hours,
 * while GitHub creates check suites within seconds of it. Only suites a push
 * created count, since a review or a manual run adds its own later, and the
 * earliest is taken in case the same commit was pushed again.
 */
function pushedAt(commit: CommitNode): string {
  const [earliestSuiteAt] = (commit.checkSuites?.nodes ?? [])
    .flatMap((suite) => (suite === null || suite.push === null ? [] : [suite.createdAt]))
    .sort(compareIso)
  return earliestSuiteAt !== undefined && compareIso(earliestSuiteAt, commit.committedDate) > 0
    ? earliestSuiteAt
    : commit.committedDate
}

/**
 * A label or an edit holds fresh runs on the same commit after the first batch
 * was approved, and those never clear, so a held run counts only while GitHub
 * also says the merge is blocked.
 */
function workflowsBlockMerge(node: PullRequestNode, commit: CommitNode): boolean {
  return (
    node.mergeStateStatus === 'BLOCKED' &&
    (commit.actionsSuites?.nodes ?? []).some((suite) => suite?.conclusion === 'ACTION_REQUIRED')
  )
}

export function mapPullRequest(
  node: PullRequestNode,
  buckets: SearchBucket[],
  myLogin: string,
): PullRequest {
  const lastCommit = node.commits.nodes[0]?.commit ?? null
  const conversationComments = flattenComments(node.comments.nodes)
  const reviewThreads = node.reviewThreads.nodes.flatMap((thread) =>
    thread
      ? [
          {
            id: thread.id,
            isResolved: thread.isResolved,
            comments: flattenComments(thread.comments.nodes),
          },
        ]
      : [],
  )
  // Only unresolved threads count toward lastMentionAt, matching the
  // "resolved is invisible" invariant in threads.ts's unresolvedThreads —
  // otherwise a mention in a resolved thread would keep the PR in "Mentions"
  // forever.
  const reviewThreadComments = reviewThreads
    .filter((thread) => !thread.isResolved)
    .flatMap((thread) => thread.comments)

  const reviews: Review[] = node.reviews.nodes.flatMap((review) =>
    review?.author
      ? [
          {
            authorLogin: review.author.login,
            state: review.state,
            submittedAt: review.submittedAt,
            bodyText: review.bodyText ?? '',
            authorIsBot: review.author.__typename === 'Bot',
          },
        ]
      : [],
  )

  return {
    id: node.id,
    number: node.number,
    title: node.title,
    url: node.url,
    repository: node.repository.nameWithOwner,
    authorLogin: node.author?.login ?? 'ghost',
    authorAvatarUrl: node.author?.avatarUrl ?? '',
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    isDraft: node.isDraft,
    additions: node.additions,
    deletions: node.deletions,
    headRefName: node.headRefName,
    baseRefName: node.baseRefName,
    isCrossRepository: node.isCrossRepository ?? false,
    nativeStack: node.stackEntry?.stack
      ? {
          id: node.stackEntry.stack.id,
          index: node.stackEntry.position,
          total: node.stackEntry.stack.size,
        }
      : null,
    ciStatus: mapCiStatus(lastCommit?.statusCheckRollup?.state),
    workflowsAwaitingApproval: lastCommit !== null && workflowsBlockMerge(node, lastCommit),
    lastCommitPushedAt: lastCommit === null ? node.createdAt : pushedAt(lastCommit),
    reviewDecision: node.reviewDecision,
    mergeable: node.mergeable,
    hasAutoMerge: node.autoMergeRequest !== null,
    isInMergeQueue: node.isInMergeQueue,
    reviews,
    reviewThreads,
    conversationComments,
    reviewRequestedAt: computeReviewRequestedAt(node, myLogin),
    authorCanMerge: ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(node.authorAssociation ?? 'OWNER'),
    viewerCanWrite: ['WRITE', 'MAINTAIN', 'ADMIN'].includes(node.repository.viewerPermission ?? ''),
    hasPendingReviewRequest: (node.reviewRequests?.totalCount ?? 0) > 0,
    namedReviewRequestAt: computeNamedReviewRequestAt(node, myLogin),
    readyForReviewAt: computeReadyForReviewAt(node),
    mentionsAt: computeMentionsAt(
      node,
      conversationComments,
      reviewThreadComments,
      reviews,
      myLogin,
    ),
    buckets,
  }
}

import { isSnoozeActive } from '@core/snooze'
import {
  approvedSince,
  compareIso,
  hasParticipated,
  myLastActivityAt,
  myLatestReview,
  oldestBlockingChangeRequestAt,
  oldestPendingReplyAt,
  prCommentsSinceMyLastWordAt,
  threadsAwaitingMyReply,
  unansweredPrCommentsAt,
  unansweredThreads,
} from '@core/threads'
import {
  ATTENTION_CATEGORIES,
  type Category,
  type ClassifiedPullRequest,
  type PullRequest,
  type Review,
  type Snooze,
  type Trigger,
  VISIBLE_CATEGORIES,
} from '@shared/types'

export interface ClassifyContext {
  myLogin: string
  snoozes: Record<string, Snooze>
  /** ISO timestamp treated as "now". Injected so the classifier stays pure. */
  now: string
  /**
   * Reasons switched off in settings. A muted reason's branch is skipped, so
   * the pull request falls through to whatever else applies — often `waiting`.
   */
  mutedTriggers?: readonly Trigger[]
}

type IsOn = (trigger: Trigger) => boolean

interface Verdict {
  category: Category
  reason: string
  /**
   * See `ClassifiedPullRequest`. Decided branch by branch rather than derived
   * from `reason` afterwards, because whichever branch knows *why* is the only
   * one that knows *since when*.
   */
  waitingSince: string | null
}

function pluralize(n: number, singular: string, plural: string): string {
  return n === 1 ? singular : plural
}

/**
 * The earliest moment this pull request can have been waiting on anybody: a
 * draft is hidden, yet reviewers can be requested while it is one, and a
 * commit's `committedDate` can predate the branch being opened at all.
 */
function visibleSince(pr: PullRequest): string {
  return pr.readyForReviewAt !== null && compareIso(pr.readyForReviewAt, pr.createdAt) > 0
    ? pr.readyForReviewAt
    : pr.createdAt
}

function reviewedByOthers(pr: PullRequest): boolean {
  return pr.reviews.some(
    (review) =>
      review.authorLogin !== pr.authorLogin && !review.authorIsBot && review.state !== 'PENDING',
  )
}

/** My approval, unless I asked for changes after it or it was dismissed; a later comment keeps it. */
function myStandingApproval(pr: PullRequest, myLogin: string): Review | null {
  const verdicts = pr.reviews
    .filter((r) => r.authorLogin === myLogin && r.state !== 'COMMENTED' && r.state !== 'PENDING')
    .sort((a, b) => compareIso(a.submittedAt, b.submittedAt))
  const latest = verdicts.at(-1)
  return latest?.state === 'APPROVED' ? latest : null
}

/**
 * A comment made before I was asked to review — an ops command, an answer to
 * a mention — is not an answer to the request. A request reaching me through
 * a team has no date of its own, so there any comment still counts.
 */
function commentedSinceRequest(pr: PullRequest, myLogin: string): boolean {
  const lastActivity = myLastActivityAt(pr, myLogin)
  if (lastActivity === null) return false
  const askedAt = pr.namedReviewRequestAt
  return askedAt === null || compareIso(lastActivity, askedAt) > 0
}

function classifyReviewPr(pr: PullRequest, myLogin: string, isOn: IsOn): Verdict {
  const requested = pr.buckets.includes('review-requested')
  const participated = hasParticipated(pr, myLogin)
  const myReview = myLatestReview(pr, myLogin)
  const answeredRequest = myReview !== null || commentedSinceRequest(pr, myLogin)

  if (requested && !answeredRequest && isOn('review-requested')) {
    return {
      category: 'needs-review',
      reason: 'Review requested',
      waitingSince: pr.reviewRequestedAt ?? pr.createdAt,
    }
  }

  // Whoever was asked or already reviewed has the move; GitHub drops a reviewer
  // from the pending requests once they submit. A muted request to me must not
  // come back through this door either.
  if (
    pr.buckets.includes('owned') &&
    !pr.hasPendingReviewRequest &&
    !reviewedByOthers(pr) &&
    !participated &&
    isOn('unrequested')
  ) {
    return {
      category: 'needs-review',
      reason: 'New in your repo',
      waitingSince: pr.createdAt,
    }
  }

  const awaiting = threadsAwaitingMyReply(pr, myLogin)
  if (awaiting.length > 0 && isOn('new-replies')) {
    const word = pluralize(awaiting.length, 'new reply', 'new replies')
    return {
      category: 'new-replies',
      reason: `${awaiting.length} ${word}`,
      waitingSince: oldestPendingReplyAt(awaiting, myLogin) ?? pr.updatedAt,
    }
  }

  if (myReview !== null) {
    // I already reviewed, so GitHub cleared me from the reviewer list.
    // Being requested again means the author asked for another pass.
    if (requested && isOn('re-review-requested')) {
      // Only a request made after my review can be the one that put this
      // back on me; an older timestamp is the request I already answered,
      // meaning this one came from a team and names nobody to date it by.
      const asked =
        pr.reviewRequestedAt !== null && pr.reviewRequestedAt > myReview.submittedAt
          ? pr.reviewRequestedAt
          : pr.updatedAt
      return { category: 're-review', reason: 'Re-review requested', waitingSince: asked }
    }
    if (pr.lastCommitPushedAt > myReview.submittedAt && isOn('new-commits')) {
      return {
        category: 're-review',
        reason: 'New commits',
        waitingSince: pr.lastCommitPushedAt,
      }
    }
  }

  // In my repository an outside author cannot merge, so after my approval the merge is mine,
  // unless a conflict, red CI or another reviewer's change request puts it back on them.
  const approval = myStandingApproval(pr, myLogin)
  if (
    approval !== null &&
    pr.buckets.includes('owned') &&
    !pr.authorCanMerge &&
    compareIso(pr.lastCommitPushedAt, approval.submittedAt) <= 0 &&
    pr.mergeable !== 'CONFLICTING' &&
    pr.ciStatus !== 'failure' &&
    oldestBlockingChangeRequestAt(pr) === null &&
    (!pr.hasAutoMerge || pr.workflowsAwaitingApproval) &&
    isOn('approved-not-merged')
  ) {
    return {
      category: 'needs-review',
      reason: pr.workflowsAwaitingApproval ? 'Workflows need approval' : 'Ready to merge',
      waitingSince: approval.submittedAt,
    }
  }

  // Asked to review and only commented so far: a newer mention does not pull
  // that into Mentions. Any other request reaching here has its reason muted.
  const commentedOnRequest = requested && answeredRequest && myReview === null
  if (pr.buckets.includes('mentions') && !commentedOnRequest && isOn('mentioned')) {
    const lastActivity = myLastActivityAt(pr, myLogin)
    // `mentionsAt` is empty when our own text scan couldn't find where (a
    // team mention, etc.) even though GitHub's search matched — fall back to
    // the PR's last activity rather than silently hiding a PR that needs us.
    const latestMention = pr.mentionsAt.at(-1) ?? pr.updatedAt
    const mentionIsNew = lastActivity === null || latestMention > lastActivity
    if (mentionIsNew) {
      // The first mention I have not answered, not the latest: being called
      // out again today does not mean I was only called out today.
      const unanswered =
        lastActivity === null ? pr.mentionsAt[0] : pr.mentionsAt.find((at) => at > lastActivity)
      return {
        category: 'mentioned',
        reason: 'Mentioned',
        waitingSince: unanswered ?? latestMention,
      }
    }
  }

  // An author often answers a review in one comment rather than thread by thread.
  const comments = prCommentsSinceMyLastWordAt(pr, myLogin)
  if (comments.length > 0 && isOn('review-comments')) {
    const word = pluralize(comments.length, 'new comment', 'new comments')
    return {
      category: 'new-replies',
      reason: `${comments.length} ${word}`,
      waitingSince: comments[0] ?? pr.updatedAt,
    }
  }

  if (participated) {
    return { category: 'waiting', reason: 'Waiting on author', waitingSince: null }
  }

  return { category: 'hidden', reason: '', waitingSince: null }
}

interface OwnPrReason {
  trigger: Trigger
  verdict: Verdict
  /** Whether it stands in the way of a merge, and so outlives being muted on an approved PR. */
  blocksMerge: boolean
}

/** What the user's own pull request needs from them, in the order the inbox names them. */
function getOwnPrReasons(pr: PullRequest, myLogin: string): OwnPrReason[] {
  const reasons: OwnPrReason[] = []

  // Only CONFLICTING: GitHub reports UNKNOWN while it is still computing, and
  // a freshly pushed PR would otherwise flash this reason.
  if (pr.mergeable === 'CONFLICTING') {
    // Conflicts usually arrive when the base branch moves, which is not an
    // event on this pull request and does not touch `updatedAt` — so there is
    // nothing to date this from and the last activity merely stands in.
    reasons.push({
      trigger: 'merge-conflicts',
      verdict: { category: 'my-pr-action', reason: 'Merge conflicts', waitingSince: pr.updatedAt },
      blocksMerge: true,
    })
  }

  const unanswered = unansweredThreads(pr, myLogin)
  if (unanswered.length > 0) {
    const word = pluralize(unanswered.length, 'open thread', 'open threads')
    reasons.push({
      trigger: 'open-threads',
      verdict: {
        category: 'my-pr-action',
        reason: `${unanswered.length} ${word}`,
        waitingSince: oldestPendingReplyAt(unanswered, myLogin) ?? pr.updatedAt,
      },
      blocksMerge: true,
    })
  }

  const comments = unansweredPrCommentsAt(pr, myLogin)
  if (comments.length > 0) {
    const word = pluralize(comments.length, 'new comment', 'new comments')
    reasons.push({
      trigger: 'new-comments',
      verdict: {
        category: 'my-pr-action',
        reason: `${comments.length} ${word}`,
        waitingSince: comments[0] ?? pr.updatedAt,
      },
      blocksMerge: false,
    })
  }

  if (pr.ciStatus === 'failure') {
    reasons.push({
      trigger: 'ci-failed',
      verdict: {
        category: 'my-pr-action',
        reason: 'CI is red',
        waitingSince: pr.lastCommitPushedAt,
      },
      blocksMerge: true,
    })
  }

  return reasons
}

function classifyOwnPr(pr: PullRequest, myLogin: string, isOn: IsOn): Verdict {
  if (pr.reviewDecision === 'CHANGES_REQUESTED' && isOn('changes-requested')) {
    return {
      category: 'my-pr-action',
      reason: 'Changes requested',
      waitingSince: oldestBlockingChangeRequestAt(pr) ?? pr.updatedAt,
    }
  }

  const reasons = getOwnPrReasons(pr, myLogin)
  const shown = reasons.find((reason) => isOn(reason.trigger))
  if (shown !== undefined) return shown.verdict

  if (pr.reviewDecision === 'APPROVED') {
    // Any blocker left here is muted: off the user's plate, but still in the
    // way of the merge. The row names the first, as it would with none muted.
    const mutedBlocker = reasons.find((reason) => reason.blocksMerge)
    if (mutedBlocker !== undefined) {
      return { category: 'waiting', reason: mutedBlocker.verdict.reason, waitingSince: null }
    }
    // Approving the runs takes write access, so an outside author can only wait for a maintainer.
    if (pr.workflowsAwaitingApproval) {
      return pr.authorCanMerge && isOn('ready-to-merge')
        ? {
            category: 'my-pr-action',
            reason: 'Workflows need approval',
            waitingSince: approvedSince(pr) ?? pr.updatedAt,
          }
        : { category: 'waiting', reason: 'Workflows need approval', waitingSince: null }
    }
    // Merging is genuinely all that is left, so with auto-merge armed the pull
    // request is already on its way out, worth nobody's slot in the inbox.
    if (pr.hasAutoMerge) {
      return { category: 'hidden', reason: '', waitingSince: null }
    }
    if (!isOn('ready-to-merge')) {
      return { category: 'waiting', reason: 'Approved', waitingSince: null }
    }
    return {
      category: 'my-pr-action',
      reason: 'Ready to merge',
      waitingSince: approvedSince(pr) ?? pr.updatedAt,
    }
  }

  // Muted, so off the user's plate, but the reviewers are waiting on them.
  if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    return { category: 'waiting', reason: 'Changes requested', waitingSince: null }
  }

  return { category: 'waiting', reason: 'Waiting on reviewers', waitingSince: null }
}

// `stack` is deliberately absent from these return types: a stack position is
// a separate fact about a pull request, unrelated to the categories, reasons,
// and snooze semantics decided here. `Inbox` attaches it afterward.
export function classify(
  pr: PullRequest,
  ctx: ClassifyContext,
): Omit<ClassifiedPullRequest, 'stack'> {
  // A pull request in the merge queue is as good as merged: nothing on it is
  // anyone's move. If the queue drops it, it is back on the next refresh.
  if (pr.isDraft || pr.isInMergeQueue) {
    return { pr, category: 'hidden', reason: '', waitingSince: null, isSnoozed: false }
  }

  const muted = ctx.mutedTriggers ?? []
  const isOn: IsOn = (trigger) => !muted.includes(trigger)
  const verdict =
    pr.authorLogin === ctx.myLogin
      ? classifyOwnPr(pr, ctx.myLogin, isOn)
      : classifyReviewPr(pr, ctx.myLogin, isOn)

  if (verdict.category === 'hidden') {
    return { pr, ...verdict, isSnoozed: false }
  }

  const snooze = ctx.snoozes[pr.id]
  if (snooze !== undefined && isSnoozeActive(pr, snooze, ctx.myLogin, ctx.now)) {
    return { pr, category: 'waiting', reason: 'Snoozed', waitingSince: null, isSnoozed: true }
  }

  // Clamped once here rather than in every branch above: no verdict may name
  // a moment when the pull request was still invisible.
  const floor = visibleSince(pr)
  const waitingSince =
    verdict.waitingSince !== null && compareIso(verdict.waitingSince, floor) < 0
      ? floor
      : verdict.waitingSince

  return { pr, ...verdict, waitingSince, isSnoozed: false }
}

/** The fields the inbox order is decided from, and nothing more. */
type Ordered = Pick<ClassifiedPullRequest, 'category' | 'waitingSince'> & {
  pr: Pick<PullRequest, 'updatedAt'>
}

/**
 * By section, then longest-waiting first, so a section's top row is its oldest
 * obligation rather than its noisiest. `waitingSince` is null exactly for
 * `waiting`, whose rows fall back to newest activity; `orderSection` runs
 * after this and is the one exception, a stack following the chain not the clock.
 */
export function compareInboxOrder(a: Ordered, b: Ordered): number {
  const byCategory = VISIBLE_CATEGORIES.indexOf(a.category) - VISIBLE_CATEGORIES.indexOf(b.category)
  if (byCategory !== 0) return byCategory
  if (a.waitingSince !== null && b.waitingSince !== null) {
    return compareIso(a.waitingSince, b.waitingSince)
  }
  return compareIso(b.pr.updatedAt, a.pr.updatedAt)
}

export function classifyAll(
  prs: PullRequest[],
  ctx: ClassifyContext,
): Omit<ClassifiedPullRequest, 'stack'>[] {
  return prs
    .map((pr) => classify(pr, ctx))
    .filter((item) => item.category !== 'hidden')
    .sort(compareInboxOrder)
}

export function countAttention(items: Omit<ClassifiedPullRequest, 'stack'>[]): number {
  return items.filter((item) => ATTENTION_CATEGORIES.includes(item.category)).length
}

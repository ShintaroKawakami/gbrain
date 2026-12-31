/**
 * JTT: the entityless fact review, run as `gbrain dream --phase consolidate`.
 *
 * Upstream removed the `consolidate` phase (#13897): promoting facts into takes
 * could end a correct fact. That promotion is gone here too. What stays is the
 * JTT review: with an explicit source and target it files proposals for facts
 * that have no entity. It never writes a fact or a take.
 */

import type { BrainEngine } from '../../engine.ts';
import type { CyclePhase, PhaseResult } from '../../cycle.ts';
import { produceEntitylessFactProposals } from '../entityless-proposals.ts';

/**
 * The review keeps the `consolidate` name its commands and config key use. It is
 * not a member of `CyclePhase`, `ALL_PHASES` or `PHASE_SCOPE`, so routine cycles
 * and queued jobs match upstream; the cast is confined to this constant.
 */
export const ENTITYLESS_REVIEW_PHASE = 'consolidate' as string as CyclePhase;

export interface ConsolidatePhaseOpts {
  dryRun?: boolean;
  sourceId?: string;
  /** Explicit review-only target, exposed by the narrowly scoped dream CLI flag. */
  entitylessProposalTargetSlug?: string;
  /** No effect: the facts → takes promotion that read it is gone. */
  minFactsPerBucket?: number;
  /** No effect, like the option above. */
  minOldestAgeMs?: number;
}

export async function runPhaseConsolidate(
  engine: BrainEngine,
  opts: ConsolidatePhaseOpts = {},
): Promise<PhaseResult> {
  const dryRun = opts.dryRun === true;
  // Always 0: the promotion is gone; the keys stay for readers of this report.
  const promotion = { dryRun, facts_consolidated: 0, takes_written: 0, buckets_processed: 0, buckets_skipped: 0 };
  if (opts.entitylessProposalTargetSlug === undefined) {
    return {
      phase: ENTITYLESS_REVIEW_PHASE, status: 'skipped', duration_ms: 0,
      summary: 'the consolidate phase no longer promotes facts into takes: it could end a correct fact. Only the entityless review remains; pass --source and --entityless-proposal-target, or remove this command from your schedule.',
      details: { ...promotion, reason: 'phase_removed' },
    };
  }

  const none = { ...promotion, entityless_proposals_created: 0, entityless_review_clusters: 0 };
  const sourceId = opts.sourceId?.trim();
  const targetSlug = opts.entitylessProposalTargetSlug.trim();
  if (!sourceId || sourceId === '__all__' || !targetSlug || targetSlug === '__all__') {
    return {
      phase: ENTITYLESS_REVIEW_PHASE, status: 'fail', duration_ms: 0,
      summary: 'entityless review requires an explicit source and target',
      details: none,
      error: { class: 'EntitylessProposalScopeError', code: 'entityless_proposal_scope_required',
        message: 'Entityless review requires an explicit sourceId and a nonblank target slug.' },
    };
  }
  const [source] = await engine.executeRaw<{ archived: boolean }>(
    'SELECT archived FROM sources WHERE id=$1', [sourceId]);
  if (!source || source.archived) {
    return {
      phase: ENTITYLESS_REVIEW_PHASE, status: 'fail', duration_ms: 0,
      summary: 'entityless review requires an active explicit source',
      details: none,
      error: { class: 'EntitylessProposalScopeError', code: 'entityless_proposal_scope_required',
        message: 'Entityless review requires an active explicit source.' },
    };
  }
  if (dryRun) {
    return { phase: ENTITYLESS_REVIEW_PHASE, status: 'ok', duration_ms: 0,
      summary: '(dry-run) entityless review proposal creation skipped', details: none };
  }

  try {
    const review = await produceEntitylessFactProposals(engine, { sourceId, targetSlug });
    return {
      phase: ENTITYLESS_REVIEW_PHASE, status: 'ok', duration_ms: 0,
      summary: `created ${review.inserted} entityless review proposal(s)`,
      details: { ...promotion, entityless_proposals_created: review.inserted, entityless_review_clusters: review.clusters },
    };
  } catch (err) {
    // Proposal evidence can contain private fact text. Keep cycle progress
    // and failure details bounded to a code; the local queue is the only
    // intended surface for that evidence.
    return {
      phase: ENTITYLESS_REVIEW_PHASE, status: 'fail', duration_ms: 0,
      summary: 'failed to create entityless review proposals',
      details: none,
      error: { class: 'EntitylessProposalFailed', code: 'entityless_proposal_failed',
        message: err instanceof Error ? err.name : 'unknown error' },
    };
  }
}

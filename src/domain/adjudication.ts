export type Outcome = 'CONFIRMED_COVERED_DEFECT' | 'NOT_COVERED' | 'UNRESOLVED';
export type Resolution = { status: 'PENDING' | Outcome; required: number; valid_signatures: number; reason: string };
export type ReviewerConfig = { mode: 'DUAL_TECH_LEADS'; tech_lead_user_ids: [string, string] } | { mode: 'NAMED_REVIEWER'; reviewer_user_id: string };
export interface Decision { reviewer_user_id: string; outcome: Outcome }

/**
 * Pure quorum logic. `activeReviewerIds` = designated reviewers whose membership is still valid NOW;
 * a signature from a removed reviewer does not count. AI never appears here.
 */
export function resolveReview(cfg: ReviewerConfig, decisions: Decision[], activeReviewerIds: Set<string>): Resolution {
  if (cfg.mode === 'NAMED_REVIEWER') {
    if (!activeReviewerIds.has(cfg.reviewer_user_id)) return { status: 'PENDING', required: 1, valid_signatures: 0, reason: 'named reviewer unavailable or removed; amend the agreement to designate another' };
    const d = decisions.find((x) => x.reviewer_user_id === cfg.reviewer_user_id);
    return d ? { status: d.outcome, required: 1, valid_signatures: 1, reason: 'decided by named reviewer' } : { status: 'PENDING', required: 1, valid_signatures: 0, reason: 'awaiting named reviewer' };
  }
  const leads = cfg.tech_lead_user_ids;
  const signed = leads.map((id) => (activeReviewerIds.has(id) ? decisions.find((d) => d.reviewer_user_id === id) : undefined));
  const n = signed.filter(Boolean).length;
  if (n < 2) return { status: 'PENDING', required: 2, valid_signatures: n, reason: 'two designated technical leads must both decide; one signature never satisfies the quorum' };
  if (signed[0]!.outcome !== signed[1]!.outcome) return { status: 'UNRESOLVED', required: 2, valid_signatures: 2, reason: 'reviewers disagree; accrual stays pending' };
  return { status: signed[0]!.outcome, required: 2, valid_signatures: 2, reason: 'both technical leads agree' };
}
export const designatedIds = (cfg: ReviewerConfig) => (cfg.mode === 'NAMED_REVIEWER' ? [cfg.reviewer_user_id] : [...cfg.tech_lead_user_ids]);

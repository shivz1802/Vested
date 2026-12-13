export type Outcome = 'CONFIRMED_COVERED_DEFECT' | 'NOT_COVERED' | 'UNRESOLVED';
export type Resolution = { status: 'PENDING' | Outcome; required: number; valid_signatures: number; reason: string };
/** Backups are optional in the type so terms signed before backups existed still parse (they keep their old behaviour). */
export type ReviewerConfig =
  | { mode: 'DUAL_TECH_LEADS'; tech_lead_user_ids: [string, string]; backup_user_ids?: [string, string] }
  | { mode: 'NAMED_REVIEWER'; reviewer_user_id: string; backup_reviewer_user_id?: string };
export const ESCALATION_DAYS = 7;
/** A primary who has not decided within this many UTC business days (Mon–Fri) after the incident is resolved hands the decision to their backup. */
export const HANDOFF_BUSINESS_DAYS = 3;
export interface Decision { reviewer_user_id: string; outcome: Outcome }

/**
 * Pure quorum logic. `activeReviewerIds` = designated reviewers whose membership is still valid NOW;
 * a signature from a removed reviewer does not count. `escalated` = the deadline passed with exactly one lead signed. AI never appears here.
 * Pass the config through `withHandoffs` first so a handed-off seat is held by its backup.
 */
export function resolveReview(cfg: ReviewerConfig, decisions: Decision[], activeReviewerIds: Set<string>, opts: { escalated?: boolean } = {}): Resolution {
  if (cfg.mode === 'NAMED_REVIEWER') {
    if (!activeReviewerIds.has(cfg.reviewer_user_id)) return { status: 'PENDING', required: 1, valid_signatures: 0, reason: 'named reviewer unavailable or removed; amend the agreement to designate another' };
    const d = decisions.find((x) => x.reviewer_user_id === cfg.reviewer_user_id);
    return d ? { status: d.outcome, required: 1, valid_signatures: 1, reason: 'decided by named reviewer' } : { status: 'PENDING', required: 1, valid_signatures: 0, reason: 'awaiting named reviewer' };
  }
  const leads = cfg.tech_lead_user_ids;
  const signed = leads.map((id) => (activeReviewerIds.has(id) ? decisions.find((d) => d.reviewer_user_id === id) : undefined));
  const n = signed.filter(Boolean).length;
  // Escalation: one lead decided and the other stayed silent past the deadline -> the single signature stands.
  // A real disagreement (both signed, different outcomes) is never escalated: it stays UNRESOLVED.
  if (n === 1 && opts.escalated) { const d = signed.find(Boolean)!; return { status: d.outcome, required: 2, valid_signatures: 1, reason: `escalated: the other technical lead did not respond within ${ESCALATION_DAYS} days; the single decision stands` }; }
  if (n < 2) return { status: 'PENDING', required: 2, valid_signatures: n, reason: 'two designated technical leads must both decide; one signature never satisfies the quorum' };
  if (signed[0]!.outcome !== signed[1]!.outcome) return { status: 'UNRESOLVED', required: 2, valid_signatures: 2, reason: 'reviewers disagree; accrual stays pending' };
  return { status: signed[0]!.outcome, required: 2, valid_signatures: 2, reason: 'both technical leads agree' };
}

/** Primary seats, in order. */
export const primaryIds = (cfg: ReviewerConfig): string[] => (cfg.mode === 'NAMED_REVIEWER' ? [cfg.reviewer_user_id] : [...cfg.tech_lead_user_ids]);
/** Backup for each primary seat (same order), or undefined when the terms name none. */
export const backupIds = (cfg: ReviewerConfig): (string | undefined)[] =>
  cfg.mode === 'NAMED_REVIEWER' ? [cfg.backup_reviewer_user_id] : [cfg.backup_user_ids?.[0], cfg.backup_user_ids?.[1]];
export const hasAllBackups = (cfg: ReviewerConfig) => backupIds(cfg).every(Boolean);
/** Everyone named in the terms (primaries and backups): used for visibility and membership checks. */
export const designatedIds = (cfg: ReviewerConfig): string[] => [...primaryIds(cfg), ...backupIds(cfg).filter((x): x is string => !!x)];

/** The config with every handed-off primary replaced by its backup. Seats not handed off stay with the primary. */
export function withHandoffs(cfg: ReviewerConfig, handedOff: Set<string>): ReviewerConfig {
  const b = backupIds(cfg);
  if (cfg.mode === 'NAMED_REVIEWER') return { mode: 'NAMED_REVIEWER', reviewer_user_id: handedOff.has(cfg.reviewer_user_id) && b[0] ? b[0] : cfg.reviewer_user_id };
  const [l1, l2] = cfg.tech_lead_user_ids;
  return { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [handedOff.has(l1) && b[0] ? b[0] : l1, handedOff.has(l2) && b[1] ? b[1] : l2] };
}

/** `from` plus `n` UTC business days (Mon–Fri), keeping the time of day. Friday 10:00 + 3 = Wednesday 10:00. */
export function addUtcBusinessDays(from: Date, n: number): Date {
  let t = from.getTime(); let count = 0;
  while (count < n) { t += 86400_000; const wd = new Date(t).getUTCDay(); if (wd !== 0 && wd !== 6) count++; }
  return new Date(t);
}

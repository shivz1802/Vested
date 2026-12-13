import { z } from 'zod';

export const ATTRIBUTIONS = ['DEFECT_IN_COVERED_CHANGE', 'PRE_EXISTING_BUG', 'EXTERNAL_INFRASTRUCTURE', 'THIRD_PARTY_API', 'CLIENT_CONFIGURATION', 'UNRELATED_DEPLOYMENT', 'AMBIGUOUS_MULTIPLE_CHANGES', 'UNKNOWN'] as const;
const s = (n: number) => z.string().min(1).max(n);

export const ReportSchema = z.object({
  incident_id: s(64),
  summary: s(600),
  likely_changes: z.array(z.object({ commit_sha: z.string().regex(/^[0-9a-f]{40}$/), file: s(300), line_start: z.number().int().min(1), line_end: z.number().int().min(1), reason: s(600) })).max(10),
  failing_tests: z.array(s(300)).max(20),
  relevant_logs: z.array(s(300)).max(20),
  deployment_events: z.array(s(300)).max(20),
  competing_hypotheses: z.array(z.object({ hypothesis: s(400), supports: z.array(s(300)).max(10), against: z.array(s(300)).max(10) })).max(8),
  suggested_attribution: z.enum(ATTRIBUTIONS),
  confidence: z.number().min(0).max(1),
  missing_evidence: z.array(s(400)).max(10),
  recommended_investigation: z.array(s(400)).max(10),
  human_review_required: z.boolean(),
});
export type Report = z.infer<typeof ReportSchema>;

/** JSON Schema handed to the model as its single (forced) tool. Hand-written to stay provider-stable. */
export const REPORT_JSON_SCHEMA = {
  type: 'object',
  required: ['incident_id', 'summary', 'likely_changes', 'failing_tests', 'relevant_logs', 'deployment_events', 'competing_hypotheses', 'suggested_attribution', 'confidence', 'missing_evidence', 'recommended_investigation', 'human_review_required'],
  properties: {
    incident_id: { type: 'string' }, summary: { type: 'string' },
    likely_changes: { type: 'array', items: { type: 'object', required: ['commit_sha', 'file', 'line_start', 'line_end', 'reason'], properties: { commit_sha: { type: 'string', description: '40-char SHA copied from an <evidence kind="commit"> id' }, file: { type: 'string' }, line_start: { type: 'integer' }, line_end: { type: 'integer' }, reason: { type: 'string' } } } },
    failing_tests: { type: 'array', items: { type: 'string' }, description: 'ids of test evidence items, exactly as given' },
    relevant_logs: { type: 'array', items: { type: 'string' }, description: 'ids of log evidence items, exactly as given' },
    deployment_events: { type: 'array', items: { type: 'string' }, description: 'ids of deployment evidence items, exactly as given' },
    competing_hypotheses: { type: 'array', items: { type: 'object', required: ['hypothesis', 'supports', 'against'], properties: { hypothesis: { type: 'string' }, supports: { type: 'array', items: { type: 'string' } }, against: { type: 'array', items: { type: 'string' } } } } },
    suggested_attribution: { type: 'string', enum: [...ATTRIBUTIONS] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    missing_evidence: { type: 'array', items: { type: 'string' } },
    recommended_investigation: { type: 'array', items: { type: 'string' } },
    human_review_required: { type: 'boolean' },
  },
} as const;

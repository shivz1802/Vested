import { z } from 'zod';
import crypto from 'node:crypto';
import { allocateDaily, CURRENCIES, type Currency } from './pricing.js';

export const HealthCriteria = z.object({
  services: z.array(z.string().min(1)).min(1),
  max_error_rate: z.number().min(0).max(1),
  max_p95_ms: z.number().int().positive(),
  require_checks_pass: z.boolean().default(true),
  min_observations_per_day: z.number().int().min(1).max(1440),
  grace_hours: z.number().int().min(0).max(72), // delayed telemetry / delayed incident reporting window
});

// Backups are optional in the schema so stored legacy terms still parse; new agreements must name them (enforced in services/agreements).
export const Reviewers = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('DUAL_TECH_LEADS'), tech_lead_user_ids: z.tuple([z.string(), z.string()]).refine(([a, b]) => a !== b, 'two distinct technical leads required'),
    backup_user_ids: z.tuple([z.string(), z.string()]).optional() })
    .refine((r) => !r.backup_user_ids || new Set([...r.tech_lead_user_ids, ...r.backup_user_ids]).size === 4, 'each backup must be a different person from every other reviewer'),
  z.object({ mode: z.literal('NAMED_REVIEWER'), reviewer_user_id: z.string(), backup_reviewer_user_id: z.string().optional() })
    .refine((r) => r.backup_reviewer_user_id !== r.reviewer_user_id, 'the backup must be a different person from the named reviewer'),
]);

export const TermsInput = z.object({
  client_org_id: z.string(),
  repository_id: z.string(),
  pr_ref: z.string().min(1).max(64),
  target_branch: z.string().min(1).max(100),
  title: z.string().min(3).max(200),
  accepted_commit_sha: z.string().regex(/^[0-9a-f]{40}$/),
  production_deployment_ref: z.string().min(1).max(100),
  max_fee_cents: z.number().int().min(100).max(2_000_000_000), // integer MINOR units of `currency` (cents / euro cents / pence)
  currency: z.enum(CURRENCIES).default('USD'),
  health_criteria: HealthCriteria,
  qualifying_severities: z.array(z.enum(['SEV1', 'SEV2', 'SEV3', 'SEV4'])).min(1),
  covered_defect_definition: z.string().min(10).max(2000),
  exclusions: z.array(z.string().min(1).max(500)).max(20),
  reviewers: Reviewers,
});
export type TermsInput = z.infer<typeof TermsInput>;

export interface Terms extends Omit<TermsInput, 'client_org_id' | 'repository_id'> {
  client_org_id: string;
  repository_id: string;
  currency: Currency;
  reliability_days: 30;
  daily_allocation_cents: number[];
  billing_cycle: 'MONTHLY';
  affected_day_rule: 'ANY_OVERLAP';
  max_fee_cents: number;
}

/** The server — never the client — derives allocation, period and rules. The currency is chosen by the parties and frozen with the terms (USD if omitted). */
export function buildTerms(input: TermsInput): Terms {
  return { ...input, currency: input.currency ?? 'USD', reliability_days: 30, billing_cycle: 'MONTHLY', affected_day_rule: 'ANY_OVERLAP', daily_allocation_cents: allocateDaily(input.max_fee_cents) };
}

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const hashTerms = (t: unknown) => crypto.createHash('sha256').update(canonicalJson(t)).digest('hex');

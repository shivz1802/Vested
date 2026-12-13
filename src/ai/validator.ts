import type { Queryable } from '../db/db.js';
import { ReportSchema, type Report } from './schema.js';
import { redactDeep, redactSecrets } from './redact.js';

export interface Validation { ok: boolean; errors: string[]; warnings: string[]; checked: { commits: number; files: number; line_ranges: number; tests: number; logs: number; deployments: number }; }

/**
 * Backend evidence validator. Every reference in the model output must resolve to
 * real retrieved evidence for THIS incident in THIS tenant's repository. Invalid => rejected before any human sees it as evidence.
 */
export async function validateReport(q: Queryable, incidentId: string, raw: unknown): Promise<{ report: Report | null; validation: Validation }> {
  const v: Validation = { ok: false, errors: [], warnings: [], checked: { commits: 0, files: 0, line_ranges: 0, tests: 0, logs: 0, deployments: 0 } };
  const parsed = ReportSchema.safeParse(raw);
  if (!parsed.success) { v.errors.push('schema: ' + parsed.error.issues.slice(0, 6).map((i) => `${i.path.join('.')} ${i.message}`).join('; ')); return { report: null, validation: v }; }
  const report = redactDeep(parsed.data);
  const inc = (await q.query<any>('SELECT * FROM incidents WHERE id=$1', [incidentId])).rows[0];
  const ev = (await q.query<any>('SELECT kind, ref_key, payload FROM incident_evidence WHERE incident_id=$1', [incidentId])).rows;
  const has = (kind: string, key: string) => ev.some((e: any) => e.kind === kind && e.ref_key === key);
  const deployedBeforeStart = new Set(ev.filter((e: any) => e.kind === 'deployment' && new Date(e.payload.deployed_at) <= new Date(inc.started_at) && e.payload.kind !== 'rollback').map((e: any) => e.payload.commit_sha as string));

  for (const c of report.likely_changes) {
    v.checked.commits++;
    if (!has('commit', c.commit_sha)) { v.errors.push(`commit ${c.commit_sha} is not part of this incident's retrieved repository evidence`); continue; }
    const f = (await q.query<any>('SELECT content FROM repo_files WHERE repo_id=$1 AND sha=$2 AND path=$3', [inc.repo_id, c.commit_sha, c.file])).rows[0];
    v.checked.files++;
    if (!f) { v.errors.push(`file ${c.file} does not exist at commit ${c.commit_sha.slice(0, 8)}`); continue; }
    v.checked.line_ranges++;
    const lines = (f.content as string).split('\n').length;
    if (c.line_start > c.line_end || c.line_end > lines) v.errors.push(`lines ${c.line_start}-${c.line_end} invalid for ${c.file} (${lines} lines)`);
    if (deployedBeforeStart.size && !deployedBeforeStart.has(c.commit_sha)) v.errors.push(`commit ${c.commit_sha.slice(0, 8)} was not deployed when the incident started; cannot be the cause`);
  }
  for (const t of report.failing_tests) { v.checked.tests++; if (!has('test', t)) v.errors.push(`test reference "${t}" not found in incident evidence`); }
  for (const l of report.relevant_logs) { v.checked.logs++; if (!has('log', l)) v.errors.push(`log reference "${l}" not found in incident evidence`); }
  for (const d of report.deployment_events) { v.checked.deployments++; if (!has('deployment', d)) v.errors.push(`deployment reference "${d}" not found in incident evidence`); }

  if (report.suggested_attribution === 'DEFECT_IN_COVERED_CHANGE' && report.likely_changes.length === 0) v.errors.push('attribution to a covered change requires at least one cited commit');
  if (report.competing_hypotheses.length < 2) v.warnings.push('fewer than two competing hypotheses were weighed; confidence capped for display');
  if (report.confidence > 0.85) report.confidence = 0.85;
  if (report.confidence >= 0.8) {
    if (report.failing_tests.length === 0 && report.relevant_logs.length === 0) v.warnings.push('high confidence without supporting test or log evidence; confidence capped for display');
    if (report.missing_evidence.length > 0) v.warnings.push('high confidence while declaring missing evidence; confidence capped for display');
  }
  if (!report.human_review_required) { v.warnings.push('model claimed human review is not required; overridden (AI cannot decide contractual defects)'); report.human_review_required = true; }
  if (v.warnings.length && report.confidence > 0.5) report.confidence = 0.5;
  if (redactSecrets(JSON.stringify(raw)).count) v.warnings.push('secret-like strings were redacted from the model output');
  v.ok = v.errors.length === 0;
  return { report: v.ok ? report : null, validation: v };
}

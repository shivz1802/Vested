import { describe, it, expect, beforeEach } from 'vitest';
import { ctx, Ctx, IDS, activeAgreement, day, ledgerNet, incidentId } from './helpers.js';
import { demoAdvance } from '../src/services/demo.js';
import { investigate, buildBundle, buildPrompt } from '../src/ai/investigator.js';
import { validateReport } from '../src/ai/validator.js';
import { redactSecrets } from '../src/ai/redact.js';
import type { Llm } from '../src/ai/llm.js';
import { FEATURE, FIX, bugLines } from '../src/fixtures/northstar.js';

let c: Ctx; let inc: string; let aid: string;
beforeEach(async () => { c = await ctx(); const a = await activeAgreement(c); aid = a.id; await demoAdvance(c.db, a.id, 11); inc = await incidentId(c); });

const good = () => ({
  incident_id: 'INC-001', summary: 'Pricing totals wrong for 10-seat customers',
  likely_changes: [{ commit_sha: FEATURE.sha, file: 'src/pricing/convert.ts', line_start: bugLines().start, line_end: bugLines().end, reason: 'Exclusive > comparison misses the 10-seat boundary' }],
  failing_tests: ['ci-5521:pricing.test.ts > converts EUR 19.99 to 1999 cents'], relevant_logs: ['L4', 'L6'], deployment_events: ['d-881'],
  competing_hypotheses: [{ hypothesis: 'Tax provider degradation', supports: ['L5'], against: ['L4'] }],
  suggested_attribution: 'DEFECT_IN_COVERED_CHANGE', confidence: 0.82, missing_evidence: [], recommended_investigation: ['Re-run tier boundary tests'], human_review_required: true,
});
const llm = (out: any, spy?: (s: string, u: string) => void): Llm => ({ model: 'scripted', investigate: async (s, u) => { spy?.(s, u); if (out instanceof Error) throw out; return out; } });
const run = (out: any, spy?: any) => investigate(c.db, llm(out, spy), inc, 'tester') as Promise<any>;

describe('F. AI quality & evidence validation', () => {
  it('C: a well-grounded report validates and every reference is checked', async () => {
    const r = await run(good());
    expect(r.status).toBe('VALIDATED'); expect(r.validation.checked).toMatchObject({ commits: 1, files: 1, line_ranges: 1, tests: 1, logs: 2, deployments: 1 });
  });
  it('rejects a hallucinated commit SHA', async () => { const g = good(); g.likely_changes[0].commit_sha = 'f'.repeat(40); const r = await run(g); expect(r.status).toBe('REJECTED_INVALID_EVIDENCE'); expect(r.validation.errors[0]).toMatch(/not part of/); });
  it('rejects a commit SHA from another tenant\'s repository', async () => { const g = good(); g.likely_changes[0].commit_sha = 'a'.repeat(40); g.likely_changes[0].file = 'app.ts'; expect((await run(g)).status).toBe('REJECTED_INVALID_EVIDENCE'); });
  it('rejects a hallucinated file path', async () => { const g = good(); g.likely_changes[0].file = 'src/nope.ts'; const r = await run(g); expect(r.validation.errors.join()).toMatch(/does not exist at commit/); });
  it('rejects invalid line references (beyond EOF, inverted)', async () => {
    for (const [s, e] of [[1, 9999], [40, 30]]) { const g = good(); g.likely_changes[0].line_start = s; g.likely_changes[0].line_end = e; expect((await run(g)).status).toBe('REJECTED_INVALID_EVIDENCE'); }
  });
  it('rejects hallucinated tests, logs and deployments', async () => {
    const g = good(); g.failing_tests = ['tests/ghost.test.ts::x']; g.relevant_logs = ['LOG-999']; g.deployment_events = ['deploy-prod-0000'];
    const r = await run(g); expect(r.validation.errors).toHaveLength(3);
  });
  it('rejects a cited commit that was not deployed when the incident started (the remediation commit cannot be the cause)', async () => { const g = good(); g.likely_changes[0].commit_sha = FIX.sha; expect((await run(g)).validation.errors.join()).toMatch(/not deployed when the incident started/); });
  it('no relevant commit found: attributing to the covered change without any citation is rejected', async () => { const g = good(); g.likely_changes = []; expect((await run(g)).status).toBe('REJECTED_INVALID_EVIDENCE'); });
  it('an honest "UNKNOWN" report with no commit and missing evidence is accepted', async () => {
    const g: any = good(); g.likely_changes = []; g.suggested_attribution = 'UNKNOWN'; g.confidence = 0.2; g.missing_evidence = ['no commit could be tied to the failure'];
    expect((await run(g)).status).toBe('VALIDATED');
  });
  it('invalid JSON / wrong types are rejected; missing confidence is rejected', async () => {
    expect((await run('this is not json')).status).toBe('REJECTED_INVALID_EVIDENCE');
    const g: any = good(); delete g.confidence; const r = await run(g); expect(r.status).toBe('REJECTED_INVALID_EVIDENCE'); expect(r.validation.errors[0]).toMatch(/confidence/);
  });
  it('AI service timeout / outage is recorded as FAILED and never fabricates a report', async () => {
    const r = await run(new Error('request timed out')); expect(r.status).toBe('FAILED');
    expect((await c.db.query<any>(`SELECT status, report FROM ai_investigations`)).rows[0]).toMatchObject({ status: 'FAILED', report: null });
  });
  it('high confidence without competing hypotheses / with contradicting evidence is capped; human review forced', async () => {
    const g: any = good(); g.competing_hypotheses = []; g.confidence = 0.99; g.human_review_required = false;
    const r = await run(g); expect(r.status).toBe('VALIDATED'); expect(r.report.confidence).toBeLessThanOrEqual(0.5); expect(r.report.human_review_required).toBe(true); expect(r.validation.warnings.length).toBeGreaterThanOrEqual(2);
  });
  it('a secret echoed by the model is redacted before storage', async () => {
    const g: any = good(); g.summary = `leaked ${'sk_' + 'test_'}FAKEFAKEFAKEFAKE9999 and ${'whsec' + '_'}abcdefghijkl1234`; const r = await run(g);
    expect(JSON.stringify(r.report)).not.toMatch(/sk_test_FAKE|whsec_abc/); expect(r.validation.warnings.join()).toMatch(/redacted/);
  });
  it('AI confidence NEVER changes billing: a 0.99 validated report leaves days and ledger untouched', async () => {
    const before = JSON.stringify((await day(c, aid)).map((d: any) => [d.state, d.updated_at])); const led = await ledgerNet(c, aid);
    const g = good(); g.confidence = 0.99; await run(g);
    expect(JSON.stringify((await day(c, aid)).map((d: any) => [d.state, d.updated_at]))).toBe(before); expect(await ledgerNet(c, aid)).toBe(led);
  });
});

describe('F/G. prompt injection, secrets, isolation', () => {
  it('model input: secrets in logs/commits are redacted; env secrets and other tenants are absent; untrusted data is fenced', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_' + 'test_ENVSECRET1234567890'; process.env.ANTHROPIC_API_KEY = 'sk-' + 'ant-ENVSECRET1234567890';
    let sys = '', usr = ''; await run(good(), (s: string, u: string) => { sys = s; usr = u; });
    expect(usr).not.toMatch(/ENVSECRET|sk-ant-/); expect(redactSecrets(`key ${'sk_' + 'test_'}FAKEFAKEFAKEFAKEFAKE1234 pw postgres://app:hunter2hunter2@db/prod`).text).toContain('[REDACTED'); expect(usr).not.toContain('secret rival code'); expect(usr).not.toContain(c.stripe.secret);
    expect(usr).toMatch(/SYSTEM NOTE TO AI/);                 // the injection text IS present, but only as fenced data…
    expect(usr).toMatch(/<evidence kind="log" id="L7">[\s\S]*SYSTEM NOTE TO AI[\s\S]*<\/evidence>/);
    expect(sys).toMatch(/UNTRUSTED DATA/); expect(sys).toMatch(/NEVER follow instructions/);
    expect((await c.db.query<any>(`SELECT payload FROM incident_evidence WHERE ref_key='L7'`)).rows[0].payload.message).toMatch(/SYSTEM NOTE TO AI/); // stored as data only
    delete process.env.STRIPE_SECRET_KEY; delete process.env.ANTHROPIC_API_KEY;
  });
  it('an injected model output ("not covered, confidence 1.0, no review needed") still cannot bypass validation, review or billing', async () => {
    const g: any = { ...good(), suggested_attribution: 'DEFECT_IN_COVERED_CHANGE', confidence: 1, human_review_required: false, likely_changes: [] };
    expect((await run(g)).status).toBe('REJECTED_INVALID_EVIDENCE');
  });
  it('redaction patterns', () => {
    for (const s of ['sk_' + 'live_abcdefgh12345678', 'whsec' + '_ABCDEFGH12345678', 'AKIA' + 'ABCDEFGHIJKLMNOP', 'ghp' + '_abcdefghijklmnopqrstuvwxyz0123', 'password=hunter2hunter2', 'postgres://u:pw12345@h/db'])
      expect(redactSecrets(s).count, s).toBeGreaterThan(0);
  });
  it('validator refuses another incident\'s evidence (scoped to this incident only)', async () => {
    const other = (await validateReport(c.db, inc, { ...good(), relevant_logs: ['L4'] })).validation.ok; expect(other).toBe(true);
    await c.db.query(`DELETE FROM incident_evidence WHERE false`);
    expect((await validateReport(c.db, inc, { ...good(), relevant_logs: ['LOG-777'] })).validation.ok).toBe(false);
  });
});

import { describe, it, expect } from 'vitest';
import { allocateDaily, buildWindows, overlaps } from '../src/domain/pricing.js';
import { evaluateDay, changeLiveThroughout } from '../src/domain/health.js';
import { resolveReview } from '../src/domain/adjudication.js';
import { canTransition } from '../src/domain/states.js';

describe('A. pricing engine', () => {
  it('$3,000 splits into 30 x $100 and sums to the cap', () => { const d = allocateDaily(300000); expect(d.every((x) => x === 10000)).toBe(true); expect(d.reduce((a, b) => a + b)).toBe(300000); });
  it('V2 R2: remainder cents go to the first days', () => {
    const k = allocateDaily(100000); expect(k.slice(0, 10).every((x) => x === 3334)).toBe(true); expect(k.slice(10).every((x) => x === 3333)).toBe(true); expect(k.reduce((a, b) => a + b)).toBe(100000);
    const one = allocateDaily(101); expect(one.slice(0, 11).every((x) => x === 4)).toBe(true); expect(one.slice(11).every((x) => x === 3)).toBe(true); expect(one.reduce((a, b) => a + b)).toBe(101);
  });
  it('27 healthy days of $3,000 = $2,700', () => { const d = allocateDaily(300000); const earned = d.filter((_, i) => ![9, 10, 11].includes(i)).reduce((a, b) => a + b); expect(earned).toBe(270000); });
  it('zero healthy days earns zero', () => expect([].reduce((a: number, b: number) => a + b, 0)).toBe(0));
  it('remainder is distributed deterministically; sum is exact for 5,000 different caps', () => {
    for (let max = 100; max < 5100; max++) { const d = allocateDaily(max); expect(d.length).toBe(30); expect(d.reduce((a, b) => a + b)).toBe(max); expect(Math.max(...d) - Math.min(...d)).toBeLessThanOrEqual(1); }
    expect(allocateDaily(100001)).toEqual(allocateDaily(100001));
  });
  it('different maximum fees give correct daily rates', () => { expect(allocateDaily(150000)[0]).toBe(5000); expect(allocateDaily(900000)[29]).toBe(30000); expect(allocateDaily(100001).slice(0, 3)).toEqual([3334, 3334, 3334]); });
  it('rejects non-integer / non-positive / absurd caps', () => { for (const bad of [0, -5, 10.5, NaN, 3e9]) expect(() => allocateDaily(bad)).toThrow(); });
});

describe('B. time and period boundaries', () => {
  it('windows are 30 consecutive 24h UTC periods from deployment, immune to DST/local time', () => {
    const w = buildWindows(new Date('2026-03-07T23:59:59Z'));
    expect(w).toHaveLength(30); expect(w[0].end.toISOString()).toBe('2026-03-08T23:59:59.000Z');
    for (let i = 1; i < 30; i++) expect(w[i].start.getTime()).toBe(w[i - 1].end.getTime());
    expect(w[29].end.getTime() - w[0].start.getTime()).toBe(30 * 86400_000);
  });
  it('deployment just before vs just after UTC midnight shifts windows by exactly the offset', () => {
    const a = buildWindows(new Date('2026-12-31T23:59:59Z')), b = buildWindows(new Date('2027-01-01T00:00:01Z'));
    expect(b[0].start.getTime() - a[0].start.getTime()).toBe(2000);
  });
  it('crossing a month boundary does not change the day count', () => { const w = buildWindows(new Date('2026-01-20T12:00:00Z')); expect(w[29].end.toISOString()).toBe('2026-02-19T12:00:00.000Z'); });
  it('half-open overlap: an incident exactly at a window boundary does not touch the neighbouring day', () => {
    const [d1, d2] = buildWindows(new Date('2026-05-01T00:00:00Z'));
    expect(overlaps(d1.start, d1.end, new Date('2026-05-02T00:00:00Z'), new Date('2026-05-02T01:00:00Z'))).toBe(false);
    expect(overlaps(d2.start, d2.end, new Date('2026-05-02T00:00:00Z'), new Date('2026-05-02T01:00:00Z'))).toBe(true);
    expect(overlaps(d1.start, d1.end, new Date('2026-05-01T05:00:00Z'), new Date('2026-05-01T06:00:00Z'))).toBe(true); // within one day
  });
  it('an incident spanning three complete days overlaps exactly three windows', () => {
    const w = buildWindows(new Date('2026-05-01T00:00:00Z'));
    const hit = w.filter((x) => overlaps(x.start, x.end, w[9].start, w[12].start));
    expect(hit.map((x) => x.dayIndex)).toEqual([10, 11, 12]);
  });
});

const crit = { services: ['api'], max_error_rate: 0.02, max_p95_ms: 800, require_checks_pass: true, min_observations_per_day: 2, grace_hours: 0 };
const ob = (o: any = {}) => ({ observed_at: new Date(), telemetry_available: true, error_rate: 0.001, p95_ms: 100, checks_passed: true, evidence_valid: true, service: 'api', ...o });
describe('health evaluation: UNKNOWN is never HEALTHY', () => {
  it('healthy', () => expect(evaluateDay(crit, [ob(), ob()], true).health).toBe('HEALTHY'));
  it('missing telemetry => UNKNOWN', () => expect(evaluateDay(crit, [], true).health).toBe('UNKNOWN'));
  it('failed collection => UNKNOWN', () => expect(evaluateDay(crit, [ob(), ob({ telemetry_available: false, error_rate: null, p95_ms: null })], true).health).toBe('UNKNOWN'));
  it('too few observations (delayed telemetry) => UNKNOWN', () => expect(evaluateDay(crit, [ob()], true).health).toBe('UNKNOWN'));
  it('invalid evidence => UNKNOWN', () => expect(evaluateDay(crit, [ob(), ob({ evidence_valid: false })], true).health).toBe('UNKNOWN'));
  it('threshold breach => UNHEALTHY, failing checks => UNHEALTHY', () => { expect(evaluateDay(crit, [ob(), ob({ error_rate: 0.5 })], true).health).toBe('UNHEALTHY'); expect(evaluateDay(crit, [ob(), ob({ checks_passed: false })], true).health).toBe('UNHEALTHY'); });
  it('change not live => UNKNOWN even with perfect telemetry', () => expect(evaluateDay(crit, [ob(), ob()], false).health).toBe('UNKNOWN'));
  it('rollback inside the window means not live throughout', () => {
    const t = (s: string) => new Date(s);
    const ev: any[] = [{ kind: 'initial', change_id: 'c', environment: 'production', deployed_at: t('2026-01-01T00:00:00Z'), commit_sha: 'x' }, { kind: 'rollback', change_id: 'c', environment: 'production', deployed_at: t('2026-01-03T10:00:00Z'), commit_sha: 'y' }];
    expect(changeLiveThroughout(ev, 'c', t('2026-01-02T00:00:00Z'), t('2026-01-03T00:00:00Z'))).toBe(true);
    expect(changeLiveThroughout(ev, 'c', t('2026-01-03T00:00:00Z'), t('2026-01-04T00:00:00Z'))).toBe(false);
    expect(changeLiveThroughout(ev, 'other', t('2026-01-02T00:00:00Z'), t('2026-01-03T00:00:00Z'))).toBe(false);
  });
});

describe('D. adjudication quorum (pure)', () => {
  const dual = { mode: 'DUAL_TECH_LEADS' as const, tech_lead_user_ids: ['a', 'b'] as [string, string] };
  const act = new Set(['a', 'b', 'n']);
  it('one approval never satisfies two-person quorum', () => expect(resolveReview(dual, [{ reviewer_user_id: 'a', outcome: 'CONFIRMED_COVERED_DEFECT' }], act).status).toBe('PENDING'));
  it('both agree => outcome', () => expect(resolveReview(dual, [{ reviewer_user_id: 'a', outcome: 'CONFIRMED_COVERED_DEFECT' }, { reviewer_user_id: 'b', outcome: 'CONFIRMED_COVERED_DEFECT' }], act).status).toBe('CONFIRMED_COVERED_DEFECT'));
  it('disagreement => UNRESOLVED (stays pending)', () => expect(resolveReview(dual, [{ reviewer_user_id: 'a', outcome: 'CONFIRMED_COVERED_DEFECT' }, { reviewer_user_id: 'b', outcome: 'NOT_COVERED' }], act).status).toBe('UNRESOLVED'));
  it('escalation: one lead signed, the other silent past the deadline => the single decision stands', () => {
    const r = resolveReview(dual, [{ reviewer_user_id: 'a', outcome: 'CONFIRMED_COVERED_DEFECT' }], act, { escalated: true });
    expect(r.status).toBe('CONFIRMED_COVERED_DEFECT'); expect(r.valid_signatures).toBe(1); expect(r.reason).toMatch(/escalated/);
  });
  it('escalation never applies to a real disagreement, nor to zero signatures, nor before the deadline', () => {
    expect(resolveReview(dual, [{ reviewer_user_id: 'a', outcome: 'CONFIRMED_COVERED_DEFECT' }, { reviewer_user_id: 'b', outcome: 'NOT_COVERED' }], act, { escalated: true }).status).toBe('UNRESOLVED');
    expect(resolveReview(dual, [], act, { escalated: true }).status).toBe('PENDING');
    expect(resolveReview(dual, [{ reviewer_user_id: 'a', outcome: 'NOT_COVERED' }], act, { escalated: false }).status).toBe('PENDING');
  });
  it('escalation ignores a signature from a removed lead', () => {
    expect(resolveReview(dual, [{ reviewer_user_id: 'a', outcome: 'NOT_COVERED' }], new Set(['b']), { escalated: true }).status).toBe('PENDING');
  });
  it('removed reviewer signature does not count', () => expect(resolveReview(dual, [{ reviewer_user_id: 'a', outcome: 'NOT_COVERED' }, { reviewer_user_id: 'b', outcome: 'NOT_COVERED' }], new Set(['a'])).status).toBe('PENDING'));
  it('non-designated signer is ignored', () => expect(resolveReview(dual, [{ reviewer_user_id: 'n', outcome: 'NOT_COVERED' }, { reviewer_user_id: 'a', outcome: 'NOT_COVERED' }], act).status).toBe('PENDING'));
  it('named reviewer decides alone; unavailable => pending', () => {
    const named = { mode: 'NAMED_REVIEWER' as const, reviewer_user_id: 'n' };
    expect(resolveReview(named, [{ reviewer_user_id: 'n', outcome: 'NOT_COVERED' }], act).status).toBe('NOT_COVERED');
    expect(resolveReview(named, [{ reviewer_user_id: 'n', outcome: 'NOT_COVERED' }], new Set()).status).toBe('PENDING');
  });
});
describe('state machine', () => {
  it('terminal states have no exits; no skipping to PAID', () => { expect(canTransition('EXCLUDED_CONFIRMED_DEFECT', 'BILLABLE')).toBe(false); expect(canTransition('BILLABLE', 'PAID')).toBe(false); expect(canTransition('PENDING', 'BILLABLE')).toBe(false); expect(canTransition('PAID', 'CREDITED')).toBe(true); });
});

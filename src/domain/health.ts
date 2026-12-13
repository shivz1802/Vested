import type { Terms } from './terms.js';

export type Health = 'HEALTHY' | 'UNHEALTHY' | 'UNKNOWN';
export interface Observation { observed_at: Date; telemetry_available: boolean; error_rate: number | null; p95_ms: number | null; checks_passed: boolean | null; evidence_valid: boolean; service: string; }
export interface DeploymentEvent { kind: 'initial' | 'remediation' | 'rollback' | 'unrelated'; commit_sha: string; deployed_at: Date; change_id: string | null; environment: string; }

/**
 * Is the covered change live in production for the ENTIRE window [start,end)?
 * initial/remediation => live, rollback => not live. Unrelated deployments are ignored.
 */
export function changeLiveThroughout(events: DeploymentEvent[], changeId: string, start: Date, end: Date): boolean {
  const evs = events.filter((e) => e.environment === 'production' && e.change_id === changeId && e.kind !== 'unrelated')
    .sort((a, b) => a.deployed_at.getTime() - b.deployed_at.getTime());
  let live = false;
  for (const e of evs) { if (e.deployed_at.getTime() <= start.getTime()) live = e.kind !== 'rollback'; }
  if (!live) return false;
  return !evs.some((e) => e.kind === 'rollback' && e.deployed_at.getTime() > start.getTime() && e.deployed_at.getTime() < end.getTime());
}

/** UNKNOWN is never HEALTHY: missing/failed/invalid telemetry yields UNKNOWN, a threshold breach yields UNHEALTHY. */
export function evaluateDay(c: Terms['health_criteria'], obs: Observation[], live: boolean): { health: Health; reasons: string[] } {
  if (!live) return { health: 'UNKNOWN', reasons: ['agreed change not live in production for the whole window'] };
  const relevant = obs.filter((o) => c.services.includes(o.service));
  const reasons: string[] = [];
  const unhealthy: string[] = [];
  const usable = relevant.filter((o) => o.telemetry_available && o.evidence_valid && o.error_rate !== null && o.p95_ms !== null);
  for (const o of usable) {
    if ((o.error_rate as number) > c.max_error_rate) unhealthy.push(`error_rate ${o.error_rate} > ${c.max_error_rate} @ ${o.observed_at.toISOString()}`);
    if ((o.p95_ms as number) > c.max_p95_ms) unhealthy.push(`p95 ${o.p95_ms}ms > ${c.max_p95_ms}ms @ ${o.observed_at.toISOString()}`);
    if (c.require_checks_pass && o.checks_passed !== true) unhealthy.push(`required checks not passing @ ${o.observed_at.toISOString()}`);
  }
  if (unhealthy.length) return { health: 'UNHEALTHY', reasons: unhealthy.slice(0, 5) };
  if (relevant.some((o) => !o.telemetry_available)) reasons.push('telemetry collection failed for part of the window');
  if (relevant.some((o) => !o.evidence_valid)) reasons.push('observation failed evidence validation');
  if (usable.length < c.min_observations_per_day) reasons.push(`only ${usable.length}/${c.min_observations_per_day} valid observations`);
  if (reasons.length) return { health: 'UNKNOWN', reasons };
  return { health: 'HEALTHY', reasons: [] };
}

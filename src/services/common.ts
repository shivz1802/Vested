import crypto from 'node:crypto';
import type { Db, Queryable } from '../db/db.js';

export class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'error') { super(message); }
}
export const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export interface Principal { userId: string; email: string; name: string; memberships: { org_id: string; role: 'admin' | 'tech_lead' | 'reviewer'; kind: 'agency' | 'client' | 'independent' }[]; }
export const SYSTEM = 'system';

export async function loadPrincipal(db: Queryable, userId: string): Promise<Principal | null> {
  const u = await db.query<any>('SELECT id,email,name FROM users WHERE id=$1', [userId]);
  if (!u.rows[0]) return null;
  const m = await db.query<any>(`SELECT m.org_id, m.role, o.kind FROM memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=$1 AND m.revoked_at IS NULL`, [userId]);
  return { userId, email: u.rows[0].email, name: u.rows[0].name, memberships: m.rows };
}

export async function audit(q: Queryable, actor: string, action: string, entityType: string, entityId: string, agreementId: string | null, details: unknown = {}) {
  await q.query('INSERT INTO audit_log(actor,action,entity_type,entity_id,agreement_id,details) VALUES ($1,$2,$3,$4,$5,$6)', [actor, action, entityType, entityId, agreementId, JSON.stringify(details)]);
}

/** Tenant-scoped agreement fetch. Throws 404 (not 403) for non-parties to avoid existence leaks. */
export async function getAgreementFor(q: Queryable, p: Principal, id: string, opts: { forUpdate?: boolean } = {}) {
  const orgIds = p.memberships.map((m) => m.org_id);
  const r = await q.query<any>(`SELECT a.* FROM agreements a WHERE a.id=$1 AND (a.agency_org_id = ANY($2::text[]) OR a.client_org_id = ANY($2::text[])
    OR EXISTS (SELECT 1 FROM agreement_versions v WHERE v.agreement_id=a.id AND v.version=a.current_version AND (v.terms->'reviewers'->>'reviewer_user_id' = $3 OR v.terms->'reviewers'->'tech_lead_user_ids' @> to_jsonb($3::text) OR v.terms->'reviewers'->>'backup_reviewer_user_id' = $3 OR v.terms->'reviewers'->'backup_user_ids' @> to_jsonb($3::text))))${opts.forUpdate ? ' FOR UPDATE OF a' : ''}`, [id, orgIds, p.userId]);
  if (!r.rows[0]) throw new HttpError(404, 'agreement not found');
  return r.rows[0];
}
export const partyOf = (p: Principal, a: { agency_org_id: string; client_org_id: string }): 'agency' | 'client' | null => {
  if (p.memberships.some((m) => m.org_id === a.agency_org_id && m.role === 'admin')) return 'agency';
  if (p.memberships.some((m) => m.org_id === a.client_org_id && m.role === 'admin')) return 'client';
  return null;
};
export async function effectiveTerms(q: Queryable, agreementId: string) {
  const r = await q.query<any>(`SELECT v.terms, v.version, v.terms_hash FROM agreement_versions v JOIN agreements a ON a.id=v.agreement_id AND v.version=a.current_version WHERE a.id=$1`, [agreementId]);
  return r.rows[0] as { terms: import('../domain/terms.js').Terms; version: number; terms_hash: string };
}
export type { Db, Queryable };

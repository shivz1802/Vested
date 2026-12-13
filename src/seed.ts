import type { Db } from './db/db.js';
import { NORTHSTAR_COMMITS, FEATURE } from './fixtures/northstar.js';

export const IDS = {
  agency: 'org_demo_agency', client: 'org_northstar', panel: 'org_indep_panel', rival: 'org_rival_agency', orbit: 'org_orbit',
  ada: 'u_ada', grace: 'u_grace', priya: 'u_priya', marcus: 'u_marcus', ines: 'u_ines', eve: 'u_eve', otto: 'u_otto',
  kofi: 'u_kofi', lena: 'u_lena', ravi: 'u_ravi', // named backup reviewers
  repo: 'repo_northstar_billing', rivalRepo: 'repo_orbit_app',
};
export const PERSONAS = [
  { id: IDS.ada, email: 'ada@demo-agency.test', name: 'Ada Okafor', title: 'Agency admin · Demo Development Agency' },
  { id: IDS.grace, email: 'grace@demo-agency.test', name: 'Grace Lindqvist', title: 'Technical lead · Demo Development Agency' },
  { id: IDS.priya, email: 'priya@northstar.test', name: 'Priya Raman', title: 'Client admin · Northstar SaaS Inc.' },
  { id: IDS.marcus, email: 'marcus@northstar.test', name: 'Marcus Webb', title: 'Technical lead · Northstar SaaS Inc.' },
  { id: IDS.ines, email: 'ines@independent.test', name: 'Ines Duarte', title: 'Independent reviewer' },
  { id: IDS.eve, email: 'eve@rival-agency.test', name: 'Eve Tanaka', title: 'Admin · Rival Agency (other tenant)' },
  { id: IDS.kofi, email: 'kofi@demo-agency.test', name: 'Kofi Mensah', title: 'Backup technical lead · Demo Development Agency' },
  { id: IDS.lena, email: 'lena@northstar.test', name: 'Lena Ortiz', title: 'Backup technical lead · Northstar SaaS Inc.' },
  { id: IDS.ravi, email: 'ravi@independent.test', name: 'Ravi Shah', title: 'Backup independent reviewer' },
];

export async function seedBase(db: Db) {
  const org = (id: string, name: string, kind: string, country: string) => db.query('INSERT INTO organizations(id,name,kind,country) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [id, name, kind, country]);
  await org(IDS.agency, 'Demo Development Agency', 'agency', 'IN');
  await org(IDS.client, 'Northstar SaaS Inc.', 'client', 'US');
  await org(IDS.panel, 'Independent Reliability Panel', 'independent', 'GB');
  await org(IDS.rival, 'Rival Agency Ltd', 'agency', 'PL');
  await org(IDS.orbit, 'Orbit Analytics Co', 'client', 'CA');
  const user = (id: string, email: string, name: string) => db.query('INSERT INTO users(id,email,name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, email, name]);
  const mem = (u: string, o: string, r: string) => db.query('INSERT INTO memberships(id,user_id,org_id,role) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [`m_${u}_${o}_${r}`, u, o, r]);
  for (const p of PERSONAS) await user(p.id, p.email, p.name);
  await mem(IDS.ada, IDS.agency, 'admin'); await mem(IDS.grace, IDS.agency, 'tech_lead');
  await mem(IDS.priya, IDS.client, 'admin'); await mem(IDS.marcus, IDS.client, 'tech_lead');
  await mem(IDS.ines, IDS.panel, 'reviewer'); await mem(IDS.eve, IDS.rival, 'admin');
  await mem(IDS.kofi, IDS.agency, 'tech_lead'); await mem(IDS.lena, IDS.client, 'tech_lead'); await mem(IDS.ravi, IDS.panel, 'reviewer');
  await db.query(`INSERT INTO repositories(id,org_id,name,url,default_branch) VALUES ($1,$2,'harbor-pine-checkout','fixture://harbor-pine-checkout','main') ON CONFLICT DO NOTHING`, [IDS.repo, IDS.agency]);
  for (const c of NORTHSTAR_COMMITS) {
    await db.query('INSERT INTO repo_commits(repo_id,sha,parent_sha,message,author,committed_at,diff) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING', [IDS.repo, c.sha, c.parent, c.message, c.author, c.committed_at, c.diff]);
    for (const [path, content] of Object.entries(c.files)) await db.query('INSERT INTO repo_files(repo_id,sha,path,content) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [IDS.repo, c.sha, path, content]);
  }
  // A second tenant's repository, used to prove isolation.
  await db.query(`INSERT INTO repositories(id,org_id,name,url) VALUES ($1,$2,'orbit-app','fixture://orbit-app') ON CONFLICT DO NOTHING`, [IDS.rivalRepo, IDS.rival]);
  const rsha = 'a'.repeat(40);
  await db.query(`INSERT INTO repo_commits(repo_id,sha,message,author,committed_at,diff) VALUES ($1,$2,'init','x','2026-11-01T00:00:00Z','') ON CONFLICT DO NOTHING`, [IDS.rivalRepo, rsha]);
  await db.query(`INSERT INTO repo_files(repo_id,sha,path,content) VALUES ($1,$2,'app.ts','secret rival code') ON CONFLICT DO NOTHING`, [IDS.rivalRepo, rsha]);
}

export const DEMO_TERMS = () => ({
  client_org_id: IDS.client, repository_id: IDS.repo, pr_ref: 'PR-142', target_branch: 'main', title: 'Multi-currency prices at checkout',
  accepted_commit_sha: FEATURE.sha, production_deployment_ref: 'd-881', max_fee_cents: 300_000,
  health_criteria: { services: ['checkout-api'], max_error_rate: 0.01, max_p95_ms: 800, require_checks_pass: true, min_observations_per_day: 2, grace_hours: 6 },
  qualifying_severities: ['SEV1', 'SEV2', 'SEV3'],
  covered_defect_definition: 'A reproducible defect introduced by the accepted commit that causes incorrect amounts or failed checkout requests in production.',
  exclusions: ['Defects that pre-date the accepted commit', 'Third-party API or payment-provider outages', 'Cloud infrastructure outages', 'Client configuration or data changes', 'Changes deployed by parties other than the agency'],
  reviewers: { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [IDS.grace, IDS.marcus], backup_user_ids: [IDS.kofi, IDS.lena] },
});

/** V2 "Start demo": a fully isolated tenant set (agency, client, 6 users, repo, accepted agreement) per visitor. */
/** True for a person created by seedVisit (one isolated "Start demo" space), as opposed to the global seeded personas. */
export const isVisitorUser = (userId: string) => /^u_(ada|grace|priya|marcus|kofi|lena)_[0-9a-f]{8}$/.test(userId);

export async function seedVisit(db: Db, sfx: string) {
  const ids = { agency: `org_a_${sfx}`, client: `org_c_${sfx}`, repo: `repo_${sfx}`, ada: `u_ada_${sfx}`, grace: `u_grace_${sfx}`, priya: `u_priya_${sfx}`, marcus: `u_marcus_${sfx}`, kofi: `u_kofi_${sfx}`, lena: `u_lena_${sfx}` };
  await db.query(`INSERT INTO organizations(id,name,kind,country) VALUES ($1,'Kiln Labs (fictional agency)','agency','IN'),($2,'Harbor & Pine (fictional client)','client','US')`, [ids.agency, ids.client]);
  const users: [string, string, string, string, string][] = [
    [ids.ada, `ada.${sfx}@kiln.test`, 'Ada · Agency admin', ids.agency, 'admin'], [ids.grace, `grace.${sfx}@kiln.test`, 'Grace · Agency tech lead', ids.agency, 'tech_lead'],
    [ids.priya, `priya.${sfx}@harbor.test`, 'Priya · Client admin', ids.client, 'admin'], [ids.marcus, `marcus.${sfx}@harbor.test`, 'Marcus · Client tech lead', ids.client, 'tech_lead'],
    [ids.kofi, `kofi.${sfx}@kiln.test`, 'Kofi · Agency backup reviewer', ids.agency, 'tech_lead'], [ids.lena, `lena.${sfx}@harbor.test`, 'Lena · Client backup reviewer', ids.client, 'tech_lead']];
  for (const [id, email, name, org, role] of users) {
    await db.query('INSERT INTO users(id,email,name) VALUES ($1,$2,$3)', [id, email, name]);
    await db.query('INSERT INTO memberships(id,user_id,org_id,role) VALUES ($1,$2,$3,$4)', [`m_${id}`, id, org, role]);
  }
  await db.query(`INSERT INTO repositories(id,org_id,name,url,default_branch) VALUES ($1,$2,'harbor-pine-checkout','fixture://harbor-pine-checkout','main')`, [ids.repo, ids.agency]);
  for (const c of NORTHSTAR_COMMITS) {
    await db.query('INSERT INTO repo_commits(repo_id,sha,parent_sha,message,author,committed_at,diff) VALUES ($1,$2,$3,$4,$5,$6,$7)', [ids.repo, c.sha, c.parent, c.message, c.author, c.committed_at, c.diff]);
    for (const [path, content] of Object.entries(c.files)) await db.query('INSERT INTO repo_files(repo_id,sha,path,content) VALUES ($1,$2,$3,$4)', [ids.repo, c.sha, path, content]);
  }
  return ids;
}

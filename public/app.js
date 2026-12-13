// Vested UI. Builds DOM nodes only (never HTML strings): every server string, including AI text, is inserted as a text node.
const $app = document.getElementById('app');
let ME = null, CFG = { personas: [] }, poll = null;

const h = (tag, attrs, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'value') el.value = v; else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) { if (kid == null || kid === false) continue; el.append(kid instanceof Node ? kid : document.createTextNode(String(kid))); }
  return el;
};
const svg = (d) => { const NS = 'http://www.w3.org/2000/svg'; const s = document.createElementNS(NS, 'svg'); s.setAttribute('viewBox', '0 0 32 32'); const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '3.5'); p.setAttribute('fill', 'none'); p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round'); s.append(p); return s; };
// Minor units → display string in the agreement's own currency. Amounts in different currencies are never added together.
const SYM = { USD: '$', EUR: '€', GBP: '£' };
const money = (c, cur = 'USD') => (c < 0 ? '-' : '') + (SYM[cur] ?? cur + ' ') + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd = (c) => money(c, 'USD');
const curOf = (d) => (c) => money(c, d.terms.currency || 'USD');
const dt = (s) => (s ? new Date(s).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');
const short = (s) => (s || '').slice(0, 8);
// CSRF: the server sets a script-readable `vcsrf` cookie with the session; every state-changing request echoes it in a header.
const csrf = () => (/(?:^|;\s*)vcsrf=([^;]+)/.exec(document.cookie) || [])[1] || '';
const api = async (method, url, body) => {
  const headers = { 'content-type': 'application/json' }; if (method !== 'GET') headers['x-csrf-token'] = csrf();
  const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error ? j.error + (j.details ? ': ' + j.details.join('; ') : '') : r.statusText); e.status = r.status; throw e; }
  return j;
};
// Stacked, typed, dismissible toasts (click or Esc). The container is a live region so screen readers announce them.
const toasts = h('div', { class: 'toasts', 'aria-live': 'polite' });
document.body.append(toasts);
const dismiss = (t) => { t.classList.add('out'); setTimeout(() => t.remove(), 160); };
const toast = (m, bad) => { const t = h('div', { class: 'toast' + (bad ? ' bad' : ''), role: bad ? 'alert' : 'status', onclick: () => dismiss(t) }, m); toasts.append(t); while (toasts.children.length > 4) toasts.firstChild.remove(); setTimeout(() => t.isConnected && dismiss(t), bad ? 7000 : 4000); };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') [...toasts.children].forEach(dismiss); });
// Busy state: blocks double clicks (a second "Start demo"/"Authorize" click used to create duplicate work) and shows a spinner.
const setBusy = (b, on) => { b.classList.toggle('busy', on); b.disabled = on; if (on) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy'); };
const act = (fn, okMsg) => async (ev) => { const b = ev.currentTarget; if (b.disabled) return; setBusy(b, true); try { const r = await fn(); if (okMsg) toast(okMsg); await route(); return r; } catch (e) { toast(e.message, true); setBusy(b, false); } };
const STATE_LABEL = { PENDING: 'Pending', PROVISIONALLY_HEALTHY: 'Provisionally healthy', BILLABLE: 'Billable', INCIDENT_PAUSED: 'Incident paused', UNDER_REVIEW: 'Under review', EXCLUDED_CONFIRMED_DEFECT: 'Excluded (confirmed defect)', BILLABLE_AFTER_REVIEW: 'Billable after review', METER_SUBMITTED: 'Meter submitted', INVOICED: 'Invoiced', PAID: 'Paid', CREDITED: 'Credited' };
const tile = (k, v, cls = '') => h('div', { class: 'tile ' + cls }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v));
const chip = (t, cls) => h('span', { class: 'chip ' + (cls || (['ACTIVE', 'AUTHORIZED', 'COMPLETED', 'PAID'].includes(t) ? 'ok' : ['REQUIRES_ATTENTION', 'CANCELLED'].includes(t) ? 'bad' : '')) }, String(t).replaceAll('_', ' '));
const kv = (k, v) => [h('dt', null, k), h('dd', null, v)];
const list = (t, xs) => h('div', null, h('h3', null, t), xs.length ? h('ul', { class: 'small' }, xs.map((x) => h('li', null, x))) : h('div', { class: 'small mut' }, 'none'));

// ---------- chrome ----------
function shell(...content) {
  const isAgencyAdmin = ME && ME.memberships.some((m) => m.kind === 'agency' && m.role === 'admin');
  const nav = ME ? h('nav', null, h('a', { href: '#/dashboard' }, 'Agreements'), isAgencyAdmin && h('a', { href: '#/new' }, 'New agreement')) : null;
  return h('div', null,
    h('header', { class: 'top' }, h('a', { class: 'logo', href: '#/' }, svg('M8 10l8 14 8-14'), 'Vested'), nav, h('div', { class: 'sp' }),
      themeToggle(),
      CFG.demo_mode && h('span', { class: 'chip demo' }, 'DEMO MODE · STRIPE SANDBOX'),
      ME ? h('div', { class: 'who' }, h('div', null, ME.user.name), ME.demo_visitor
        // A demo visitor's people exist only inside their own demo: switching to the global personas would lose the agreement.
        ? h('a', { href: '#/', title: 'To act as Ada, Priya, Grace or Marcus use "Viewing as" on the agreement or incident page', onclick: async (e) => { if (!confirm('Leave this demo? You will lose access to this agreement. To act as Grace or Marcus, use "Viewing as" on the agreement or incident page instead.')) { e.preventDefault(); return; } await api('POST', '/api/auth/logout'); ME = null; } }, 'Leave demo')
        : h('a', { href: '#/login', onclick: async () => { await api('POST', '/api/auth/logout'); ME = null; } }, ME.demo_session ? 'Switch user' : 'Sign out')) : h('a', { class: 'btn sm', href: '#/login' }, CFG.demo_mode ? 'Open the demo' : 'Sign in')),
    h('main', null, ...content));
}
// Re-rendering the SAME route (after Skip 1 day, a vote, ...) keeps the scroll position; navigating to another route starts at the top.
let lastRoute = null, atTop = true;
const mount = (...c) => { const y = window.scrollY; $app.replaceChildren(shell(...c)); window.scrollTo(0, atTop ? 0 : y); atTop = false; };
const skeleton = () => mount(h('div', { class: 'skel t' }), h('div', { class: 'grid g6' }, Array.from({ length: 6 }, () => h('div', { class: 'skel tile' }))), h('div', { class: 'skel c' }));
const ns = 'http://www.w3.org/2000/svg';
const sv = (cls, kids) => { const e = document.createElementNS(ns, 'svg'); e.setAttribute('viewBox', '0 0 24 24'); e.setAttribute('aria-hidden', 'true'); e.setAttribute('class', cls); kids.forEach(([tag, a]) => { const k = document.createElementNS(ns, tag); for (const [n, v] of Object.entries(a)) k.setAttribute(n, v); e.append(k); }); return e; };
function themeToggle() {
  const label = () => (window.vestedTheme.get() === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
  const b = h('button', { class: 'theme-toggle', type: 'button', title: label(), 'aria-label': label(), onclick: () => { window.vestedTheme.toggle(); b.title = label(); b.setAttribute('aria-label', label()); } },
    sv('sun', [['circle', { cx: 12, cy: 12, r: 4 }], ['path', { d: 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4' }]]),
    sv('moon', [['path', { d: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z' }]]));
  return b;
}

// ---------- landing ----------
function landing() {
  const ribbon = Array.from({ length: 30 }, (_, i) => h('div', { class: i >= 9 && i < 12 ? 'st-EXCLUDED_CONFIRMED_DEFECT' : 'st-BILLABLE' }));
  const demoCur = h('select', { style: 'width:auto', 'aria-label': 'Billing currency' }, (CFG.currencies || ['USD']).map((c) => h('option', { value: c }, c)));
  const startBtn = h('button', { class: 'btn', onclick: async (ev) => { const b = ev.currentTarget; if (b.disabled) return; setBusy(b, true); try { const r = await api('POST', '/api/demo/start', { currency: demoCur.value }); ME = await api('GET', '/api/me'); location.hash = `#/agreements/${r.agreement_id}`; } catch (e) { toast(e.message, true); setBusy(b, false); } } }, 'Start demo');
  mount(
    h('section', { class: 'hero' },
      h('div', null,
        h('div', { class: 'chip' }, 'Reliability-earned billing for AI-first agencies'),
        h('h1', null, 'Code ', h('em', null, 'earns'), ' its fee.'),
        h('p', null, 'AI agencies ship changes in hours, but clients are asked to pay before the code has any production record. Vested turns every production change into a 30-day reliability agreement: the fee accrues one healthy day at a time, and days lost to a confirmed defect are never billed.'),
        h('div', { class: 'row', style: 'margin-top:22px' }, startBtn,
          h('label', { class: 'small', style: 'display:inline-flex;gap:6px;align-items:center' }, 'Billing currency', demoCur), h('a', { class: 'btn ghost', href: '#how' }, 'How it works'))),
      h('div', { class: 'card' }, h('div', { class: 'small mut', style: 'margin-bottom:10px' }, 'PR-214 · New subscription-pricing engine · $3,000 maximum'), h('div', { class: 'ribbon' }, ribbon),
        h('div', { class: 'row', style: 'justify-content:space-between;margin-top:14px' },
          h('div', null, h('div', { class: 'small mut' }, 'Earned'), h('div', { class: 'mono serif', style: 'font-size:30px;color:var(--earn)' }, '$2,700')),
          h('div', null, h('div', { class: 'small mut' }, 'Defect days (never billed)'), h('div', { class: 'mono serif', style: 'font-size:30px;color:var(--red)' }, '3 × $100'))))),
    h('h2', { id: 'how' }, 'How a reliability agreement works'),
    h('div', { class: 'steps' },
      h('div', null, h('b', null, 'Agree.'), ' The agency proposes a maximum fee for one production change; both parties accept versioned, immutable terms.'),
      h('div', null, h('b', null, 'Authorize.'), ' The client saves a payment method through Stripe Checkout. Only a verified webhook activates anything.'),
      h('div', null, h('b', null, 'Accrue.'), ' Once the commit is live, each healthy UTC day earns 1/30 of the cap. Unknown is never healthy.'),
      h('div', null, h('b', null, 'Investigate.'), ' A production incident pauses only the affected change. AI assembles evidence-linked findings that the backend verifies.'),
      h('div', null, h('b', null, 'Adjudicate & bill.'), ' Named humans decide. Defect days are excluded; earned days are metered to Stripe and invoiced monthly.')),
    h('div', { class: 'grid g2', style: 'margin-top:28px' },
      h('div', { class: 'card' }, h('h3', null, 'Built for the overseas client'), h('p', null, 'A client in another time zone and legal system gets the same thing everywhere: a fixed UTC clock, an evidence trail and a ledger they can reconcile line by line against their Stripe invoice.')),
      h('div', { class: 'card' }, h('h3', null, 'What Vested is not'), h('p', null, 'Not escrow, not a marketplace, not a payout rail. Payments go straight to the agency’s own Stripe account; Vested measures contractually earned service fees.'))));
}

// ---------- login ----------
// Real sign-in: email magic link (no passwords). The link opens #/login?token=… and is exchanged once for a session.
function emailSignIn() {
  if (!CFG.email_login) return h('p', { class: 'small mut' }, 'Email sign-in is not configured on this deployment.');
  const email = h('input', { type: 'email', placeholder: 'you@company.com', autocomplete: 'email', 'aria-label': 'Work email' });
  const out = h('p', { class: 'small mut', 'aria-live': 'polite' });
  const btn = h('button', { class: 'btn' }, 'Email me a link');
  const send = async () => {
    if (btn.disabled) return; if (!email.checkValidity() || !email.value) { email.focus(); return toast('Enter a valid email', true); }
    setBusy(btn, true);
    try { await api('POST', '/api/auth/magic-link', { email: email.value }); out.textContent = 'If that address has an account, a sign-in link is on its way. It works once, for 15 minutes.'; }
    catch (e) { toast(e.message, true); } finally { setBusy(btn, false); }
  };
  btn.onclick = send; email.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  return h('div', { class: 'card', style: 'max-width:640px' }, h('h3', null, 'Sign in with email'), h('p', { class: 'small mut' }, 'We email you a one-time link. No passwords.'), email, h('div', { class: 'row', style: 'margin-top:8px' }, btn), out);
}
async function verifyLink(query) {
  const token = new URLSearchParams(query).get('token');
  history.replaceState(null, '', '#/login'); // keep the token out of history
  try { await api('POST', '/api/auth/verify', { token }); ME = await api('GET', '/api/me'); location.hash = '#/dashboard'; }
  catch (e) { mount(h('h1', null, 'Sign in'), h('div', { class: 'banner bad' }, e.message), emailSignIn()); }
}

function login() {
  const p = CFG.personas || [];
  if (!CFG.demo_mode) return mount(h('h1', null, 'Sign in'), emailSignIn());
  mount(h('h1', null, 'Open the demo'), emailSignIn(),
    h('div', { class: 'banner demo' }, 'DEMO MODE: pick a persona. These are seeded demo accounts (no passwords); this login does not exist in a real deployment.'),
    h('div', { style: 'max-width:640px' }, p.length ? p.map((x) => h('div', { class: 'persona' }, h('div', null, h('b', null, x.name), h('div', { class: 'small mut' }, x.title)),
      h('button', { class: 'btn sm', onclick: async (ev) => { const b = ev.currentTarget; if (b.disabled) return; setBusy(b, true); try { await api('POST', '/api/auth/demo-login', { email: x.email }); ME = await api('GET', '/api/me'); location.hash = '#/dashboard'; } catch (e) { toast(e.message, true); setBusy(b, false); } } }, 'Sign in'))) : h('p', null, 'Demo logins are disabled on this deployment.')),
    h('p', { class: 'small mut' }, 'Suggested order: Ada (agency) proposes and accepts → Priya (client) accepts and authorizes payment in Stripe Checkout → deploy and advance the simulated clock → Grace + Marcus adjudicate the incident.'));
}

function connectRepo() {
  const name = h('input', { placeholder: 'owner/repository', 'aria-label': 'GitHub repository' });
  const btn = h('button', { class: 'btn' }, 'Connect repository');
  btn.onclick = async () => { if (btn.disabled) return; setBusy(btn, true); try { await api('POST', '/api/repositories', { full_name: name.value.trim() }); toast('Repository connected'); await route(); } catch (e) { toast(e.message, true); setBusy(btn, false); } };
  return h('div', { class: 'card', style: 'max-width:640px' }, h('h3', null, 'Connect a GitHub repository'),
    h('p', { class: 'small mut' }, 'Production deployments of the accepted commit then arrive through the GitHub webhook and start the agreement. Code is read only as AI evidence, redacted.'), name, h('div', { class: 'row', style: 'margin-top:8px' }, btn));
}

// ---------- dashboard ----------
async function dashboard() {
  const list_ = await api('GET', '/api/agreements');
  const sum = (k) => list_.reduce((t, a) => t + a[k], 0);
  // Money totals are grouped per currency (e.g. "$3,000.00 · €2,500.00"), never summed across currencies.
  const curs = [...new Set(list_.map((a) => a.currency || 'USD'))];
  const msum = (k) => (curs.length ? curs.map((c) => money(list_.filter((a) => (a.currency || 'USD') === c).reduce((t, a) => t + a[k], 0), c)).join(' · ') : usd(0));
  const isAgencyAdmin = ME.memberships.some((m) => m.kind === 'agency' && m.role === 'admin');
  mount(h('h1', null, 'Reliability agreements'),
    h('div', { class: 'grid g6', style: 'margin-bottom:20px' },
      tile('Active agreements', list_.filter((a) => a.status === 'ACTIVE').length), tile('Maximum fees', msum('max_fee_cents')), tile('Earned', msum('earned_cents'), 'earn'),
      tile('Paused', msum('paused_cents'), 'pause'), tile('Excluded', msum('excluded_cents'), 'excl'), tile('Open incidents', sum('open_incidents'))),
    list_.length ? h('div', { class: 'card' }, h('table', null, h('thead', null, h('tr', null, ['Change', 'Parties', 'Status', 'Max fee', 'Earned', 'Healthy days', 'Incidents'].map((x, i) => h('th', { class: i > 2 ? 'num' : '' }, x)))),
      h('tbody', null, list_.map((a) => h('tr', null,
        h('td', null, h('a', { href: `#/agreements/${a.id}` }, a.title), h('div', { class: 'small mut' }, a.pr_ref)), h('td', null, h('div', null, a.agency_name), h('div', { class: 'small mut' }, 'for ' + a.client_name)),
        h('td', null, chip(a.status), ' ', a.payment_status !== 'AUTHORIZED' && chip(a.payment_status, a.payment_status === 'REQUIRES_ATTENTION' ? 'bad' : 'warn')),
        h('td', { class: 'num' }, money(a.max_fee_cents, a.currency)), h('td', { class: 'num' }, money(a.earned_cents, a.currency)), h('td', { class: 'num' }, `${a.healthy_days}/30`), h('td', { class: 'num' }, a.open_incidents ? chip(a.open_incidents + ' open', 'bad') : '0')))))) :
      h('div', { class: 'card' }, h('p', null, 'No agreements yet.'), isAgencyAdmin ? h('a', { class: 'btn', href: '#/new' }, 'Create the Northstar agreement') : null),
    ...ME.memberships.filter((m) => m.role === 'admin').map((m) => notificationSettings(m.org_id, (ME.orgs.find((o) => o.id === m.org_id) || {}).name)));
}

// Each organization picks its channels. Email/Slack messages carry only the event name and a link.
function notificationSettings(orgId, orgName) {
  const box = h('div', { class: 'card', style: 'margin-top:20px;max-width:640px' }, h('p', { class: 'small mut' }, 'Loading notification settings…'));
  api('GET', `/api/orgs/${orgId}/notification-settings`).then((st) => {
    const cb = (k, label, disabled) => { const c = h('input', { type: 'checkbox', style: 'width:auto' }); c.checked = st[k]; c.disabled = !!disabled; c.dataset.k = k; return [c, h('label', { style: 'display:inline-flex;gap:6px;margin-right:14px' }, c, label)]; };
    const [inApp, l1] = cb('in_app', 'In-app'), [email, l2] = cb('email', st.email_available ? 'Email' : 'Email (not configured here)', !st.email_available && !st.email), [slack, l3] = cb('slack', 'Slack');
    const url = h('input', { type: 'url', placeholder: st.slack_webhook_configured ? 'Slack webhook saved (enter a new one to replace)' : 'https://hooks.slack.com/services/…', 'aria-label': 'Slack incoming webhook URL' });
    const save = h('button', { class: 'btn sm' }, 'Save');
    save.onclick = async () => { if (save.disabled) return; setBusy(save, true); try { const body = { in_app: inApp.checked, email: email.checked, slack: slack.checked }; if (url.value.trim()) body.slack_webhook_url = url.value.trim(); await api('PUT', `/api/orgs/${orgId}/notification-settings`, body); url.value = ''; toast('Notification settings saved'); } catch (e) { toast(e.message, true); } finally { setBusy(save, false); } };
    box.replaceChildren(h('h3', null, `Notifications · ${orgName || orgId}`), h('p', { class: 'small mut' }, 'Incident opened, change paused, fix deployed, vote needed, decision made, reviewer hand-off, invoice paid, payment failed. Email and Slack carry only a link, never code or evidence.'),
      h('div', null, l1, l2, l3), url, h('div', { class: 'row', style: 'margin-top:8px' }, save));
  }).catch(() => box.replaceChildren(h('p', { class: 'small mut' }, 'Notification settings are unavailable.')));
  return box;
}

// ---------- new agreement ----------
async function newAgreement() {
  const dir = await api('GET', '/api/directory');
  const T = dir.demo_terms; const repo = dir.repositories[0];
  if (!repo) return mount(h('h1', null, 'New reliability agreement'), connectRepo());
  const f = {};
  const inp = (id, label, val, type = 'text') => { f[id] = h('input', { type, value: val ?? '' }); return h('div', null, h('label', null, label), f[id]); };
  const parseCents = (s) => { const m = /^\s*(\d{1,7})(?:\.(\d{1,2}))?\s*$/.exec(s); return m ? Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0')) : null; };
  const preview = h('div', { class: 'small mut' });
  const cur = h('select', null, (CFG.currencies || ['USD']).map((c) => h('option', { value: c, selected: c === (T?.currency || 'USD') }, c)));
  const upd = () => { const c = parseCents(f.fee.value), m = (x) => money(x, cur.value); f.fee.setAttribute('aria-invalid', c ? 'false' : 'true'); preview.classList.toggle('err', !c); preview.textContent = c ? `Daily accrual ≈ ${m(Math.floor(c / 30))} × 30 days. The server computes the exact allocation so the 30 days sum to exactly ${m(c)}.` : 'Enter a valid amount'; };
  const clientSel = h('select', null, dir.clients.map((c) => h('option', { value: c.id, selected: T && c.id === T.client_org_id }, `${c.name} (${c.country})${c.payment_health !== 'OK' ? ' — payment requires attention' : ''}`)));
  const sevBoxes = ['SEV1', 'SEV2', 'SEV3', 'SEV4'].map((s) => { const c = h('input', { type: 'checkbox', style: 'width:auto' }); c.checked = T ? T.qualifying_severities.includes(s) : s !== 'SEV4'; c.dataset.sev = s; return c; });
  const mode = h('select', null, h('option', { value: 'DUAL_TECH_LEADS' }, 'Dual technical-lead approval (one from each party)'), h('option', { value: 'NAMED_REVIEWER' }, 'Named independent reviewer'));
  const leads = dir.reviewers.filter((r) => r.role === 'tech_lead'), indep = dir.reviewers.filter((r) => r.kind === 'independent');
  const mk = (arr, sel) => h('select', null, arr.map((r) => h('option', { value: r.id, selected: r.id === sel }, `${r.name} — ${r.org}`)));
  const l1 = mk(leads, T?.reviewers.tech_lead_user_ids?.[0]), l2 = mk(leads, T?.reviewers.tech_lead_user_ids?.[1]), nr = mk(indep);
  const b1 = mk(leads, T?.reviewers.backup_user_ids?.[0]), b2 = mk(leads, T?.reviewers.backup_user_ids?.[1]), nb = mk(indep, indep[1]?.id);
  const dualBox = h('div', { class: 'grid g2' }, h('div', null, h('label', null, 'Technical lead A'), l1), h('div', null, h('label', null, 'Technical lead B'), l2),
    h('div', null, h('label', null, 'Backup for lead A (same party)'), b1), h('div', null, h('label', null, 'Backup for lead B (same party)'), b2));
  const namedBox = h('div', { style: 'display:none' }, h('label', null, 'Independent reviewer'), nr, h('label', null, 'Backup independent reviewer'), nb);
  mode.onchange = () => { dualBox.style.display = mode.value === 'DUAL_TECH_LEADS' ? '' : 'none'; namedBox.style.display = mode.value === 'NAMED_REVIEWER' ? '' : 'none'; };
  const hc = T?.health_criteria || {};
  // Fixture repositories list their commits; a GitHub repository takes the full 40-character SHA (fetched from GitHub on create).
  const commit = (repo.commits || []).length ? h('select', null, repo.commits.map((c) => h('option', { value: c.sha, selected: T && c.sha === T.accepted_commit_sha }, `${short(c.sha)} · ${c.message.split('\n')[0]}`)))
    : h('input', { placeholder: '40-character commit SHA', pattern: '[0-9a-f]{40}', class: 'mono' });
  const excl = h('textarea', null, (T?.exclusions || []).join('\n')); const def = h('textarea', null, T?.covered_defect_definition || '');
  const submit = h('button', { class: 'btn', onclick: act(async () => {
    const cents = parseCents(f.fee.value); if (!cents) { f.fee.focus(); throw new Error('Enter a valid maximum fee, e.g. 3000.00'); }
    const body = { client_org_id: clientSel.value, repository_id: repo.id, pr_ref: f.pr.value, target_branch: f.branch.value, title: f.title.value, accepted_commit_sha: commit.value, production_deployment_ref: f.dep.value, max_fee_cents: cents, currency: cur.value,
      health_criteria: { services: f.svc.value.split(',').map((s) => s.trim()).filter(Boolean), max_error_rate: Number(f.err.value) / 100, max_p95_ms: Number(f.p95.value), require_checks_pass: true, min_observations_per_day: Number(f.minobs.value), grace_hours: Number(f.grace.value) },
      qualifying_severities: sevBoxes.filter((c) => c.checked).map((c) => c.dataset.sev), covered_defect_definition: def.value, exclusions: excl.value.split('\n').map((s) => s.trim()).filter(Boolean),
      reviewers: mode.value === 'DUAL_TECH_LEADS' ? { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [l1.value, l2.value], backup_user_ids: [b1.value, b2.value] } : { mode: 'NAMED_REVIEWER', reviewer_user_id: nr.value, backup_reviewer_user_id: nb.value } };
    const r = await api('POST', '/api/agreements', body); location.hash = `#/agreements/${r.id}`;
  }) }, 'Create agreement (v1)');
  mount(h('h1', null, 'New reliability agreement'), h('p', { class: 'mut' }, 'One agreement per production change. Terms become immutable once accepted; changes need a versioned amendment and fresh acceptance.'),
    h('div', { class: 'grid g2' },
      h('div', { class: 'card' }, h('h3', null, 'Change & client'), h('label', null, 'Client'), clientSel,
        h('label', null, 'Repository'), h('input', { value: repo.github_full_name ? `${repo.github_full_name} (GitHub)` : `${repo.name} (connected fixture repository)`, disabled: true }), inp('pr', 'Change / PR', T?.pr_ref), inp('title', 'Title', T?.title), inp('branch', 'Target branch', T?.target_branch || 'main'),
        h('label', null, 'Accepted commit'), commit, inp('dep', 'Production deployment identifier', T?.production_deployment_ref)),
      h('div', { class: 'card' }, h('h3', null, 'Fee'), h('label', null, 'Billing currency (fixed once payment is authorized)'), cur, inp('fee', 'Maximum contractual fee', T ? (T.max_fee_cents / 100).toFixed(2) : ''), preview, h('p', { class: 'small mut' }, 'USD, EUR or GBP · the client is charged in this currency by Stripe · 30 consecutive 24-hour UTC periods from the production deployment · integer minor units (cents/pence).'),
        h('h3', { style: 'margin-top:20px' }, 'Health criteria'), inp('svc', 'Monitored services (comma-separated)', (hc.services || ['billing-api']).join(', ')), inp('err', 'Max error rate (%)', ((hc.max_error_rate ?? 0.02) * 100).toString(), 'number'), inp('p95', 'Max p95 latency (ms)', hc.max_p95_ms ?? 800, 'number'), inp('minobs', 'Min valid observations per day', hc.min_observations_per_day ?? 2, 'number'), inp('grace', 'Telemetry / incident-reporting grace (hours)', hc.grace_hours ?? 6, 'number'))),
    h('div', { class: 'card' }, h('h3', null, 'Incidents, defects & reviewers'), h('label', null, 'Severities that pause billing'), h('div', null, sevBoxes.map((c) => h('label', { style: 'display:inline-flex;gap:6px;margin-right:14px' }, c, c.dataset.sev))),
      h('label', null, 'Covered-defect definition'), def, h('label', null, 'Explicit exclusions (one per line)'), excl,
      h('label', null, 'Reviewer configuration'), mode, dualBox, namedBox, h('p', { class: 'small mut' }, 'Each primary reviewer has a named backup. If a primary has not decided 3 UTC business days after the incident is resolved, the decision moves to their backup. AI can investigate but can never approve or reject a defect.')),
    submit);
  upd(); f.fee.addEventListener('input', upd); cur.addEventListener('change', upd);
  // Enter in any single-line field submits; the first field is focused on open. Failed submits keep everything typed (no re-render on error).
  $app.querySelectorAll('input:not([type=checkbox]):not([disabled])').forEach((i) => i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit.click(); } }));
  (f.pr || f.title).focus({ preventScroll: true });
}

// ---------- agreement detail ----------
let TAB = 'overview'; let SELDAY = null;
async function agreementPage(id, query) {
  const d = await api('GET', `/api/agreements/${id}`);
  const a = d.agreement, T = d.terms, tot = d.totals;
  const usd = curOf(d); // every amount on this page is in the agreement's own currency
  if (poll) { clearInterval(poll); poll = null; }
  if (query.includes('checkout=return') && a.payment_status !== 'AUTHORIZED') {
    let n = 0; poll = setInterval(async () => { n++; const x = await api('GET', `/api/agreements/${id}`).catch(() => null); if ((x && x.agreement.payment_status === 'AUTHORIZED') || n > 30) { clearInterval(poll); poll = null; route(); } }, 2000);
  } else if (a.final_payment === 'CLOSING') { // after Close and charge: refresh by itself once Stripe's invoice.paid / payment_failed webhook lands
    let n = 0; poll = setInterval(async () => { n++; const x = await api('GET', `/api/agreements/${id}`).catch(() => null); if ((x && x.agreement.final_payment !== 'CLOSING') || n > 45) { clearInterval(poll); poll = null; route(); } }, 2000);
  }
  const closed = a.final_payment && a.final_payment !== 'NONE';
  const byIdx = Object.fromEntries(d.days.map((x) => [x.day_index, x]));
  const cells = Array.from({ length: 30 }, (_, i) => { const x = byIdx[i + 1]; const st = x ? x.state : 'FUTURE';
    return h('div', { class: `day st-${st} ${SELDAY === i + 1 ? 'sel' : ''}`, title: x ? `${STATE_LABEL[st]} — ${usd(x.amount_cents)}` : 'Not started', onclick: () => { SELDAY = SELDAY === i + 1 ? null : i + 1; route(); } }, h('span', null, 'D' + (i + 1)), h('small', null, usd(T.daily_allocation_cents[i]).replace('.00', ''))); });
  const sel = SELDAY && byIdx[SELDAY];
  const legendStates = ['PROVISIONALLY_HEALTHY', 'BILLABLE', 'METER_SUBMITTED', 'INVOICED', 'PAID', 'INCIDENT_PAUSED', 'UNDER_REVIEW', 'EXCLUDED_CONFIRMED_DEFECT', 'BILLABLE_AFTER_REVIEW', 'CREDITED', 'PENDING'];
  mount(
    a.demo_mode && a.sim_now && h('div', { class: 'banner demo' }, `DEMO MODE — simulated product clock: ${dt(a.sim_now)}. This is NOT real time. Stripe activity below is real sandbox activity.`),
    ...d.notifications.filter((n) => !(closed && n.kind === 'SUBSCRIPTION_CANCELLED')).slice(0, 2).map((n) => h('div', { class: 'banner bad' }, `${n.kind.replaceAll('_', ' ')}: ${n.message}`)),
    h('div', { class: 'row', style: 'justify-content:space-between' }, h('div', null, h('h1', { style: 'margin:0' }, T.title), h('div', { class: 'mut small' }, `${T.pr_ref} · ${T.target_branch} · commit ${short(T.accepted_commit_sha)} · agreement ${a.id} · v${d.effective_version}`)), h('div', null, chip(a.status), ' ', closed ? chip('FINAL INVOICE ' + a.final_payment, a.final_payment === 'PAID' ? 'ok' : a.final_payment === 'FAILED' ? 'bad' : 'warn') : chip('PAYMENT ' + a.payment_status))),
    actions(d, id),
    h('div', { class: 'grid g6', style: 'margin:18px 0' }, tile('Maximum fee', usd(T.max_fee_cents)), tile('Earned (ledger)', usd(tot.earned_cents), 'earn'), tile('Paused', usd(tot.paused_cents), 'pause'), tile('Excluded', usd(tot.excluded_cents), 'excl'), tile('Healthy days', `${tot.healthy_days}/30`), tile('Open incidents', d.incidents.filter((i) => ['PENDING_REVIEW', 'UNRESOLVED'].includes(i.review_status)).length)),
    h('div', { class: 'card' }, h('h2', null, 'Reliability timeline'), d.days.length ? null : h('p', { class: 'mut' }, 'The 30-day window starts only when the agreement is mutually accepted, payment is authorized (verified by webhook) and the accepted commit is deployed to production.'),
      h('div', { class: 'days' }, cells), h('div', { class: 'legend' }, legendStates.map((s) => h('span', null, h('i', { class: 'st-' + s }), STATE_LABEL[s]))),
      sel && h('div', { class: 'note' }, h('b', null, `Day ${sel.day_index}: ${STATE_LABEL[sel.state]} · ${usd(sel.amount_cents)}`), h('div', { class: 'small' }, `${dt(sel.window_start)} → ${dt(sel.window_end)} · health ${sel.health || '—'}`), h('div', { class: 'small' }, sel.state_reason || ''))),
    h('div', { class: 'tabs', role: 'tablist' }, ['overview', 'incidents', 'billing', 'audit'].map((t) => h('button', { class: TAB === t ? 'on' : '', role: 'tab', 'aria-selected': String(TAB === t), onclick: () => { TAB = t; route(); } }, { overview: 'Terms & acceptance', incidents: 'Incidents', billing: 'Billing & Stripe', audit: 'Audit log' }[t]))),
    TAB === 'overview' ? termsTab(d) : TAB === 'incidents' ? incidentsTab(d) : TAB === 'billing' ? billingTab(d, id) : auditTab(d));
}

function actions(d, id) {
  const usd = curOf(d);
  const a = d.agreement, el = []; const latest = d.versions[d.versions.length - 1].version;
  const accepted = d.acceptances.filter((x) => x.version === latest).map((x) => x.party);
  const needsAcceptance = a.status === 'PROPOSED' || latest > d.effective_version;
  if (d.my_party && needsAcceptance && !accepted.includes(d.my_party)) el.push(h('button', { class: 'btn', onclick: act(() => api('POST', `/api/agreements/${id}/accept`, { version: latest }), 'Accepted') }, `Accept v${latest} as ${d.my_party}`));
  if (a.status === 'ACCEPTED' && d.my_party === 'client' && ['NONE', 'CHECKOUT_PENDING'].includes(a.payment_status)) el.push(h('button', { class: 'btn warn', onclick: act(async () => { const r = await api('POST', `/api/agreements/${id}/checkout`); location.href = r.url; }) }, 'Authorize payment method · Stripe Checkout'));
  if (a.payment_status === 'REQUIRES_ATTENTION' && d.my_party === 'client') el.push(h('button', { class: 'btn danger', onclick: act(async () => { const r = await api('POST', `/api/agreements/${id}/payment-recovery`); location.href = r.url; }) }, 'Update payment method'));
  if (a.payment_status === 'CHECKOUT_PENDING') el.push(h('span', { class: 'small mut' }, 'Waiting for Stripe’s signed webhook (a redirect alone does not authorize anything)…'));
  if (a.final_payment === 'PAID') el.push(h('span', { class: 'chip final-paid' }, `Paid ✓ ${usd(a.final_amount_cents)}`));
  else if (a.final_payment === 'FAILED') el.push(h('span', { class: 'chip final-fail' }, 'Payment failed. Earnings are still owed; client notified.'));
  else if (a.final_payment === 'CLOSING') el.push(h('span', { class: 'small mut' }, 'Final invoice created; waiting for Stripe’s invoice.paid webhook…'));
  else if ((a.status === 'ACTIVE' || a.status === 'COMPLETED') && (d.my_party === 'agency' || d.my_party === 'client')) {
    const rec = d.billing.reconciliation;
    el.push(h('button', { class: 'btn warn', onclick: act(() => api('POST', `/api/agreements/${id}/close`), 'Closed: final invoice sent to Stripe') }, 'Close and charge'));
    if (rec) el.push(h('span', { class: 'small mut' }, rec.stripe_reported_cents === rec.ledger_net_cents && rec.unsent_items === 0 ? 'Stripe count matches ✓' : `Waiting for Stripe to count… (ledger ${usd(rec.ledger_net_cents)}, Stripe ${rec.stripe_reported_cents === null ? '?' : usd(rec.stripe_reported_cents)})`));
  }
  if (a.demo_mode) {
    el.push(viewAs(id, d.my_user_id));
  }
  if (a.demo_mode) {
    const demo = [];
    if (a.status === 'ACCEPTED' && a.payment_status === 'AUTHORIZED') demo.push(h('button', { class: 'btn sm warn', onclick: act(() => api('POST', `/api/demo/${id}/deploy`), 'Deployed to production') }, 'Deploy accepted commit to production'));
    if (a.status === 'ACTIVE' || a.status === 'COMPLETED') {
      const skip = (label, body, msg) => h('button', { class: 'btn sm warn', onclick: act(() => api('POST', `/api/demo/${id}/advance`, body), msg) }, label);
      const cur = Math.max(0, Math.round((new Date(a.now) - new Date(a.activated_at)) / 86400000));
      demo.push(h('span', { class: 'demo-day' }, `Day ${Math.min(cur, 30)} of 30`));
      demo.push(skip('Skip 1 day', { by: 1 }, 'Skipped 1 day'), skip('Skip to day 10', { through_day: 10, at_day_start: true }, 'Skipped to day 10'), skip('Skip to end', { through_day: 30 }, 'Skipped to day 30 + 24h report window'));
      demo.push(h('button', { class: 'btn sm warn', onclick: act(() => api('POST', `/api/demo/${id}/fix-deployed`), 'Fix deployed: billing restarts') }, 'Fix deployed'));
      demo.push(h('button', { class: 'btn sm ghost on-dark', onclick: act(() => api('POST', `/api/demo/${id}/process-outbox`), 'Outbox processed') }, 'Send usage to Stripe now'));
    }
    if (demo.length) el.push(h('div', { class: 'demobar' }, h('span', { class: 'chip demo' }, 'DEMO CONTROLS · monitoring & repo data are SIMULATED'), ...demo));
  }
  return el.length ? h('div', { class: 'row', style: 'margin:16px 0' }, ...el) : null;
}

/** Demo persona switcher scoped to ONE demo agreement (its own Ada/Priya/Grace/Marcus). Never leaves the visitor's space. */
const PEOPLE = new Map(); // one request per demo agreement, not one per render
function viewAs(agreementId, myUserId) {
  const sel = h('select', { onchange: async (e) => { try { await api('POST', `/api/demo/${agreementId}/view-as`, { user_id: e.target.value }); ME = await api('GET', '/api/me'); route(); } catch (x) { toast(x.message, true); } } });
  if (!PEOPLE.has(agreementId)) PEOPLE.set(agreementId, api('GET', `/api/demo/${agreementId}/people`).catch((e) => { PEOPLE.delete(agreementId); throw e; }));
  PEOPLE.get(agreementId).then((ppl) => ppl.forEach((x) => sel.append(h('option', { value: x.id, selected: x.id === myUserId }, x.name)))).catch(() => {});
  return h('label', { class: 'small' }, 'Viewing as: ', sel);
}

function termsTab(d) {
  const T = d.terms, usd = curOf(d), cur = T.currency || 'USD';
  return h('div', { class: 'grid g2' },
    h('div', { class: 'card' }, h('h3', null, 'Commercial terms'), h('dl', { class: 'kv' },
      kv('Maximum fee', `${usd(T.max_fee_cents)} ${cur}`), kv('Billing currency', `${cur} · frozen once payment authorization starts; Stripe charges the client in ${cur}`), kv('Daily allocation', `${usd(T.daily_allocation_cents[0])} (sum of 30 days = ${usd(T.daily_allocation_cents.reduce((a, b) => a + b, 0))})`), kv('Period', '30 consecutive 24-hour UTC periods from production deployment; fixed, never extended'),
      kv('Billing cycle', `Monthly via Stripe (metered, ${usd(1)} per unit = one minor unit of ${cur})`), kv('Repository', `${T.repository_id} · ${T.target_branch}`), kv('Accepted commit', T.accepted_commit_sha), kv('Deployment id', T.production_deployment_ref),
      kv('Health criteria', `error rate ≤ ${(T.health_criteria.max_error_rate * 100).toFixed(1)}%, p95 ≤ ${T.health_criteria.max_p95_ms} ms, required checks pass, ≥ ${T.health_criteria.min_observations_per_day} valid observations/day, ${T.health_criteria.grace_hours}h grace; services: ${T.health_criteria.services.join(', ')}`),
      kv('Qualifying severities', T.qualifying_severities.join(', ')), kv('Day affected if', 'incident overlaps the day for any positive duration (half-open UTC windows)'))),
    h('div', { class: 'card' }, h('h3', null, 'Covered defect & exclusions'), h('p', null, T.covered_defect_definition), h('ul', null, T.exclusions.map((e) => h('li', null, e))),
      h('h3', null, 'Reviewers'), h('p', null, T.reviewers.mode === 'DUAL_TECH_LEADS' ? 'Dual approval: both designated technical leads must decide. One approval never suffices.' : 'A named independent reviewer decides.'), h('ul', null, d.reviewers.map((r) => h('li', null, r.name, reviewerRole(T.reviewers, r.id)))),
      h('h3', null, 'Acceptance records'), d.acceptances.length ? h('table', null, h('tbody', null, d.acceptances.map((a) => h('tr', null, h('td', null, 'v' + a.version), h('td', null, a.party), h('td', null, a.name), h('td', null, dt(a.accepted_at)), h('td', { class: 'mono small' }, short(a.terms_hash)))))) : h('p', { class: 'mut' }, 'No acceptances yet.'),
      h('p', { class: 'small mut' }, `Versions: ${d.versions.map((v) => `v${v.version} (${short(v.terms_hash)})`).join(' · ')} — each is immutable.`)));
}

function incidentsTab(d) {
  return h('div', { class: 'card' }, d.incidents.length ? h('table', null, h('thead', null, h('tr', null, ['Incident', 'Severity', 'Window', 'Status', 'Review', ''].map((x) => h('th', null, x)))), h('tbody', null, d.incidents.map((i) => h('tr', null,
    h('td', null, h('b', null, i.ref), h('div', { class: 'small' }, i.title)), h('td', null, i.severity), h('td', { class: 'small' }, dt(i.started_at) + ' → ' + (i.resolved_at ? dt(i.resolved_at) : 'open')), h('td', null, chip(i.status, i.status === 'OPEN' ? 'bad' : 'ok')), h('td', null, chip(i.review_status, i.review_status === 'CONFIRMED_COVERED_DEFECT' ? 'bad' : i.review_status === 'NOT_COVERED' ? 'ok' : 'warn')), h('td', null, h('a', { class: 'btn sm', href: `#/incidents/${i.id}` }, 'Open'))))))
    : h('p', { class: 'mut' }, 'No incidents affect this change. In the demo, advance the simulated clock through day 10 to trigger the regression.'));
}

function billingTab(d, id) {
  const b = d.billing, rec = b.reconciliation; const prev = h('div'); const usd = curOf(d), cur = d.terms.currency || 'USD';
  const th = (arr) => h('thead', null, h('tr', null, arr.map((x) => h('th', null, x))));
  return h('div', null,
    h('div', { class: 'grid g2' },
      h('div', { class: 'card' }, h('h3', null, 'Stripe objects (sandbox)'), h('dl', { class: 'kv' }, kv('Customer', b.customer ? [b.customer.id, ' ', h('a', { href: `https://dashboard.stripe.com/test/customers/${b.customer.id}`, target: '_blank', rel: 'noopener' }, 'open in Stripe Dashboard')] : '—'), kv('Subscription', b.subscription ? `${b.subscription.id} · ${b.subscription.status}` : '—'), kv('Meter', `vested_earned_cents · SUM · ${usd(1)}/unit (${cur} price)`), kv('Payment authorization', d.agreement.payment_status)),
        h('p', { class: 'small mut' }, 'The agency’s Stripe account is the merchant. Vested holds no funds: no escrow, transfers, payouts or Connect.')),
      h('div', { class: 'card' }, h('h3', null, 'Ledger ↔ Stripe reconciliation'), rec ? h('dl', { class: 'kv' }, kv('Vested ledger (net)', usd(rec.ledger_net_cents)), kv('Submitted to Stripe', usd(rec.submitted_to_stripe_cents)), kv('Not yet sent', `${usd(rec.unsent_cents)} (${rec.unsent_items} items)`), kv('Stripe-reported usage', rec.stripe_reported_cents == null ? 'unavailable' : usd(rec.stripe_reported_cents)), kv('Ledger = submitted + unsent', rec.ledger_matches_submitted ? h('b', { class: 'ok-t' }, 'yes') : h('b', { class: 'err' }, 'NO'))) : '—', h('p', { class: 'small mut' }, 'Stripe aggregates meter events asynchronously; a short lag is expected. The Vested ledger is the source of truth.'))),
    h('div', { class: 'card' }, h('div', { class: 'row', style: 'justify-content:space-between' }, h('h3', null, 'Upcoming invoice preview'), (d.agreement.final_payment || 'NONE') !== 'NONE' ? h('span', { class: 'small mut' }, 'Closed: the final invoice is listed below.') : h('button', { class: 'btn sm ghost', onclick: async (ev) => { const btn = ev.currentTarget; btn.disabled = true; try { const p = await api('GET', `/api/agreements/${id}/invoice-preview`); prev.replaceChildren(h('div', { class: 'note' }, h('b', null, p.label), h('div', null, `Stripe preview total: ${usd(p.stripe_preview_total_cents)} · Vested ledger submitted: ${usd(p.ledger_submitted_cents)} · ${p.in_sync ? 'in sync' : 'OUT OF SYNC'}`), p.caveat && h('div', { class: 'small' }, p.caveat))); } catch (e) { toast(e.message, true); } btn.disabled = false; } }, 'Generate preview')), prev,
      h('h3', { style: 'margin-top:14px' }, 'Invoices (from Stripe webhooks)'), b.invoices.length ? h('table', null, th(['Invoice', 'Status', 'Amount due', 'Paid', 'Ledger usage in period', 'Reconciled']), h('tbody', null, b.invoices.map((i) => h('tr', null, h('td', { class: 'mono small' }, h('a', { href: `https://dashboard.stripe.com/test/invoices/${i.id}`, target: '_blank', rel: 'noopener' }, i.id)), h('td', null, chip(i.status, i.status === 'paid' ? 'ok' : 'warn')), h('td', { class: 'num' }, i.amount_due == null ? '—' : usd(i.amount_due)), h('td', { class: 'num' }, i.amount_paid == null ? '—' : usd(i.amount_paid)), h('td', { class: 'num' }, i.ledger_total_cents == null ? '—' : usd(i.ledger_total_cents)), h('td', null, i.reconciled == null ? '—' : i.reconciled ? '✓' : '✗ mismatch'))))) : h('p', { class: 'mut small' }, 'No invoice yet. Payment is only shown as paid after Stripe’s verified invoice.paid webhook, never from a preview.')),
    h('div', { class: 'card' }, h('h3', null, 'Usage ledger (append-only)'), b.ledger.length ? h('table', null, th(['Day', 'Entry', 'Amount', 'Earned for', 'Stripe delivery', 'Meter event id']), h('tbody', null, b.ledger.map((l) => h('tr', null, h('td', null, 'D' + l.day_index), h('td', null, l.entry_type + (l.generation > 1 ? ` g${l.generation}` : '')), h('td', { class: 'num' }, (l.entry_type === 'ACCRUAL' ? '+' : '−') + usd(l.amount_cents)), h('td', { class: 'small' }, dt(l.earned_for_day)), h('td', null, l.outbox_status ? chip(l.outbox_status, l.outbox_status === 'SENT' ? 'ok' : l.outbox_status === 'PENDING' ? 'warn' : 'bad') : '—', l.last_error && h('div', { class: 'small err' }, l.last_error)), h('td', { class: 'mono small' }, l.identifier || '—'))))) : h('p', { class: 'mut small' }, 'No accruals yet.')));
}

function auditTab(d) {
  return h('div', { class: 'card' }, h('table', null, h('thead', null, h('tr', null, ['When', 'Actor', 'Action', 'Details'].map((x) => h('th', null, x)))), h('tbody', null, d.audit.map((a) => h('tr', null, h('td', { class: 'small' }, dt(a.at)), h('td', { class: 'small' }, a.actor), h('td', null, a.action), h('td', { class: 'mono small' }, JSON.stringify(a.details).slice(0, 240)))))));
}

// ---------- incident ----------
async function incidentPage(id) {
  const d = await api('GET', `/api/incidents/${id}`); const inc = d.incident;
  const inv = d.investigations[0]; const rep = inv?.status === 'VALIDATED' ? inv.report : null;
  const srcBox = h('div');
  const showSrc = async (sha, path, a, b) => { try { const s = await api('GET', `/api/incidents/${id}/source?sha=${sha}&path=${encodeURIComponent(path)}`); srcBox.replaceChildren(h('div', { class: 'small mut', style: 'margin:8px 0' }, `${path} @ ${short(sha)} (lines ${a}–${b} highlighted)`), h('div', { class: 'src' }, s.lines.map((l, i) => h('div', { class: i + 1 >= a && i + 1 <= b ? 'hl' : '' }, h('b', null, i + 1), l)))); } catch (e) { toast(e.message, true); } };
  const deployments = d.evidence.filter((e) => e.kind === 'deployment').sort((x, y) => x.payload.deployed_at.localeCompare(y.payload.deployed_at));
  const logs = d.evidence.filter((e) => e.kind === 'log'), tests = d.evidence.filter((e) => e.kind === 'test'), mets = d.evidence.filter((e) => e.kind === 'metric');
  const demoAg = ME?.demo_visitor && d.agreements[0]?.agreement_id; // reviewers vote here, so the switcher must be here too
  mount(h('div', { class: 'row', style: 'justify-content:space-between' }, h('a', { href: demoAg ? `#/agreements/${demoAg}` : '#/dashboard' }, demoAg ? '← Back to the agreement' : '← Agreements'), demoAg && viewAs(demoAg, ME.user.id)),
    h('div', { class: 'row', style: 'justify-content:space-between;margin:8px 0' }, h('div', null, h('h1', { style: 'margin:0' }, `${inc.ref}: ${inc.title}`), h('div', { class: 'small mut' }, `${inc.severity} · service ${inc.service} · started ${dt(inc.started_at)} · detected ${dt(inc.detected_at)} · ${inc.status === 'RESOLVED' ? 'resolved ' + dt(inc.resolved_at) + ' (remediation verified)' : 'OPEN'}`)), chip(inc.status, inc.status === 'OPEN' ? 'bad' : 'ok')),
    h('div', { class: 'card' }, h('div', { class: 'row', style: 'justify-content:space-between' }, h('h2', { style: 'margin:0' }, 'AI investigation'),
      d.can_investigate && h('button', { class: 'btn', onclick: act(() => api('POST', `/api/incidents/${id}/investigate`), 'Investigation finished') }, inv ? 'Re-run investigation' : 'Run AI investigation')),
      h('div', { class: 'note' }, 'The AI assists; it cannot approve, reject or change anything financial. Every reference below was re-checked by the backend against retrieved evidence.'),
      !inv && h('p', { class: 'mut' }, 'No investigation has been run yet.'),
      inv && inv.status === 'FAILED' && h('div', { class: 'banner bad' }, 'AI investigation failed: ' + inv.error + '. No report was fabricated.'),
      inv && inv.status === 'REJECTED_INVALID_EVIDENCE' && h('div', { class: 'banner bad' }, h('b', null, 'AI report rejected: invalid evidence references. '), inv.validation.errors.join(' · ')),
      rep && h('div', null,
        h('h3', null, rep.summary), h('div', { class: 'row' }, h('span', { class: 'chip warn' }, 'AI suggestion (not a decision): ' + rep.suggested_attribution.replaceAll('_', ' ')), h('div', { class: 'small' }, 'Confidence (informational only) ', h('b', null, Math.round(rep.confidence * 100) + '%')), h('div', { class: 'conf' }, h('i', { style: `width:${Math.round(rep.confidence * 100)}%` }))),
        inv.validation.warnings.length ? h('div', { class: 'note' }, 'Validator notes: ' + inv.validation.warnings.join(' · ')) : null,
        h('h3', { style: 'margin-top:16px' }, 'Likely changes — source-linked'), rep.likely_changes.map((c) => h('div', { class: 'card', style: 'margin:8px 0;padding:12px' }, h('div', { class: 'row' }, h('span', { class: 'chip ok' }, '✓ verified'), h('span', { class: 'mono small' }, `${short(c.commit_sha)} · ${c.file}:${c.line_start}-${c.line_end}`), h('button', { class: 'btn sm ghost', onclick: () => showSrc(c.commit_sha, c.file, c.line_start, c.line_end) }, 'View source')), h('div', null, c.reason))), srcBox,
        h('div', { class: 'grid g3', style: 'margin-top:14px' }, list('Failing tests', rep.failing_tests), list('Relevant logs', rep.relevant_logs), list('Deployment events', rep.deployment_events)),
        h('h3', null, 'Competing hypotheses'), rep.competing_hypotheses.map((x) => h('div', { class: 'note' }, h('b', null, x.hypothesis), h('div', { class: 'small' }, 'Supports: ' + (x.supports.join(', ') || '—') + ' · Against: ' + (x.against.join(', ') || '—')))),
        h('div', { class: 'grid g2' }, list('Missing evidence', rep.missing_evidence), list('Recommended next steps', rep.recommended_investigation)),
        h('p', { class: 'small mut' }, `Validated: ${inv.validation.checked.commits} commits, ${inv.validation.checked.files} files, ${inv.validation.checked.line_ranges} line ranges, ${inv.validation.checked.tests} tests, ${inv.validation.checked.logs} logs, ${inv.validation.checked.deployments} deployments · model ${inv.model} · ${inv.validation.secrets_redacted_before_model} secret-like strings redacted before the model saw the evidence`))),
    h('div', { class: 'card' }, h('h2', null, 'Adjudication'), d.agreements.map((ag) => adjudication(d, ag, id))),
    h('div', { class: 'grid g2' },
      h('div', { class: 'card' }, h('h3', null, 'Deployment sequence'), h('table', null, h('tbody', null, deployments.map((e) => h('tr', null, h('td', { class: 'small' }, dt(e.payload.deployed_at)), h('td', null, e.payload.kind), h('td', { class: 'mono small' }, e.ref_key + ' · ' + short(e.payload.commit_sha)))))),
        h('h3', { style: 'margin-top:14px' }, 'Commits in repository'), d.commits.map((c) => h('details', null, h('summary', null, `${short(c.sha)} — ${c.message.split('\n')[0]}`), h('div', { class: 'small mut' }, c.author + ' · ' + dt(c.committed_at)), h('button', { class: 'btn sm ghost', onclick: async (ev) => { const r = await api('GET', `/api/incidents/${id}/diff/${c.sha}`); ev.currentTarget.replaceWith(h('pre', { class: 'log' }, r.diff)); } }, 'Show diff')))),
      h('div', { class: 'card' }, h('h3', null, 'Tests, logs & metrics (retrieved evidence)'), tests.map((t) => h('div', { class: 'small' }, h('span', { class: 'chip ' + (t.payload.status === 'FAILED' ? 'bad' : 'ok') }, t.payload.status), ' ', t.ref_key, t.payload.output && h('pre', { class: 'log' }, t.payload.output))), logs.map((l) => h('pre', { class: 'log' }, `[${l.ref_key}] ${l.payload.ts} ${l.payload.level} ${l.payload.message}`)), mets.map((m) => h('pre', { class: 'log' }, `[${m.ref_key}] ${JSON.stringify(m.payload)}`)))));
}

function reviewerRole(cfg, id) {
  const backups = cfg.mode === 'DUAL_TECH_LEADS' ? (cfg.backup_user_ids || []) : [cfg.backup_reviewer_user_id];
  return h('span', { class: 'small mut' }, backups.includes(id) ? ' · backup reviewer' : ' · primary reviewer');
}

function adjudication(d, ag, incId) {
  const decs = d.decisions.filter((x) => x.agreement_id === ag.agreement_id); const note = h('input', { placeholder: 'Decision note (recorded in the audit trail)' });
  const mine = decs.some((x) => x.user_id === window.__me);
  const excl = ag.affected_days.reduce((t, x) => t + x.amount_cents, 0);
  const btn = (outcome, cls, text) => h('button', { class: 'btn ' + cls, onclick: act(() => api('POST', `/api/incidents/${incId}/review`, { agreement_id: ag.agreement_id, outcome, note: note.value || undefined }), 'Decision recorded') }, text);
  const tone = (o) => (o === 'CONFIRMED_COVERED_DEFECT' ? 'bad' : o === 'NOT_COVERED' ? 'ok' : 'warn');
  return h('div', { class: 'card adj' },
    h('div', { class: 'row', style: 'justify-content:space-between' }, h('b', null, `Agreement ${short(ag.agreement_id)}…`), chip(ag.review_status, tone(ag.review_status))),
    h('p', { class: 'small' }, h('b', null, 'Covered defect: '), ag.covered_defect_definition), h('p', { class: 'small' }, h('b', null, 'Exclusions: '), ag.exclusions.join('; ')),
    h('p', { class: 'small' }, `Required approvals: ${ag.required_approvals} (${ag.reviewer_mode === 'DUAL_TECH_LEADS' ? 'both technical leads' : 'named independent reviewer'}). Affected days: ${ag.affected_days.map((x) => 'D' + x.day_index).join(', ') || 'none'} = ${money(excl, ag.currency)}. Confirming excludes these days permanently; ruling not-covered releases them to billable.`),
    ag.designated.map((r) => { const x = decs.find((y) => y.user_id === r.id); const handed = (ag.handoffs || []).find((ho) => ho.primary_user_id === r.id);
      const standby = (ag.backups || []).includes(r.id) && !(ag.seats || []).includes(r.id);
      if (handed || standby) return h('div', { class: 'sig' }, h('b', null, r.name), h('span', { class: 'chip' }, handed ? 'handed to backup' : `backup · steps in after ${ag.handoff_business_days} business days`));
      return h('div', { class: 'sig' }, h('b', null, r.name), x ? h('span', null, chip(x.outcome, tone(x.outcome)), ' ', h('span', { class: 'small mut' }, dt(x.created_at)), x.note && h('span', { class: 'small' }, ' — ' + x.note)) : h('span', { class: 'chip' }, 'awaiting decision')); }),
    ag.i_can_review && !mine && ['PENDING_REVIEW', 'UNRESOLVED'].includes(ag.review_status) ? (d.incident.status === 'RESOLVED' ? h('div', { style: 'margin-top:12px' }, note, h('div', { class: 'row', style: 'margin-top:8px' }, btn('CONFIRMED_COVERED_DEFECT', 'danger', 'Confirm covered defect'), btn('NOT_COVERED', '', 'Not covered'), btn('UNRESOLVED', 'ghost', 'Unresolved'))) : h('div', { class: 'note' }, 'The incident must be resolved with verified remediation before adjudication, so the affected days are known.')) : null,
    !ag.i_can_review && h('p', { class: 'small mut' }, 'Only designated reviewers can decide.'));
}

// ---------- router ----------
async function route() {
  const [path, query = ''] = location.hash.slice(1).split('?'); const parts = path.split('/').filter(Boolean);
  const navigating = path !== lastRoute; lastRoute = path; if (navigating) atTop = true;
  try {
    if (navigating && ME && ['dashboard', 'agreements', 'incidents'].includes(parts[0])) skeleton(); // instant feedback instead of a blank screen
    if (!ME) { try { ME = await api('GET', '/api/me'); } catch { ME = null; } }
    window.__me = ME?.user.id;
    if (!parts.length) return landing();
    if (parts[0] === 'login') return new URLSearchParams(query).get('token') ? verifyLink(query) : login();
    if (!ME) { location.hash = '#/login'; return; }
    if (parts[0] === 'dashboard') return dashboard();
    if (parts[0] === 'new') return newAgreement();
    if (parts[0] === 'agreements' && parts[1]) return agreementPage(parts[1], query);
    if (parts[0] === 'incidents' && parts[1]) return incidentPage(parts[1]);
    landing();
  } catch (e) { mount(h('div', { class: 'banner bad' }, e.message), h('a', { href: '#/dashboard' }, 'Back')); }
}
window.addEventListener('hashchange', route);
CFG = await api('GET', '/api/config').catch(() => ({ personas: [] }));
route();

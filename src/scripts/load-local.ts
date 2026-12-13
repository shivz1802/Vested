/**
 * LOCAL-ONLY load test with autocannon. Refuses any target that is not this machine: never run it against Render.
 *
 *   1. Start a local production build:  NODE_ENV=production DEMO_MODE=true SESSION_SECRET=<32+ chars> DATABASE_URL=<local postgres> npm start
 *   2. In another terminal:             npx tsx src/scripts/load-local.ts [http://127.0.0.1:3000] [connections=50] [seconds=20]
 *
 * The per-IP rate limiter (300 requests/minute) is part of what is measured: past the limit the expected answer is a fast 429.
 */
import { spawnSync } from 'node:child_process';

const target = new URL(process.argv[2] ?? 'http://127.0.0.1:3000');
const connections = Number(process.argv[3] ?? 50), seconds = Number(process.argv[4] ?? 20);
if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(target.hostname)) {
  console.error(`Refusing to load-test ${target.origin}: this script only targets a local build (localhost / 127.0.0.1).`);
  process.exit(2);
}

// One demo session, so authenticated reads are measured too (Start demo creates an isolated space).
const start = await fetch(new URL('/api/demo/start', target), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
if (!start.ok) { console.error(`Start demo failed (${start.status}); is DEMO_MODE=true?`); process.exit(1); }
const cookie = start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
const { agreement_id } = (await start.json()) as { agreement_id: string };

const scenarios: { name: string; path: string; auth: boolean }[] = [
  { name: 'health', path: '/api/health', auth: false },
  { name: 'config', path: '/api/config', auth: false },
  { name: 'agreement list', path: '/api/agreements', auth: true },
  { name: 'agreement detail', path: `/api/agreements/${agreement_id}`, auth: true },
];

for (const s of scenarios) {
  console.log(`\n=== ${s.name}: GET ${s.path}  (${connections} connections, ${seconds}s) ===`);
  const args = ['--yes', 'autocannon@8.0.0', '-c', String(connections), '-d', String(seconds), '--renderStatusCodes'];
  if (s.auth) args.push('-H', `cookie=${cookie}`);
  args.push(new URL(s.path, target).toString());
  const r = spawnSync('npx', args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) { console.error(`autocannon exited with ${r.status}`); process.exit(r.status ?? 1); }
  await new Promise((res) => setTimeout(res, 61_000 / 10)); // let the per-minute limiter window move a little between runs
}
console.log('\nDone. Expect 2xx up to the rate limit and fast 429s beyond it; any 5xx is a bug.');

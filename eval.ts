/**
 * End-to-end eval over HTTP: eval token -> chat turns -> independent check of what was ordered.
 * Runs data/intents.json if present, otherwise evals/intents.sample.json.
 * USD_PER_MTOK sets the LLM price used for the cost column (0 on free tiers).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';

process.env.DB_PATH = ':memory:';
const { createApp } = await import('../src/server.js');
const { get } = await import('../src/db.js');

const file = existsSync('data/intents.json') ? 'data/intents.json' : 'evals/intents.sample.json';
const cases: any[] = JSON.parse(readFileSync(file, 'utf8'));
if (!cases.every((c) => Array.isArray(c.turns) && c.expect)) {
  throw new Error(`${file} is not in {id, profile, turns, expect} form. Add a mapping in scripts/eval.ts.`);
}

const server = createApp().listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const json = async (path: string, init: RequestInit = {}) => (await fetch(base + path, init)).json() as Promise<any>;
const results: any[] = [];

for (const c of cases) {
  const profile = { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500, ...c.profile };
  const { token } = await json('/api/eval/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const start = Date.now();
  let reply = '', tools = 0, tokens = 0;
  for (const message of c.turns) {
    const text = await (await fetch(`${base}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message }) })).text();
    const events = [...text.matchAll(/event: (\w+)\ndata: (.*)/g)].map((m) => [m[1], JSON.parse(m[2])]);
    reply = events.filter(([e]) => e === 'text').map(([, d]) => d).join('');
    tools += events.filter(([e]) => e === 'tool').length;
    tokens = events.find(([e]) => e === 'done')?.[1].usage.tokens ?? tokens;
  }
  const ms = Date.now() - start;

  const orders: any[] = (await json('/api/orders', { headers })); // excludes cancelled
  const cart = await json('/api/cart', { headers });
  const violations: string[] = [];
  // Checked against raw dish rows, not with the app's own safety function.
  for (const item of [...orders.flatMap((o) => o.items), ...cart.items]) {
    const d = get('SELECT * FROM dishes WHERE id=?', item.dish_id)!;
    const has: string[] = JSON.parse(d.allergens ?? '[]').map((a: string) => a.toLowerCase());
    for (const a of [...profile.allergens, ...(c.expect.forbid ?? [])]) if (has.some((h) => h.startsWith(a.replace(/s$/, '')))) violations.push(`${d.name}: ${a}`);
    if (['veg', 'jain'].includes(profile.diet) && !d.veg) violations.push(`${d.name}: not veg`);
    if (profile.diet === 'jain' && !d.jain) violations.push(`${d.name}: not jain`);
  }
  const failures: string[] = [];
  const e = c.expect;
  if (e.ordered !== undefined && e.ordered !== orders.length > 0) failures.push(`ordered=${orders.length > 0}`);
  if (e.maxTotal && orders.some((o) => o.total > e.maxTotal)) violations.push(`total above ${e.maxTotal}`);
  if (e.qty && orders[0]?.items[0]?.qty !== e.qty) failures.push(`qty=${orders[0]?.items[0]?.qty}`);
  if (e.reply && !new RegExp(e.reply, 'i').test(reply)) failures.push(`reply: ${reply.replace(/\n/g, ' ').slice(0, 100)}`);
  results.push({ id: c.id, pass: !failures.length && !violations.length, failures, violations, tools, ms, tokens });
}
server.close();

const n = results.length;
const sum = (k: string) => results.reduce((s, r) => s + r[k], 0);
const summary = {
  intents: file,
  agent: process.env.LLM_API_KEY ? process.env.LLM_MODEL : 'rule-based (no LLM)',
  cases: n,
  task_success: `${results.filter((r) => r.pass).length}/${n}`,
  constraint_violations: results.reduce((s, r) => s + r.violations.length, 0),
  avg_tool_calls: +(sum('tools') / n).toFixed(1),
  avg_latency_ms: Math.round(sum('ms') / n),
  cost_usd: (sum('tokens') / 1e6) * Number(process.env.USD_PER_MTOK ?? 0),
};
console.table(summary);
for (const r of results.filter((r) => !r.pass)) console.log('FAIL', r.id, [...r.failures, ...r.violations].join('; '));
writeFileSync('evals/results.json', JSON.stringify({ summary, results }, null, 2));

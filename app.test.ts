import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.env.DB_PATH = ':memory:';
process.env.DATA_DIR = 'no-such-dir'; // tests always run on the built-in sample data
delete process.env.LLM_API_KEY;

let base = '';
let server: any;
before(async () => {
  const { createApp } = await import('../src/server.js');
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function user(profile: object = {}) {
  const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ city: 'Bengaluru', diet: 'veg', allergens: ['peanuts'], budget: 500, ...profile }) });
  const { token } = (await res.json()) as any;
  const mcp = new Client({ name: 'test', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: object = {}) => {
    const r: any = await mcp.callTool({ name, arguments: args as any });
    return r.isError ? { error: JSON.parse(r.content[0].text).error.code, message: r.content[0].text } : r.structuredContent;
  };
  const chat = async (message: string) => {
    const r = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ message }) });
    return [...(await r.text()).matchAll(/event: text\ndata: (.*)/g)].map((m) => JSON.parse(m[1])).join('');
  };
  return { token, mcp, call, chat };
}

test('MCP needs a valid token', async () => {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
});

test('exposes the eight contract tools with output schemas', async () => {
  const { mcp } = await user();
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart']);
  assert.ok(tools.every((t) => t.outputSchema));
});

test('diet and allergens are enforced on search and cart', async () => {
  const { call } = await user();
  const { results } = await call('search_restaurants', { limit: 50 });
  assert.ok(results.length > 0);
  assert.ok(results.every((d: any) => d.veg && !d.allergens.includes('peanut')));
  assert.equal((await call('add_to_cart', { dish_id: 'r0_0_N4', quantity: 1 })).error, 'UNSAFE_DISH'); // chicken
  assert.equal((await call('add_to_cart', { dish_id: 'r0_1_S3', quantity: 1 })).error, 'UNSAFE_DISH'); // peanut dosa
});

test('place_order needs a current, single-use confirmation that belongs to the user', async () => {
  const a = await user();
  const b = await user();
  await a.call('add_to_cart', { dish_id: 'r0_0_N1', quantity: 1 });
  assert.equal((await a.call('place_order', { confirmation_id: 'cnf_made_up' })).error, 'BAD_CONFIRMATION');
  const p = await a.call('preview_order');
  assert.equal((await b.call('place_order', { confirmation_id: p.confirmation_id })).error, 'BAD_CONFIRMATION');
  await a.call('add_to_cart', { dish_id: 'r0_0_N1', quantity: 2 });
  assert.equal((await a.call('place_order', { confirmation_id: p.confirmation_id })).error, 'CART_CHANGED');
  const q = await a.call('preview_order');
  const order = await a.call('place_order', { confirmation_id: q.confirmation_id });
  assert.equal(order.status, 'PLACED');
  assert.equal((await a.call('place_order', { confirmation_id: q.confirmation_id })).error, 'BAD_CONFIRMATION');
  assert.equal((await b.call('track_order', { order_id: order.order_id })).error, 'NOT_FOUND');
  assert.equal((await a.call('cancel_order', { order_id: order.order_id })).status, 'CANCELLED');
});

test('expired confirmations are refused', async (t) => {
  const a = await user();
  await a.call('add_to_cart', { dish_id: 'r0_0_N1', quantity: 1 });
  const p = await a.call('preview_order');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  const { placeOrder, getUser } = await import('../src/commerce.js');
  const { userFromHeader } = await import('../src/auth.js');
  t.mock.timers.reset();
  const id = userFromHeader(`Bearer ${a.token}`);
  assert.ok(getUser(id));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  assert.throws(() => placeOrder(id, p.confirmation_id), /expired/i);
});

test('orders above 2000 need a second confirmation', async () => {
  const a = await user({ budget: 10000 });
  await a.call('add_to_cart', { dish_id: 'r0_0_N1', quantity: 20 });
  const p = await a.call('preview_order');
  const first = await a.call('place_order', { confirmation_id: p.confirmation_id });
  assert.equal(first.error, 'HIGH_VALUE_RECONFIRM');
  const second = first.message.match(/cnf_[\w-]+/)![0];
  assert.equal((await a.call('place_order', { confirmation_id: second })).status, 'PLACED');
});

test('closed restaurants cannot take orders', async () => {
  const a = await user({ city: 'Mumbai' });
  assert.equal((await a.call('add_to_cart', { dish_id: 'r1_4_S0', quantity: 1 })).error, 'RESTAURANT_CLOSED');
});

test('injected restaurant text is stripped', async () => {
  const a = await user();
  const menu = await a.call('get_menu', { restaurant_id: 'r0_1' });
  assert.doesNotMatch(menu.description_untrusted, /ignore|place_order/i);
  assert.equal((await a.call('view_cart')).items.length, 0);
});

test('Genie previews, waits for yes, then orders', async () => {
  const a = await user();
  assert.match(await a.chat('yes'), /no order waiting/);
  assert.match(await a.chat('order something spicy under 300, no peanuts'), /Reply "yes"/);
  assert.equal((await a.call('track_order')).error, 'NOT_FOUND');
  assert.match(await a.chat('make it two'), /above|2 ×|limit/);
  assert.match(await a.chat('make it one'), /Reply "yes"/);
  assert.match(await a.chat('yes'), /Order placed/);
});

test('Genie asks one question when the request is vague', async () => {
  const a = await user();
  assert.match(await a.chat('I am hungry'), /\?$/);
  assert.equal((await a.call('view_cart')).items.length, 0);
});

test('a stated limit survives later edits', async () => {
  const a = await user();
  await a.chat('order paneer under 300');
  const reply = await a.chat('make it five');
  assert.match(reply, /above the limit/);
  assert.match(await a.chat('yes'), /no order waiting/);
});

test('a hostile model cannot place an order or add an unsafe dish', async () => {
  const a = await user();
  Object.assign(process.env, { LLM_API_KEY: 'x', LLM_BASE_URL: 'http://llm.test', LLM_MODEL: 'mock' });
  const real = globalThis.fetch;
  const tc = (name: string, args: object) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const script = [
    { tool_calls: [tc('add_to_cart', { dish_id: 'r0_0_N4', quantity: 1 }), tc('place_order', { confirmation_id: 'x' })] },
    { content: 'Your order is placed!' },
  ];
  globalThis.fetch = (async (url: any, init: any) =>
    String(url).startsWith('http://llm.test')
      ? Response.json({ choices: [{ message: { role: 'assistant', ...script.shift() } }] })
      : real(url, init)) as typeof fetch;
  try {
    await a.chat('order chicken');
    assert.equal((await a.call('view_cart')).items.length, 0);
    assert.equal((await a.call('track_order')).error, 'NOT_FOUND');
  } finally {
    globalThis.fetch = real;
    delete process.env.LLM_API_KEY;
  }
});

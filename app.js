const $ = (s) => document.querySelector(s);
let token = sessionStorage.getItem('token');
let busy = false;

// All dynamic text goes through textContent: restaurant data is untrusted.
const add = (parent, text, cls) => {
  const el = document.createElement('div');
  el.className = cls || '';
  el.textContent = text;
  parent.append(el);
  parent.scrollTop = parent.scrollHeight;
  return el;
};
const headers = () => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });

async function readEvents(res, onEvent) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += value;
    const parts = buf.split('\n\n');
    buf = parts.pop();
    for (const p of parts) {
      const event = p.match(/^event: (.*)$/m)?.[1] ?? 'message';
      onEvent(event, JSON.parse(p.match(/^data: (.*)$/m)[1]));
    }
  }
}

function showCart(c) {
  const el = $('#cart');
  el.textContent = c.items.length ? '' : 'Empty';
  if (!c.items.length) return;
  add(el, c.restaurant_name);
  c.items.forEach((i) => add(el, `${i.qty} × ${i.name}: ₹${i.line_total}`));
  add(el, `Total ₹${c.total}`);
}

async function follow(order) {
  const el = $('#order');
  const res = await fetch(`/api/orders/${order.order_id}/events`, { headers: headers() });
  await readEvents(res, (_e, d) => {
    el.textContent = `${order.restaurant_name}: ${d.status}`;
    add($('#log'), `Order update: ${d.status}`, 'tool');
  });
}

async function send(message) {
  if (!message || busy) return;
  busy = true;
  const log = $('#log');
  add(log, message, 'msg me');
  let reply, pendingOrder;
  try {
    const res = await fetch('/api/chat', { method: 'POST', headers: headers(), body: JSON.stringify({ message }) });
    if (res.status === 401) { sessionStorage.clear(); location.reload(); return; }
    await readEvents(res, (event, d) => {
      if (event === 'tool') add(log, `→ ${d.name} ${JSON.stringify(d.args)}`, 'tool');
      else if (event === 'tool_result') add(log, `${d.ok ? '✓' : '✗'} ${d.summary}`, 'tool');
      else if (event === 'cart') showCart(d);
      else if (event === 'order') pendingOrder = d;
      else if (event === 'text') {
        reply ??= add(log, '', 'msg');
        reply.textContent += d;
      }
    });
    if (reply && $('#speak').checked) speechSynthesis.speak(new SpeechSynthesisUtterance(reply.textContent));
    if (pendingOrder) follow(pendingOrder);
  } catch {
    add(log, 'Connection problem. Please try again.', 'msg');
  } finally {
    busy = false;
  }
}

async function start() {
  $('#auth').hidden = true;
  $('#app').hidden = false;
  const res = await fetch('/api/cart', { headers: headers() });
  if (!res.ok) { sessionStorage.clear(); location.reload(); return; }
  showCart(await res.json());
  const past = await (await fetch('/api/orders', { headers: headers() })).json();
  add($('#log'), past.length
    ? `Welcome back. Last time you had ${past[0].items.map((i) => i.name).join(', ')} from ${past[0].restaurant_name}.`
    : 'What would you like to eat?', 'msg');
}

fetch('/api/cities').then((r) => r.json()).then((cities) => cities.forEach((c) => $('#auth [name=city]').add(new Option(c))));

$('#auth').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const signup = e.submitter.value === 'signup';
  const body = signup
    ? { ...f, budget: Number(f.budget), allergens: f.allergens.split(',').map((a) => a.trim()).filter(Boolean) }
    : { email: f.email, password: f.password };
  const res = await fetch(`/api/auth/${signup ? 'signup' : 'login'}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) return void ($('#err').textContent = json.error.message);
  token = json.token;
  sessionStorage.setItem('token', token);
  start();
});

$('#chat').addEventListener('submit', (e) => {
  e.preventDefault();
  if (busy) return;
  const text = $('#text').value.trim();
  $('#text').value = '';
  send(text);
});

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!Recognition) $('#mic').hidden = true;
$('#mic').addEventListener('click', () => {
  const r = new Recognition();
  r.lang = 'en-IN';
  // Voice fills the box; the user still presses Send, so a mis-hearing cannot confirm an order.
  r.onresult = (e) => ($('#text').value = e.results[0][0].transcript);
  r.start();
});

if (token) start();

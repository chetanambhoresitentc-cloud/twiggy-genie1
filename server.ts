import express, { type NextFunction, type Request, type Response } from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createUser, issueToken, login, Profile, Signup, updateProfile, userFromHeader } from './auth.js';
import { newSession, respond, type Session } from './agent.js';
import * as shop from './commerce.js';
import { all } from './db.js';
import { buildMcpServer } from './mcp.js';
import { seed } from './seed.js';

const auth = (req: Request) => userFromHeader(req.headers.authorization);
const num = z.coerce.number().optional();
const SearchQuery = z.object({
  query: z.string().optional(), cuisine: z.string().optional(), veg: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  max_price: num, min_rating: num, max_eta_min: num, limit: num,
});

export function createApp() {
  seed();
  const app = express();
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static(fileURLToPath(new URL('../web', import.meta.url))));

  app.get('/health', (_req, res) => void res.json({ ok: true }));
  app.post('/api/auth/signup', (req, res) => void res.json({ token: issueToken(createUser(Signup.parse(req.body))) }));
  app.post('/api/auth/login', (req, res) => {
    const b = z.object({ email: z.string(), password: z.string() }).parse(req.body);
    res.json({ token: login(b.email, b.password) });
  });
  // Required by the test contract: creates a fresh, isolated user.
  app.post('/api/eval/token', (req, res) => {
    const b = req.body ?? {};
    const userId = createUser(Signup.parse({
      email: `eval-${randomUUID()}@example.test`, password: randomBytes(24).toString('hex'),
      address: b.address ?? 'Eval address', city: b.city, lat: b.lat, lon: b.lon,
      diet: b.diet ?? 'nonveg', allergens: b.allergens ?? [], budget: b.budget ?? 500,
    }));
    res.json({ token: issueToken(userId) });
  });

  app.get('/api/cities', (_req, res) => void res.json(all('SELECT DISTINCT city FROM restaurants ORDER BY city').map((r) => r.city)));
  app.get('/api/me', (req, res) => void res.json(shop.getUser(auth(req))));
  app.put('/api/me', (req, res) => {
    const id = auth(req);
    updateProfile(id, Profile.parse(req.body));
    res.json(shop.getUser(id));
  });
  app.get('/api/search', (req, res) => void res.json(shop.search(auth(req), SearchQuery.parse(req.query))));
  app.get('/api/restaurants/:id/menu', (req, res) => void res.json(shop.menu(auth(req), req.params.id)));
  app.get('/api/cart', (req, res) => void res.json(shop.viewCart(auth(req))));
  app.put('/api/cart/:dishId', (req, res) => {
    const b = z.object({ quantity: z.number(), replace_cart: z.boolean().optional() }).parse(req.body);
    res.json(shop.setCartItem(auth(req), req.params.dishId, b.quantity, b));
  });
  app.post('/api/orders/preview', (req, res) => void res.json(shop.preview(auth(req))));
  app.post('/api/orders', (req, res) => void res.json(shop.placeOrder(auth(req), z.string().parse(req.body?.confirmation_id))));
  app.get('/api/orders', (req, res) => void res.json(shop.history(auth(req))));
  app.get('/api/orders/:id', (req, res) => void res.json(shop.track(auth(req), req.params.id)));
  app.post('/api/orders/:id/cancel', (req, res) => void res.json(shop.cancel(auth(req), req.params.id)));

  // Live tracking. Uses fetch streaming on the client so the token stays out of the URL.
  app.get('/api/orders/:id/events', (req, res) => {
    const userId = auth(req);
    let last = shop.track(userId, req.params.id).status;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = () => res.write(`data: ${JSON.stringify({ status: last })}\n\n`);
    send();
    const timer = setInterval(() => {
      const { status } = shop.track(userId, req.params.id);
      if (status !== last) { last = status; send(); }
      if (status === 'DELIVERED' || status === 'CANCELLED') res.end();
    }, 1000);
    res.on('close', () => clearInterval(timer));
  });

  // Stateless Streamable HTTP: every request is authenticated on its own.
  app.post('/mcp', async (req, res) => {
    const server = buildMcpServer(auth(req));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (req, res) => {
    auth(req);
    res.status(405).set('allow', 'POST').json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } });
  });

  // Genie. Sessions are kept in memory, one per user.
  const sessions = new Map<string, Session>();
  app.post('/api/chat', async (req, res) => {
    const userId = auth(req);
    const { message } = z.object({ message: z.string().min(1).max(1000) }).parse(req.body);
    const s = sessions.get(userId) ?? newSession();
    sessions.set(userId, s);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const emit = (event: string, data: unknown) => void res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const mcp = new Client({ name: 'genie', version: '1.0.0' });
    try {
      const port = req.socket.localPort;
      await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: req.headers.authorization! } },
      }));
      const reply = await respond(mcp, s, message, emit);
      for (const chunk of reply.match(/\S+\s*/g) ?? []) emit('text', chunk);
      emit('done', { usage: s.usage });
    } catch (e) {
      console.error(e);
      emit('text', 'Something went wrong. Please try again.');
    } finally {
      await mcp.close();
      res.end();
    }
  });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof shop.AppError) return void res.status(err.status).json({ error: { code: err.code, message: err.message } });
    if (err instanceof z.ZodError) return void res.status(400).json({ error: { code: 'INVALID', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') } });
    console.error(err);
    res.status(err.status ?? 500).json({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });
  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 3000);
  createApp().listen(port, () => console.log(`Twiggy Genie on http://localhost:${port}`));
}

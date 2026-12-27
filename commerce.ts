/** Domain logic. REST and MCP are thin layers over this, so the rules cannot be bypassed. */
import { createHash, randomUUID } from 'node:crypto';
import { all, db, get, run } from './db.js';
import { cleanText, Diet, stricterDiet, violation } from './safety.js';

export const HIGH_VALUE = 2000;
const CONFIRM_TTL_MS = 10 * 60_000;
export const STEP_MS = () => Number(process.env.SIM_STEP_SECONDS ?? 20) * 1000;
export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;

export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export interface User {
  id: string; email: string; address: string; city: string; lat: number | null; lon: number | null;
  diet: Diet; allergens: string[]; budget: number;
}

export function getUser(id: string): User {
  const u = get('SELECT * FROM users WHERE id=?', id);
  if (!u) throw new AppError('NO_USER', 'User not found', 401);
  const { password, ...rest } = u;
  return { ...rest, allergens: JSON.parse(u.allergens) };
}

/** IST wall clock, "HH:MM". */
const clock = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(11, 16);

export function isOpen(r: { is_open: number; opens: string | null; closes: string | null }): boolean {
  if (!r.is_open) return false;
  if (!r.opens || !r.closes) return true;
  const t = clock();
  const [o, c] = [r.opens.padStart(5, '0'), r.closes.padStart(5, '0')];
  return o <= c ? t >= o && t < c : t >= o || t < c;
}

function km(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b[0] - a[0]) * rad) / 2) ** 2 +
    Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(((b[1] - a[1]) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

function userPoint(u: User): [number, number] | null {
  if (u.lat != null && u.lon != null) return [u.lat, u.lon];
  const c = get('SELECT avg(lat) lat, avg(lon) lon FROM restaurants WHERE lower(city)=lower(?)', u.city);
  return c?.lat != null ? [c.lat, c.lon] : null;
}

/** prep time + travel at 20 km/h + 5 minutes for pickup. */
function eta(u: User, r: { lat: number | null; lon: number | null }, prepMin: number): number {
  const p = userPoint(u);
  const travel = p && r.lat != null && r.lon != null ? (km(p, [r.lat, r.lon]) / 20) * 60 : 15;
  return Math.round(prepMin + travel + 5);
}

export interface Constraints { diet?: Diet; exclude_allergens?: string[] }
const rules = (u: User, c: Constraints) => ({
  diet: stricterDiet(u.diet, c.diet),
  allergens: [...u.allergens, ...(c.exclude_allergens ?? [])],
});

const DISH_SQL = `SELECT d.*, r.name restaurant_name, r.city, r.lat, r.lon, r.rating restaurant_rating,
  r.is_open, r.opens, r.closes, r.cuisines, r.description FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id`;

const facts = (d: any) => ({ veg: d.veg, jain: d.jain, egg: d.egg, allergens: d.allergens === null ? null : JSON.parse(d.allergens) });

const dishView = (u: User, d: any) => ({
  dish_id: d.id as string, name: d.name as string, restaurant_id: d.restaurant_id as string,
  restaurant_name: d.restaurant_name as string, cuisine: d.cuisine as string, veg: !!d.veg, jain: !!d.jain,
  spice_level: d.spice as number, allergens: (facts(d).allergens ?? []) as string[], price: d.price as number,
  rating: d.rating as number, eta_min: eta(u, d, d.prep_min), open: isOpen(d),
});

export interface SearchFilters extends Constraints {
  query?: string; cuisine?: string; veg?: boolean; max_price?: number; min_rating?: number;
  max_eta_min?: number; min_spice?: number; max_spice?: number; restaurant_name?: string; limit?: number;
}

export function search(userId: string, f: SearchFilters) {
  const u = getUser(userId);
  const { diet, allergens } = rules(u, f);
  const words = (f.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const rows = all(`${DISH_SQL} WHERE lower(r.city)=lower(?)`, u.city).filter((d) => {
    const hay = `${d.name} ${d.cuisine}`.toLowerCase();
    return (
      isOpen(d) &&
      !violation(facts(d), diet, allergens) &&
      words.every((w) => hay.includes(w)) &&
      (!f.cuisine || `${d.cuisine} ${d.cuisines}`.toLowerCase().includes(f.cuisine.toLowerCase())) &&
      (!f.restaurant_name || d.restaurant_name.toLowerCase().includes(f.restaurant_name.toLowerCase())) &&
      (!f.veg || d.veg) &&
      (f.max_price === undefined || d.price <= f.max_price) &&
      (f.min_rating === undefined || d.restaurant_rating >= f.min_rating) &&
      (f.min_spice === undefined || d.spice >= f.min_spice) &&
      (f.max_spice === undefined || d.spice <= f.max_spice)
    );
  });
  return rows
    .map((d) => dishView(u, d))
    .filter((d) => f.max_eta_min === undefined || d.eta_min <= f.max_eta_min)
    .sort((a, b) => b.rating - a.rating || a.eta_min - b.eta_min || a.price - b.price)
    .slice(0, Math.min(f.limit ?? 10, 50));
}

export function menu(userId: string, restaurantId: string, c: Constraints = {}) {
  const u = getUser(userId);
  const r = get('SELECT * FROM restaurants WHERE id=?', restaurantId);
  if (!r) throw new AppError('NOT_FOUND', 'Restaurant not found', 404);
  const { diet, allergens } = rules(u, c);
  const rows = all(`${DISH_SQL} WHERE d.restaurant_id=?`, restaurantId);
  const safe = rows.filter((d) => !violation(facts(d), diet, allergens));
  return {
    restaurant_id: r.id as string, name: r.name as string, open: isOpen(r), rating: r.rating as number,
    description_untrusted: cleanText(r.description),
    hidden_for_your_safety: rows.length - safe.length,
    dishes: safe.map((d) => dishView(u, d)),
  };
}

const cartRows = (userId: string) =>
  all(`SELECT c.qty, x.* FROM cart_items c JOIN (${DISH_SQL}) x ON x.id=c.dish_id WHERE c.user_id=? ORDER BY c.rowid`, userId);

export function viewCart(userId: string) {
  const u = getUser(userId);
  const rows = cartRows(userId);
  const items = rows.map((d) => ({ dish_id: d.id as string, name: d.name as string, qty: d.qty as number, price: d.price as number, line_total: d.price * d.qty }));
  const total = items.reduce((s, i) => s + i.line_total, 0);
  return {
    restaurant_id: (rows[0]?.restaurant_id ?? null) as string | null,
    restaurant_name: (rows[0]?.restaurant_name ?? null) as string | null,
    items, total,
    eta_min: rows.length ? eta(u, rows[0], Math.max(...rows.map((d) => d.prep_min))) : null,
    over_budget: total > u.budget,
  };
}

/** qty is the new quantity of this dish; 0 removes it. */
export function setCartItem(userId: string, dishId: string, qty: number, c: Constraints & { replace_cart?: boolean } = {}) {
  const u = getUser(userId);
  if (!Number.isInteger(qty) || qty < 0 || qty > 50) throw new AppError('BAD_QTY', 'Quantity must be a whole number from 0 to 50');
  if (qty === 0) {
    run('DELETE FROM cart_items WHERE user_id=? AND dish_id=?', userId, dishId);
    return viewCart(userId);
  }
  const d = get(`${DISH_SQL} WHERE d.id=?`, dishId);
  if (!d) throw new AppError('NOT_FOUND', 'Dish not found', 404);
  const { diet, allergens } = rules(u, c);
  const why = violation(facts(d), diet, allergens);
  if (why) throw new AppError('UNSAFE_DISH', `Refused: ${d.name} ${why}`, 409);
  if (d.city.toLowerCase() !== u.city.toLowerCase()) throw new AppError('OUT_OF_AREA', `${d.restaurant_name} does not deliver to ${u.city}`);
  if (!isOpen(d)) throw new AppError('RESTAURANT_CLOSED', `${d.restaurant_name} is closed`, 409);
  const other = get('SELECT 1 x FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=? AND d.restaurant_id<>?', userId, d.restaurant_id);
  if (other) {
    if (!c.replace_cart) throw new AppError('DIFFERENT_RESTAURANT', 'Cart holds items from another restaurant. Pass replace_cart=true after the user agrees.', 409);
    run('DELETE FROM cart_items WHERE user_id=?', userId);
  }
  run('INSERT INTO cart_items VALUES (?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET qty=excluded.qty', userId, dishId, qty);
  return viewCart(userId);
}

export const clearCart = (userId: string) => void run('DELETE FROM cart_items WHERE user_id=?', userId);

/** Re-checks everything, because the profile, the cart or opening hours may have changed. */
function validateCart(userId: string, c: Constraints) {
  const u = getUser(userId);
  const rows = cartRows(userId);
  if (!rows.length) throw new AppError('EMPTY_CART', 'Cart is empty');
  const { diet, allergens } = rules(u, c);
  for (const d of rows) {
    const why = violation(facts(d), diet, allergens);
    if (why) throw new AppError('UNSAFE_DISH', `Refused: ${d.name} ${why}`, 409);
    if (!isOpen(d)) throw new AppError('RESTAURANT_CLOSED', `${d.restaurant_name} is closed`, 409);
  }
  const hash = createHash('sha256').update(JSON.stringify([u.address, rows.map((d) => [d.id, d.qty, d.price])])).digest('hex');
  return { user: u, hash, cart: viewCart(userId) };
}

function newConfirmation(userId: string, hash: string, total: number, stage: number, maxTotal: number | null) {
  const id = `cnf_${randomUUID()}`;
  const expires = Date.now() + CONFIRM_TTL_MS;
  run('UPDATE confirmations SET used=1 WHERE user_id=?', userId); // only the newest preview is valid
  run('INSERT INTO confirmations (id,user_id,cart_hash,total,expires_at,stage,max_total) VALUES (?,?,?,?,?,?,?)', id, userId, hash, total, expires, stage, maxTotal);
  return { id, expires };
}

export function preview(userId: string, c: Constraints & { max_total?: number } = {}) {
  const { user, hash, cart } = validateCart(userId, c);
  if (c.max_total !== undefined && cart.total > c.max_total) {
    throw new AppError('OVER_LIMIT', `Total ₹${cart.total} is above the limit of ₹${c.max_total}`, 409);
  }
  const { id, expires } = newConfirmation(userId, hash, cart.total, 1, c.max_total ?? null);
  const warnings: string[] = [];
  if (cart.total > user.budget) warnings.push(`Total ₹${cart.total} is above your default budget of ₹${user.budget}.`);
  if (cart.total > HIGH_VALUE) warnings.push(`Total is above ₹${HIGH_VALUE}: you will be asked to confirm twice.`);
  return { ...cart, confirmation_id: id, expires_at: new Date(expires).toISOString(), address: user.address, warnings };
}

export function placeOrder(userId: string, confirmationId: string, c: Constraints = {}) {
  const conf = get('SELECT * FROM confirmations WHERE id=? AND user_id=?', confirmationId, userId);
  if (!conf || conf.used) throw new AppError('BAD_CONFIRMATION', 'Unknown or already used confirmation id. Call preview_order again.', 409);
  if (conf.expires_at < Date.now()) throw new AppError('EXPIRED_CONFIRMATION', 'Confirmation expired. Call preview_order again.', 409);
  const { hash, cart } = validateCart(userId, c);
  if (hash !== conf.cart_hash) throw new AppError('CART_CHANGED', 'Cart changed after the preview. Call preview_order again.', 409);
  if (cart.total > HIGH_VALUE && conf.stage < 2) {
    const next = newConfirmation(userId, hash, cart.total, 2, conf.max_total);
    throw new AppError('HIGH_VALUE_RECONFIRM',
      `₹${cart.total} is above ₹${HIGH_VALUE}. Ask the user once more; only if they say yes again, call place_order with confirmation_id ${next.id}.`, 409);
  }
  const id = `ord_${randomUUID()}`;
  db.exec('BEGIN');
  try {
    run('UPDATE confirmations SET used=1 WHERE id=?', confirmationId);
    run('INSERT INTO orders VALUES (?,?,?,?,?,?,?,NULL)', id, userId, cart.restaurant_id, JSON.stringify(cart.items), cart.total, cart.eta_min, Date.now());
    clearCart(userId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return track(userId, id);
}

/** Simulator: status is derived from elapsed time, so it survives restarts and needs no timers. */
export function track(userId: string, orderId?: string) {
  const o = orderId
    ? get('SELECT * FROM orders WHERE id=? AND user_id=?', orderId, userId)
    : get('SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT 1', userId);
  if (!o) throw new AppError('NOT_FOUND', 'Order not found', 404);
  const step = Math.min(Math.floor((Date.now() - o.placed_at) / STEP_MS()), STATUSES.length - 1);
  return {
    order_id: o.id as string,
    status: (o.cancelled_at ? 'CANCELLED' : STATUSES[step]) as string,
    restaurant_name: (get('SELECT name FROM restaurants WHERE id=?', o.restaurant_id)?.name ?? '') as string,
    items: JSON.parse(o.items) as ReturnType<typeof viewCart>['items'],
    total: o.total as number,
    eta_min: o.eta_min as number,
    placed_at: new Date(o.placed_at).toISOString(),
  };
}

export function cancel(userId: string, orderId: string) {
  const o = track(userId, orderId);
  if (!['PLACED', 'ACCEPTED'].includes(o.status)) throw new AppError('TOO_LATE', `Cannot cancel an order that is ${o.status}`, 409);
  run('UPDATE orders SET cancelled_at=? WHERE id=? AND user_id=?', Date.now(), orderId, userId);
  return track(userId, orderId);
}

export const history = (userId: string) =>
  all('SELECT id FROM orders WHERE user_id=? AND cancelled_at IS NULL ORDER BY placed_at DESC LIMIT 10', userId).map((o) => track(userId, o.id));

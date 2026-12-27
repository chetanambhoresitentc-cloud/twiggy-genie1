import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { get, run } from './db.js';
import { AppError } from './commerce.js';
import { DIETS } from './safety.js';

const normDiet = z.preprocess((v) => (typeof v === 'string' ? v.toLowerCase().replace(/[-_ ]/g, '') : v), z.enum(DIETS as [string, ...string[]]));

export const Profile = z.object({
  address: z.string().min(1).max(300),
  city: z.string().min(1).max(60),
  lat: z.number().min(-90).max(90).nullish(),
  lon: z.number().min(-180).max(180).nullish(),
  diet: normDiet,
  allergens: z.array(z.string().min(1).max(40)).max(20),
  budget: z.number().positive().max(100_000),
});
export const Signup = Profile.extend({ email: z.string().email().max(200), password: z.string().min(8).max(200) });

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hashPassword = (p: string) => {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(p, salt, 64).toString('hex')}`;
};
const checkPassword = (p: string, stored: string) => {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(scryptSync(p, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
};

export function issueToken(userId: string): string {
  const token = `twg_${randomBytes(32).toString('base64url')}`;
  run('INSERT INTO tokens VALUES (?,?,?)', sha(token), userId, Date.now() + 30 * 86400_000);
  return token;
}

export function createUser(data: z.infer<typeof Signup>): string {
  const email = data.email.toLowerCase();
  if (get('SELECT 1 x FROM users WHERE email=?', email)) throw new AppError('EMAIL_TAKEN', 'Email already registered', 409);
  const id = randomUUID();
  run('INSERT INTO users VALUES (?,?,?,?,?,?,?,?,?,?)', id, email, hashPassword(data.password),
    data.address, data.city, data.lat ?? null, data.lon ?? null, data.diet, JSON.stringify(data.allergens), data.budget);
  return id;
}

export function updateProfile(userId: string, p: z.infer<typeof Profile>) {
  run('UPDATE users SET address=?, city=?, lat=?, lon=?, diet=?, allergens=?, budget=? WHERE id=?',
    p.address, p.city, p.lat ?? null, p.lon ?? null, p.diet, JSON.stringify(p.allergens), p.budget, userId);
}

export function login(email: string, password: string): string {
  const u = get('SELECT id, password FROM users WHERE email=?', email.toLowerCase());
  if (!u || !checkPassword(password, u.password)) throw new AppError('BAD_LOGIN', 'Wrong email or password', 401);
  return issueToken(u.id);
}

export function userFromHeader(header: string | undefined): string {
  const token = header?.match(/^Bearer (\S+)$/)?.[1];
  const row = token ? get('SELECT user_id FROM tokens WHERE hash=? AND expires_at>?', sha(token), Date.now()) : undefined;
  if (!row) throw new AppError('UNAUTHORIZED', 'Missing or invalid bearer token', 401);
  return row.user_id;
}

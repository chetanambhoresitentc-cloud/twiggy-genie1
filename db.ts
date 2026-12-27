import { DatabaseSync } from 'node:sqlite';

export const db = new DatabaseSync(process.env.DB_PATH ?? 'twiggy.db');

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
  address TEXT NOT NULL, city TEXT NOT NULL, lat REAL, lon REAL,
  diet TEXT NOT NULL, allergens TEXT NOT NULL, budget REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, lat REAL, lon REAL,
  cuisines TEXT NOT NULL, rating REAL NOT NULL, description TEXT NOT NULL,
  opens TEXT, closes TEXT, is_open INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL,
  cuisine TEXT NOT NULL, veg INTEGER NOT NULL, jain INTEGER NOT NULL, egg INTEGER NOT NULL,
  spice INTEGER NOT NULL, allergens TEXT, price REAL NOT NULL, prep_min INTEGER NOT NULL, rating REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id), dish_id TEXT NOT NULL REFERENCES dishes(id),
  qty INTEGER NOT NULL CHECK (qty > 0), PRIMARY KEY (user_id, dish_id)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), cart_hash TEXT NOT NULL,
  total REAL NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0,
  stage INTEGER NOT NULL DEFAULT 1, max_total REAL
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), restaurant_id TEXT NOT NULL,
  items TEXT NOT NULL, total REAL NOT NULL, eta_min INTEGER NOT NULL,
  placed_at INTEGER NOT NULL, cancelled_at INTEGER
);
`);

export const all = <T = any>(sql: string, ...p: any[]) => db.prepare(sql).all(...p) as T[];
export const get = <T = any>(sql: string, ...p: any[]) => db.prepare(sql).get(...p) as T | undefined;
export const run = (sql: string, ...p: any[]) => db.prepare(sql).run(...p);
